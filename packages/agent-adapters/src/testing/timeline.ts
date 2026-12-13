import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentEvent, AgentProvider } from "@multicode/protocol";
import type { JsonRpcMessage } from "../codex.js";

/**
 * Replay timelines: what passed between an adapter and its agent, one JSON
 * value per line. Codex is captured at the JSON-RPC stdio boundary and Claude
 * at the SDK boundary (frames, prompts, callbacks and control calls), never
 * the Claude Code wire, which carries account data.
 *
 * Any string may hold the placeholders `{{workspace}}`, `{{home}}` and
 * `{{tmp}}`. Players expand them to the replay's own directories, so a
 * recorded path inside the workspace is still inside it at replay and the
 * Claude workspace guard treats it the same way.
 */

export interface TimelineMeta<P extends AgentProvider = AgentProvider> {
  k: "meta";
  provider: P;
  agentVersion: string;
  sdkVersion?: string;
  scenario: string;
  recordedAt: string;
  model: string;
  scrubbed: boolean;
  scrubberVersion?: number;
  /** True for hand-built stand-in fixtures, which hold no real agent output. */
  synthetic?: boolean;
}

export type CodexEntry =
  /** Codex wrote this to stdout. */
  | { k: "out"; msg: JsonRpcMessage }
  /** The adapter wrote this to Codex's stdin. */
  | { k: "in"; msg: JsonRpcMessage }
  | { k: "stderr"; text: string }
  /** Codex exited. An exit with a signal is the adapter's kill(), and replay waits for it. */
  | { k: "exit"; code: number | null; signal: NodeJS.Signals | null };

/** Control calls whose order the player checks. */
export const orderedClaudeCalls = ["interrupt", "setModel", "applyFlagSettings", "setPermissionMode", "close"] as const;
/** Control calls answered from the next recorded result for the method, whenever they come. */
export const unorderedClaudeCalls = ["supportedModels", "getContextUsage", "initializationResult"] as const;
export type ClaudeCallMethod = typeof orderedClaudeCalls[number] | typeof unorderedClaudeCalls[number];

export type ClaudeEntry =
  /** An SDKMessage the query yielded. */
  | { k: "frame"; frame: unknown }
  /** A user message the adapter pushed, without its uuid and session_id. */
  | { k: "prompt"; message: Record<string, unknown> }
  /** The SDK called canUseTool. `options` is everything but the AbortSignal. */
  | { k: "permission"; id: string; toolName: string; input: Record<string, unknown>; options: Record<string, unknown> }
  | { k: "permission.result"; id: string; result: Record<string, unknown> | null }
  /** The SDK ran the hooks registered for `input.hook_event_name`. */
  | { k: "hook"; id: string; input: Record<string, unknown> }
  /** The hook output: one callback's, or an array when several matched. */
  | { k: "hook.result"; id: string; result: unknown }
  /** The SDK aborted the permission or hook `id`. */
  | { k: "abort"; id: string }
  /** The adapter called a query method. `error` makes the call reject with that message. */
  | { k: "call"; method: ClaudeCallMethod; args?: unknown[]; result?: unknown; error?: string }
  /** The query's stream ended (Claude Code exited), with an error when the SDK threw one. */
  | { k: "end"; error?: string };

export interface CodexTimeline { meta: TimelineMeta<"codex">; entries: CodexEntry[] }
export interface ClaudeTimeline { meta: TimelineMeta<"claude">; entries: ClaudeEntry[] }
export type Timeline = CodexTimeline | ClaudeTimeline;
export type TimelineEntry = CodexEntry | ClaudeEntry;

const entryKinds: Record<AgentProvider, ReadonlySet<string>> = {
  codex: new Set(["out", "in", "stderr", "exit"]),
  claude: new Set(["frame", "prompt", "permission", "permission.result", "hook", "hook.result", "abort", "call", "end"]),
};

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Parses JSONL text into a timeline, naming the line of anything malformed. */
export function parseTimeline(text: string): Timeline {
  const lines = text.split(/\r?\n/).map((line, index) => ({ line, number: index + 1 })).filter(({ line }) => line.trim());
  const values = lines.map(({ line, number }) => {
    try { return { value: JSON.parse(line) as unknown, number }; }
    catch (error) { throw new Error(`Timeline line ${number} is not JSON: ${error instanceof Error ? error.message : String(error)}`); }
  });
  const [first, ...rest] = values;
  const meta = first?.value;
  if (!isObject(meta) || meta.k !== "meta") throw new Error("Timeline line 1 must be the meta line ({\"k\":\"meta\",...})");
  const provider = meta.provider;
  if (provider !== "codex" && provider !== "claude") throw new Error(`Timeline meta has an unknown provider: ${String(provider)}`);
  for (const field of ["agentVersion", "scenario", "recordedAt", "model"]) {
    if (typeof meta[field] !== "string") throw new Error(`Timeline meta is missing ${field}`);
  }
  if (typeof meta.scrubbed !== "boolean") throw new Error("Timeline meta is missing scrubbed");
  const kinds = entryKinds[provider];
  const entries = rest.map(({ value, number }) => {
    if (!isObject(value) || typeof value.k !== "string") throw new Error(`Timeline line ${number} is not an entry`);
    if (!kinds.has(value.k)) throw new Error(`Timeline line ${number} has entry kind ${value.k}, which ${provider} timelines do not use`);
    return value;
  });
  return { meta, entries } as unknown as Timeline;
}

/** The JSONL text of a timeline, meta line first. */
export function serializeTimeline(timeline: Timeline): string {
  return [timeline.meta, ...timeline.entries].map((value) => JSON.stringify(value)).join("\n") + "\n";
}

export async function readTimeline(file: string): Promise<Timeline> {
  return parseTimeline(await readFile(file, "utf8"));
}

export async function writeTimeline(file: string, timeline: Timeline): Promise<void> {
  await writeFile(file, serializeTimeline(timeline), "utf8");
}

export interface PlaceholderValues {
  workspace: string;
  home: string;
  tmp: string;
}

/** A copy of `value` with every `{{workspace}}`, `{{home}}` and `{{tmp}}` replaced. */
export function expandPlaceholders<T>(value: T, values: PlaceholderValues): T {
  const expand = (current: unknown): unknown => {
    if (typeof current === "string") {
      return current.split("{{workspace}}").join(values.workspace).split("{{home}}").join(values.home).split("{{tmp}}").join(values.tmp);
    }
    if (Array.isArray(current)) return current.map(expand);
    if (isObject(current)) return Object.fromEntries(Object.entries(current).map(([key, inner]) => [key, expand(inner)]));
    return current;
  };
  return expand(value) as T;
}

/** What players need to know about the replay's directories. Only `workspace` is required. */
export interface PlayerOptions {
  /** The replay workspace, already passed through realpath (see replayDirectories). */
  workspace: string;
  /** Defaults to `home` beside the workspace. */
  home?: string;
  /** Defaults to the workspace's parent. */
  tmp?: string;
}

export function placeholderValues(options: PlayerOptions): PlaceholderValues {
  const root = path.dirname(options.workspace);
  return { workspace: options.workspace, home: options.home ?? path.join(root, "home"), tmp: options.tmp ?? root };
}

export interface ReplayDirectories extends PlaceholderValues {
  /** The mkdtemp'd root; workspace and home live inside it. */
  root: string;
  cleanup(): Promise<void>;
}

/**
 * A fresh `<root>/workspace` and `<root>/home` under a realpath'd temp root,
 * so an escalation target such as `../multicode-fixture-outside` stays inside
 * the root and the Claude workspace guard compares real paths.
 */
export async function replayDirectories(): Promise<ReplayDirectories> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-replay-")));
  const workspace = path.join(root, "workspace");
  const home = path.join(root, "home");
  await mkdir(workspace);
  await mkdir(home);
  return { root, workspace, home, tmp: root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

/**
 * The part of a player the scenario driver and test runners use. A player
 * never throws into the adapter: it records the first mismatch, stops
 * playing, and reports it here.
 */
export interface ReplayPlayer {
  /** Index of the entry the player is on; equal to entryCount once every entry is played. */
  cursor(): number;
  readonly entryCount: number;
  /** The first mismatch, if any. */
  failure(): Error | undefined;
  /** Resolves with the first mismatch. Never rejects. */
  whenFailed(): Promise<Error>;
  /** Throws the first mismatch, or if any entry was never played. */
  assertConsumed(): void;
  /** Texts of the recorded stderr entries, for assertEventInvariants. */
  stderrTexts(): string[];
}

/** JSON equality: undefined properties and key order do not matter. */
export function sameJson(left: unknown, right: unknown): boolean {
  const plain = (value: unknown): unknown => value === undefined ? undefined : JSON.parse(JSON.stringify(value)) as unknown;
  return isDeepStrictEqual(plain(left), plain(right));
}

export function brief(value: unknown, maximum = 200): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  return text.length > maximum ? `${text.slice(0, maximum)}…` : text;
}

/** One line describing an entry, for mismatch context. */
export function describeEntry(entry: TimelineEntry): string {
  switch (entry.k) {
    case "out":
    case "in": {
      const message = entry.msg;
      if (message.method) return `${entry.k} ${message.method}${message.id !== undefined ? ` request ${message.id}` : " notification"}`;
      return `${entry.k} response to ${String(message.id)}: ${brief(message.error ?? message.result, 120)}`;
    }
    case "stderr": return `stderr ${brief(entry.text, 120)}`;
    case "exit": return `exit code ${String(entry.code)} signal ${String(entry.signal)}`;
    case "frame": {
      const frame = isObject(entry.frame) ? entry.frame : {};
      return `frame ${String(frame.type)}${typeof frame.subtype === "string" ? `/${frame.subtype}` : ""}`;
    }
    case "prompt": return `prompt ${brief(JSON.stringify(isObject(entry.message.message) ? entry.message.message.content : entry.message), 120)}`;
    case "permission": return `permission ${entry.id} for ${entry.toolName}`;
    case "permission.result": return `permission.result ${entry.id}: ${brief(entry.result, 120)}`;
    case "hook": return `hook ${entry.id} ${String(entry.input.hook_event_name)}`;
    case "hook.result": return `hook.result ${entry.id}: ${brief(entry.result, 120)}`;
    case "abort": return `abort ${entry.id}`;
    case "call": return `call ${entry.method}${entry.args ? `(${brief(entry.args, 80)})` : ""}`;
    case "end": return `end${entry.error ? ` with error ${brief(entry.error, 80)}` : ""}`;
  }
}

/** `Timeline mismatch at entry N: adapter sent X, expected Y`, with the 5 entries before N. */
export function timelineMismatch(entries: readonly TimelineEntry[], index: number, sent: string, expected: string): Error {
  const context = entries.slice(Math.max(0, index - 5), index).map((entry, offset) => `  #${index - Math.min(index, 5) + offset} ${describeEntry(entry)}`);
  return new Error(`Timeline mismatch at entry ${index}: adapter sent ${sent}, expected ${expected}${context.length ? `\nPreceding entries:\n${context.join("\n")}` : ""}`);
}

/** Shared failure bookkeeping for players. */
export class PlayerFailure {
  private error: Error | undefined;
  private readonly listeners: Array<(error: Error) => void> = [];

  current(): Error | undefined { return this.error; }

  fail(error: Error): void {
    if (this.error) return;
    this.error = error;
    for (const listener of this.listeners.splice(0)) listener(error);
  }

  when(): Promise<Error> {
    return this.error ? Promise.resolve(this.error) : new Promise((resolve) => this.listeners.push(resolve));
  }
}

/** Throws a player's failure, or names the first entry it never played. */
export function assertPlayed(entries: readonly TimelineEntry[], cursor: number, failure: Error | undefined, unplayed: number[] = []): void {
  if (failure) throw failure;
  const first = cursor < entries.length ? cursor : unplayed[0];
  if (first === undefined) return;
  const entry = entries[first];
  throw new Error(`Timeline not consumed: entry ${first} (${entry ? describeEntry(entry) : "?"}) was never played; ${entries.length - cursor} entr${entries.length - cursor === 1 ? "y" : "ies"} left from the cursor`);
}

export const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const idKinds = { threadId: "thread", turnId: "turn", itemId: "item", requestId: "request", toolUseId: "toolUse", promptId: "prompt" } as const;

/**
 * Events with run-specific values made stable for snapshots: ids become
 * `<turn#1>`-style placeholders in order of first appearance (per kind),
 * durationMs is dropped, and costUsd is rounded to 6 decimal places. Empty
 * ids stay empty. Question ids built from a request id follow it.
 */
export function normalizeEvents(events: readonly AgentEvent[]): AgentEvent[] {
  const maps = new Map<string, Map<string, string>>();
  const placeholder = (kind: string, value: string): string => {
    let map = maps.get(kind);
    if (!map) { map = new Map(); maps.set(kind, map); }
    let label = map.get(value);
    if (!label) { label = `<${kind}#${map.size + 1}>`; map.set(value, label); }
    return label;
  };
  return events.map((event) => {
    const copy: Record<string, unknown> = { ...event };
    for (const [key, kind] of Object.entries(idKinds)) {
      const value = copy[key];
      if ((typeof value === "string" && value !== "") || typeof value === "number") copy[key] = placeholder(kind, String(value));
    }
    delete copy.durationMs;
    if (typeof copy.costUsd === "number") copy.costUsd = Math.round(copy.costUsd * 1e6) / 1e6;
    if (event.type === "input.requested") {
      const requestId = event.requestId;
      copy.questions = event.questions.map((question) => question.id.startsWith(`${requestId}:`)
        ? { ...question, id: `${String(copy.requestId)}${question.id.slice(requestId.length)}` }
        : question);
    }
    return copy as AgentEvent;
  });
}
