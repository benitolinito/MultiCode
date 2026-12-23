import path from "node:path";
import { type JsonObject, string as text } from "./json.js";
import { type AgentPolicy, type PolicyAccess, type PolicyVerdict, resolveRealTarget } from "./policy.js";

/**
 * Claude Code's tools that run a shell command: Bash, PowerShell (its shell on Windows) and Monitor, which runs a
 * command and streams its output to Claude (or, without one, watches a WebSocket). Each asks the room, in every mode.
 */
export const shellTools = new Set(["Bash", "PowerShell", "Monitor"]);

/**
 * Claude Code's tools that act beyond the room, most of which it runs without asking anyone: removed from Claude and
 * refused. A guest who can prompt Claude could otherwise have it list the host's other Claude sessions and send one of
 * them instructions, which that session takes as a teammate's and carries out with its own permissions; schedule runs
 * nobody in the room sent, past its queue and limits; act with the host's Claude account; or move into another worktree,
 * where the room's files, changes and undo don't follow.
 */
export const beyondRoomTools: ReadonlySet<string> = new Set([
  // The host's other Claude sessions (ListPeers is ListAgents' former name).
  "ListAgents", "ListPeers", "SendMessage",
  "CronCreate", "CronDelete", "CronList", "ScheduleWakeup",
  // The host's Claude account, devices and setup.
  "Artifact", "ClaudeDesign", "OfferChromeSetup", "Projects", "PushNotification", "ReadNotifications", "RemoteTrigger",
  "SendFeedback", "SendUserFile", "ShareOnboardingGuide", "ShowOnboardingRolePicker", "propose_skills",
  "EnterWorktree", "ExitWorktree",
]);

/**
 * The tools MultiCode knows, whose calls it leaves to its file policy and to Claude Code's own rules. Any other tool asks
 * the room: Claude Code adds tools often, and runs some without asking. Former names are listed for older versions.
 */
const knownTools: ReadonlySet<string> = new Set([
  "Read", "NotebookRead", "Glob", "LS", "Grep", "LSP", "Write", "Edit", "MultiEdit", "NotebookEdit",
  "WebFetch", "WebSearch", "Skill", "ToolSearch", "WaitForMcpServers",
  "AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "ReportFindings", "SendUserMessage", "Brief", "StructuredOutput",
  "Agent", "Task", "SubagentHandback", "Workflow", "TaskOutput", "AgentOutputTool", "BashOutput", "TaskStop", "KillShell", "KillBash",
  "TaskCreate", "TaskGet", "TaskList", "TaskUpdate", "TodoWrite",
]);

/** Whether a tool is one MultiCode doesn't know, so its calls ask the room whatever Claude Code would do. */
export const unknownTool = (toolName: string): boolean => !knownTools.has(toolName) && !shellTools.has(toolName) && !beyondRoomTools.has(toolName);

/** What Claude is told when it calls one of `beyondRoomTools`. */
export const beyondRoomRefusal = (toolName: string): string =>
  `${toolName} isn't available in a MultiCode room: it acts outside the room, on the host's other sessions, schedule, account or worktrees.`;

/** The shell command a shell tool call runs; undefined for other tools and for a Monitor that watches a WebSocket. */
export function shellCommand(toolName: string, input: JsonObject): string | undefined {
  if (!shellTools.has(toolName)) return undefined;
  return text(input.command) ?? (toolName === "Monitor" ? undefined : "");
}

function candidatePaths(toolName: string, input: JsonObject): string[] {
  if (shellTools.has(toolName)) return [];
  return ["file_path", "path", "notebook_path", "directory", "source_path", "destination_path"]
    .flatMap((key) => typeof input[key] === "string" ? [input[key] as string] : []);
}

/** One access a Claude tool call makes: a file access, or a shell command. */
type ClaudeToolAccess = PolicyAccess | { operation: "command"; command: string };

const readTools = new Set(["Read", "NotebookRead"]);
const listTools = new Set(["Glob", "LS"]);

/** The parts of a Grep `glob` filter, as Claude Code splits it: on whitespace, and on commas outside braces. */
function grepGlobs(glob: string | undefined): string[] {
  return (glob ?? "").split(/\s+/).flatMap((part) => part.includes("{") && part.includes("}") ? [part] : part.split(",")).filter(Boolean);
}

/**
 * What a tool call reads, writes, searches, lists or runs. Write, Edit,
 * MultiEdit, NotebookEdit and any tool not named here that takes a path
 * count as writes, the conservative reading for tools MultiCode does not know.
 */
export function claudeToolAccesses(toolName: string, input: JsonObject): ClaudeToolAccess[] {
  if (shellTools.has(toolName)) {
    const command = shellCommand(toolName, input);
    return command === undefined ? [] : [{ operation: "command", command }];
  }
  if (toolName === "Grep") {
    const base = text(input.path) ?? ".";
    // A filter that names one file (no wildcards) is read like that file.
    const files = grepGlobs(text(input.glob)).filter((glob) => !/[*?[\]{}!]/.test(glob));
    return [{ operation: "search", path: base }, ...files.map((file) => ({ operation: "search" as const, path: path.join(base, file) }))];
  }
  const operation = readTools.has(toolName) ? "read" : listTools.has(toolName) ? "list" : "write";
  return candidatePaths(toolName, input).map((file) => ({ operation, path: file }));
}

/** Credential-like files a Grep never searches unless its filter names them; see grepWithoutSensitiveFiles. */
const grepSensitiveExclusion = "!{**/.env,**/.env.*,**/*.pem,**/*.key,**/*.p12,**/*.pfx,**/id_rsa,**/id_dsa,**/id_ecdsa,**/id_ed25519}";
const grepSensitiveSamples = [".env", ".env.local", ".env.production", "server.pem", "server.key", "cert.p12", "cert.pfx", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"];
const grepSensitiveWhy = "This search's file filter could match credential-like files, which can hold secrets.";

/** A glob's `{a,b}` alternatives spelled out; undefined when its braces do not balance or it has too many. */
function expandBraces(glob: string, budget = { left: 256 }): string[] | undefined {
  const open = glob.indexOf("{");
  if (open < 0) return [glob];
  const parts: string[] = [];
  let depth = 0;
  let start = open + 1;
  for (let index = open; index < glob.length; index += 1) {
    const character = glob[index];
    if (character === "{") depth += 1;
    else if (character === "," && depth === 1) { parts.push(glob.slice(start, index)); start = index + 1; }
    else if (character === "}" && (depth -= 1) === 0) {
      parts.push(glob.slice(start, index));
      const expanded: string[] = [];
      for (const part of parts) {
        if ((budget.left -= 1) < 0) return undefined;
        const alternatives = expandBraces(glob.slice(0, open) + part + glob.slice(index + 1), budget);
        if (!alternatives) return undefined;
        expanded.push(...alternatives);
      }
      return expanded;
    }
  }
  return undefined;
}

/**
 * One brace-free glob path segment as a RegExp. Case-insensitive on purpose:
 * the question is whether it could match, and some filesystems fold case.
 */
function segmentPattern(segment: string): RegExp {
  let pattern = "";
  for (let index = 0; index < segment.length; index += 1) {
    const character = segment[index] as string;
    const end = character === "[" ? segment.indexOf("]", index + 2) : -1;
    if (character === "*") pattern += ".*";
    else if (character === "?") pattern += ".";
    else if (end > 0) {
      const members = segment.slice(index + 1, end);
      pattern += `[${members.startsWith("!") ? `^${members.slice(1)}` : members}]`;
      index = end;
    } else pattern += character.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }
  return new RegExp(`^${pattern}$`, "i");
}

/**
 * Whether a Grep `glob` filter could include a credential-like file: whether
 * the last path segment of any of its alternatives could be such a name. A
 * filter that cannot be read could.
 */
export function grepGlobMayMatchSensitive(glob: string | undefined): boolean {
  return grepGlobs(glob).some((raw) => {
    if (raw.startsWith("!")) return false;
    const alternatives = expandBraces(raw);
    if (!alternatives) return true;
    return alternatives.some((alternative) => {
      const name = alternative.split("/").at(-1) ?? "";
      if (name === "" || name.includes("**")) return true;
      try { return grepSensitiveSamples.some((sample) => segmentPattern(name).test(sample)); }
      catch { return true; }
    });
  });
}

/**
 * A Grep whose file filter only excludes files (or that has none), given an
 * extra exclusion of credential-like files: such a filter searches everything
 * else, `.env` included. Undefined for other tools and for a Grep whose
 * filter names files to include (grepGlobMayMatchSensitive checks those).
 */
export function grepWithoutSensitiveFiles(toolName: string, input: JsonObject): JsonObject | undefined {
  if (toolName !== "Grep") return undefined;
  const globs = grepGlobs(text(input.glob));
  if (globs.some((glob) => !glob.startsWith("!")) || globs.includes(grepSensitiveExclusion)) return undefined;
  return { ...input, glob: [...globs, grepSensitiveExclusion].join(" ") };
}

/** The strictest verdict: any refusal, else the first that asks, else undefined (the provider decides). */
export async function strictestVerdict(policy: AgentPolicy, toolName: string, input: JsonObject): Promise<PolicyVerdict | undefined> {
  const verdicts = await Promise.all(claudeToolAccesses(toolName, input).map((access) =>
    access.operation === "command" ? policy.evaluateCommand(access.command) : policy.evaluate(access)));
  if (toolName === "Grep" && grepGlobMayMatchSensitive(text(input.glob))) {
    verdicts.push({ decision: "ask", rule: "sensitive-read", path: text(input.glob) ?? "", why: grepSensitiveWhy, sessionGrantable: false });
  }
  return verdicts.find((verdict) => verdict.decision === "deny") ?? verdicts.find((verdict) => verdict.decision === "ask");
}

const planFileTools = new Set(["Read", "Write", "Edit", "MultiEdit"]);

/**
 * The plan file a Read, Write, Edit or MultiEdit call touches, as a real path: its only path, absolute, naming a
 * `.md` file directly in Claude Code's plans folder (`plansDirectory`), with links resolved on both sides so none
 * leads out of it. Undefined for any other call. In plan mode Claude Code shows the room the plan from this file,
 * not from ExitPlanMode's input, so the agent must be able to write it (see ClaudeAgentAdapter.ownPlanFile).
 */
export async function planFileTarget(toolName: string, input: JsonObject, plansDirectory: string): Promise<string | undefined> {
  if (!planFileTools.has(toolName)) return undefined;
  const accesses = claudeToolAccesses(toolName, input);
  const only = accesses.length === 1 ? accesses[0] : undefined;
  if (!only || only.operation === "command" || !path.isAbsolute(only.path)) return undefined;
  const resolved = await Promise.all([resolveRealTarget(only.path), resolveRealTarget(plansDirectory)]).catch(() => undefined);
  if (!resolved) return undefined;
  const [real, directory] = resolved;
  const name = path.relative(directory, real);
  if (!name || path.isAbsolute(name) || name.includes(path.sep) || name.includes("/") || name.startsWith(".")) return undefined;
  return name.toLowerCase().endsWith(".md") ? real : undefined;
}

export function refusal(toolName: string, verdict: PolicyVerdict): string {
  return `${toolName} ${verdict.message ?? "is not allowed"}`;
}
