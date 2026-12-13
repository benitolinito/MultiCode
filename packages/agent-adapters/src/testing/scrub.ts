import { realpathSync } from "node:fs";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import type { ClaudeEntry, CodexEntry, Timeline, TimelineEntry, TimelineMeta } from "./timeline.js";

/**
 * The scrubber the recorder runs before a timeline is written. Paths become
 * the reversible placeholders `{{workspace}}`, `{{home}}` and `{{tmp}}` (the
 * players expand them to the replay's own directories, so the Claude
 * workspace guard still sees a path inside the workspace), the machine's
 * user and host names become `user` and `host`, secrets and emails become
 * [REDACTED], and agent metadata MultiCode never reads is neutralized.
 *
 * It reduces the risk of committing a recording; it does not replace a human
 * reading the diff. Raise scrubberVersion whenever its output changes.
 */
export const scrubberVersion = 1;

export interface ScrubPaths {
  /** The recording workspace. Its realpath and the form given both become {{workspace}}. */
  workspace: string;
  /** Defaults to os.homedir(). */
  home?: string;
  /** Defaults to os.tmpdir(). */
  tmp?: string;
  /** Defaults to os.userInfo().username. */
  username?: string;
  /** Defaults to os.hostname(). */
  hostname?: string;
}

export interface ScrubContext {
  /** Literal replacements, longest first, so the workspace wins over the tmp directory holding it. */
  readonly literals: ReadonlyArray<readonly [string, string]>;
  /** Whole-word replacements: the user and host names. */
  readonly words: ReadonlyArray<readonly [RegExp, string]>;
  /** Ids of the adapter's account/* requests, whose responses are blanked. */
  readonly accountRequests: Set<string | number>;
  /** MCP server names, numbered mcp-1, mcp-2, ... in order of first appearance. */
  readonly mcpServers: Map<string, string>;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The spellings of `value` a recording may hold: as given, and resolved. Both
 * resolvers, since on Windows only the native one expands 8.3 short names
 * (os.tmpdir() can be `C:\Users\RUNNER~1\...` while fs.promises.realpath gives
 * the long name), and on macOS both turn /var into /private/var.
 */
function realForms(value: string): string[] {
  const forms = [value];
  for (const resolve of [realpathSync, realpathSync.native]) {
    try { forms.push(resolve(value)); } catch { /* a path that does not exist keeps its given form */ }
  }
  return [...new Set(forms)];
}

export function createScrubContext(paths: ScrubPaths): ScrubContext {
  const pairs: Array<readonly [string, string]> = [
    ...realForms(paths.workspace).map((form) => [form, "{{workspace}}"] as const),
    ...realForms(paths.tmp ?? tmpdir()).map((form) => [form, "{{tmp}}"] as const),
    ...realForms(paths.home ?? homedir()).map((form) => [form, "{{home}}"] as const),
  ];
  // A root or one-letter "path" would rewrite every string, so it is never replaced.
  const literals = pairs
    .map(([literal, token]) => [literal.replace(/[\\/]+$/, ""), token] as const)
    .filter(([literal]) => literal.length > 1)
    .sort((left, right) => right[0].length - left[0].length);
  const username = paths.username ?? userInfo().username;
  const host = paths.hostname ?? hostname();
  const words: Array<readonly [RegExp, string]> = [];
  for (const [name, token] of [[host, "host"], [host.replace(/\.local$/, ""), "host"], [username, "user"]] as const) {
    if (name.length < 2 || name === token) continue;
    words.push([new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(name)}(?![A-Za-z0-9])`, "g"), token]);
  }
  return { literals, words, accountRequests: new Set(), mcpServers: new Map() };
}

const exampleEmailDomain = /(?:^|\.)example\.(?:com|org|net)$/i;
const emailPattern = /[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})/g;

/** Secret shapes, as the scrubber redacts them and the fixture-hygiene test looks for them. */
const secretPatterns: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, "[REDACTED]"],
  [/\bsk-[A-Za-z0-9_-]{16,}/g, "[REDACTED]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, "[REDACTED]"],
];

/** Home directories that are not a placeholder: macOS, Linux and Windows shapes (also JSON-escaped). */
const homePathPattern = /(?:\/(?:Users|home)\/[^/\s"'{}]+|[A-Za-z]:\\{1,2}Users\\{1,2}[^\\\s"'{}]+)/g;

/**
 * What in `text` looks like a secret, a real email or a real home path. The
 * fixture-hygiene test runs it over every committed fixture; the scrubber's
 * output must give none.
 */
export function findLeaks(text: string): string[] {
  const found: string[] = [];
  for (const [pattern] of secretPatterns) found.push(...(text.match(pattern) ?? []));
  for (const match of text.matchAll(emailPattern)) if (!exampleEmailDomain.test(match[1] ?? "")) found.push(match[0]);
  found.push(...(text.match(homePathPattern) ?? []));
  return found;
}

function scrubString(text: string, context: ScrubContext): string {
  let result = text;
  for (const [literal, token] of context.literals) result = result.split(literal).join(token);
  for (const [pattern, token] of context.words) result = result.replace(pattern, token);
  for (const [pattern, token] of secretPatterns) result = result.replace(pattern, token);
  result = result.replace(emailPattern, (match: string, domain: string) => exampleEmailDomain.test(domain) ? match : "[REDACTED]");
  return result.replace(/mcp__(.+?)__/g, (_match, name: string) => `mcp__${mcpName(name, context)}__`);
}

function scrubValue(value: unknown, context: ScrubContext): unknown {
  if (typeof value === "string") return scrubString(value, context);
  if (Array.isArray(value)) return value.map((inner) => scrubValue(inner, context));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, inner]) => [scrubString(key, context), scrubValue(inner, context)]));
  return value;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mcpName(name: string, context: ScrubContext): string {
  if (/^mcp-\d+$/.test(name)) return name;
  let mapped = context.mcpServers.get(name);
  if (!mapped) { mapped = `mcp-${context.mcpServers.size + 1}`; context.mcpServers.set(name, mapped); }
  return mapped;
}

/** A copy of `value` with every object passed through `visit`, deepest first. */
function mapObjects(value: unknown, visit: (object: Record<string, unknown>) => Record<string, unknown>): unknown {
  if (Array.isArray(value)) return value.map((inner) => mapObjects(inner, visit));
  if (!isObject(value)) return value;
  return visit(Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, mapObjects(inner, visit)])));
}

function scrubCodexStructure(entry: CodexEntry, context: ScrubContext): CodexEntry {
  if (entry.k !== "in" && entry.k !== "out") return entry;
  const message = { ...entry.msg };
  const method = message.method;
  if (method?.startsWith("account/")) {
    if (entry.k === "in" && message.id !== undefined) context.accountRequests.add(message.id);
    message.params = {};
  }
  if (entry.k === "out" && method === undefined && message.id !== undefined && context.accountRequests.has(message.id)) message.result = {};
  const result = isObject(message.result) ? { ...message.result } : undefined;
  if (entry.k === "out" && method === undefined && result && typeof result.userAgent === "string" && "codexHome" in result) {
    // The initialize answer: the user's Codex home and the OS and terminal in the user agent.
    result.codexHome = "{{home}}/.codex";
    result.userAgent = result.userAgent.split(/\s+/)[0] ?? "";
    message.result = result;
  }
  const mcpServerMethod = method?.startsWith("mcpServer/") === true;
  const scrubbed = mapObjects(message, (object) => {
    const copy = { ...object };
    for (const key of Object.keys(copy)) if (/^rateLimits/i.test(key)) copy[key] = {};
    if (typeof copy.serverName === "string") copy.serverName = mcpName(copy.serverName, context);
    if (copy.type === "mcpToolCall" && typeof copy.server === "string") copy.server = mcpName(copy.server, context);
    return copy;
  }) as typeof message;
  if (mcpServerMethod && isObject(scrubbed.params) && typeof scrubbed.params.name === "string") {
    scrubbed.params = { ...scrubbed.params, name: mcpName(scrubbed.params.name, context) };
  }
  return { ...entry, msg: scrubbed };
}

/** Init fields MultiCode never reads, set to neutral values. */
const neutralInit: Record<string, unknown> = { mcp_servers: [], plugins: [], skills: [], slash_commands: [], agents: [], apiKeySource: "none" };

function scrubClaudeStructure(entry: ClaudeEntry): ClaudeEntry {
  switch (entry.k) {
    case "frame": {
      if (!isObject(entry.frame)) return entry;
      const frame = { ...entry.frame };
      if (frame.type === "system" && frame.subtype === "init") {
        for (const [key, neutral] of Object.entries(neutralInit)) if (key in frame) frame[key] = neutral;
        if (Array.isArray(frame.tools)) frame.tools = frame.tools.filter((tool) => typeof tool !== "string" || !tool.startsWith("mcp__"));
      }
      return {
        ...entry,
        frame: mapObjects(frame, (object) => {
          const copy = { ...object };
          for (const key of ["memory_paths", "memory_files", "memoryFiles"]) if (key in copy) copy[key] = [];
          return copy;
        }),
      };
    }
    case "hook":
      return "transcript_path" in entry.input ? { ...entry, input: { ...entry.input, transcript_path: "{{home}}/.claude/projects/workspace/transcript.jsonl" } } : entry;
    case "call": {
      if (entry.method === "initializationResult" && isObject(entry.result)) {
        // The adapter reads only these; the rest names the account, its models and its commands.
        const { claude_code_version, hooks_applied } = entry.result;
        return { ...entry, result: { claude_code_version, hooks_applied } };
      }
      if (entry.method !== "getContextUsage" || !isObject(entry.result)) return entry;
      // The adapter reads only these; the rest lists memory files, MCP tools and skills.
      const { totalTokens, maxTokens, rawMaxTokens } = entry.result;
      return { ...entry, result: { totalTokens, maxTokens, rawMaxTokens } };
    }
    default:
      return entry;
  }
}

/** One entry, scrubbed. `context` carries what earlier entries taught it (account request ids, MCP names). */
export function scrubEntry<E extends TimelineEntry>(entry: E, context: ScrubContext): E {
  const structural: TimelineEntry = entry.k === "in" || entry.k === "out" || entry.k === "stderr" || entry.k === "exit"
    ? scrubCodexStructure(entry, context)
    : scrubClaudeStructure(entry);
  return scrubValue(structural, context) as E;
}

/** The whole timeline scrubbed, its meta marked scrubbed with this scrubberVersion. */
export function scrubTimeline<T extends Timeline>(timeline: T, context: ScrubContext): T {
  const meta = { ...scrubValue(timeline.meta, context) as TimelineMeta, scrubbed: true, scrubberVersion };
  return { meta, entries: timeline.entries.map((entry) => scrubEntry(entry, context)) } as T;
}
