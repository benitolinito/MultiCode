import type { CodexProcess, CodexSpawn, JsonRpcMessage } from "../codex.js";
import { scriptedCodex } from "./fake-codex.js";
import {
  assertPlayed,
  brief,
  type CodexEntry,
  type CodexTimeline,
  describeEntry,
  expandPlaceholders,
  nextTurn,
  placeholderValues,
  PlayerFailure,
  type PlayerOptions,
  type ReplayPlayer,
  sameJson,
  timelineMismatch,
} from "./timeline.js";

export interface CodexPlayer extends ReplayPlayer {
  /** Give this to the adapter as spawnProcess; playback starts when it is called. */
  readonly spawn: CodexSpawn;
}

function describeMessage(message: JsonRpcMessage): string {
  if (message.method) return `${message.method} ${message.id !== undefined ? `request ${message.id}` : "notification"}`;
  return `response to ${String(message.id)}: ${brief(message.error ? { error: message.error } : message.result)}`;
}

/**
 * Plays a recorded Codex app-server to the adapter, on fake-codex.ts.
 *
 * - 'out' entries are written to Codex's stdout in order, each on its own setImmediate turn.
 * - An 'in' entry waits for the adapter's next write. A request or notification must have the
 *   recorded method; a reply to a server request must carry the recorded id and deep-equal the
 *   recorded result (or error). Recorded ids of the adapter's own requests are mapped to the live
 *   ones, so recorded responses reach the live request.
 * - An 'exit' entry with a signal is the adapter's kill(): playback waits for it, and kill() makes
 *   the process exit. Without a signal, Codex exits by itself with the recorded code.
 *
 * The first mismatch stops playback and is reported by failure(), whenFailed() and assertConsumed().
 */
export function playCodex(timeline: CodexTimeline, options: PlayerOptions): CodexPlayer {
  const values = placeholderValues(options);
  const entries: CodexEntry[] = timeline.entries.map((entry) => expandPlaceholders(entry, values));
  const fake = scriptedCodex();
  const failure = new PlayerFailure();
  const liveIds = new Map<string | number, string | number>();
  const killWaiters: Array<(signal: NodeJS.Signals) => void> = [];
  let killedWith: NodeJS.Signals | undefined;
  let exited = false;
  let cursor = 0;
  let spawned = false;

  const killed = (): Promise<NodeJS.Signals> => killedWith ? Promise.resolve(killedWith) : new Promise((resolve) => killWaiters.push(resolve));
  const mismatch = (sent: string, expected: string) => { failure.fail(timelineMismatch(entries, cursor, sent, expected)); };

  /** Codex is gone, so nothing more can be played. Only an exit entry still matches. */
  const goneInstead = (entry: CodexEntry): boolean => {
    if (!exited && !killedWith) return false;
    mismatch(killedWith ? `kill(${killedWith})` : "nothing more (Codex has exited)", describeEntry(entry));
    return true;
  };

  const play = async (): Promise<void> => {
    for (; cursor < entries.length; cursor += 1) {
      if (failure.current()) return;
      const entry = entries[cursor];
      if (!entry) return;
      if (entry.k === "out") {
        await nextTurn();
        if (goneInstead(entry)) return;
        const message = entry.msg;
        const live = message.method === undefined && message.id !== undefined ? liveIds.get(message.id) : undefined;
        fake.send(live === undefined ? message : { ...message, id: live });
      } else if (entry.k === "stderr") {
        await nextTurn();
        if (goneInstead(entry)) return;
        fake.stderr(entry.text);
      } else if (entry.k === "exit") {
        if (entry.signal !== null) {
          const signal = await killed();
          if (signal !== entry.signal) return mismatch(`kill(${signal})`, describeEntry(entry));
        } else {
          await nextTurn();
          if (goneInstead(entry)) return;
          fake.exit(entry.code, null);
        }
      } else {
        const expected = entry.msg;
        const sent = await Promise.race([fake.nextWrite(), killed().then(() => undefined)]);
        if (!sent) return mismatch(`kill(${killedWith ?? "?"})`, describeEntry(entry));
        if (expected.method !== undefined) {
          const sameKind = (expected.id === undefined) === (sent.id === undefined);
          if (sent.method !== expected.method || !sameKind) return mismatch(describeMessage(sent), describeMessage(expected));
          if (expected.id !== undefined && sent.id !== undefined) liveIds.set(expected.id, sent.id);
        } else {
          if (sent.method !== undefined || sent.id !== expected.id) return mismatch(describeMessage(sent), describeMessage(expected));
          if (!sameJson(sent.result, expected.result) || !sameJson(sent.error, expected.error)) return mismatch(describeMessage(sent), describeMessage(expected));
        }
      }
    }
    // Everything after the timeline is unexpected.
    const extra = await Promise.race([fake.nextWrite(), failure.when().then(() => undefined)]);
    if (extra) mismatch(describeMessage(extra), "the end of the timeline");
  };

  const spawn: CodexSpawn = (command, args, spawnOptions) => {
    const first = !spawned;
    if (!first) failure.fail(new Error("Timeline mismatch: the adapter spawned Codex twice; a timeline records one process"));
    spawned = true;
    const child = fake.spawn(command, args, spawnOptions);
    child.onExit(() => { exited = true; });
    const process: CodexProcess = {
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      onExit: (listener) => { child.onExit(listener); },
      onError: (listener) => { child.onError(listener); },
      kill: (signal = "SIGTERM") => {
        if (killedWith) return;
        killedWith = signal;
        for (const waiter of killWaiters.splice(0)) waiter(signal);
        child.kill(signal);
      },
    };
    if (first) void play().catch((error: unknown) => { failure.fail(error instanceof Error ? error : new Error(String(error))); });
    return process;
  };

  return {
    spawn,
    entryCount: entries.length,
    cursor: () => cursor,
    failure: () => failure.current(),
    whenFailed: () => failure.when(),
    assertConsumed: () => {
      if (!spawned && !failure.current()) throw new Error("Timeline not consumed: the adapter never spawned Codex");
      assertPlayed(entries, cursor, failure.current());
    },
    stderrTexts: () => entries.flatMap((entry) => entry.k === "stderr" ? [entry.text] : []),
  };
}
