import type { AgentInputAnswers, ApprovalDecision } from "@multicode/protocol";
import type { ChatSnapshot, TimelineItem } from "./chat-snapshot.js";

/**
 * The messages between the extension and the chat webview (`webview/main.ts`).
 * Type-only, so the webview bundle can import it without pulling in Node or
 * VS Code.
 */

/**
 * A timeline item with its Markdown or diff already rendered to HTML by the extension. `sameHtml` stands in for the
 * HTML when it is unchanged since the last state posted: the webview takes it from that state's item with the same id.
 */
export type WebviewTimelineItem = TimelineItem & { markdownHtml?: string; diffHtml?: string; planHtml?: string; sameHtml?: true };

export type WebviewState = Omit<ChatSnapshot, "timeline"> & { timeline: WebviewTimelineItem[] };

/** Extension → webview. */
export type HostToWebview =
  | { type: "state"; state: WebviewState }
  | { type: "insertMention"; file: string }
  /** A rewound prompt, back in the message box to edit and send again. */
  | { type: "fillComposer"; text: string }
  | { type: "fileResults"; requestId?: number; files: string[] }
  | { type: "sendResult"; action: "submit" | "queueUpdate"; requestId: number; sent: boolean }
  | { type: "actionFailed"; action: "agentMode" | "setRole" };

/** Webview → extension. Fields are optional because the extension validates everything it receives. */
export type WebviewMessage =
  | { type: "ready" }
  | { type: "back" }
  | { type: "host" }
  | { type: "join"; token?: string | undefined }
  | { type: "stop" }
  | { type: "interrupt" }
  | { type: "undoTurn"; turnId?: string | undefined }
  | { type: "rewindTurn"; turnId?: string | undefined }
  | { type: "rewindToPrompt"; promptId?: string | undefined }
  | { type: "revertFile"; file?: string | undefined }
  | { type: "revertHunk"; file?: string | undefined; hunk?: string | undefined }
  | { type: "acceptFile"; file?: string | undefined; turnId?: string | undefined; version?: string | undefined }
  | { type: "fileSearch"; requestId?: number | undefined; query?: string | undefined }
  | { type: "submit"; requestId?: number | undefined; text?: string | undefined; model?: string | undefined; effort?: string | undefined; images?: unknown }
  | { type: "agentSettings"; model?: string | undefined; effort?: string | undefined }
  | { type: "queueUpdate"; requestId?: number | undefined; promptId?: string | undefined; text?: string | undefined; model?: string | undefined; effort?: string | undefined }
  | { type: "queueRemove"; promptId?: string | undefined }
  | { type: "queueSteer"; promptId?: string | undefined }
  | { type: "agentMode"; mode?: string | undefined }
  | { type: "setRole"; participantIds?: string[] | undefined; capability?: string | undefined; grant?: boolean | undefined }
  /**
   * `acknowledgeTruncated`: the user confirmed allowing a request they couldn't see all of. `scope: "session"`: "Allow for
   * this session". `feedback`: with a decline of a plan, the changes asked for ("Request changes").
   */
  | { type: "approval"; requestId?: string | number | undefined; decision?: ApprovalDecision | undefined; acknowledgeTruncated?: boolean | undefined; scope?: string | undefined; feedback?: string | undefined; digest?: string | undefined }
  | { type: "input"; requestId?: string | undefined; answers?: AgentInputAnswers | null | undefined; digest?: string | undefined }
  | { type: "copyInvite" }
  | { type: "saveTranscript" }
  | { type: "openOutput" }
  | { type: "reviewChanges" }
  | { type: "resumeQueue" }
  | { type: "revokeGrants" }
  | { type: "openPullRequest" }
  | { type: "setPromptLimit" }
  | { type: "setSpendLimit" }
  /** Host: hand the room to one of these connections (one person's), or pick whom when there are none. */
  | { type: "allowNewcomers" }
  | { type: "handOff"; participantIds?: string[] | undefined }
  | { type: "cancelHandoff" }
  | { type: "acceptHandoff" }
  | { type: "declineHandoff" }
  | { type: "openChangedFile"; file?: string | undefined }
  | { type: "openLink"; href?: string | undefined };
