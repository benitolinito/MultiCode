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
}
