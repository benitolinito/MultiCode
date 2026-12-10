import { randomUUID } from "node:crypto";
import path from "node:path";
import { type Interface } from "node:readline";
import chalk from "chalk";
import { LocalIpcServer, roomSecret, writeSessionToken } from "@multicode/session-core";
import {
  canonicalRoomCode,
  describeUsage,
  parseApprovalRequestId,
  parsePromptLimit,
  promptCount,
  usageTotals,
  roomContentKeys,
  sessionKey,
  workspaceActionSchema,
  type AgentInputAnswers,
  type ApprovalDecision,
  type Capability,
  type RoomParticipant,
  type WorkspaceCheckpoint,
} from "@multicode/protocol";
import { closeDirectHostedWorkspace, createPortableWorkspaceCheckpoint, createWorkspaceCheckpoint, type DirectHostedWorkspace } from "@multicode/workspace";
import { type AgentLaunchOptions, adapterFor, agentModeChanged, agentProvider, changeAgentMode, denyUnsupportedStructuredInput, isApprovalDecision, preflightAgentAuthentication, publishedAgentModes, rememberAgentSession, structuredAnswerCommand } from "./agent.js";
import { activeAgentDisplayName, err, out, printAgentEvent, printRoomMessage, setActiveAgentDisplayName } from "./output.js";
import { type HostRoomOptions, defaultRelayUrl, installStopHandlers, inviteUrl, localInviteCode, marketplaceExtensionUrl, parsePort, prepareHostedWorkspace, prepareRoom, promptInput, remoteUrl } from "./room-common.js";
import { RoomHost } from "./room/room-host.js";
import { DirectTransport, RelayTransport } from "./room/transports.js";
import { AgentPreviewWatcher, HostWorkspaceWatcher, RoomAuthority, readWorkspaceDiff } from "./room-workspace.js";
import { TurnHistory, expandFileMentions, withLastTurn } from "./workspace-actions.js";
import { encryptedWorkspaceCheckpoint, serializeWorkspaceCheckpointPublisher } from "./checkpoint-transfer.js";
import { emitSessionStatus, emitUiEvent, uiEventsEnabled } from "./ui-events.js";
import { openPullRequest, type PullRequestResult } from "./pull-request.js";

/** Prints a usage table: one line per person, then the room total. */
export function usageLines(report: ReturnType<RoomHost["usageReport"]>): string[] {
  if (!report.usage.length) return ["No prompts have run yet."];
  const width = Math.max(...report.usage.map((entry) => entry.name.length));
  const lines = report.usage.map((entry) => `${entry.name.padEnd(width)}  ${describeUsage(entry, report.promptLimit)}`);
  lines.push(`${"Total".padEnd(width)}  ${describeUsage(usageTotals(report.usage))}`);
  if (report.promptLimit) lines.push(`Limit: ${promptCount(report.promptLimit)} per participant (the host and reviewers are exempt)`);
  return lines;
}

export function pullRequestLines(result: PullRequestResult): string[] {
  const size = `${result.files} ${result.files === 1 ? "file" : "files"}, +${result.additions} −${result.deletions}`;
  if (result.url) return [`Opened a draft pull request (${size}): ${result.url}`];
  return [
    `Pushed ${result.branch} (${size}) for a pull request into ${result.base}.`,
    ...(result.note ? [result.note] : []),
    ...(result.compareUrl ? [`Open it here: ${result.compareUrl}`] : []),
  ];
}

/** Run an agent in the current workspace without a shared room. */
export async function createRoom(requested: AgentLaunchOptions & { prompt?: string; model?: string; effort?: string; dryRun?: boolean; includeSensitive?: boolean }): Promise<void> {
  const provider = agentProvider(requested.agent);
  const claudeAuth = requested.dryRun ? undefined : await preflightAgentAuthentication(provider, requested.agentExecutable, requested.claudeAuth);
  const options = { ...requested, ...(claudeAuth ? { claudeAuth } : {}) };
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

const reportError = (error: unknown) => console.error(err.error(error instanceof Error ? error.message : String(error)));

/**
 * Host a shared room. The room (who may do what, the queue, approvals) runs
 * here; participants reach it through the relay, or directly with `--local`.
 * Either way they talk to this process over an end-to-end encrypted session.
 */
export async function hostRoom(requested: HostRoomOptions): Promise<void> {
  if (requested.local && requested.relay) throw new Error("Use either --local or --relay, not both");
  const provider = agentProvider(requested.agent);
  const claudeAuth = await preflightAgentAuthentication(provider, requested.agentExecutable, requested.claudeAuth);
  const options: HostRoomOptions = { ...requested, ...(claudeAuth ? { claudeAuth } : {}) };
  const prepared = await prepareRoom(false, options.includeSensitive);
  if (!prepared.workspacePath || !prepared.baseCommit) return;

  const relayUrl = options.relay ?? defaultRelayUrl;
  // Content is end-to-end encrypted regardless; TLS still keeps the room code and traffic off the network.
  if (!options.local) remoteUrl(relayUrl, "");
  const relay = options.local ? undefined : new RelayTransport(relayUrl, (message) => console.error(err.warning(message)));
  const code = relay ? (await relay.open()).code : localInviteCode();
  const direct = relay ? undefined : new DirectTransport(canonicalRoomCode(code) as string);
  const transport = relay ?? (direct as DirectTransport);
  const roomId = code.replace("-", "");

  let hosted: DirectHostedWorkspace | undefined;
  let shutdownTask: Promise<void> | undefined;
  let input: Interface | undefined;
  let cleanupSignals: () => void = () => undefined;
  let release: () => Promise<void> = async () => undefined;
  const shutdown = (): Promise<void> => {
    shutdownTask ??= (async () => {
      input?.close();
      await release();
      await (relay ?? direct)?.close();
      if (hosted) await closeDirectHostedWorkspace(hosted);
    })();
    return shutdownTask;
  };

  try {
    hosted = await prepareHostedWorkspace(roomId);
    const workspacePath = hosted.workspacePath;
    const baseCommit = hosted.baseCommit;
    const secret = roomSecret();
    const checkpointKey = roomContentKeys(secret, code).checkpoint;
    const authority = await RoomAuthority.create({ roomId, code, secret, workspacePath, sessionDirectory: hosted.sessionDirectory });
    const adapter = await adapterFor(options);
    const turns = new TurnHistory(workspacePath, (operation) => authority.withWorkspaceLock(operation));
    let checkpointSequence = 0;
    let checkpointParent = baseCommit;
    let latestSharedCheckpoint: WorkspaceCheckpoint | undefined;
    let publishCheckpoint: (force?: boolean, targetParticipantId?: string) => Promise<void> = async () => { throw new Error("Workspace checkpoints are not ready yet"); };

    const publishUndoTarget = () => {
      const target = turns.undoTarget();
      room.publishAgentEvent({ type: "workspace.undoable", turnId: target?.turnId ?? null, ...(target?.author ? { author: target.author } : {}) });
    };
    const applyWorkspaceAction = async (action: unknown, actorName: string) => {
      const event = await turns.apply(workspaceActionSchema.parse(action), actorName);
      room.publishAgentEvent(event);
      if (event.action === "undo-turn") publishUndoTarget();
      printAgentEvent(event);
      void publishCheckpoint().catch(() => undefined);
      return event;
    };

    const room = new RoomHost({
      roomId,
      hostName: options.name,
      key: sessionKey(secret, code),
      transport,
      promptLimit: parsePromptLimit(options.promptLimit),
      onPrompt: async (prompt) => {
        await publishCheckpoint();
        const text = await expandFileMentions(workspacePath, prompt.text);
        await turns.beforePrompt(prompt.participantName);
        await adapter.sendPrompt({ promptId: prompt.promptId, text, ...(prompt.model ? { model: prompt.model } : {}), ...(prompt.effort ? { effort: prompt.effort } : {}) });
      },
      onSteer: async (prompt) => { await adapter.steer({ promptId: prompt.promptId, text: await expandFileMentions(workspacePath, prompt.text) }); },
      onInterrupt: async () => adapter.interrupt(),
      onWorkspaceAction: async (participant, action) => {
        try { await applyWorkspaceAction(action, participant.name); } catch (error) {
          console.error(err.error(`Workspace action from ${participant.name} failed: ${error instanceof Error ? error.message : String(error)}`));
          throw error;
        }
      },
      onApproval: async (_participant, requestId, decision) => adapter.resolveApproval(requestId, decision),
      onInput: async (_participant, requestId, answers) => adapter.resolveInput(requestId, answers),
      onCheckpointRequest: (participantId) => publishCheckpoint(false, participantId),
      onRoomEvent: (message) => printRoomMessage(message, false),
      onWarning: (message) => console.error(err.warning(message)),
    });
    const participants = () => new Map<string, RoomParticipant>(room.participants().map((participant) => [participant.id, participant]));
    const publishConfig = () => room.publishAgentConfig(adapter.configuration());
    const setCapability = (participant: RoomParticipant, capability: Capability, granted: boolean) => {
      const capabilities = new Set(participant.capabilities);
      if (granted) capabilities.add(capability); else capabilities.delete(capability);
      room.setParticipantCapabilities(participant.id, [...capabilities]);
    };

    const ipcToken = await writeSessionToken(path.join(hosted.sessionDirectory, "token"));
    const ipc = new LocalIpcServer(ipcToken, async (payload) => {
      const request = payload as { type?: string; mode?: unknown; text?: string; model?: string; effort?: string; participantId?: string; capabilities?: Capability[]; requestId?: string | number; decision?: unknown; answers?: AgentInputAnswers | null };
      if (request.type === "status") return { roomId, mode: relay ? "remote" : "local", workspacePath, participants: room.participants(), ...(relay ? { relayConnected: relay.connected } : {}) };
      if (request.type === "prompt" && request.text) {
        room.submitHostPrompt(request.text, { ...(typeof request.model === "string" ? { model: request.model } : {}), ...(typeof request.effort === "string" ? { effort: request.effort } : {}) });
        return { queued: true };
      }
      if (request.type === "interrupt") { await adapter.interrupt(); return { interrupted: true }; }
      if (request.type === "workspace.action") return applyWorkspaceAction(withLastTurn((payload as { action?: unknown }).action, turns.lastTurnId), options.name);
      if (request.type === "mode") return changeAgentMode(adapter, request.mode, publishConfig);
      if (request.type === "approval.resolve" && request.requestId !== undefined && isApprovalDecision(request.decision)) { await adapter.resolveApproval(request.requestId, request.decision); return { resolved: true }; }
      if (request.type === "input.resolve" && typeof request.requestId === "string") { await adapter.resolveInput(request.requestId, request.answers ?? null); return { resolved: true }; }
      if (request.type === "capabilities" && request.participantId && request.capabilities) { room.setParticipantCapabilities(request.participantId, request.capabilities); return { updated: true }; }
      if (request.type === "usage") return room.usageReport();
      if (request.type === "limit") { room.setPromptLimit(parsePromptLimit((payload as { limit?: string | number | null }).limit)); return room.usageReport(); }
      if (request.type === "pr") {
        const { title, draft } = payload as { title?: unknown; draft?: unknown };
        return openPullRequest({ cwd: workspacePath, prompts: room.promptHistory(), ...(typeof title === "string" ? { title } : {}), draft: draft !== false });
      }
      throw new Error("Unsupported session command");
    });
    await ipc.listen(process.platform === "win32" ? `\\\\.\\pipe\\multicode-${roomId}` : path.join(hosted.sessionDirectory, "daemon.sock"));

    const previewWatcher = new AgentPreviewWatcher(workspacePath, async (turnId, revision, diff) => {
      room.publishCollaborationEvent(authority.previewEvent(turnId, revision, diff));
    });
    publishCheckpoint = serializeWorkspaceCheckpointPublisher(async (force = false, targetParticipantId?: string): Promise<void> => {
      if (targetParticipantId) {
        if (!latestSharedCheckpoint) throw new Error("No workspace checkpoint is available yet");
        room.publishWorkspaceCheckpoint(latestSharedCheckpoint, targetParticipantId);
        return;
      }
      const published = await authority.withWorkspaceLock(async () => {
        const checkpoint = await createWorkspaceCheckpoint({ cwd: workspacePath, roomId, sequence: checkpointSequence + 1, baseCommit, parentCommit: checkpointParent, force });
        if (!checkpoint) return undefined;
        checkpointSequence = checkpoint.sequence;
        checkpointParent = checkpoint.commit;
        const portable = await createPortableWorkspaceCheckpoint({ cwd: workspacePath, roomId, sequence: checkpoint.sequence, baseCommit, sourceCommit: checkpoint.commit });
        return encryptedWorkspaceCheckpoint(checkpointKey, portable);
      });
      if (!published) return;
      latestSharedCheckpoint = published;
      room.publishWorkspaceCheckpoint(published);
    });
    const workspaceWatcher = new HostWorkspaceWatcher(workspacePath, () => publishCheckpoint());
    release = async () => {
      previewWatcher.close();
      workspaceWatcher.close();
      room.close();
      await ipc.close();
      await adapter.stop();
      await authority.close();
    };

    const eventTask = (async () => {
      for await (const event of adapter.events()) {
        printAgentEvent(event);
        if (event.type === "input.requested") denyUnsupportedStructuredInput(event, participants(), (requestId, answers) => adapter.resolveInput(requestId, answers));
        if (event.type === "turn.started") { turns.turnStarted(event.turnId); previewWatcher.beginTurn(event.turnId); }
        if (event.type === "approval.resolved" && agentModeChanged(adapter)) publishConfig();
        if (event.type === "turn.completed") {
          await turns.turnCompleted(event.turnId);
          await publishCheckpoint();
          room.publishWorkspaceDiff(await readWorkspaceDiff(workspacePath, event.turnId));
        } else if (event.type === "command.exited") previewWatcher.reconcileNow();
        room.publishAgentEvent(event);
        if (event.type === "turn.completed") publishUndoTarget();
      }
      await new Promise<void>(() => undefined);
    })();
    relay?.onResumed(() => room.resync());
    const roomLost = new Promise<void>((resolve) => relay?.onLost((error) => {
      console.error(err.error(`The room could not be resumed: ${error.message}`));
      resolve();
    }));

    const { threadId } = await adapter.start({ cwd: workspacePath, ...(options.model ? { model: options.model } : {}), ...(options.effort ? { effort: options.effort } : {}) });
    await rememberAgentSession(adapter, threadId);
    publishedAgentModes.set(adapter, adapter.configuration().permissionMode);
    setActiveAgentDisplayName(adapter.configuration().displayName);
    publishConfig();
    if (!uiEventsEnabled()) console.log(out.success(`${out.label(`${activeAgentDisplayName} thread`)} ${out.muted(threadId)}`));
    previewWatcher.start();
    await publishCheckpoint(true);
    workspaceWatcher.start();

    const token = `${code}.${secret}`;
    if (uiEventsEnabled()) {
      emitUiEvent({
        kind: "hosting",
        self: { id: "host", name: options.name, joinedAt: new Date().toISOString(), host: true, synced: true, capabilities: ["viewer", "prompter", "reviewer", "host"] },
        roomCode: canonicalRoomCode(code) ?? code,
        agentConfig: adapter.configuration(),
      });
    }
    if (relay) {
      const relayArgument = relayUrl === defaultRelayUrl ? "" : ` --relay '${relayUrl}'`;
      const command = `multicode join ${token}${relayArgument}`;
      emitSessionStatus({ kind: "invite", token, relayUrl });
      if (uiEventsEnabled()) emitUiEvent({ kind: "invite", token, command, relayUrl });
      else {
        console.log(`\n${out.label("Invite someone with")}`);
        console.log(out.success(`${out.label("Relay")} ${out.value(relayUrl)}`));
        console.log(`\n${out.label("Room token")} ${chalk.bold.cyan(token)}`);
        console.log(`  ${out.command(`${command} --name 'Their name'`)}`);
      }
    } else {
      const bound = await (direct as DirectTransport).listen({ host: options.listen, port: parsePort(options.port) });
      const invite = inviteUrl({ ...(options.publicUrl ? { publicUrl: options.publicUrl } : {}), listenHost: options.listen, port: bound.port, code, token });
      const localOnly = !options.publicUrl && options.listen === "127.0.0.1";
      if (uiEventsEnabled()) emitUiEvent({ kind: "invite", token, command: `multicode join '${invite}'`, localOnly });
      else {
        console.log(`\n${out.label("Invite someone with")}`);
        console.log(out.success(`${out.label("Room")} ${out.value(code)} ${out.muted("listening on")} ${out.value(`${options.listen}:${bound.port}`)}`));
        console.log(`  ${out.command(`multicode join '${invite}' --name 'Their name'`)}`);
        if (localOnly) {
          console.log(`\n${out.warning("Local-only listener.")} ${out.muted("Use")} ${out.command("--listen 0.0.0.0")} ${out.muted("for your local network or")} ${out.command("--public-url")} ${out.muted("with a tunnel.")}`);
        }
      }
    }
    if (!uiEventsEnabled()) {
      console.log(`  ${out.muted("VS Code:")} ${out.value(marketplaceExtensionUrl)}`);
      console.log(`\n${chalk.green("●")} ${out.label("Ready for prompts")} ${out.muted("Type a prompt and press Enter. Shared prompts run in queue order.")}`);
    }

    input = promptInput((text) => {
      if (text === "/interrupt" || text === "/stop") { void adapter.interrupt().catch(reportError); return; }
      if (text === "/undo") { void Promise.resolve().then(() => applyWorkspaceAction(withLastTurn({ action: "undo-turn" }, turns.lastTurnId), options.name)).catch(reportError); return; }
      const modeCommand = /^\/mode\s+(\S+)$/.exec(text);
      if (modeCommand) { void changeAgentMode(adapter, modeCommand[1], publishConfig).catch(reportError); return; }
      const approvalCommand = /^\/approve\s+(\S+)\s+(accept|decline|cancel)$/.exec(text);
      if (approvalCommand) { void adapter.resolveApproval(parseApprovalRequestId(approvalCommand[1] as string), approvalCommand[2] as ApprovalDecision).catch(reportError); return; }
      if (text.startsWith("/answer ")) {
        try { const answer = structuredAnswerCommand(text); if (answer) void adapter.resolveInput(answer.requestId, answer.answers).catch(reportError); } catch (error) { reportError(error); }
        return;
      }
      if (text === "/usage") { for (const line of usageLines(room.usageReport())) console.error(line); return; }
      const limitCommand = /^\/limit(?:\s+(\S+))?$/.exec(text);
      if (limitCommand) {
        if (!limitCommand[1]) { console.error(room.usageReport().promptLimit ? `Limit: ${promptCount(room.usageReport().promptLimit ?? 0)} per participant` : "No prompt limit. Set one with /limit <number>."); return; }
        // The room announces the change, which prints it here too.
        try { room.setPromptLimit(parsePromptLimit(limitCommand[1])); } catch (error) { reportError(error); }
        return;
      }
      const pullRequestCommand = /^\/pr(?:\s+([\s\S]+))?$/.exec(text);
      if (pullRequestCommand) {
        console.error(err.info("◆", "Opening a pull request…"));
        void openPullRequest({ cwd: workspacePath, prompts: room.promptHistory(), ...(pullRequestCommand[1] ? { title: pullRequestCommand[1] } : {}) })
          .then((result) => { for (const line of pullRequestLines(result)) console.error(err.info(result.url ? "✓" : "◆", line)); })
          .catch(reportError);
        return;
      }
      if (text === "/participants") { for (const participant of room.participants()) console.error(`${participant.id}  ${participant.name}  [${participant.capabilities.join(", ")}]`); return; }
      const capabilityCommand = /^\/(grant|revoke)\s+(\S+)\s+(viewer|prompter|reviewer)$/.exec(text);
      if (capabilityCommand) {
        const participant = room.participants().find((candidate) => candidate.id === capabilityCommand[2] || candidate.name === capabilityCommand[2]);
        if (!participant) { console.error(err.warning("Participant not found.")); return; }
        setCapability(participant, capabilityCommand[3] as Capability, capabilityCommand[1] === "grant");
        return;
      }
      room.submitHostPrompt(text);
    });
    cleanupSignals = installStopHandlers(async () => {
      console.error(`\n${err.info("■", "Stopping room…")}`);
      await shutdown();
    });
    if (options.prompt) room.submitHostPrompt(options.prompt);
    await Promise.race([eventTask, roomLost]);
  } finally {
    cleanupSignals();
    await shutdown();
  }
}
