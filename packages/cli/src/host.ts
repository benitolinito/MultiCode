import { randomUUID } from "node:crypto";
import path from "node:path";
import { type Interface } from "node:readline";
import chalk from "chalk";
import { HostControlClient, LocalIpcServer, endpointAt, roomSecret, writeSessionToken } from "@multicode/session-core";
import {
  canonicalRoomCode,
  describeAgentPolicy,
  describeUsage,
  isRoomGoneClose,
  parseApprovalRequestId,
  parsePromptLimit,
  productVersion,
  promptCount,
  usageTotals,
  roomContentKeys,
  sessionKey,
  workspaceActionSchema,
  type AgentConfig,
  type AgentInputAnswers,
  type AgentPermissionMode,
  type AgentProvider,
  type ApprovalDecision,
  type Capability,
  type RoomParticipant,
  type RoomServerMessage,
  type WorkspaceCheckpoint,
  newReviewerSecret,
} from "@multicode/protocol";
import { closeDirectHostedWorkspace, commitWorkspaceTree, createPortableWorkspaceCheckpoint, resumeDirectHostedWorkspace, WorkspaceSnapshotter, type DirectHostedWorkspace } from "@multicode/workspace";
import { AgentPolicy } from "@multicode/agent-adapters";
import { type AgentLaunchOptions, adapterFor, agentConfigChanged, agentPolicyOptions, agentProvider, changeAgentMode, denyUnsupportedStructuredInput, isApprovalDecision, preflightAgentAuthentication, markAgentConfigPublished, rememberAgentSession, resolveAgentMode, startAgentVersionWarning, structuredAnswerCommand } from "./agent.js";
import { activeAgentDisplayName, err, out, printAgentEvent, printRoomMessage, setActiveAgentDisplayName } from "./output.js";
import { type HostRoomOptions, defaultRelayUrl, ignoreBrokenPipes, installStopHandlers, inviteUrl, localInviteCode, marketplaceExtensionUrl, parsePort, prepareHostedWorkspace, prepareRoom, promptInput, remoteUrl } from "./room-common.js";
import { RoomHost } from "./room/room-host.js";
import { RoomStateStore, resumableForMs, savedAgentMode, savedAgentModeFields, type LoadedRoom, type SavedRoom } from "./room/room-state.js";
import type { SavedRoomEnvelope } from "./room/room-state-schema.js";
import { DirectTransport, RelayRefusal, RelayTransport } from "./room/transports.js";
import { AgentPreviewWatcher, HostGitSafety, HostWorkspaceWatcher, RoomAuthority, WorkspaceWatch, readWorkspaceDiff } from "./room-workspace.js";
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

/**
 * Prints the statement of what the agent may do without approval, which the
 * room also shows, and its warnings. Hosts whose adapter predates the
 * statement print nothing.
 */
export function printPolicyStatement(config: AgentConfig, log: (line: string) => void = console.log, warn: (line: string) => void = console.error): void {
  if (!config.policy) return;
  log(`\n${out.label("What the agent may do")}`);
  for (const line of describeAgentPolicy(config.policy, config.displayName)) log(`  ${out.muted(line)}`);
  for (const warning of config.policy.warnings ?? []) warn(err.warning(warning));
}

/** Run an agent in the current workspace without a shared room. */
export async function createRoom(requested: AgentLaunchOptions & { prompt?: string; model?: string; effort?: string; dryRun?: boolean; includeSensitive?: boolean }): Promise<void> {
  const provider = agentProvider(requested.agent);
  resolveAgentMode({ ...requested, agent: provider });
  const claudeAuth = requested.dryRun ? undefined : await preflightAgentAuthentication(provider, requested.agentExecutable, requested.claudeAuth);
  const options = { ...requested, ...(claudeAuth ? { claudeAuth } : {}) };
  const room = await prepareRoom(options.dryRun, options.includeSensitive);
  if (options.dryRun || !room.workspacePath) return;
  const hosted = await prepareHostedWorkspace(room.roomId);

  const adapter = await adapterFor(options, { roomId: room.roomId });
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
    markAgentConfigPublished(adapter);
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
/** Whether a process is running (one we may not signal still counts). */
function processAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** How long a new host waits for the host that saved a room to finish pausing: the same budget as the workspace lease wait. */
const pausingHostWaitMs = 15_000;

/**
 * Wait until process `pid` has exited, polling every `intervalMs`. Resolves
 * true once it is gone, or false if it is still running after `timeoutMs`.
 */
export async function waitForExit(pid: number, options: { timeoutMs: number; intervalMs?: number; isAlive?: (pid: number) => boolean; sleep?: (ms: number) => Promise<void>; now?: () => number }): Promise<boolean> {
  const isAlive = options.isAlive ?? processAlive;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const intervalMs = options.intervalMs ?? 250;
  const deadline = now() + options.timeoutMs;
  while (isAlive(pid)) {
    if (now() >= deadline) return false;
    await sleep(intervalMs);
  }
  return true;
}

/** The frozen part of whatever was found, which is enough to end its room: every result but none and expired has one. */
function envelopeOf(loaded: LoadedRoom): SavedRoomEnvelope | undefined {
  if (loaded.status === "ok") return loaded.room;
  if (loaded.status === "newer" || loaded.status === "unreadable") return loaded.envelope;
  return undefined;
}

/**
 * Load this checkout's saved room once the host that saved it has exited. A
 * host that was just told to pause (a VS Code reload, say) may still be
 * writing its final save; reading before that lands would lose whatever it
 * held and let its late write clobber the new host's numbering. If it is still
 * running after the wait, the first result stands and the lease check reports it.
 */
export async function loadAfterPausingHost(load: () => Promise<LoadedRoom>, options: { timeoutMs?: number; isAlive?: (pid: number) => boolean; sleep?: (ms: number) => Promise<void>; selfPid?: number } = {}): Promise<LoadedRoom> {
  const none: LoadedRoom = { status: "none" };
  const first = await load().catch(() => none);
  const pid = envelopeOf(first)?.pid;
  const isAlive = options.isAlive ?? processAlive;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || pid === (options.selfPid ?? process.pid) || !isAlive(pid)) return first;
  const exited = await waitForExit(pid, { timeoutMs: options.timeoutMs ?? pausingHostWaitMs, isAlive, ...(options.sleep ? { sleep: options.sleep } : {}) });
  if (!exited) return first;
  return load().catch(() => none);
}

/** Why a newer build's room can't be resumed here. */
function newerRoomReason(loaded: Extract<LoadedRoom, { status: "newer" }>): string {
  const writer = loaded.envelope.writer?.version ? `version ${loaded.envelope.writer.version}` : `format v${loaded.version}`;
  return `the paused room was saved by a newer MultiCode (${writer}); update MultiCode or run \`multicode end\``;
}

/** The saved approval mode a resumed agent can start in; a mode it can't take is reported and left out. */
function resumableAgentMode(provider: AgentProvider, agent: SavedRoom["agent"]): AgentPermissionMode | undefined {
  const { mode, ignored } = savedAgentMode(agent);
  if (ignored !== undefined) console.error(err.warning(`Ignoring the paused room's approval mode ${JSON.stringify(ignored)}, which this version does not know.`));
  if (!mode) return undefined;
  try {
    resolveAgentMode({ agent: provider, agentMode: mode });
    return mode;
  } catch (error) {
    console.error(err.warning(`Ignoring the paused room's approval mode ${mode}: ${error instanceof Error ? error.message : String(error)}.`));
    return undefined;
  }
}

/** Why `saved` can't be carried on with these options, if it can't. */
function resumeConflict(saved: SavedRoom, requested: HostRoomOptions): string | undefined {
  if (requested.agent && agentProvider(requested.agent) !== saved.agent.provider) return `the paused room runs ${saved.agent.provider === "claude" ? "Claude" : "Codex"}, not ${requested.agent}`;
  if (requested.local && saved.transport.kind !== "local") return "the paused room uses the relay, not --local";
  if (!requested.local && requested.relay && (saved.transport.kind !== "relay" || saved.transport.url !== requested.relay)) return "the paused room uses a different relay";
  return undefined;
}

/**
 * End a room an earlier host left paused, so its participants hear at once that
 * it is over instead of waiting out the relay's window, and forget it. A room
 * whose host is still running is left alone; one saved without a usable pid
 * counts as not running. Only the envelope is needed, so this also ends rooms
 * whose state is unreadable or from a newer build.
 */
export async function endPausedRoom(store: RoomStateStore, saved: SavedRoomEnvelope, isAlive: (pid: number) => boolean = processAlive): Promise<boolean> {
  if (saved.pid !== undefined && isAlive(saved.pid)) return false;
  await store.delete(saved.workspace, saved.roomId);
  if (saved.transport.kind === "relay") {
    await new RelayTransport(saved.transport.url).endPausedRoom(saved.code, saved.transport.resumeToken).catch(() => undefined);
  }
  return true;
}

/** `multicode end`: end the room hosted from this checkout, whether it is running or paused. */
export async function endRoom(options: { session?: string }): Promise<void> {
  try {
    await HostControlClient.forSession(options.session).request({ type: "end" });
    console.log(out.success("Room ended"));
    return;
  } catch (error) {
    if (options.session) throw error;
  }
  const store = new RoomStateStore();
  const found = await loadAfterPausingHost(() => store.load(process.cwd()));
  if (found.status === "unreadable" && !found.envelope) {
    await store.delete(process.cwd(), found.roomId);
    console.log(out.success(`Deleted the unreadable paused room ${found.roomId} (${found.reason})`));
    return;
  }
  const envelope = envelopeOf(found);
  if (!envelope) { console.log(out.muted("No running or paused room for this checkout.")); return; }
  if (!await endPausedRoom(store, envelope)) throw new Error(`Room ${envelope.code} is still running (process ${String(envelope.pid)}), but did not answer. Stop it with Ctrl+C in its terminal.`);
  console.log(out.success(`Ended paused room ${envelope.code}`));
}

/**
 * Run a step that restores a paused room (rebuilding the room or its undo
 * history). If it throws, the saved state can never be carried on, and leaving
 * it would keep the room paused with every retry failing the same way, so the
 * room is ended and the failure reported.
 */
export async function restoringPausedRoom<T>(store: RoomStateStore, saved: SavedRoom | undefined, step: () => T | Promise<T>): Promise<T> {
  if (!saved) return step();
  try {
    return await step();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    emitSessionStatus({ kind: "resume-failed", reason: `the paused room could not be restored (${message})` });
    await endPausedRoom(store, saved).catch(() => false);
    throw new Error(`Could not restore paused room ${saved.code} (${message}), so it was ended. Run multicode host to start a new room.`);
  }
}

/** `multicode reviewer-invite`: print the running room's reviewer invite, or replace it with `--new`. */
export async function reviewerInvite(options: { session?: string; new?: boolean }): Promise<void> {
  const result = await HostControlClient.forSession(options.session).request({ type: "reviewer-invite", rotate: Boolean(options.new) });
  if (options.new) console.log(out.warning("Replaced the reviewer invite. People who joined with the old one are no longer reviewers."));
  console.log(`${out.label("Reviewer invite")} ${out.muted("(can approve commands and undo turns; share it only with people you trust)")}`);
  console.log(`  ${out.command(result.command)}`);
}

/**
 * Host a shared room. The room (who may do what, the queue, approvals) runs
 * here; participants reach it through the relay, or directly with `--local`.
 * Either way they talk to this process over an end-to-end encrypted session.
 *
 * Ctrl+C ends the room. SIGTERM and SIGHUP pause it instead: its state is
 * saved, the relay keeps it open for its away window, and `multicode host
 * --resume` in the same checkout carries it on with the same invite,
 * conversation, roles, and queue.
 */
export async function hostRoom(requested: HostRoomOptions): Promise<void> {
  if (requested.local && requested.relay) throw new Error("Use either --local or --relay, not both");
  // Bad mode flags fail before a paused room is looked at; the check runs again once a resumed room's agent is known.
  if (requested.agent) resolveAgentMode({ ...requested, agent: requested.agent });
  ignoreBrokenPipes();
  const store = new RoomStateStore();
  await store.prune().catch(() => undefined);
  const wantsResume = Boolean(requested.resume || requested.resumeClaude);
  const loaded = await loadAfterPausingHost(() => store.load(process.cwd()));
  let saved = loaded.status === "ok" ? loaded.room : undefined;
  let notResumed: string | undefined = wantsResume && !saved ? "there is no paused room for this checkout" : undefined;
  if (loaded.status === "ok") for (const warning of loaded.warnings) console.error(err.warning(`Paused room ${loaded.room.code}: ${warning}.`));
  if (loaded.status === "newer") {
    if (wantsResume || requested.resumeRoomOnly) {
      // Never replace or delete it: the newer build that saved it can still carry it on.
      const reason = newerRoomReason(loaded);
      emitSessionStatus({ kind: "resume-failed", reason });
      if (requested.resumeRoomOnly) { console.error(err.warning(`Not resuming a room: ${reason}.`)); return; }
      throw new Error(`Could not resume the room: ${reason}.`);
    }
    notResumed = "a new room was asked for";
    const ended = await endPausedRoom(store, loaded.envelope);
    if (ended && !uiEventsEnabled()) console.error(err.warning(`Ended paused room ${loaded.envelope.code}: ${notResumed}.`));
  } else if (loaded.status === "unreadable") {
    notResumed = `the paused room's saved state is unreadable (${loaded.reason})`;
    if (loaded.envelope) {
      const ended = await endPausedRoom(store, loaded.envelope);
      if (ended && !uiEventsEnabled()) console.error(err.warning(`Ended paused room ${loaded.envelope.code}: ${notResumed}.`));
    } else {
      await store.delete(process.cwd(), loaded.roomId).catch(() => undefined);
      if (!uiEventsEnabled()) console.error(err.warning(`Deleted the paused room ${loaded.roomId}: ${notResumed}.`));
    }
  }
  if (saved) {
    const conflict = wantsResume ? resumeConflict(saved, requested) : "a new room was asked for";
    if (conflict) {
      notResumed = conflict;
      const ended = await endPausedRoom(store, saved);
      if (ended && !uiEventsEnabled()) console.error(err.warning(`Ended paused room ${saved.code}: ${conflict}.`));
      saved = undefined;
    }
  }
  if (!saved && requested.resumeRoomOnly) {
    emitSessionStatus({ kind: "resume-failed", reason: notResumed ?? "there is no paused room for this checkout" });
    console.error(err.warning(`Not resuming a room: ${notResumed ?? "there is no paused room for this checkout"}.`));
    return;
  }

  const provider = agentProvider(requested.agent ?? saved?.agent.provider ?? "codex");
  resolveAgentMode({ ...requested, agent: provider });
  const reportAgentVersion = startAgentVersionWarning(provider, requested.agentExecutable);
  const claudeAuth = await preflightAgentAuthentication(provider, requested.agentExecutable, requested.claudeAuth);
  const resumeAgent = saved?.agent;
  const resumeMode = resumeAgent && !requested.agentMode && !requested.claudeMode ? resumableAgentMode(provider, resumeAgent) : undefined;
  const options: HostRoomOptions & { agent: string } = {
    ...requested,
    agent: provider,
    ...(claudeAuth ? { claudeAuth } : {}),
    ...(resumeAgent?.threadId ? { resumeSessionId: resumeAgent.threadId } : {}),
    ...(resumeAgent?.model && !requested.model ? { model: resumeAgent.model } : {}),
    ...(resumeAgent?.effort && !requested.effort ? { effort: resumeAgent.effort } : {}),
    ...(resumeMode ? { agentMode: resumeMode } : {}),
  };
  if (saved) {
    // The queue was saved with the room; an initial prompt would run again on every restart.
    delete options.prompt;
    if (!uiEventsEnabled()) console.log(out.success(`${out.label("Resuming room")} ${out.value(saved.code)}`));
  } else {
    let prepared: Awaited<ReturnType<typeof prepareRoom>>;
    try {
      prepared = await prepareRoom(false, options.includeSensitive);
    } catch (error) {
      if (notResumed && wantsResume) throw new Error(`Could not resume the room (${notResumed}), and could not start a new one: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
    if (!prepared.workspacePath || !prepared.baseCommit) return;
    if (wantsResume && notResumed && !uiEventsEnabled()) console.error(err.info("◆", `Starting a new room: ${notResumed}.`));
  }

  const local = saved ? saved.transport.kind === "local" : Boolean(options.local);
  const relayUrl = saved?.transport.kind === "relay" ? saved.transport.url : options.relay ?? defaultRelayUrl;
  // Content is end-to-end encrypted regardless; TLS still keeps the room code and traffic off the network.
  if (!local) remoteUrl(relayUrl, "");
  const relay = local ? undefined : new RelayTransport(relayUrl, (message) => console.error(err.warning(message)));
  /** The relay credential a paused room was saved with; the transport only holds it once `reopen` succeeds. */
  const savedResumeToken = saved?.transport.kind === "relay" ? saved.transport.resumeToken : "";
  const code = saved ? saved.code : relay ? (await relay.open()).code : localInviteCode();
  const direct = relay ? undefined : new DirectTransport(canonicalRoomCode(code) as string);
  const transport = relay ?? (direct as DirectTransport);
  const roomId = code.replace("-", "");

  let hosted: DirectHostedWorkspace | undefined;
  let gitSafety: HostGitSafety | undefined;
  let shutdownTask: Promise<void> | undefined;
  let input: Interface | undefined;
  let cleanupSignals: () => void = () => undefined;
  let release: (pausing: boolean) => Promise<void> = async () => undefined;
  let saveNow: () => Promise<void> = async () => undefined;
  /** True once the room is fully up. */
  let resumableReached = false;
  /**
   * Whether stopping should keep the room for a restart. A new room becomes
   * resumable once it is fully up; a resumed room already is (its state is
   * on disk), so a failure while it is coming back leaves it paused, not lost.
   */
  let resumable = Boolean(saved);
  const forget = async () => { await store.delete(hosted?.workspacePath ?? process.cwd(), roomId).catch(() => undefined); };
  const shutdown = (pausing = false): Promise<void> => {
    shutdownTask ??= (async () => {
      input?.close();
      if (pausing && resumable) await saveNow().catch((error: unknown) => console.error(err.warning(`Could not save the room: ${error instanceof Error ? error.message : String(error)}`)));
      // Forget the room before anything slow, so a stop that is cut short never comes back as a paused room.
      // (A resumed room that failed before reaching the relay is left paused, to try again.)
      else if (!saved || resumableReached || relay?.connected) await forget();
      await release(pausing && resumable);
      if (pausing && resumable) await (relay ?? direct)?.pause();
      else await (relay ?? direct)?.close();
      // Releasing the checkout must not be blocked by the git config tripwire.
      gitSafety?.close();
      if (hosted) await closeDirectHostedWorkspace(hosted);
    })();
    return shutdownTask;
  };

  try {
    const hostedWorkspace = saved
      ? await resumeDirectHostedWorkspace({ cwd: process.cwd(), roomId, baseCommit: saved.baseCommit })
      : await prepareHostedWorkspace(roomId);
    hosted = hostedWorkspace;
    if (saved) emitSessionStatus({ kind: "workspace", path: hostedWorkspace.workspacePath, sessionId: hostedWorkspace.roomId });
    const workspacePath = hostedWorkspace.workspacePath;
    const baseCommit = hostedWorkspace.baseCommit;
    const safety = gitSafety = await HostGitSafety.start(workspacePath, baseCommit);
    // Mentions and file actions follow the agents' file policy, so a symlink cannot reach outside the workspace.
    const filePolicy = agentPolicyOptions(workspacePath).then((policy) => AgentPolicy.create({ workspace: workspacePath, ...policy }));
    filePolicy.catch(() => undefined);
    const secret = saved?.secret ?? roomSecret();
    let reviewerSecret = saved?.reviewerSecret ?? newReviewerSecret();
    const checkpointKey = roomContentKeys(secret, code).checkpoint;
    const authority = await RoomAuthority.create({ roomId, code, secret, workspacePath, sessionDirectory: hostedWorkspace.sessionDirectory });
    const adapter = await adapterFor(options, { roomId });
    // One persistent private index (a disposable cache, removed with the session) for checkpoints and undo snapshots alike.
    const snapshotter = await WorkspaceSnapshotter.open({ root: workspacePath, indexPath: path.join(hostedWorkspace.sessionDirectory, "snapshot.index") });
    const turns = new TurnHistory(workspacePath, (operation) => authority.withWorkspaceLock(operation), filePolicy, async () => (await snapshotter.capture()).tree);
    if (saved) await restoringPausedRoom(store, saved, () => turns.restore(saved.turns));
    // A restarted host skips ahead, so a checkpoint published after the last save never shares a number with a new one.
    let checkpointSequence = saved ? saved.checkpoint.sequence + 1_000 : 0;
    let checkpointParent = saved?.checkpoint.parent ?? baseCommit;
    let latestSharedCheckpoint: WorkspaceCheckpoint | undefined;
    let publishCheckpoint: (force?: boolean, targetParticipantId?: string) => Promise<void> = async () => { throw new Error("Workspace checkpoints are not ready yet"); };
    /** Publish, except while the git config tripwire pauses sharing (the host is told once). */
    const publishUnlessPaused = (force = false) => publishCheckpoint(force).catch((error: unknown) => { if (!safety.pausedBy(error)) throw error; });
    let threadId = resumeAgent?.threadId;
    let boundPort = saved?.transport.kind === "local" ? saved.transport.port : parsePort(options.port);
    const listenHost = saved?.transport.kind === "local" ? saved.transport.listen : options.listen;
    const publicUrl = saved?.transport.kind === "local" ? saved.transport.publicUrl : options.publicUrl;
    const canonicalCode = canonicalRoomCode(code) ?? code;
    const token = `${code}.${secret}`;
    const reviewerToken = () => `${token}.${reviewerSecret}`;
    const joinCommand = (invite: string) => {
      if (!relay) return `multicode join '${inviteUrl({ ...(publicUrl ? { publicUrl } : {}), listenHost, port: boundPort, code, token: invite })}'`;
      return `multicode join ${invite}${relayUrl === defaultRelayUrl ? "" : ` --relay '${relayUrl}'`}`;
    };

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

    // Saving: soon after anything changes, at once when a decision or turn boundary is broadcast.
    let saveTimer: ReturnType<typeof setTimeout> | undefined;
    let saveTail: Promise<void> = Promise.resolve();
    const snapshot = (): SavedRoom => ({
      version: 1,
      roomId,
      code: canonicalCode,
      secret,
      reviewerSecret,
      // Until the relay takes the room back, keep the saved token, so a failed reopen leaves the room resumable.
      transport: relay ? { kind: "relay", url: relayUrl, resumeToken: relay.credentials.resumeToken || savedResumeToken } : { kind: "local", listen: listenHost, port: boundPort, ...(publicUrl ? { publicUrl } : {}) },
      workspace: workspacePath,
      baseCommit,
      agent: {
        provider,
        ...(threadId ? { threadId } : {}),
        ...room.agentSettings(),
        ...savedAgentModeFields(provider, adapter.configuration().permissionMode),
      },
      hostName: options.name,
      pid: process.pid,
      checkpoint: { sequence: checkpointSequence, parent: checkpointParent },
      room: room.snapshot(),
      turns: turns.snapshot(),
    });
    saveNow = () => {
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = undefined; }
      const room = snapshot();
      saveTail = saveTail.then(() => store.save(room)).catch((error: unknown) => console.error(err.warning(`Could not save the room for a restart: ${error instanceof Error ? error.message : String(error)}`)));
      return saveTail;
    };
    const urgent = (message?: RoomServerMessage) => message?.type === "prompt.started" || message?.type === "workspace.checkpoint.available" || message?.type === "participant.capabilities"
      || (message?.type === "agent.event" && ["turn.started", "turn.completed", "approval.requested", "input.requested", "agent.exited"].includes(message.event.type));
    let roomReady = false;
    const saveSoon = (message?: RoomServerMessage) => {
      if (!roomReady || !resumable || shutdownTask) return;
      if (urgent(message)) { void saveNow(); return; }
      saveTimer ??= setTimeout(() => { saveTimer = undefined; void saveNow(); }, 5_000);
      saveTimer.unref();
    };

    const room = await restoringPausedRoom(store, saved, () => new RoomHost({
      roomId,
      hostName: options.name,
      key: sessionKey(secret, code),
      transport,
      promptLimit: parsePromptLimit(options.promptLimit),
      reviewer: { secret: reviewerSecret, code },
      hostVersion: productVersion,
      ...(saved ? { restore: saved.room } : {}),
      onChange: saveSoon,
      onPrompt: async (prompt) => {
        await publishUnlessPaused();
        const text = await expandFileMentions(workspacePath, prompt.text, await filePolicy.catch(() => undefined));
        await turns.beforePrompt(prompt.participantName);
        await adapter.sendPrompt({ promptId: prompt.promptId, text, ...(prompt.model ? { model: prompt.model } : {}), ...(prompt.effort ? { effort: prompt.effort } : {}) });
      },
      onSteer: async (prompt) => { await adapter.steer({ promptId: prompt.promptId, text: await expandFileMentions(workspacePath, prompt.text, await filePolicy.catch(() => undefined)) }); },
      onInterrupt: async () => adapter.interrupt(),
      onWorkspaceAction: async (participant, action) => {
        try { await applyWorkspaceAction(action, participant.name); } catch (error) {
          console.error(err.error(`Workspace action from ${participant.name} failed: ${error instanceof Error ? error.message : String(error)}`));
          throw error;
        }
      },
      // The adapter stamps the name only if this call is the one that settles the request.
      onApproval: async (participant, requestId, decision) => adapter.resolveApproval(requestId, decision, { actorName: participant.name }),
      onInput: async (participant, requestId, answers) => adapter.resolveInput(requestId, answers, { actorName: participant.name }),
      onCheckpointRequest: (participantId) => publishCheckpoint(false, participantId),
      onRoomEvent: (message) => printRoomMessage(message, false),
      onWarning: (message) => console.error(err.warning(message)),
    }));
    roomReady = true;
    const participants = () => new Map<string, RoomParticipant>(room.participants().map((participant) => [participant.id, participant]));
    const publishConfig = () => room.publishAgentConfig(adapter.configuration());
    const setCapability = (participant: RoomParticipant, capability: Capability, granted: boolean) => {
      const capabilities = new Set(participant.capabilities);
      if (granted) capabilities.add(capability); else capabilities.delete(capability);
      room.setParticipantCapabilities(participant.id, [...capabilities]);
    };
    const rotateReviewerInvite = () => {
      reviewerSecret = newReviewerSecret();
      room.setReviewerInvite({ secret: reviewerSecret, code });
      void saveNow();
    };
    const endTheRoom = () => { setTimeout(() => void shutdown(false).then(() => process.exit(0)), 50).unref(); };

    // The host passes its upper-case room code: pipe names are case-insensitive, so clients' lower-case ids reach it.
    const control = endpointAt(roomId, hostedWorkspace.sessionDirectory);
    const ipcToken = await writeSessionToken(control.tokenPath);
    const ipc = new LocalIpcServer(ipcToken, async (payload) => {
      const request = payload as { type?: string; mode?: unknown; text?: string; model?: string; effort?: string; participantId?: string; capabilities?: Capability[]; requestId?: string | number; decision?: unknown; answers?: AgentInputAnswers | null; rotate?: boolean };
      if (request.type === "status") return { roomId, mode: relay ? "remote" : "local", workspacePath, participants: room.participants(), ...(relay ? { relayConnected: relay.connected } : {}) };
      if (request.type === "prompt" && request.text) {
        room.submitHostPrompt(request.text, { ...(typeof request.model === "string" ? { model: request.model } : {}), ...(typeof request.effort === "string" ? { effort: request.effort } : {}) });
        return { queued: true };
      }
      if (request.type === "interrupt") { await adapter.interrupt(); return { interrupted: true }; }
      if (request.type === "workspace.action") return applyWorkspaceAction(withLastTurn((payload as { action?: unknown }).action, turns.lastTurnId), options.name);
      if (request.type === "mode") return changeAgentMode(adapter, request.mode, publishConfig);
      if (request.type === "approval.resolve" && request.requestId !== undefined && isApprovalDecision(request.decision)) { await adapter.resolveApproval(request.requestId, request.decision, { actorName: options.name }); return { resolved: true }; }
      if (request.type === "input.resolve" && typeof request.requestId === "string") { await adapter.resolveInput(request.requestId, request.answers ?? null, { actorName: options.name }); return { resolved: true }; }
      if (request.type === "capabilities" && request.participantId && request.capabilities) { room.setParticipantCapabilities(request.participantId, request.capabilities); return { updated: true }; }
      if (request.type === "usage") return room.usageReport();
      if (request.type === "limit") { room.setPromptLimit(parsePromptLimit((payload as { limit?: string | number | null }).limit)); return room.usageReport(); }
      if (request.type === "reviewer-invite") {
        if (request.rotate) rotateReviewerInvite();
        return { token: reviewerToken(), command: joinCommand(reviewerToken()) };
      }
      if (request.type === "end") { endTheRoom(); return { ending: true }; }
      if (request.type === "pr") {
        const { title, draft } = payload as { title?: unknown; draft?: unknown };
        return openPullRequest({ cwd: workspacePath, prompts: room.promptHistory(), ...(typeof title === "string" ? { title } : {}), draft: draft !== false });
      }
      throw new Error("Unsupported session command");
    });
    await ipc.listen(control.socketPath);

    // One fs.watch of the workspace serves both the preview and the checkpoint watcher.
    const workspaceWatch = new WorkspaceWatch(workspacePath);
    const previewWatcher = new AgentPreviewWatcher(workspacePath, async (turnId, revision, diff) => {
      room.publishCollaborationEvent(authority.previewEvent(turnId, revision, diff));
    }, { consent: safety.consent, handled: (error) => safety.pausedBy(error), watch: workspaceWatch });
    publishCheckpoint = serializeWorkspaceCheckpointPublisher(async (force = false, targetParticipantId?: string): Promise<void> => {
      if (targetParticipantId) {
        if (!latestSharedCheckpoint) throw new Error("No workspace checkpoint is available yet");
        room.publishWorkspaceCheckpoint(latestSharedCheckpoint, targetParticipantId);
        return;
      }
      const published = await authority.withWorkspaceLock(async () => {
        const tree = await safety.checkpointFilter(snapshotter.root, (await snapshotter.capture()).tree);
        const checkpoint = await commitWorkspaceTree({ root: snapshotter.root, roomId, sequence: checkpointSequence + 1, baseCommit, tree, parent: checkpointParent, force });
        safety.resumed();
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
    const workspaceWatcher = new HostWorkspaceWatcher(workspacePath, () => publishUnlessPaused(), workspaceWatch);
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    release = async (pausing) => {
      if (heartbeat) clearInterval(heartbeat);
      if (saveTimer) clearTimeout(saveTimer);
      previewWatcher.close();
      workspaceWatcher.close();
      // Pausing leaves the room open on the relay; only ending tells everyone it is over.
      if (!pausing) room.close();
      await ipc.close();
      await adapter.stop();
      await authority.close();
      await saveTail;
    };

    const eventTask = (async () => {
      for await (const event of adapter.events()) {
        printAgentEvent(event);
        if (event.type === "input.requested") denyUnsupportedStructuredInput(event, participants(), (requestId, answers) => adapter.resolveInput(requestId, answers));
        if (event.type === "turn.started") { turns.turnStarted(event.turnId); previewWatcher.beginTurn(event.turnId); }
        // An approved plan can change the mode; a refusal fallback, the model.
        if ((event.type === "approval.resolved" || event.type === "agent.status") && agentConfigChanged(adapter)) publishConfig();
        if (event.type === "turn.completed") {
          previewWatcher.endTurn();
          // A checkpoint that can't be made (too large, say) must not end the room or swallow the turn's end.
          const warn = (error: unknown) => { if (!safety.pausedBy(error)) console.error(err.warning(`Could not record the finished turn: ${error instanceof Error ? error.message : String(error)}`)); };
          await turns.turnCompleted(event.turnId).then(() => publishCheckpoint()).catch(warn);
          await readWorkspaceDiff(workspacePath, event.turnId, safety.consent).then((diff) => room.publishWorkspaceDiff(diff)).catch(warn);
        } else if (event.type === "command.exited") { previewWatcher.reconcileNow(); workspaceWatcher.nudge(); }
        else if (event.type === "tool.completed") workspaceWatcher.nudge();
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

    let reconnecting = 0;
    if (saved && relay) {
      // Save the restored numbering before anyone sees it, so a second restart can't reuse it.
      await store.save(snapshot());
      try {
        reconnecting = (await relay.reopen(saved.code, savedResumeToken)).reconnecting;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (isRoomGoneClose(error instanceof RelayRefusal ? error.code : undefined, message)) {
          await forget();
          emitSessionStatus({ kind: "resume-failed", reason: "the room has closed" });
          throw new Error(`Room ${saved.code} has closed (the relay waits ${Math.round(resumableForMs / 60_000) - 1} minutes for its host). Its changes are still in your checkout; commit or stash them to start a new room.`);
        }
        throw error;
      }
    }

    const { threadId: startedThread } = await adapter.start({ cwd: workspacePath, ...(options.model ? { model: options.model } : {}), ...(options.effort ? { effort: options.effort } : {}) });
    threadId = startedThread;
    await rememberAgentSession(adapter, startedThread);
    markAgentConfigPublished(adapter);
    setActiveAgentDisplayName(adapter.configuration().displayName);
    publishConfig();
    if (saved) publishUndoTarget();
    if (!uiEventsEnabled()) console.log(out.success(`${out.label(`${activeAgentDisplayName} thread`)} ${out.muted(startedThread)}`));
    previewWatcher.start();
    await publishUnlessPaused(true);
    workspaceWatcher.start();

    if (direct) boundPort = (await direct.listen({ host: listenHost, port: boundPort })).port;
    resumable = true;
    resumableReached = true;
    await saveNow();
    heartbeat = setInterval(() => { void store.touch(workspacePath, roomId).catch(() => undefined); }, 60_000);
    heartbeat.unref();

    if (uiEventsEnabled()) {
      emitUiEvent({
        kind: "hosting",
        self: { id: "host", name: options.name, joinedAt: new Date().toISOString(), host: true, synced: true, capabilities: ["viewer", "prompter", "reviewer", "host"] },
        roomCode: canonicalCode,
        agentConfig: adapter.configuration(),
      });
    }
    const command = joinCommand(token);
    const localOnly = !relay && !publicUrl && listenHost === "127.0.0.1";
    if (relay) emitSessionStatus({ kind: "invite", token, relayUrl, reviewerToken: reviewerToken(), ...(saved ? { resumed: true } : {}) });
    if (uiEventsEnabled()) emitUiEvent({ kind: "invite", token, command, ...(relay ? { relayUrl } : { localOnly }) });
    else {
      if (saved) console.log(`\n${out.success(`${out.label("Resumed room")} ${out.value(canonicalCode)}`)} ${out.muted(reconnecting ? `${reconnecting} ${reconnecting === 1 ? "person is" : "people are"} reconnecting` : "Invites still work.")}`);
      console.log(`\n${out.label("Invite someone with")}`);
      if (relay) {
        console.log(out.success(`${out.label("Relay")} ${out.value(relayUrl)}`));
        console.log(`\n${out.label("Room token")} ${chalk.bold.cyan(token)}`);
      } else console.log(out.success(`${out.label("Room")} ${out.value(code)} ${out.muted("listening on")} ${out.value(`${listenHost}:${boundPort}`)}`));
      console.log(`  ${out.command(`${command} --name 'Their name'`)}`);
      // On a terminal only: a host run by systemd would otherwise write the reviewer invite into its logs.
      if (process.stdout.isTTY) {
        console.log(`\n${out.label("Reviewer invite")} ${out.muted("can also approve commands and undo turns; share it only with people you trust")}`);
        console.log(`  ${out.command(`${joinCommand(reviewerToken())} --name 'Their name'`)}`);
      } else console.log(`\n${out.muted("For a reviewer invite (can approve commands), run")} ${out.command("multicode reviewer-invite")} ${out.muted("on this machine.")}`);
      if (localOnly) {
        console.log(`\n${out.warning("Local-only listener.")} ${out.muted("Use")} ${out.command("--listen 0.0.0.0")} ${out.muted("for your local network or")} ${out.command("--public-url")} ${out.muted("with a tunnel.")}`);
      }
      console.log(`  ${out.muted("VS Code:")} ${out.value(marketplaceExtensionUrl)}`);
      // The terminal UI shows the same statement from the hosting event's config.
      printPolicyStatement(adapter.configuration());
      console.log(`\n${chalk.green("●")} ${out.label("Ready for prompts")} ${out.muted("Type a prompt and press Enter. Shared prompts run in queue order.")}`);
    }
    // The room is up: warn about an outdated agent CLI without holding up prompts.
    void reportAgentVersion().catch(() => undefined);
    if (saved) room.resumeQueue();

    input = promptInput((text) => {
      if (text === "/interrupt" || text === "/stop") { void adapter.interrupt().catch(reportError); return; }
      if (text === "/undo") { void Promise.resolve().then(() => applyWorkspaceAction(withLastTurn({ action: "undo-turn" }, turns.lastTurnId), options.name)).catch(reportError); return; }
      if (text === "/end") { endTheRoom(); return; }
      const reviewerCommand = /^\/reviewer-invite(?:\s+(new))?$/.exec(text);
      if (reviewerCommand) {
        if (reviewerCommand[1]) { rotateReviewerInvite(); console.error(err.warning("Replaced the reviewer invite. People who joined with the old one are no longer reviewers.")); }
        console.error(`${out.label("Reviewer invite")} ${out.command(joinCommand(reviewerToken()))}`);
        return;
      }
      const modeCommand = /^\/mode\s+(\S+)$/.exec(text);
      if (modeCommand) { void changeAgentMode(adapter, modeCommand[1], publishConfig).catch(reportError); return; }
      const approvalCommand = /^\/approve\s+(\S+)\s+(accept|decline|cancel)$/.exec(text);
      if (approvalCommand) { void adapter.resolveApproval(parseApprovalRequestId(approvalCommand[1] as string), approvalCommand[2] as ApprovalDecision, { actorName: options.name }).catch(reportError); return; }
      if (text.startsWith("/answer ")) {
        try { const answer = structuredAnswerCommand(text); if (answer) void adapter.resolveInput(answer.requestId, answer.answers, { actorName: options.name }).catch(reportError); } catch (error) { reportError(error); }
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
      await shutdown(false);
    }, async () => {
      console.error(`\n${err.info("■", `Pausing room; run ${relay ? "multicode host --resume" : "multicode host --resume --local"} here within 10 minutes to carry it on.`)}`);
      await shutdown(true);
      process.exit(0);
    });
    if (options.prompt) room.submitHostPrompt(options.prompt);
    await Promise.race([eventTask, roomLost]);
  } finally {
    cleanupSignals();
    await shutdown(false);
  }
}
