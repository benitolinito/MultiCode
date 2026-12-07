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
  type RoomParticipant,
  type WorkspaceCheckpoint,
  workspaceActionSchema,
} from "@multicode/protocol";
import { RoomRelay } from "@multicode/relay";
import { closeDirectHostedWorkspace, createPortableWorkspaceCheckpoint, createWorkspaceCheckpoint } from "@multicode/workspace";
import { type AgentLaunchOptions, adapterFor, agentModeChanged, agentProvider, changeAgentMode, denyUnsupportedStructuredInput, isApprovalDecision, preflightAgentAuthentication, publishedAgentModes, rememberAgentSession, structuredAnswerCommand } from "./agent.js";
import { hostRemoteRoom } from "./host-remote.js";
import { activeAgentDisplayName, err, out, printAgentEvent, printRoomMessage, setActiveAgentDisplayName } from "./output.js";
import { type HostRoomOptions, defaultRelayUrl, installStopHandlers, inviteUrl, localInviteCode, marketplaceExtensionUrl, parsePort, prepareHostedWorkspace, prepareRoom, promptInput } from "./room-common.js";
import { AgentPreviewWatcher, HostWorkspaceWatcher, RoomAuthority, readWorkspaceDiff } from "./room-workspace.js";
import { TurnHistory, expandFileMentions, openWorkspaceAction, withLastTurn } from "./workspace-actions.js";
import { decryptPromptMessage, encryptedWorkspaceCheckpoint, openInputAnswers, openPrompt, sealPrompt, serializeWorkspaceCheckpointPublisher, transportKey } from "./transport.js";

export async function createRoom(options: AgentLaunchOptions & { prompt?: string; model?: string; effort?: string; dryRun?: boolean; includeSensitive?: boolean }): Promise<void> {
  const provider = agentProvider(options.agent);
  if (!options.dryRun) await preflightAgentAuthentication(provider, options.agentExecutable, options.claudeAuth);
  const room = await prepareRoom(options.dryRun, options.includeSensitive);
  if (options.dryRun || !room.workspacePath) return;
  const hosted = await prepareHostedWorkspace(room.roomId);

  const adapter = await adapterFor(options);
  try {
    const stop = installStopHandlers(async () => {
      console.error(`\n${err.info("■", "Stopping local room…")}`);
      await adapter.stop();
    });
    const eventTask = (async () => {
      for await (const event of adapter.events()) printAgentEvent(event);
    })();
    const { threadId } = await adapter.start({ cwd: hosted.workspacePath, ...(options.model ? { model: options.model } : {}), ...(options.effort ? { effort: options.effort } : {}) });
    await rememberAgentSession(adapter, threadId);
    publishedAgentModes.set(adapter, adapter.configuration().permissionMode);
    setActiveAgentDisplayName(adapter.configuration().displayName);
    console.log(out.success(`${out.label(`${activeAgentDisplayName} thread`)} ${out.muted(threadId)}`));
    if (options.prompt) await adapter.sendPrompt({ promptId: randomUUID(), text: options.prompt });
    else console.log(`${out.muted("Room is running locally. Pass")} ${out.command("--prompt")} ${out.muted("to begin a turn.")}`);
    try {
      await eventTask;
    } finally {
      stop();
      await adapter.stop();
    }
  } finally {
    await adapter.stop().catch(() => undefined);
    await closeDirectHostedWorkspace(hosted);
  }
}

export async function hostRoom(options: HostRoomOptions): Promise<void> {
  if (options.local && options.relay) throw new Error("Use either --local or --relay, not both");
  const provider = agentProvider(options.agent);
  await preflightAgentAuthentication(provider, options.agentExecutable, options.claudeAuth);
  const configuredRelay = options.relay ?? defaultRelayUrl;
  if (!options.local) {
    await hostRemoteRoom({ ...options, relay: configuredRelay });
    return;
  }
  const prepared = await prepareRoom(false, options.includeSensitive);
  if (!prepared.workspacePath || !prepared.baseCommit) return;
  const hosted = await prepareHostedWorkspace(prepared.roomId);
  let hostedClosed = false;
  const closeHosted = async (): Promise<void> => {
    if (hostedClosed) return;
    hostedClosed = true;
    await closeDirectHostedWorkspace(hosted);
  };
  try {
  const workspacePath = hosted.workspacePath;
  const baseCommit = hosted.baseCommit;
  const participantCode = localInviteCode();
  const sessionSecret = roomSecret();
  const localTransportKey = transportKey(sessionSecret, participantCode);
  const authority = await RoomAuthority.create({
    roomId: prepared.roomId,
    contentSalt: participantCode,
    secret: sessionSecret,
    workspacePath,
    sessionDirectory: hosted.sessionDirectory,
  });
  let checkpointSequence = 0;
  let checkpointParent = baseCommit;
  const adapter = await adapterFor(options);
  const roomParticipants = new Map<string, RoomParticipant>();
  let latestSharedCheckpoint: WorkspaceCheckpoint | undefined;
  let publishCheckpoint: (force?: boolean, targetParticipantId?: string) => Promise<void> = async () => { throw new Error("Workspace checkpoint publishing is not ready"); };
  const turns = new TurnHistory(workspacePath, (operation) => authority.withWorkspaceLock(operation));
  const applyWorkspaceAction = async (action: unknown, actorName: string) => {
    const event = await turns.apply(workspaceActionSchema.parse(action), actorName);
    relay.publishAgentEvent(event);
    printAgentEvent(event);
    void publishCheckpoint().catch(() => undefined);
    return event;
  };
  const token = participantCode;
  const relay = new RoomRelay({
    roomId: prepared.roomId,
    token,
    hostName: options.name,
    onPrompt: async (prompt) => {
      await publishCheckpoint();
      let promptText = prompt.text; try { promptText = openPrompt(localTransportKey, prompt.promptId, prompt.text); } catch { /* Host-local input is already plaintext. */ }
      promptText = await expandFileMentions(workspacePath, promptText);
      await turns.beforePrompt();
      await adapter.sendPrompt({
        promptId: prompt.promptId,
        text: promptText,
        ...(prompt.model ? { model: prompt.model } : {}),
        ...(prompt.effort ? { effort: prompt.effort } : {}),
      });
    },
    onSteer: async (prompt) => {
      let promptText = prompt.text; try { promptText = openPrompt(localTransportKey, prompt.promptId, prompt.text); } catch { /* Host-local input is already plaintext. */ }
      await adapter.steer({ promptId: prompt.promptId, text: await expandFileMentions(workspacePath, promptText) });
    },
    onInterrupt: async () => adapter.interrupt(),
    onWorkspaceAction: async (participant, actionId, payload) => { await applyWorkspaceAction(openWorkspaceAction(localTransportKey, actionId, payload), participant.name); },
    onApproval: async (_participant, requestId, decision) => adapter.resolveApproval(requestId, decision),
    onInput: async (_participant, requestId, answers, payload) => adapter.resolveInput(requestId, payload ? openInputAnswers(localTransportKey, requestId, payload) : answers ?? null),
    onCheckpointRequest: (participantId) => publishCheckpoint(false, participantId),
    onRoomEvent: (message) => {
      if (message.type === "participant.joined") roomParticipants.set(message.participant.id, message.participant);
      if (message.type === "participant.left") roomParticipants.delete(message.participantId);
      if (message.type === "participant.capabilities") { const participant = roomParticipants.get(message.participantId); if (participant) participant.capabilities = message.capabilities; }
      printRoomMessage(decryptPromptMessage(message, localTransportKey), false);
    },
  });
  const ipcToken = await writeSessionToken(path.join(hosted.sessionDirectory, "token"));
  const ipc = new LocalIpcServer(ipcToken, async (payload) => {
    const request = payload as { type?: string; mode?: unknown; text?: string; model?: string; effort?: string; participantId?: string; capabilities?: Capability[]; requestId?: string | number; decision?: unknown; answers?: AgentInputAnswers | null };
    if (request.type === "status") return { roomId: prepared.roomId, mode: "local", workspacePath, participants: [...roomParticipants.values()], pendingProposal: null };
    if (request.type === "prompt" && request.text) {
      const promptId = randomUUID();
      relay.submitHostPrompt(sealPrompt(localTransportKey, promptId, request.text), promptId, {
        ...(typeof request.model === "string" ? { model: request.model } : {}),
        ...(typeof request.effort === "string" ? { effort: request.effort } : {}),
      });
      return { queued: true };
    }
    if (request.type === "interrupt") { await adapter.interrupt(); return { interrupted: true }; }
    if (request.type === "workspace.action") return applyWorkspaceAction(withLastTurn((payload as { action?: unknown }).action, turns.lastTurnId), options.name);
    if (request.type === "mode") return changeAgentMode(adapter, request.mode, () => relay.publishAgentConfig(adapter.configuration()));
    if (request.type === "approval.resolve" && request.requestId !== undefined && isApprovalDecision(request.decision)) { await adapter.resolveApproval(request.requestId, request.decision); return { resolved: true }; }
    if (request.type === "input.resolve" && typeof request.requestId === "string") { await adapter.resolveInput(request.requestId, request.answers ?? null); return { resolved: true }; }
    if (request.type === "capabilities" && request.participantId && request.capabilities) { relay.setParticipantCapabilities(request.participantId, request.capabilities); return { updated: true }; }
    if (request.type === "proposal.discard" || request.type === "proposal.retry") throw new Error("Direct rooms do not create merge proposals");
    throw new Error("Unsupported session command");
  });
  await ipc.listen(process.platform === "win32" ? `\\\\.\\pipe\\multicode-${prepared.roomId}` : path.join(hosted.sessionDirectory, "daemon.sock"));
  const previewWatcher = new AgentPreviewWatcher(workspacePath, async (turnId, revision, diff) => {
    relay.publishCollaborationEvent(authority.previewEvent(turnId, revision, diff));
  });
  const publishCheckpointNow = async (force = false, targetParticipantId?: string): Promise<void> => {
    if (targetParticipantId) {
      if (!latestSharedCheckpoint) throw new Error("No workspace checkpoint is available yet");
      relay.publishWorkspaceCheckpoint(latestSharedCheckpoint, targetParticipantId);
      return;
    }
    const published = await authority.withWorkspaceLock(async () => {
      const checkpoint = await createWorkspaceCheckpoint({
        cwd: workspacePath,
        roomId: prepared.roomId,
        sequence: checkpointSequence + 1,
        baseCommit,
        parentCommit: checkpointParent,
        force,
      });
      if (!checkpoint) return undefined;
      checkpointSequence = checkpoint.sequence;
      checkpointParent = checkpoint.commit;
      const portable = await createPortableWorkspaceCheckpoint({
        cwd: workspacePath,
        roomId: prepared.roomId,
        sequence: checkpoint.sequence,
        baseCommit,
        sourceCommit: checkpoint.commit,
      });
      return encryptedWorkspaceCheckpoint(localTransportKey, portable);
    });
    if (!published) return;
    latestSharedCheckpoint = published;
    relay.publishWorkspaceCheckpoint(latestSharedCheckpoint);
  };
  publishCheckpoint = serializeWorkspaceCheckpointPublisher(publishCheckpointNow);
  const workspaceWatcher = new HostWorkspaceWatcher(workspacePath, () => publishCheckpoint());

  const eventTask = (async () => {
    for await (const event of adapter.events()) {
      printAgentEvent(event);
      if (event.type === "input.requested") denyUnsupportedStructuredInput(event, roomParticipants, (requestId, answers) => adapter.resolveInput(requestId, answers));
      if (event.type === "turn.started") { turns.turnStarted(event.turnId); previewWatcher.beginTurn(event.turnId); }
      if (event.type === "approval.resolved" && agentModeChanged(adapter)) relay.publishAgentConfig(adapter.configuration());
      if (event.type === "turn.completed") {
        await turns.turnCompleted(event.turnId);
        await publishCheckpoint();
        const diff = await readWorkspaceDiff(workspacePath, event.turnId);
        relay.publishWorkspaceDiff(diff);
        relay.publishAgentEvent(event);
        continue;
      }
      if (event.type === "command.exited") previewWatcher.reconcileNow();
      relay.publishAgentEvent(event);
    }
    await new Promise<void>(() => undefined);
  })();
  let input: Interface | undefined;
  let cleanupSignals: () => void = () => undefined;
  let shutdownTask: Promise<void> | undefined;
  let stopping = false;
  const shutdown = (): Promise<void> => {
    shutdownTask ??= (async () => {
      stopping = true;
      input?.close();
      previewWatcher.close();
      workspaceWatcher.close();
      await ipc.close();
      await relay.close();
      await adapter.stop();
      await authority.close();
    })();
    return shutdownTask;
  };

  try {
    const { threadId } = await adapter.start({
      cwd: workspacePath,
      ...(options.model ? { model: options.model } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
    });
    await rememberAgentSession(adapter, threadId);
    publishedAgentModes.set(adapter, adapter.configuration().permissionMode);
    setActiveAgentDisplayName(adapter.configuration().displayName);
    relay.publishAgentConfig(adapter.configuration());
    console.log(out.success(`${out.label(`${activeAgentDisplayName} thread`)} ${out.muted(threadId)}`));
    previewWatcher.start();

    const bound = await relay.listen({ host: options.listen, port: parsePort(options.port) });
    await publishCheckpoint(true);
    workspaceWatcher.start();
    const invite = inviteUrl({
      ...(options.publicUrl ? { publicUrl: options.publicUrl } : {}),
      listenHost: options.listen,
      port: bound.port,
      roomId: prepared.roomId,
      token: `${participantCode}.${sessionSecret}`,
    });
    console.log(out.success(`${out.label("Room")} ${out.value(prepared.roomId)} ${out.muted("listening on")} ${out.value(`${options.listen}:${bound.port}`)}`));
    console.log(`\n${out.label("Invite someone with")}`);
    console.log(`  ${out.command(`multicode room join '${invite}' --name 'Their name'`)}`);
    console.log(`  ${out.muted("VS Code:")} ${out.value(marketplaceExtensionUrl)}`);
    if (!options.publicUrl && options.listen === "127.0.0.1") {
      console.log(`\n${out.warning("Local-only listener.")} ${out.muted("Use")} ${out.command("--listen 0.0.0.0")} ${out.muted("for trusted LAN access or")} ${out.command("--public-url")} ${out.muted("with a secure tunnel.")}`);
    }
    console.log(`\n${chalk.green("●")} ${out.label("Ready for prompts")} ${out.muted("Type a prompt and press Enter. Shared prompts run in queue order.")}`);

    input = promptInput((text) => {
      if (text === "/interrupt") { void adapter.interrupt(); return; }
      if (text === "/undo") { void Promise.resolve().then(() => applyWorkspaceAction(withLastTurn({ action: "undo-turn" }, turns.lastTurnId), options.name)).catch((error: unknown) => console.error(err.error(error instanceof Error ? error.message : String(error)))); return; }
      const modeCommand = /^\/mode\s+(\S+)$/.exec(text); if (modeCommand) { void changeAgentMode(adapter, modeCommand[1], () => relay.publishAgentConfig(adapter.configuration())).catch((error: unknown) => console.error(err.error(error instanceof Error ? error.message : String(error)))); return; }
      const approvalCommand = /^\/approve\s+(\S+)\s+(accept|decline|cancel)$/.exec(text); if (approvalCommand) { void adapter.resolveApproval(parseApprovalRequestId(approvalCommand[1] as string), approvalCommand[2] as ApprovalDecision).catch((error: unknown) => console.error(err.error(error instanceof Error ? error.message : String(error)))); return; }
      if (text.startsWith("/answer ")) { try { const answer = structuredAnswerCommand(text); if (answer) void adapter.resolveInput(answer.requestId, answer.answers).catch((error: unknown) => console.error(err.error(error instanceof Error ? error.message : String(error)))); } catch (error) { console.error(err.error(error instanceof Error ? error.message : String(error))); } return; }
      if (text === "/participants") { for (const participant of roomParticipants.values()) console.error(`${participant.id}  ${participant.name}  [${participant.capabilities.join(", ")}]`); return; }
      const capabilityCommand = /^\/(grant|revoke)\s+(\S+)\s+(viewer|prompter|reviewer)$/.exec(text);
      if (capabilityCommand) {
        const participant = [...roomParticipants.values()].find((candidate) => candidate.id === capabilityCommand[2] || candidate.name === capabilityCommand[2]);
        if (!participant) { console.error(err.warning("Participant not found.")); return; }
        const capability = capabilityCommand[3] as Capability; const capabilities = new Set(participant.capabilities);
        if (capabilityCommand[1] === "grant") capabilities.add(capability); else capabilities.delete(capability);
        relay.setParticipantCapabilities(participant.id, [...capabilities]); return;
      }
      if (text.startsWith("/proposal")) { console.error(err.muted("Direct rooms do not create merge proposals.")); return; }
      const promptId = randomUUID(); relay.submitHostPrompt(sealPrompt(localTransportKey, promptId, text), promptId);
    });
    cleanupSignals = installStopHandlers(async () => {
      console.error(`\n${err.info("■", "Stopping shared room…")}`);
      await shutdown();
    });
    if (options.prompt) { const promptId = randomUUID(); relay.submitHostPrompt(sealPrompt(localTransportKey, promptId, options.prompt), promptId); }
    await eventTask;
  } finally {
    cleanupSignals();
    await shutdown();
  }
  } finally {
    await closeHosted();
  }
}
