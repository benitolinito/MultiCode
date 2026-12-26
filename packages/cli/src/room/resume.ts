import type { AgentPermissionMode, AgentProvider } from "@multicode/protocol";
import { agentProvider, keptClaudeSandbox, type LaunchNotices, resolveAgentMode, terminalNotices } from "../agent.js";
import { err } from "../output.js";
import type { HostRoomOptions } from "../room-common.js";
import type { HostedRoomOptions } from "./hosted-room.js";
import { emitSessionStatus, uiEventsEnabled } from "../ui-events.js";
import { savedAgentMode, type LoadedRoom, type RoomStateStore, type SavedRoom } from "./room-state.js";
import type { SavedRoomEnvelope } from "./room-state-schema.js";
import { RelayTransport } from "./transports.js";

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
  const { isAlive = processAlive, sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)), now = Date.now, intervalMs = 250 } = options;
  const deadline = now() + options.timeoutMs;
  while (isAlive(pid)) { if (now() >= deadline) return false; await sleep(intervalMs); }
  return true;
}

/** The frozen part of whatever was found, which is enough to end its room: every result but none and expired has one. */
export function envelopeOf(loaded: LoadedRoom): SavedRoomEnvelope | undefined {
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
export function resumeConflict(saved: SavedRoom, requested: HostRoomOptions): string | undefined {
  if (requested.agent && agentProvider(requested.agent) !== saved.agent.provider) return `the paused room runs ${saved.agent.provider === "claude" ? "Claude" : "Codex"}, not ${requested.agent}`;
  if (requested.resumeConversation && requested.resumeConversation !== saved.agent.threadId) return "the paused room runs a different conversation";
  if (requested.local && saved.transport.kind !== "local") return "the paused room uses the relay, not --local";
  if (!requested.local && requested.relay && (saved.transport.kind !== "relay" || saved.transport.url !== requested.relay)) return "the paused room uses a different relay";
  return undefined;
}

/**
 * End a room an earlier host left paused, so its participants hear at once that
 * it is over instead of waiting out the relay's window, and forget it. `gone`:
 * the relay had no such room for its token anymore, because it had closed or
 * another host holds it now, so only the saved state here was deleted. A room
 * whose host is still running is left alone; one saved without a usable pid
 * counts as not running. Only the envelope is needed, so this also ends rooms
 * whose state is unreadable or from a newer build. If the relay can't end it
 * (it can't be reached, say), this throws and keeps the saved state, so ending
 * can be tried again.
 */
export async function endPausedRoom(store: RoomStateStore, saved: SavedRoomEnvelope, isAlive: (pid: number) => boolean = processAlive): Promise<"ended" | "gone" | "running"> {
  if (saved.pid !== undefined && isAlive(saved.pid)) return "running";
  let ended = true;
  if (saved.transport.kind === "relay") {
    try {
      ended = await new RelayTransport(saved.transport.url).endPausedRoom(saved.code, saved.transport.resumeToken);
    } catch (error) {
      throw new Error(`Could not end paused room ${saved.code} on the relay (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  await store.delete(saved.workspace, saved.roomId);
  return ended ? "ended" : "gone";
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
    const notEnded = await endPausedRoom(store, saved).then(() => undefined, (endError: unknown) => endError instanceof Error ? endError.message : String(endError));
    if (notEnded) throw new Error(`Could not restore paused room ${saved.code} (${message}). ${notEnded}; run multicode end to try again.`);
    throw new Error(`Could not restore paused room ${saved.code} (${message}), so it was ended. Run multicode host to start a new room.`);
  }
}

/** What `multicode host` does with this checkout's paused room. `notResumed` says why a resume that was asked for will not happen. */
type ResumePlan = { kind: "resume"; saved: SavedRoom } | { kind: "new"; notResumed?: string } | { kind: "refuse"; reason: string };

/**
 * Carry on the paused room, or start a new one, ending a paused room that will
 * not be carried on and saying why. Refuses when a newer build's room is asked
 * for (never deleting it: that build can still carry it on), and when only a
 * paused room may be resumed (`resumeRoomOnly`) and there is none these flags
 * carry on. One they don't match is kept then: VS Code asks this way by itself
 * after a reload, and a setting changed meanwhile must not end the room.
 */
export async function planResume(store: RoomStateStore, requested: HostRoomOptions, warn = (line: string) => console.error(err.warning(line)), cwd = process.cwd()): Promise<ResumePlan> {
  const wantsResume = Boolean(requested.resume || requested.resumeClaude);
  const endUnresumed = async (envelope: SavedRoomEnvelope, reason: string) => {
    try {
      const ended = await endPausedRoom(store, envelope);
      if (ended !== "running" && !uiEventsEnabled()) warn(ended === "ended" ? `Ended paused room ${envelope.code}: ${reason}.` : `Forgot paused room ${envelope.code}, which had closed or has another host now: ${reason}.`);
    } catch (error) {
      warn(`${error instanceof Error ? error.message : String(error)}; the relay closes it when its resume window ends.`);
    }
    return reason;
  };
  const loaded = await loadAfterPausingHost(() => store.load(cwd));
  let notResumed: string | undefined;
  if (loaded.status === "ok") {
    for (const warning of loaded.warnings) warn(`Paused room ${loaded.room.code}: ${warning}.`);
    const conflict = wantsResume ? resumeConflict(loaded.room, requested) : "a new room was asked for";
    if (!conflict) return { kind: "resume", saved: loaded.room };
    if (requested.resumeRoomOnly) return { kind: "refuse", reason: `${conflict}; it is still paused, so run \`multicode host --resume\` to carry it on or \`multicode end\` to end it` };
    notResumed = await endUnresumed(loaded.room, conflict);
  } else if (loaded.status === "newer") {
    const writer = loaded.envelope.writer?.version ? `version ${loaded.envelope.writer.version}` : `format v${loaded.version}`;
    if (wantsResume || requested.resumeRoomOnly) return { kind: "refuse", reason: `the paused room was saved by a newer MultiCode (${writer}); update MultiCode or run \`multicode end\`` };
    notResumed = await endUnresumed(loaded.envelope, "a new room was asked for");
  } else if (loaded.status === "unreadable") {
    notResumed = `the paused room's saved state is unreadable (${loaded.reason})`;
    if (loaded.envelope) await endUnresumed(loaded.envelope, notResumed);
    else {
      await store.delete(cwd, loaded.roomId).catch(() => undefined);
      if (!uiEventsEnabled()) warn(`Deleted the paused room ${loaded.roomId}: ${notResumed}.`);
    }
  } else if (wantsResume) notResumed = "there is no paused room for this checkout";
  if (requested.resumeRoomOnly) return { kind: "refuse", reason: notResumed ?? "there is no paused room for this checkout" };
  return { kind: "new", ...(wantsResume && notResumed ? { notResumed } : {}) };
}

/**
 * The agent launch options for a room: a resumed room's agent carries on its
 * thread, model, effort, approval mode and Claude sandbox unless the flags
 * choose otherwise, and drops the initial prompt (the queue was saved with
 * the room; it would run again on every restart). A room saved without a
 * thread (one handed over with a summary) starts a new conversation: the
 * checkout's last one is the host's own, not the room's. A Codex room saved
 * before Codex had modes starts in Codex's default, and the room is told so
 * once (`announceMode`): its next save records the mode.
 */
export function launchOptions(requested: HostRoomOptions & Pick<HostedRoomOptions, "legacyReviewerInvite">, provider: AgentProvider, saved?: SavedRoom, notices: LaunchNotices = terminalNotices): HostedRoomOptions {
  const agent = saved?.agent;
  const flagged = Boolean(requested.agentMode || requested.claudeMode);
  const mode = agent && !flagged ? resumableAgentMode(provider, agent) : undefined;
  const legacy = provider === "codex" && agent !== undefined && !flagged && agent.permissionMode === undefined && agent.mode === undefined;
  const options: HostedRoomOptions = {
    ...requested,
    agent: provider,
    ...(agent?.threadId ? { resumeSessionId: agent.threadId } : {}),
    ...(agent?.threadId && agent.conversation?.length ? { conversationTurns: agent.conversation } : {}),
    ...(agent?.model && !requested.model ? { model: agent.model } : {}),
    ...(agent?.effort && !requested.effort ? { effort: agent.effort } : {}),
    ...(mode ? { agentMode: mode } : {}),
    ...(legacy ? { announceMode: true } : {}),
    // A Codex room never has one. The sandbox recorded with the conversation is adapterFor's, for --resume in a new room.
    ...keptClaudeSandbox(requested, provider === "claude" && agent?.provider === "claude" ? agent.claudeSandbox : undefined, "room", notices),
  };
  if (saved) {
    delete options.prompt;
    // These look the conversation up in the checkout; a saved room's is `resumeSessionId` or none.
    delete options.resume;
    delete options.resumeClaude;
    delete options.resumeConversation;
  }
  return options;
}
