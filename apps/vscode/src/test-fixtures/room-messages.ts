/**
 * Small builders for the room messages the chat webview harness feeds through
 * ChatModel (see `../chat-webview.dom.test.ts`). Kept apart from
 * `chat-model.test.ts` on purpose, so reworking that file never breaks the
 * harness. Test-only: never imported by the extension.
 */
import type {
  AgentConfig,
  AgentEvent,
  AgentModel,
  AgentQuestion,
  Capability,
  ParticipantUsage,
  QueuedPrompt,
  RoomParticipant,
  RoomServerMessage,
  WorkspaceDiffFile,
} from "@multicode/protocol";

export const roomId = "ABCDE-23456";
export const threadId = "thread-1";
/** Fixed clock for the harness: messages carry this time unless told otherwise. */
export const fixedNow = Date.parse("2026-12-10T12:00:00.000Z");
const at = (offsetMs = 0) => new Date(fixedNow + offsetMs).toISOString();

export function participant(id: string, name: string, capabilities: Capability[] = ["viewer"], extra: Partial<RoomParticipant> = {}): RoomParticipant {
  return { id, name, joinedAt: at(), host: false, synced: true, capabilities, ...extra };
}

export const hostPerson = participant("host", "Ada", ["viewer", "prompter", "reviewer", "host"], { host: true });
export const prompterPerson = participant("grace", "Grace", ["viewer", "prompter"]);
export const reviewerPerson = participant("rev", "Rita", ["viewer", "reviewer"]);
export const viewerPerson = participant("linus", "Linus", ["viewer"]);

export function model(name: string, efforts: string[], extra: Partial<AgentModel> = {}): AgentModel {
  return {
    id: name,
    model: name,
    displayName: name[0]!.toUpperCase() + name.slice(1),
    description: `${name} model`,
    isDefault: false,
    defaultReasoningEffort: efforts[0] ?? "medium",
    supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort, description: `${reasoningEffort} effort` })),
    ...extra,
  };
}

export function claudeConfig(extra: Partial<AgentConfig> = {}): AgentConfig {
  return {
    provider: "claude",
    displayName: "Claude",
    models: [
      model("opus", ["low", "medium", "high"], { isDefault: true, defaultReasoningEffort: "high" }),
      model("sonnet", ["low", "medium", "high"], { defaultReasoningEffort: "medium" }),
    ],
    model: "opus",
    effort: "high",
    permissionMode: "ask",
    capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true },
    ...extra,
  };
}

/** A Codex host that predates announcing compaction: `/compact` is not offered. */
export function codexConfig(extra: Partial<AgentConfig> = {}): AgentConfig {
  return {
    provider: "codex",
    displayName: "Codex",
    models: [model("gpt-5", ["low", "medium", "high"], { isDefault: true, defaultReasoningEffort: "medium" })],
    model: "gpt-5",
    effort: "medium",
    capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true },
    ...extra,
  };
}

type Welcome = Extract<RoomServerMessage, { type: "room.welcome" }>;

export function welcome(options: Partial<Omit<Welcome, "type">> = {}): RoomServerMessage {
  return {
    type: "room.welcome",
    roomId,
    selfId: hostPerson.id,
    participants: [hostPerson],
    activePrompt: null,
    queue: [],
    latestDiff: null,
    latestCheckpoint: null,
    collabHistory: [],
    agentConfig: claudeConfig(),
    ...options,
  };
}

export function queuedPrompt(promptId: string, text: string, by: RoomParticipant = hostPerson, extra: Partial<QueuedPrompt> = {}): QueuedPrompt {
  return { promptId, participantId: by.id, participantName: by.name, text, submittedAt: at(), ...extra };
}

export const promptStarted = (prompt: QueuedPrompt): RoomServerMessage => ({ type: "prompt.started", prompt });
export const promptQueued = (prompt: QueuedPrompt, position = 1): RoomServerMessage => ({ type: "prompt.queued", prompt, position });
export const participantJoined = (person: RoomParticipant): RoomServerMessage => ({ type: "participant.joined", participant: person });
export const agentConfigMessage = (config: AgentConfig): RoomServerMessage => ({ type: "agent.config", config });

export const agentEvent = (event: AgentEvent): RoomServerMessage => ({ type: "agent.event", event });
export const turnStarted = (turnId: string) => agentEvent({ type: "turn.started", threadId, turnId });
export const turnCompleted = (turnId: string) => agentEvent({ type: "turn.completed", threadId, turnId, status: "completed" });
export const reasoning = (turnId: string, itemId: string, text: string) => agentEvent({ type: "agent.reasoning.completed", threadId, turnId, itemId, text });
export const agentMessage = (turnId: string, itemId: string, text: string) => agentEvent({ type: "agent.message.completed", threadId, turnId, itemId, text });
export const commandStarted = (turnId: string, itemId: string, command: string) => agentEvent({ type: "command.started", threadId, turnId, itemId, command });
export const commandOutput = (turnId: string, itemId: string, text: string) => agentEvent({ type: "command.output", threadId, turnId, itemId, text });
export const commandExited = (turnId: string, itemId: string, exitCode: number | null = 0, output?: string) =>
  agentEvent({ type: "command.exited", threadId, turnId, itemId, exitCode, ...(output !== undefined ? { output } : {}) });

export const approvalRequested = (requestId: string | number, details: Record<string, unknown>, approvalKind = "command") =>
  agentEvent({ type: "approval.requested", requestId, approvalKind, details });

export function question(id: string, text: string, options: string[], extra: Partial<AgentQuestion> = {}): AgentQuestion {
  return { id, header: id, question: text, options: options.map((label) => ({ label, description: "" })), multiSelect: false, allowFreeform: false, ...extra };
}
export const inputRequested = (requestId: string, questions: AgentQuestion[]) => agentEvent({ type: "input.requested", requestId, toolUseId: `tool-${requestId}`, questions });
export const inputCancelled = (requestId: string) => agentEvent({ type: "input.cancelled", requestId });

/** A unified diff for `files`, in the shape the host's `git diff` reports. */
export function diffText(files: Array<{ path: string; before: string; after: string }>): string {
  return files.map(({ path, before, after }) => [
    `diff --git a/${path} b/${path}`,
    "index 111..222 100644",
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1 +1 @@",
    `-${before}`,
    `+${after}`,
  ].join("\n")).join("\n");
}

export function workspaceDiff(revision: string, files: WorkspaceDiffFile[], text = ""): RoomServerMessage {
  return { type: "workspace.diff", diff: { revision, text, truncated: false, createdAt: at(), files } };
}

export const contextUsage = (usedTokens: number, windowTokens: number) => agentEvent({ type: "context.usage", threadId, usedTokens, windowTokens });
export const roomUsage = (usage: ParticipantUsage[], promptLimit: number | null = null): RoomServerMessage => ({ type: "room.usage", usage, promptLimit });
