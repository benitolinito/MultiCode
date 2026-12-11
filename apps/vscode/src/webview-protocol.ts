import type { AgentInputAnswers, ApprovalDecision } from "@multicode/protocol";
import type { ChatSnapshot, TimelineItem } from "./chat-snapshot.js";

/**
 * The messages between the extension and the chat webview (`webview/main.ts`).
 * Type-only, so the webview bundle can import it without pulling in Node or
 * VS Code.
 */

/** A timeline item with its Markdown or diff already rendered to HTML by the extension. */
export type WebviewTimelineItem = TimelineItem & { markdownHtml?: string; diffHtml?: string; planHtml?: string };

export type WebviewState = Omit<ChatSnapshot, "timeline"> & { timeline: WebviewTimelineItem[] };

/** Extension → webview. */
export type HostToWebview =
  | { type: "state"; state: WebviewState }
  | { type: "insertMention"; file: string }
  | { type: "fileResults"; requestId?: number; files: string[] }
  | { type: "actionFailed"; action: "agentMode" };

/** Webview → extension. Fields are optional because the extension validates everything it receives. */
export type WebviewMessage =
  | { type: "ready" }
  | { type: "back" }
  | { type: "host" }
  | { type: "join"; token?: string }
  | { type: "stop" }
  | { type: "interrupt" }
  | { type: "undoTurn"; turnId?: string }
  | { type: "revertFile"; file?: string }
  | { type: "acceptFile"; file?: string }
  | { type: "fileSearch"; requestId?: number; query?: string }
  | { type: "submit"; text?: string; model?: string; effort?: string }
  | { type: "agentSettings"; model?: string; effort?: string }
  | { type: "queueUpdate"; promptId?: string; text?: string; model?: string; effort?: string }
  | { type: "queueRemove"; promptId?: string }
  | { type: "queueSteer"; promptId?: string }
  | { type: "agentMode"; mode?: string }
  | { type: "setRole"; participantIds?: string[]; capability?: string; grant?: boolean }
  | { type: "approval"; requestId?: string | number; decision?: ApprovalDecision }
  | { type: "input"; requestId?: string; answers?: AgentInputAnswers | null }
  | { type: "copyInvite" }
  | { type: "openOutput" }
  | { type: "reviewChanges" }
  | { type: "openPullRequest" }
  | { type: "setPromptLimit" }
  | { type: "openChangedFile"; file?: string }
  | { type: "openLink"; href?: string };
