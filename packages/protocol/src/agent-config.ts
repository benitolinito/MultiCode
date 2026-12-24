/**
 * The agent's configuration as the host announces it (room.welcome and
 * agent.config), and what follows from it. Pure and import-free, so the
 * room-reducer subpath can import it without pulling in zod or node:crypto.
 */
import type { AgentPolicySummary } from "./policy.js";

export interface AgentModel {
  id: string;
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  defaultReasoningEffort: string;
  supportedReasoningEfforts: Array<{ reasoningEffort: string; description: string }>;
}

export type AgentProvider = "codex" | "claude";

/**
 * Host-selected approval policy: `ask` needs a room decision for every edit
 * and command, `auto-edit` lets the agent edit workspace files without asking,
 * and `plan` keeps the agent read-only until its plan is approved.
 * `sandboxed` is Codex only (its default): Codex works inside its sandbox
 * without asking and asks the room before stepping outside it. Clients that
 * predate it show no label for it; hosts list what their agent takes in
 * AgentConfig.permissionModes.
 */
export type AgentPermissionMode = "ask" | "auto-edit" | "plan" | "sandboxed";
export const agentPermissionModes: readonly AgentPermissionMode[] = ["ask", "auto-edit", "plan", "sandboxed"];

export interface AgentCapabilities {
  modelSelection: boolean;
  effortSelection: boolean;
  steering: boolean;
  interruption: boolean;
  approvals: boolean;
  structuredQuestions: boolean;
  /** The adapter runs `/compact` itself. Absent from hosts that predate it, where only Claude could. */
  compaction?: boolean;
  /**
   * The adapter can drop turns from the agent's conversation (a `rewind` with `conversation`), so the agent forgets
   * them. Absent from hosts that predate it, and false for an agent that can't.
   */
  conversationRewind?: boolean;
}

/** Whether a rewind in this room can take the agent's conversation back too, not only the files. */
export function canRewindConversation(config: Pick<AgentConfig, "capabilities"> | undefined, features: ReadonlySet<string>): boolean {
  return Boolean(config?.capabilities.conversationRewind && features.has("rewind-conversation-v1"));
}

/** Whether `/compact` works in a room with this agent. */
export function canCompactAgent(config: Pick<AgentConfig, "provider" | "capabilities"> | undefined): boolean {
  return Boolean(config && (config.capabilities.compaction ?? config.provider === "claude"));
}

export interface AgentConfig {
  provider: AgentProvider;
  displayName: string;
  models: AgentModel[];
  model?: string;
  effort?: string;
  /** Present only for agents whose approval policy the host can change. */
  permissionMode?: AgentPermissionMode;
  /**
   * The modes this agent takes, for pickers. Additive: absent from older hosts
   * and from agents that take only ask, auto-edit and plan.
   */
  permissionModes?: AgentPermissionMode[];
  capabilities: AgentCapabilities;
  /**
   * What the agent may do without approval, rendered by the host (see
   * AgentPolicySummary). Additive and optional: older hosts send none (clients
   * then show no statement), and older clients ignore it.
   */
  policy?: AgentPolicySummary;
  /**
   * The host's MCP servers the agent may use, by name; each call to one asks the room. Additive: absent when the host
   * shares none, and from older hosts.
   */
  mcpServers?: string[];
  /**
   * The project's own slash commands and skills the host lets the room run with `/name args`, for every client's `/`
   * menu. Additive: absent when the host allows none, and from older hosts. Read it through projectCommandsOf, which
   * drops what isn't well formed.
   */
  projectCommands?: ProjectCommand[];
}

/** A project command or skill the room may run, as the host announces it. */
export interface ProjectCommand {
  /** Typed as `/name`. */
  name: string;
  /** One line from the command's own file; it is the project's text, shown as plain text. */
  description?: string;
  /** What the command takes after its name, such as `[file]`, from its `argument-hint`. */
  argumentHint?: string;
}

/** What a project command's name may be: letters, digits, `-` and `_`, starting with a letter or digit. */
export const projectCommandNamePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** At most this many project commands in a room. */
export const maxProjectCommands = 32;
/** The longest description or argument hint a client shows. */
const maxProjectCommandText = 200;

/**
 * Names a project command can't have in a room: MultiCode's own typed slash commands (the terminal UI's, their
 * aliases, and the plain terminal's), which clients run themselves rather than sending them to the agent. The VS Code
 * `/` menu's other entries are picked, not typed, so a project command may share their names.
 */
export const reservedCommandNames: readonly string[] = [
  "help", "stop", "interrupt", "undo", "rewind", "discard", "mode", "participants", "thinking", "find", "compact", "usage",
  "limit", "pr", "grant", "revoke", "revoke-grants", "invite", "reviewer-invite", "viewer-invite", "quit", "exit", "end",
  "approve", "answer", "resume-queue", "allow-newcomers", "spend", "share", "handoff",
];

const oneLine = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const line = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  if (!line) return undefined;
  return line.length > maxProjectCommandText ? `${line.slice(0, maxProjectCommandText - 1)}…` : line;
};

/**
 * The project commands a host announced, checked as the host checks them: well-formed names only, not MultiCode's own
 * (reservedCommandNames), each once, at most maxProjectCommands, with descriptions cut to one line.
 */
export function projectCommandsOf(config: { projectCommands?: unknown } | undefined): ProjectCommand[] {
  const listed = Array.isArray(config?.projectCommands) ? config.projectCommands : [];
  const seen = new Set<string>();
  const commands: ProjectCommand[] = [];
  for (const entry of listed) {
    if (typeof entry !== "object" || entry === null) continue;
    const { name, description, argumentHint } = entry as Record<string, unknown>;
    if (typeof name !== "string" || !projectCommandNamePattern.test(name) || reservedCommandNames.includes(name.toLowerCase()) || seen.has(name)) continue;
    seen.add(name);
    const about = oneLine(description), hint = oneLine(argumentHint);
    commands.push({ name, ...(about ? { description: about } : {}), ...(hint ? { argumentHint: hint } : {}) });
    if (commands.length >= maxProjectCommands) break;
  }
  return commands;
}
