import path from "node:path";
import { isSensitiveReadPath } from "@multicode/protocol";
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

/**
 * Whether a call acts beyond the room: any call of `beyondRoomTools`, and an Agent that is to run on Claude's servers,
 * with the host's account and a copy of the repository. Claude Code starts one without asking.
 */
export const actsBeyondRoom = (toolName: string, input: JsonObject): boolean =>
  beyondRoomTools.has(toolName) || ((toolName === "Agent" || toolName === "Task") && input.isolation === "remote");

/** What Claude is told when its call acts beyond the room. */
export const beyondRoomRefusal = (toolName: string): string =>
  toolName === "Agent" || toolName === "Task" ? "A MultiCode room can't run an agent remotely: start it without isolation \"remote\"."
  : `${toolName} isn't available in a MultiCode room: it acts outside the room, on the host's other sessions, schedule, account or worktrees.`;

/** The shell command a shell tool call runs; undefined for other tools and for a Monitor that watches a WebSocket. */
export function shellCommand(toolName: string, input: JsonObject): string | undefined {
  if (!shellTools.has(toolName)) return undefined;
  return text(input.command) ?? (toolName === "Monitor" ? undefined : "");
}

function candidatePaths(toolName: string, input: JsonObject): string[] {
  // Files Claude sends the room beside a message.
  if (toolName === "SendUserMessage" || toolName === "Brief") return (Array.isArray(input.attachments) ? input.attachments : []).flatMap((item) => typeof item === "string" ? [item] : []);
  return ["file_path", "path", "notebook_path", "directory", "source_path", "destination_path", "filePath"]
    .flatMap((key) => typeof input[key] === "string" ? [input[key] as string] : []);
}

/** One access a Claude tool call makes: a file access, or a shell command. */
type ClaudeToolAccess = PolicyAccess | { operation: "command"; command: string; cwd?: string | undefined };

/** The tools that take `/c/x` for `C:\x` on Windows, as Git Bash writes it, even where a folder `\c` is there (tried on 2.1.327 and 2.1.358). */
const gitBashPathTools = new Set(["Read", "Write", "Edit", "NotebookEdit", "Grep", "Glob"]);

/** `file` as Claude Code's `toolName` opens it, where that is certain; for any other, AgentPolicy judges every way to read it. */
export function toolPath(toolName: string, file: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" && gitBashPathTools.has(toolName) && /^\/[A-Za-z]\//.test(file) ? `${file[1]}:${file.slice(2)}` : file;
}

const readTools = new Set(["Read", "NotebookRead", "LSP", "SendUserMessage", "Brief"]);
const listTools = new Set(["Glob", "LS"]);

/** The parts of a Grep `glob` filter, as Claude Code splits it: on whitespace, and on commas outside braces. */
function grepGlobs(glob: string | undefined): string[] {
  return (glob ?? "").split(/\s+/).flatMap(splitOutsideBraces).filter(Boolean);
}

function splitOutsideBraces(part: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < part.length; index += 1) {
    const character = part[index];
    if (character === "{") depth += 1;
    else if (character === "}") depth = Math.max(0, depth - 1);
    else if (character === "," && depth === 0) { parts.push(part.slice(start, index)); start = index + 1; }
  }
  // A brace that never closes groups nothing.
  return depth > 0 ? part.split(",") : [...parts, part.slice(start)];
}

/**
 * The folders a Glob `pattern` looks in below `base`: its part before the first wildcard, for each of its alternatives,
 * since an absolute one takes it anywhere. Undefined when that can't be told: braces that don't balance or have too
 * many alternatives, or a `..` after a wildcard.
 */
function globFolders(base: string, pattern: string): string[] | undefined {
  const folders = new Set<string>();
  for (const alternative of expandBraces(pattern) ?? [undefined]) {
    if (alternative === undefined) return undefined;
    const parts = alternative.split(/[\\/]/);
    const wild = parts.findIndex((part) => /[*?[\]!()|]/.test(part));
    if (wild < 0) { folders.add(alternative); continue; }
    if (parts.slice(wild).includes("..")) return undefined;
    folders.add(parts.slice(0, wild).join("/") + (wild > 0 ? "/" : ""));
  }
  return [...folders].map((folder) => !folder ? base : path.isAbsolute(folder) || /^~(?=[\\/])/.test(folder) ? folder : `${base}/${folder}`);
}

/**
 * What a tool call reads, writes, searches, lists or runs, with relative
 * paths meant from `cwd`, the directory Claude Code is in: a `cd` in one shell
 * command moves it for the calls after. Write, Edit, MultiEdit, NotebookEdit
 * and any tool not named here that takes a path count as writes, the
 * conservative reading for tools MultiCode does not know.
 */
export function claudeToolAccesses(toolName: string, input: JsonObject, cwd?: string, platform?: NodeJS.Platform): ClaudeToolAccess[] {
  const from = cwd === undefined ? {} : { cwd };
  const opened = (file: string) => toolPath(toolName, file, platform);
  if (shellTools.has(toolName)) {
    const command = shellCommand(toolName, input);
    return command === undefined ? [] : [{ operation: "command", command, ...from }];
  }
  if (toolName === "Grep") {
    const base = opened(text(input.path) ?? ".");
    // A filter that names one file (no wildcards) is read like that file.
    const files = grepGlobs(text(input.glob)).filter((glob) => !/[*?[\]{}!]/.test(glob));
    return [{ operation: "search", path: base, ...from }, ...files.map((file) => ({ operation: "search" as const, path: path.join(base, file), ...from }))];
  }
  if (toolName === "Glob") {
    const base = opened(text(input.path) ?? ".");
    return [...new Set([base, ...globFolders(base, opened(text(input.pattern) ?? "")) ?? []])].map((folder) => ({ operation: "list", path: folder, ...from }));
  }
  const operation = readTools.has(toolName) ? "read" : listTools.has(toolName) ? "list" : "write";
  return candidatePaths(toolName, input).map((file) => ({ operation, path: opened(file), ...from }));
}

const grepSensitiveWhy = "This search's file filter names credential-like files, which can hold secrets.";
const globUnreadableWhy = "MultiCode can't tell which folders this pattern looks in.";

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
 * Whether a Grep `glob` filter is meant for credential-like files (`.env*`, `prod*.pem`), so the room is asked rather
 * than the search left to find nothing: whether one of its alternatives still names such a file with its wildcards
 * left empty or filled in. Only about when to ask: whatever a filter could match, the search leaves such files out
 * unless the room approved it (grepWithoutSensitiveFiles).
 */
export function grepGlobNamesSensitive(glob: string | undefined): boolean {
  return grepGlobs(glob).some((raw) => {
    if (raw.startsWith("!")) return false;
    return (expandBraces(raw) ?? []).some((alternative) => ["", "x"].some((filler) => {
      const name = alternative.replace(/\[[!^]?\]?[^\]]*\]/g, (members) => /^\[[!^]/.test(members) ? filler : members[1] as string).replace(/\*+/g, filler).replaceAll("?", "x");
      return isSensitiveReadPath(name);
    }));
  });
}

/** Whether a filter names, without a wildcard, a template of a `.env` file (`.env.example`, `example.env`), which a read doesn't ask about. */
const isEnvTemplateGlob = (glob: string): boolean => {
  const name = glob.slice(glob.lastIndexOf("/") + 1);
  return !glob.startsWith("!") && /^(?:\.env\.[\w.-]+|\w+\.env|\.dev\.vars\.\w+)$/i.test(name) && !isSensitiveReadPath(name);
};

/**
 * A Grep that leaves out the files a read would ask the room about (AgentPolicy.searchExclusions), whatever its own
 * filter includes: the exclusions go last, which is what ripgrep goes by. Only the `.env` templates the filter names go
 * after them, with what it leaves out itself, or that search would find nothing. Undefined for other tools, and when
 * all that is there already. For every Grep the room didn't approve.
 */
export function grepWithoutSensitiveFiles(policy: AgentPolicy, toolName: string, input: JsonObject, cwd?: string): JsonObject | undefined {
  if (toolName !== "Grep") return undefined;
  const globs = grepGlobs(text(input.glob));
  const exclusions = policy.searchExclusions(cwd);
  // What may follow the exclusions without bringing back a file they leave out: one plain pattern, since in one with a
  // brace or a comma Claude Code could see another beside it.
  const harmless = (glob: string) => !/[{},]/.test(glob) && (glob.startsWith("!") || isEnvTemplateGlob(glob));
  const start = globs.lastIndexOf(exclusions[0] as string);
  if (start >= 0 && exclusions.every((glob, index) => globs[start + index] === glob) && globs.slice(start + exclusions.length).every(harmless)) return undefined;
  const again = globs.flatMap((glob) => expandBraces(glob) ?? []).filter(harmless);
  return { ...input, glob: [...globs, ...exclusions, ...(again.some(isEnvTemplateGlob) ? again : [])].join(" ") };
}

/** The strictest verdict: any refusal, else the first that asks, else undefined (the provider decides). `cwd` as claudeToolAccesses takes it. */
export async function strictestVerdict(policy: AgentPolicy, toolName: string, input: JsonObject, cwd?: string): Promise<PolicyVerdict | undefined> {
  const verdicts = await Promise.all(claudeToolAccesses(toolName, input, cwd, policy.platform).map((access) =>
    access.operation === "command" ? policy.evaluateCommand(access.command, access.cwd) : policy.evaluate(access)));
  if (toolName === "Grep" && grepGlobNamesSensitive(text(input.glob))) {
    verdicts.push({ decision: "ask", rule: "sensitive-read", path: text(input.glob) ?? "", why: grepSensitiveWhy, sessionGrantable: false });
  }
  if (toolName === "Glob" && !globFolders(".", text(input.pattern) ?? "")) {
    verdicts.push({ decision: "ask", rule: "outside-workspace", path: text(input.pattern) ?? "", why: globUnreadableWhy, sessionGrantable: false });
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
  const resolved = await Promise.all([only.path, plansDirectory].map((file) => resolveRealTarget(file, { trusted: plansDirectory }))).catch(() => undefined);
  if (!resolved) return undefined;
  const [real, directory] = resolved as [string, string];
  const name = path.relative(directory, real);
  if (!name || path.isAbsolute(name) || name.includes(path.sep) || name.includes("/") || name.startsWith(".")) return undefined;
  return name.toLowerCase().endsWith(".md") ? real : undefined;
}

export function refusal(toolName: string, verdict: PolicyVerdict): string {
  return `${toolName} ${verdict.message ?? "is not allowed"}`;
}
