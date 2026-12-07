import { randomUUID } from "node:crypto";
import path from "node:path";
import { type Interface } from "node:readline";
import chalk from "chalk";
import { LocalIpcServer, roomSecret, writeSessionToken } from "@multicode/session-core";
import {
  parseApprovalRequestId,
  type AgentInputAnswers,
  type ApprovalDecision,
  type Capability,
  type RelayServerMessage,
  type RoomParticipant,
  type WorkspaceCheckpoint,
  workspaceActionSchema,
} from "@multicode/protocol";
import {
  closeDirectHostedWorkspace,
  createPortableWorkspaceCheckpoint,
  createWorkspaceCheckpoint,
  type DirectHostedWorkspace,
} from "@multicode/workspace";
import WebSocket from "ws";
import { adapterFor, agentModeChanged, agentProvider, changeAgentMode, denyUnsupportedStructuredInput, isApprovalDecision, publishedAgentModes, rememberAgentSession, structuredAnswerCommand } from "./agent.js";
import { activeAgentDisplayName, err, out, printAgentEvent, printRoomMessage, setActiveAgentDisplayName } from "./output.js";
import { type HostRoomOptions, defaultRelayUrl, installStopHandlers, marketplaceExtensionUrl, prepareHostedWorkspace, prepareRoom, promptInput, remoteUrl } from "./room-common.js";
import { AgentPreviewWatcher, HostWorkspaceWatcher, RoomAuthority } from "./room-workspace.js";
import { TurnHistory, expandFileMentions, openWorkspaceAction, withLastTurn } from "./workspace-actions.js";
import { decryptPromptMessage, encryptedWorkspaceCheckpoint, openInputAnswers, openPrompt, sealAgentEvent, sealPrompt, sendRemoteWorkspaceCheckpoint, serializeWorkspaceCheckpointPublisher, transportKey } from "./transport.js";

export async function openWebSocket(url: URL): Promise<WebSocket> {
  let announced = false;
  for (;;) {
    const socket = new WebSocket(url);
    try {
      await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
      return socket;
    } catch {
      socket.terminate();
      if (!announced) { console.error(err.warning("Relay unavailable; waiting for it to come back…")); announced = true; }
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }
}

export async function createRemoteRoom(
  socket: WebSocket,
  options: { name: string },
): Promise<Extract<RelayServerMessage, { type: "relay.room.created" }>> {
  return new Promise((resolve, reject) => {
    const closed = () => reject(new Error("Relay disconnected before creating the room"));
    const receive = (data: WebSocket.RawData) => {
      let message: RelayServerMessage;
      try {
        message = JSON.parse(data.toString()) as RelayServerMessage;
      } catch {
        reject(new Error("Relay returned invalid JSON"));
        return;
      }
      if (message.type === "relay.room.created") {
        socket.off("message", receive);
        socket.off("close", closed);
        resolve(message);
      } else if (message.type === "room.error") {
        socket.off("message", receive);
        socket.off("close", closed);
        reject(new Error(message.message));
      }
    };
    socket.on("message", receive);
    socket.once("close", closed);
    socket.send(JSON.stringify({
      type: "relay.room.create",
      name: options.name,
    }));
  });
}

export async function resumeRemoteRoom(relayUrl: string, roomId: string, resumeToken: string, timeoutMs = 25_000): Promise<WebSocket> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    const candidate = new WebSocket(remoteUrl(relayUrl, "/host"));
    try {
      await new Promise<void>((resolve, reject) => { candidate.once("open", resolve); candidate.once("error", reject); });
      const resumed = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Relay resume timed out")), 5_000);
        const receive = (data: WebSocket.RawData) => {
          const message = JSON.parse(data.toString()) as RelayServerMessage;
          if (message.type === "relay.room.created" && message.resumed) { clearTimeout(timer); candidate.off("message", receive); resolve(); }
          else if (message.type === "room.error" && message.fatal) { clearTimeout(timer); candidate.off("message", receive); reject(new Error(message.message)); }
        };
        candidate.on("message", receive);
      });
      candidate.send(JSON.stringify({ type: "relay.room.resume", roomId, resumeToken }));
      await resumed; return candidate;
    } catch (error) { lastError = error; candidate.terminate(); await new Promise((resolve) => setTimeout(resolve, 1_000)); }
  }
  throw lastError instanceof Error ? lastError : new Error("Could not resume the remote room");
}

export async function hostRemoteRoom(options: HostRoomOptions): Promise<void> {
  const provider = agentProvider(options.agent);
  const relayUrl = options.relay ?? defaultRelayUrl;

  const adapter = await adapterFor(options);
  let socket: WebSocket | undefined;
  let input: Interface | undefined;
  let cleanupSignals: () => void = () => undefined;
  let shutdownTask: Promise<void> | undefined;
  let previewWatcher: AgentPreviewWatcher | undefined;
  let workspaceWatcher: HostWorkspaceWatcher | undefined;
  let ipc: LocalIpcServer | undefined;
  let authorityForShutdown: RoomAuthority | undefined;
  let hostedForShutdown: DirectHostedWorkspace | undefined;
  let stopping = false;
  const shutdown = (): Promise<void> => {
    shutdownTask ??= (async () => {
      stopping = true;
      input?.close();
      previewWatcher?.close();
      workspaceWatcher?.close();
      await ipc?.close();
      if (socket?.readyState === WebSocket.OPEN) socket.close(1000, "Host stopped room");
      await adapter.stop();
      await authorityForShutdown?.close();
      if (hostedForShutdown) await closeDirectHostedWorkspace(hostedForShutdown);
    })();
    return shutdownTask;
  };

  try {
    socket = await openWebSocket(remoteUrl(relayUrl, "/host"));
    const created = await createRemoteRoom(socket, { name: options.name });
    const sessionSecret = roomSecret();
    const relayTransportKey = transportKey(sessionSecret, created.code);
    const prepared = await prepareRoom(false, options.includeSensitive);
    if (!prepared.workspacePath || !prepared.baseCommit) return;
    const hosted = await prepareHostedWorkspace(created.roomId);
    hostedForShutdown = hosted;
    const workspacePath = hosted.workspacePath;
    const authority = await RoomAuthority.create({
      roomId: created.roomId,
      contentSalt: created.code,
      secret: sessionSecret,
      workspacePath,
      sessionDirectory: hosted.sessionDirectory,
    });
    authorityForShutdown = authority;
    const pendingRelayMessages: string[] = [];
    const sendToRelay = (message: unknown): void => {
      const encoded = JSON.stringify(message);
      if (socket?.readyState === WebSocket.OPEN) socket.send(encoded);
      else { pendingRelayMessages.push(encoded); if (pendingRelayMessages.length > 2_000) pendingRelayMessages.shift(); }
    };
    const flushRelayMessages = (): void => { while (socket?.readyState === WebSocket.OPEN && pendingRelayMessages.length) socket.send(pendingRelayMessages.shift() as string); };
    const baseCommit = hosted.baseCommit;
    let checkpointSequence = 0;
    let checkpointParent = baseCommit;
    const processedPromptIds = new Set<string>();
    const roomParticipants = new Map<string, RoomParticipant>();
    let latestSharedCheckpoint: WorkspaceCheckpoint | undefined;
    const turns = new TurnHistory(workspacePath, (operation) => authority.withWorkspaceLock(operation));
    const applyWorkspaceAction = async (action: unknown, actorName: string) => {
      const event = await turns.apply(workspaceActionSchema.parse(action), actorName);
      sendToRelay({ type: "relay.agent.encrypted", eventType: event.type, payload: sealAgentEvent(relayTransportKey, event) });
      printAgentEvent(event);
      void publishCheckpoint().catch(() => undefined);
      return event;
    };
    const ipcToken = await writeSessionToken(path.join(hosted.sessionDirectory, "token"));
    ipc = new LocalIpcServer(ipcToken, async (payload) => {
      const request = payload as { type?: string; mode?: unknown; text?: string; model?: string; effort?: string; participantId?: string; capabilities?: Capability[]; requestId?: string | number; decision?: unknown; answers?: AgentInputAnswers | null };
      if (request.type === "status") return { roomId: created.roomId, mode: "remote", workspacePath, participants: [...roomParticipants.values()], pendingProposal: null, relayConnected: socket?.readyState === WebSocket.OPEN };
      if (request.type === "prompt" && request.text) {
        const promptId = randomUUID();
        sendToRelay({
          type: "prompt.submit",
          promptId,
          text: sealPrompt(relayTransportKey, promptId, request.text),
          ...(request.model ? { model: request.model } : {}),
          ...(request.effort ? { effort: request.effort } : {}),
        });
        return { queued: true };
      }
      if (request.type === "interrupt") { await adapter.interrupt(); return { interrupted: true }; }
      if (request.type === "workspace.action") return applyWorkspaceAction(withLastTurn((payload as { action?: unknown }).action, turns.lastTurnId), options.name);
      if (request.type === "mode") return changeAgentMode(adapter, request.mode, () => sendToRelay({ type: "relay.agent.config", config: adapter.configuration() }));
      if (request.type === "approval.resolve" && request.requestId !== undefined && isApprovalDecision(request.decision)) { await adapter.resolveApproval(request.requestId, request.decision); return { resolved: true }; }
      if (request.type === "input.resolve" && typeof request.requestId === "string") { await adapter.resolveInput(request.requestId, request.answers ?? null); return { resolved: true }; }
      if (request.type === "capabilities" && request.participantId && request.capabilities) { sendToRelay({ type: "relay.participant.capabilities", participantId: request.participantId, capabilities: request.capabilities }); return { updated: true }; }
      if (request.type === "proposal.discard" || request.type === "proposal.retry") throw new Error("Direct rooms do not create merge proposals");
      throw new Error("Unsupported session command");
    });
    await ipc.listen(process.platform === "win32" ? `\\\\.\\pipe\\multicode-${created.roomId}` : path.join(hosted.sessionDirectory, "daemon.sock"));
    previewWatcher = new AgentPreviewWatcher(workspacePath, async (turnId, revision, diff) => {
      sendToRelay({ type: "relay.collab.event", event: authority.previewEvent(turnId, revision, diff) });
    });
    const publishCheckpoint = serializeWorkspaceCheckpointPublisher(async (force = false, targetParticipantId?: string): Promise<void> => {
      if (targetParticipantId) {
        if (!latestSharedCheckpoint) throw new Error("No workspace checkpoint is available yet");
        sendRemoteWorkspaceCheckpoint(sendToRelay, latestSharedCheckpoint, targetParticipantId);
        return;
      }
      const published = await authority.withWorkspaceLock(async () => {
        const checkpoint = await createWorkspaceCheckpoint({ cwd: workspacePath, roomId: prepared.roomId, sequence: checkpointSequence + 1, baseCommit, parentCommit: checkpointParent, force });
        if (!checkpoint) return undefined;
        checkpointSequence = checkpoint.sequence;
        checkpointParent = checkpoint.commit;
        const portable = await createPortableWorkspaceCheckpoint({ cwd: workspacePath, roomId: prepared.roomId, sequence: checkpoint.sequence, baseCommit, sourceCommit: checkpoint.commit });
        return encryptedWorkspaceCheckpoint(relayTransportKey, portable);
      });
      if (!published) return;
      latestSharedCheckpoint = published;
      sendRemoteWorkspaceCheckpoint(sendToRelay, latestSharedCheckpoint);
    });
    workspaceWatcher = new HostWorkspaceWatcher(workspacePath, () => publishCheckpoint());
    const eventTask = (async () => {
      for await (const event of adapter.events()) {
        printAgentEvent(event);
        if (event.type === "input.requested") denyUnsupportedStructuredInput(event, roomParticipants, (requestId, answers) => adapter.resolveInput(requestId, answers));
        if (event.type === "turn.started") { turns.turnStarted(event.turnId); previewWatcher?.beginTurn(event.turnId); }
        if (event.type === "approval.resolved" && agentModeChanged(adapter)) sendToRelay({ type: "relay.agent.config", config: adapter.configuration() });
        if (event.type === "turn.completed") {
          await turns.turnCompleted(event.turnId);
          await publishCheckpoint();
          sendToRelay({ type: "relay.agent.encrypted", eventType: event.type, ...(event.status ? { status: event.status } : {}), payload: sealAgentEvent(relayTransportKey, event) });
        } else {
          if (event.type === "command.exited") previewWatcher?.reconcileNow();
          sendToRelay({ type: "relay.agent.encrypted", eventType: event.type, payload: sealAgentEvent(relayTransportKey, event) });
        }
      }
      await new Promise<void>(() => undefined);
    })();
    const { threadId } = await adapter.start({
      cwd: workspacePath,
      ...(options.model ? { model: options.model } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
    });
    await rememberAgentSession(adapter, threadId);
    publishedAgentModes.set(adapter, adapter.configuration().permissionMode);
    setActiveAgentDisplayName(adapter.configuration().displayName);
    sendToRelay({ type: "relay.agent.config", config: adapter.configuration() });
    console.log(out.success(`${out.label(`${activeAgentDisplayName} thread`)} ${out.muted(threadId)}`));
    previewWatcher.start();
    await publishCheckpoint(true);
    workspaceWatcher.start();
    console.log(out.success(`${out.label("Remote room")} ${out.value(relayUrl)}`));
    const inviteToken = `${created.code}.${sessionSecret}`;
    console.log(`\n${out.label("Room token")} ${chalk.bold.cyan(inviteToken)}`);
    console.log(`\n${out.label("Invite someone with")}`);
    const relayArgument = relayUrl === defaultRelayUrl ? "" : ` --relay '${relayUrl}'`;
    console.log(`  ${out.command(`multicode join ${inviteToken}${relayArgument} --name 'Their name'`)}`);
    console.log(`  ${out.muted("VS Code:")} ${out.value(marketplaceExtensionUrl)}`);
    console.log(`\n${chalk.green("●")} ${out.label("Ready for prompts")} ${out.muted("Type a prompt and press Enter. Shared prompts run in queue order.")}`);

    const handleRelayMessage = (data: WebSocket.RawData) => {
      let message: RelayServerMessage;
      try {
        message = JSON.parse(data.toString()) as RelayServerMessage;
      } catch {
        console.error(err.error("Received an invalid message from the relay"));
        return;
      }
      if (message.type === "relay.room.created") return;
      if (message.type === "room.welcome") for (const participant of message.participants) if (!participant.host) roomParticipants.set(participant.id, participant);
      if (message.type === "participant.joined") roomParticipants.set(message.participant.id, message.participant);
      if (message.type === "participant.left") roomParticipants.delete(message.participantId);
      if (message.type === "participant.capabilities") { const participant = roomParticipants.get(message.participantId); if (participant) participant.capabilities = message.capabilities; }
      if (message.type === "workspace.checkpoint.request") {
        void publishCheckpoint(false, message.participantId).catch((error: unknown) => {
          console.error(err.error(`Unable to send requested checkpoint: ${error instanceof Error ? error.message : String(error)}`));
        });
        return;
      }
      if (message.type === "approval.submitted") { void adapter.resolveApproval(message.requestId, message.decision).catch((error: unknown) => console.error(err.error(`Approval failed: ${error instanceof Error ? error.message : String(error)}`))); return; }
      if (message.type === "input.submitted") {
        void Promise.resolve().then(() => adapter.resolveInput(message.requestId, message.payload ? openInputAnswers(relayTransportKey, message.requestId, message.payload) : message.answers ?? null)).catch((error: unknown) => console.error(err.error(`Input failed: ${error instanceof Error ? error.message : String(error)}`))); return;
      }
      if (message.type === "agent.interrupt.requested") {
        void adapter.interrupt().catch((error: unknown) => console.error(err.error(`Could not stop the turn: ${error instanceof Error ? error.message : String(error)}`)));
        printRoomMessage(message, false);
        return;
      }
      if (message.type === "workspace.action.submitted") {
        void Promise.resolve()
          .then(() => applyWorkspaceAction(openWorkspaceAction(relayTransportKey, message.actionId, message.payload), message.participantName))
          .catch((error: unknown) => {
            const errorMessage = error instanceof Error ? error.message : String(error);
            sendToRelay({ type: "relay.workspace.action.failed", participantId: message.participantId, actionId: message.actionId, message: errorMessage });
            console.error(err.error(`Workspace action from ${message.participantName} failed: ${errorMessage}`));
          });
        return;
      }
      if (message.type === "prompt.steer") {
        void expandFileMentions(workspacePath, openPrompt(relayTransportKey, message.prompt.promptId, message.prompt.text)).then((text) => adapter.steer({
          promptId: message.prompt.promptId,
          text,
        })).then(() => {
          sendToRelay({ type: "relay.prompt.steered", promptId: message.prompt.promptId });
        }).catch((error: unknown) => {
          const errorMessage = error instanceof Error ? error.message : String(error);
          sendToRelay({ type: "relay.prompt.steer.failed", promptId: message.prompt.promptId, message: errorMessage });
          console.error(err.error(`Could not steer the active turn: ${errorMessage}`));
        });
        return;
      }
      if (message.type === "prompt.started") {
        if (processedPromptIds.has(message.prompt.promptId)) { sendToRelay({ type: "relay.prompt.failed", promptId: message.prompt.promptId, message: "Duplicate prompt replay rejected" }); return; }
        processedPromptIds.add(message.prompt.promptId); if (processedPromptIds.size > 10_000) processedPromptIds.delete(processedPromptIds.keys().next().value as string);
        void (async () => {
          await publishCheckpoint();
          const text = await expandFileMentions(workspacePath, openPrompt(relayTransportKey, message.prompt.promptId, message.prompt.text));
          await turns.beforePrompt();
          await adapter.sendPrompt({
            promptId: message.prompt.promptId,
            text,
            ...(message.prompt.model ? { model: message.prompt.model } : {}),
            ...(message.prompt.effort ? { effort: message.prompt.effort } : {}),
          });
        })().catch((error: unknown) => {
          sendToRelay({ type: "relay.prompt.failed", promptId: message.prompt.promptId, message: error instanceof Error ? error.message : String(error) });
        });
      }
      printRoomMessage(decryptPromptMessage(message, relayTransportKey), false);
      if (message.type === "room.error" && message.fatal) void shutdown();
    };

    const disconnected = new Promise<void>((resolve) => {
      const attach = (active: WebSocket): void => {
        active.on("message", handleRelayMessage);
        active.once("close", () => {
          if (stopping || socket !== active) { if (stopping) resolve(); return; }
          console.error(`\n${err.warning("Relay connection interrupted; attempting to resume the room…")}`);
          void resumeRemoteRoom(relayUrl, created.roomId, created.resumeToken).then(async (resumed) => {
            socket = resumed; attach(resumed); flushRelayMessages();
            await publishCheckpoint(true);
            console.error(err.success("Remote room resumed."));
          }).catch((error: unknown) => { console.error(err.error(`Remote room could not resume: ${error instanceof Error ? error.message : String(error)}`)); resolve(); });
        });
      };
      attach(socket as WebSocket);
    });
    input = promptInput((text) => {
      if (text === "/interrupt") { void adapter.interrupt(); return; }
      if (text === "/undo") { void Promise.resolve().then(() => applyWorkspaceAction(withLastTurn({ action: "undo-turn" }, turns.lastTurnId), options.name)).catch((error: unknown) => console.error(err.error(error instanceof Error ? error.message : String(error)))); return; }
      const modeCommand = /^\/mode\s+(\S+)$/.exec(text); if (modeCommand) { void changeAgentMode(adapter, modeCommand[1], () => sendToRelay({ type: "relay.agent.config", config: adapter.configuration() })).catch((error: unknown) => console.error(err.error(error instanceof Error ? error.message : String(error)))); return; }
      const approvalCommand = /^\/approve\s+(\S+)\s+(accept|decline|cancel)$/.exec(text); if (approvalCommand) { void adapter.resolveApproval(parseApprovalRequestId(approvalCommand[1] as string), approvalCommand[2] as ApprovalDecision).catch((error: unknown) => console.error(err.error(error instanceof Error ? error.message : String(error)))); return; }
      if (text.startsWith("/answer ")) { try { const answer = structuredAnswerCommand(text); if (answer) void adapter.resolveInput(answer.requestId, answer.answers).catch((error: unknown) => console.error(err.error(error instanceof Error ? error.message : String(error)))); } catch (error) { console.error(err.error(error instanceof Error ? error.message : String(error))); } return; }
      if (text === "/participants") { for (const participant of roomParticipants.values()) console.error(`${participant.id}  ${participant.name}  [${participant.capabilities.join(", ")}]`); return; }
      const capabilityCommand = /^\/(grant|revoke)\s+(\S+)\s+(viewer|prompter|reviewer)$/.exec(text);
      if (capabilityCommand) {
        const participant = [...roomParticipants.values()].find((candidate) => candidate.id === capabilityCommand[2] || candidate.name === capabilityCommand[2]);
        if (!participant) { console.error(err.warning("Participant not found.")); return; }
        const capability = capabilityCommand[3] as Capability; const capabilities = new Set(participant.capabilities);
        if (capabilityCommand[1] === "grant") capabilities.add(capability); else capabilities.delete(capability);
        sendToRelay({ type: "relay.participant.capabilities", participantId: participant.id, capabilities: [...capabilities] }); return;
      }
      if (text.startsWith("/proposal")) { console.error(err.muted("Direct rooms do not create merge proposals.")); return; }
      if (socket?.readyState !== WebSocket.OPEN) {
        console.error(err.warning("Not connected; prompt was not sent."));
        return;
      }
      const promptId = randomUUID(); sendToRelay({ type: "prompt.submit", promptId, text: sealPrompt(relayTransportKey, promptId, text) });
    });
    cleanupSignals = installStopHandlers(async () => {
      console.error(`\n${err.info("■", "Stopping remote room…")}`);
      await shutdown();
    });
    if (options.prompt) {
      const promptId = randomUUID(); sendToRelay({ type: "prompt.submit", promptId, text: sealPrompt(relayTransportKey, promptId, options.prompt) });
    }
    await Promise.race([eventTask, disconnected]);
  } finally {
    cleanupSignals();
    await shutdown();
  }
}
