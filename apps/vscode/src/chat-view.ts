import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import { agentPermissionModes, diffHeader, isApprovalDecision, maxPlanFeedbackChars, maxPromptImages, promptImageBudgetBytes, promptImageMediaTypes, type AgentInputAnswers, type PromptImage, type AgentPermissionMode, type RoomServerMessage, type WorkspaceDiff } from "@multicode/protocol";
import type { ApprovalDecision, ApprovalFileView, ApprovalScope, RoomAlert, UsageReport } from "@multicode/protocol";
import { ChatModel } from "./chat-model.js";
import { renderChatMarkdown, renderPlanMarkdown } from "./markdown.js";
import { errorText, notify } from "./notify.js";
import { escapeHtml, renderWorkspaceDiff } from "./syntax-highlight.js";
import type { ChatSnapshot, TimelineItem } from "./chat-snapshot.js";
import type { HostToWebview, WebviewMessage, WebviewState, WebviewTimelineItem } from "./webview-protocol.js";
import { iconMarkup } from "./webview/icons.js";

/**
 * An approval's patch files as one unified diff for renderWorkspaceDiff. A patch with no hunk (Codex sends a new or
 * deleted file's content as is) becomes one, so every line shows. Not capped: the event already fit one frame.
 */
export function approvalPatchSource(files: ApprovalFileView[] | undefined): string {
  return (files ?? []).flatMap((file) => {
    if (file.change !== "patch" || !file.diff) return [];
    const header = diffHeader(file.path, file.movePath ?? file.path);
    // Only an update is a unified diff: an added or deleted file's content may itself hold "@@ " lines.
    if (file.operation === "update" && /^@@ /m.test(file.diff)) return [`${header}\n${file.diff}`];
    const lines = file.diff.replace(/\n$/, "").split("\n"), count = lines.length;
    const [hunk, mark] = file.operation === "add" ? [`@@ -0,0 +1,${count} @@`, "+"] : file.operation === "delete" ? [`@@ -1,${count} +0,0 @@`, "-"] : [`@@ -1,${count} +1,${count} @@`, " "];
    return [`${header}\n${hunk}\n${lines.map((line) => mark + line).join("\n")}`];
  }).join("\n");
}

/** An accept's extras: the user allowed a request they couldn't see all of, or allowed it for the session. */
export type ApproveOptions = { acknowledgeTruncated?: true; scope?: ApprovalScope; feedback?: string; digest?: string };

export interface ChatActions {
  back(): void | Promise<void>;
  host(): void | Promise<void>;
  join(token?: string): void | Promise<void>;
  stop(): void | Promise<void>;
  interrupt(): void | Promise<void>;
  undoTurn(turnId: string): void | Promise<void>;
  /** Restore the files to before `turnId`: undo it and every later turn. */
  rewindTurn(turnId: string): void | Promise<void>;
  /** Take the conversation and the files back to before this prompt's turn, then put the prompt in the message box. */
  rewindToPrompt(promptId: string): void | Promise<void>;
  revertFile(file: string): void | Promise<void>;
  /** `hunk`: the `diffHunkId` the diff preview tagged the hunk with. */
  revertHunk(file: string, hunk: string): void | Promise<void>;
  /** `turnId` and `version`: the turn whose changes were shown, and which content of the file (WorkspaceDiffFile.version). */
  acceptFile(file: string, shown: { turnId?: string; version?: string }): void | Promise<void>;
  searchFiles(query: string): Promise<string[]>;
  /** `images`: pasted or dropped images, already shrunk by the webview to fit one prompt. */
  submit(text: string, settings: { model?: string; effort?: string }, images?: PromptImage[]): void | Promise<void>;
  updateAgentSettings(model: string, effort: string): void | Promise<void>;
  updateQueuedPrompt(promptId: string, text: string, settings: { model?: string; effort?: string }): void | Promise<void>;
  removeQueuedPrompt(promptId: string): void | Promise<void>;
  steerQueuedPrompt(promptId: string): void | Promise<void>;
  setAgentMode(mode: AgentPermissionMode): void | Promise<void>;
  setRole(participantIds: string[], capability: "prompter" | "reviewer", grant: boolean): void | Promise<void>;
  approve(requestId: string | number, decision: ApprovalDecision, options?: ApproveOptions): void | Promise<void>;
  answer(requestId: string, answers: AgentInputAnswers | null, digest?: string): void | Promise<void>;
  copyInvite(): void | Promise<void>;
  saveTranscript(): void | Promise<void>;
  openOutput(): void | Promise<void>;
  reviewChanges(): void | Promise<void>;
  resumeQueue(): void | Promise<void>;
  revokeGrants(): void | Promise<void>;
  openPullRequest(): void | Promise<void>;
  setPromptLimit(): void | Promise<void>;
  setSpendLimit(): void | Promise<void>;
  allowNewcomers(): void | Promise<void>;
  /** `participantIds`: one person's connections, from the People panel; none to pick from everyone. */
  handOff(participantIds?: string[]): void | Promise<void>;
  cancelHandoff(): void | Promise<void>;
  acceptHandoff(): void | Promise<void>;
  declineHandoff(): void | Promise<void>;
  openChangedFile(file: string): void | Promise<void>;
  openWorkspaceFile(reference: string): void | Promise<void>;
}

export class MultiCodeChatView implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewType = "multicode.chatView";

  private readonly model = new ChatModel();
  private view: vscode.WebviewView | undefined;
  private disposed = false;
  private pendingMention: string | undefined;
  /** Who pays for the room this window hosts. */
  private billing: ChatSnapshot["billing"];
  /** A handoff this window is part of, as the extension tracks it (see `setHandoff`). */
  private handoff: Pick<ChatSnapshot, "handoffTo" | "handoffOffer"> = {};
  /** The room this window hosts makes viewers of people it doesn't recognise. */
  private newcomersView = false;
  /** A rewound prompt to put back in the message box once the room says the agent forgot its turn. */
  private pendingRefill: { turnId: string; text: string } | undefined;
  /** HTML rendered for the retained timeline, by item and part, with the source it came from. */
  private rendered = new Map<string, { source: string; html: string }>();
  /** The source of each item part whose HTML the webview holds from the last state posted to it. */
  private posted = new Map<string, string>();
  /** When the last state was posted, how long that took, and the state waiting to be (see `publishSoon`). */
  private lastPublish = { at: -Infinity, took: 0 };
  private publishTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly actions: ChatActions,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    // Only the folders the page loads from: the webview bundle and its stylesheet, and the logo.
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "dist", "webview"), vscode.Uri.joinPath(this.extensionUri, "media")] };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((message: WebviewMessage) => void this.receive(message));
    view.onDidDispose(() => { if (this.view === view) this.view = undefined; });
    this.posted.clear();
    this.publish();
  }

  /** `billing`: who pays for a hosted room's prompts, shown to the host. */
  start(mode: "host" | "join", roomLabel?: string, billing?: ChatSnapshot["billing"]): void { this.billing = mode === "host" ? billing : undefined; this.handoff = {}; this.newcomersView = false; this.model.start(mode, roomLabel); this.publish(); }
  ready(roomLabel: string): void { this.model.ready(roomLabel); this.publish(); }
  reconnecting(): void { this.model.reconnecting(); this.publish(); }
  stopping(): void { this.model.stopping(); this.publish(); }
  /** `continuing`: the room carries on from here (a handoff taken up), so no Back to start until `continued`. */
  stopped(message?: string, continuing = false): void { this.pendingRefill = undefined; this.handoff = {}; this.model.stopped(message, continuing); this.publish(); }
  continued(): void { this.model.continued(); this.publish(); }
  reset(): void { this.pendingRefill = undefined; this.handoff = {}; this.model.reset(); this.publish(); }
  setNewcomersView(viewing: boolean): void { this.newcomersView = viewing; this.publish(); }
  /** The handoff under way from this host (`handoffTo`), or the offer made to this window (`handoffOffer`); `{}` when none. */
  setHandoff(handoff: Pick<ChatSnapshot, "handoffTo" | "handoffOffer">): void { this.handoff = handoff; this.publish(); }
  /** A line in the conversation from MultiCode itself, such as how a handoff went. */
  note(text: string, warning = false): void { this.model.note(text, warning); this.publish(); }
  fail(message: string): void { this.model.fail(message); this.publish(); }
  previewWorkspaceDiff(turnId: string, revision: number, diff: WorkspaceDiff): void { this.model.previewWorkspaceDiff(turnId, revision, diff); this.publishSoon(); }
  handle(message: RoomServerMessage): void { this.model.handle(message); this.refillFrom(message); this.publishSoon(); }

  /** Whether a room message needs the person using this window. Call before `handle`. */
  alertFor(message: RoomServerMessage): RoomAlert | undefined { return this.model.alertFor(message); }
  undoAuthor(turnId: string): string | undefined { return this.model.undoAuthor(turnId); }
  /** The turn a prompt started and its text, when a rewind to it is on offer. */
  rewindablePrompt(promptId: string): { turnId: string; text: string } | undefined { return this.model.rewindablePrompt(promptId); }
  /** Put a rewound prompt back in the message box, after any draft there. */
  fillComposer(text: string): void { this.post({ type: "fillComposer", text }); }
  /**
   * Put `text` back in the message box when the room reports the agent forgot `turnId`. A request that was sent is
   * not one that worked: a reviewer's goes to the host, which may refuse it or keep the conversation.
   */
  refillAfterRewind(turnId: string, text: string): void { this.pendingRefill = { turnId, text }; }
  cancelRefill(): void { this.pendingRefill = undefined; }
  private refillFrom(message: RoomServerMessage): void {
    const pending = this.pendingRefill;
    if (!pending || message.type !== "agent.event" || message.event.type !== "workspace.action.applied" || message.event.action !== "undo-turn") return;
    const event = message.event;
    if (event.conversation?.turnIds.includes(pending.turnId)) { this.pendingRefill = undefined; this.fillComposer(pending.text); }
    else if (event.turnId === pending.turnId && event.conversationKept !== undefined) this.pendingRefill = undefined;
  }
  usageReport(report?: UsageReport): UsageReport { return this.model.usageReport(report); }
  handoffCandidates(): ReturnType<ChatModel["handoffCandidates"]> { return this.model.handoffCandidates(); }

  /** True while the MultiCode sidebar is on screen. */
  get visible(): boolean { return Boolean(this.view?.visible); }
  /** Insert an @mention into the composer, holding it briefly in case the sidebar is still loading. */
  insertMention(file: string): void {
    this.pendingMention = file;
    setTimeout(() => { if (this.pendingMention === file) this.pendingMention = undefined; }, 3_000);
    this.post({ type: "insertMention", file });
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.publishTimer);
    this.view = undefined;
  }

  private async receive(message: WebviewMessage): Promise<void> {
    const reportSend = (sent: boolean) => {
      if ((message.type === "submit" || message.type === "queueUpdate") && typeof message.requestId === "number") {
        this.post({ type: "sendResult", action: message.type, requestId: message.requestId, sent });
      }
    };
    try {
      await this.dispatch(message);
      reportSend(true);
    } catch (error) {
      // Host actions run through the CLI and reject when it fails; say so rather than dropping it.
      void notify.error(`MultiCode: ${errorText(error)}`);
      // The webview already moved its picker to the mode that was not applied; have it show the real one.
      reportSend(false);
      if (message.type === "agentMode" || message.type === "setRole") this.post({ type: "actionFailed", action: message.type });
    }
  }

  private async dispatch(message: WebviewMessage): Promise<void> {
    switch (message.type) {
      case "ready":
        // A webview that (re)loaded holds no HTML, so it is sent everything again.
        this.posted.clear();
        this.publish();
        if (this.pendingMention) { this.post({ type: "insertMention", file: this.pendingMention }); this.pendingMention = undefined; }
        break;
      case "back": await this.actions.back(); this.model.reset(); this.publish(); break;
      case "host": await this.actions.host(); break;
      case "join": await this.actions.join(trimmed(message.token)); break;
      case "stop": await this.actions.stop(); break;
      case "interrupt": await this.actions.interrupt(); break;
      case "undoTurn": if (nonEmpty(message.turnId)) await this.actions.undoTurn(message.turnId); break;
      case "rewindTurn": if (nonEmpty(message.turnId)) await this.actions.rewindTurn(message.turnId); break;
      case "rewindToPrompt": if (nonEmpty(message.promptId)) await this.actions.rewindToPrompt(message.promptId); break;
      // A file's path and a prompt's id go on exactly as they are: ` a.ts` and `a.ts` are two files.
      case "revertFile": if (nonEmpty(message.file)) await this.actions.revertFile(message.file); break;
      case "revertHunk": if (nonEmpty(message.file) && typeof message.hunk === "string" && /^[A-Za-z0-9_-]{22}$/.test(message.hunk)) await this.actions.revertHunk(message.file, message.hunk); break;
      case "acceptFile": if (nonEmpty(message.file)) await this.actions.acceptFile(message.file, { ...(nonEmpty(message.turnId) ? { turnId: message.turnId } : {}), ...(nonEmpty(message.version) ? { version: message.version } : {}) }); break;
      case "fileSearch": {
        const files = await this.actions.searchFiles(String(message.query ?? "").slice(0, 200)).catch(() => []);
        this.post({ type: "fileResults", ...(typeof message.requestId === "number" ? { requestId: message.requestId } : {}), files });
        break;
      }
      case "copyInvite": await this.actions.copyInvite(); break;
      case "saveTranscript": await this.actions.saveTranscript(); break;
      case "openOutput": await this.actions.openOutput(); break;
      case "reviewChanges": await this.actions.reviewChanges(); break;
      case "resumeQueue": await this.actions.resumeQueue(); break;
      case "revokeGrants": await this.actions.revokeGrants(); break;
      case "openPullRequest": await this.actions.openPullRequest(); break;
      case "setPromptLimit": await this.actions.setPromptLimit(); break;
      case "setSpendLimit": await this.actions.setSpendLimit(); break;
      case "allowNewcomers": await this.actions.allowNewcomers(); break;
      case "handOff": {
        const ids = Array.isArray(message.participantIds) ? message.participantIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0) : [];
        await (ids.length ? this.actions.handOff(ids) : this.actions.handOff());
        break;
      }
      case "cancelHandoff": await this.actions.cancelHandoff(); break;
      case "acceptHandoff": await this.actions.acceptHandoff(); break;
      case "declineHandoff": await this.actions.declineHandoff(); break;
      case "openChangedFile": if (nonEmpty(message.file)) await this.actions.openChangedFile(message.file); break;
      case "openLink": {
        const href = trimmed(message.href);
        if (!href) break;
        try {
          // Workspace paths have no scheme, which strict `Uri.parse` rejects, so read it directly.
          const scheme = /^([A-Za-z][A-Za-z\d+.-]*):/.exec(href)?.[1]?.toLowerCase();
          if (scheme === "http" || scheme === "https" || scheme === "mailto") await vscode.env.openExternal(vscode.Uri.parse(href, true));
          else await this.actions.openWorkspaceFile(href);
        } catch {
          // Ignore malformed or unsupported links from rendered chat content.
        }
        break;
      }
      case "approval": {
        if ((typeof message.requestId !== "string" && typeof message.requestId !== "number") || !isApprovalDecision(message.decision)) break;
        this.model.approvalSubmitting(message.requestId); this.publish();
        // Both only mean something on an accept; feedback only on a decline (of a plan, which the host checks).
        const accept = message.decision === "accept";
        const feedback = message.decision === "decline" && typeof message.feedback === "string" ? message.feedback.trim() : "";
        if (feedback.length > maxPlanFeedbackChars) { this.model.approvalFailed(message.requestId, `the changes can be at most ${maxPlanFeedbackChars} characters`); this.publish(); break; }
        const options: ApproveOptions = { ...(accept && message.acknowledgeTruncated === true ? { acknowledgeTruncated: true } : {}), ...(accept && message.scope === "session" ? { scope: "session" } : {}), ...(feedback ? { feedback } : {}), ...(typeof message.digest === "string" ? { digest: message.digest } : {}) };
        try { await (Object.keys(options).length ? this.actions.approve(message.requestId, message.decision, options) : this.actions.approve(message.requestId, message.decision)); }
        catch (error) { this.model.approvalFailed(message.requestId, error instanceof Error ? error.message : String(error)); this.publish(); }
        break;
      }
      case "input": {
        if (!nonEmpty(message.requestId)) break;
        this.model.inputSubmitting(message.requestId); this.publish();
        try { await this.actions.answer(message.requestId, message.answers ?? null, typeof message.digest === "string" ? message.digest : undefined); }
        catch (error) { this.model.inputFailed(message.requestId, error instanceof Error ? error.message : String(error)); this.publish(); }
        break;
      }
      case "submit": {
        const text = trimmed(message.text);
        const settings = agentSettings(message);
        const images = webviewImages(message.images);
        if (text) await (images ? this.actions.submit(text, settings, images) : this.actions.submit(text, settings));
        break;
      }
      case "agentSettings": {
        const { model, effort } = agentSettings(message);
        if (model && effort) await this.actions.updateAgentSettings(model, effort);
        break;
      }
      case "queueUpdate": {
        const text = trimmed(message.text);
        if (nonEmpty(message.promptId) && text) await this.actions.updateQueuedPrompt(message.promptId, text, agentSettings(message));
        break;
      }
      case "queueRemove": if (nonEmpty(message.promptId)) await this.actions.removeQueuedPrompt(message.promptId); break;
      case "queueSteer": if (nonEmpty(message.promptId)) await this.actions.steerQueuedPrompt(message.promptId); break;
      case "agentMode":
        if (agentPermissionModes.includes(message.mode as AgentPermissionMode)) await this.actions.setAgentMode(message.mode as AgentPermissionMode);
        break;
      case "setRole": {
        const ids = Array.isArray(message.participantIds) ? message.participantIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0) : [];
        if (ids.length && (message.capability === "prompter" || message.capability === "reviewer") && typeof message.grant === "boolean") await this.actions.setRole(ids, message.capability, message.grant);
        break;
      }
    }
  }

  /**
   * For what the room sends, which may come faster than it can be shown: at once when the last state went out a while
   * ago, otherwise together with whatever else arrives until then. A state that takes long to render waits longer, so
   * that a busy room leaves most of the extension host's time to the other extensions in the window.
   */
  private publishSoon(): void {
    if (this.publishTimer) return;
    const wait = this.lastPublish.at + Math.min(1_000, Math.max(33, this.lastPublish.took * 4)) - performance.now();
    if (wait <= 0) this.publish();
    else this.publishTimer = setTimeout(() => this.publish(), wait);
  }

  private publish(): void {
    clearTimeout(this.publishTimer);
    this.publishTimer = undefined;
    if (this.disposed || !this.view) return;
    const started = performance.now();
    const state = this.model.snapshot();
    // Every room message publishes, so an item is rendered again only when its source changed, and its HTML is
    // posted again only when the webview does not hold it from the last state. The caches keep only what this
    // timeline still holds.
    const rendered = new Map<string, { source: string; html: string }>();
    const withHtml = (item: TimelineItem, field: "markdownHtml" | "diffHtml" | "planHtml", key: string, source: string, renderer: (source: string) => string): WebviewTimelineItem => {
      const cached = this.rendered.get(key);
      const html = cached?.source === source ? cached.html : renderedOrPlain(renderer, source);
      const held = this.posted.get(key) === source;
      rendered.set(key, { source, html });
      return held ? { ...item, sameHtml: true } : { ...item, [field]: html };
    };
    const renderedState: WebviewState = {
      ...state,
      ...(this.billing && state.mode === "host" ? { billing: { ...this.billing } } : {}),
      ...(this.newcomersView && state.mode === "host" ? { newcomersView: true as const } : {}),
      ...(this.handoff.handoffTo && state.mode === "host" ? { handoffTo: this.handoff.handoffTo } : {}),
      ...(this.handoff.handoffOffer && state.mode === "join" ? { handoffOffer: { from: this.handoff.handoffOffer.from } } : {}),
      timeline: state.timeline.map((item) => {
        if (item.kind === "user" || item.kind === "assistant" || item.kind === "reasoning") {
          return withHtml(item, "markdownHtml", `markdown:${item.id}`, item.text, renderChatMarkdown);
        }
        if (item.kind === "diff") return withHtml(item, "diffHtml", `diff:${item.id}`, item.text, (text) => renderWorkspaceDiff(text));
        if (item.kind === "approval" && item.approval?.plan) return withHtml(item, "planHtml", `plan:${item.id}`, item.approval.plan, renderPlanMarkdown);
        // A Codex patch an approval would apply, through the same renderer as the turn's diff; shown while it is open.
        const patches = item.kind === "approval" && item.status === "pending" ? approvalPatchSource(item.approval?.files) : "";
        if (patches) return withHtml(item, "diffHtml", `patch:${item.id}`, patches, (text) => renderWorkspaceDiff(text, Number.MAX_SAFE_INTEGER));
        return item;
      }),
    };
    this.rendered = rendered;
    this.posted = new Map([...rendered].map(([key, { source }]) => [key, source]));
    // A badge means "this needs you": approvals and questions only someone who may answer them can settle.
    const waiting = state.canApprove ? state.timeline.filter((item) => (item.kind === "approval" || item.kind === "input") && item.status === "pending").length : 0;
    this.view.badge = state.connection === "connected" && waiting > 0
      ? { value: waiting, tooltip: `${waiting} ${waiting === 1 ? "request waits" : "requests wait"} for a decision` }
      : undefined;
    this.post({ type: "state", state: renderedState });
    const at = performance.now();
    this.lastPublish = { at, took: at - started };
  }

  private post(message: HostToWebview): void {
    void this.view?.webview.postMessage(message);
  }

  private html(webview: vscode.Webview): string {
    const nonce = randomBytes(18).toString("base64");
    const squareLogoUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "multicode-square.svg"));
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "dist", "webview", "chat.js"));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "dist", "webview", "chat.css"));
    const csp = [
      "default-src 'none'",
      // No inline styles: the page's own come from its stylesheet, and the script sets styles through the CSSOM.
      `style-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
      `font-src ${webview.cspSource}`,
      // data: for the thumbnails of images attached to a prompt; they never leave the webview but as base64.
      `img-src ${webview.cspSource} data:`,
    ].join("; ");
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <title>MultiCode</title>
  <link rel="stylesheet" href="${styleUri.toString()}">
</head>
<body data-logo="${squareLogoUri.toString()}">
  <div id="app">
    <header>
      <div class="room-mark">
        <svg viewBox="0 0 24 24" fill="none" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path stroke="var(--accent)" d="M9.75 4.9 3.94 10.7a1.88 1.88 0 0 0 0 2.62l5.81 5.8 3.75-3.74"/>
          <path stroke="currentColor" d="m14.25 4.9 5.81 5.8a1.88 1.88 0 0 1 0 2.62l-5.81 5.8"/>
        </svg>
        <span id="dot" class="status" role="img" aria-label="Not connected"></span>
      </div>
      <div class="title"><span id="agentName" class="agent-name"></span><span id="room" class="room">MultiCode</span></div>
      <button id="people" class="people-button" type="button" aria-haspopup="dialog" aria-expanded="false" aria-controls="peoplePanel"></button>
      <div id="peoplePanel" class="people-panel" role="dialog" aria-label="People in this room" hidden></div>
      <div class="tools">
        <button id="back" class="icon" title="Back to start" aria-label="Back to start">${iconMarkup("back")}</button>
        <button id="copy" class="icon" title="Invite a teammate" aria-label="Invite a teammate">${iconMarkup("invite")}<span>Invite</span></button>
        <button id="more" class="icon" aria-label="Room actions" title="Room actions" aria-haspopup="dialog" aria-expanded="false" aria-controls="roomActions">${iconMarkup("more")}</button>
        <div id="roomActions" role="dialog" aria-label="Room actions" hidden>
          <button id="find" class="ghost">${iconMarkup("search")}Find in conversation</button>
          <button id="output" class="ghost">${iconMarkup("logs")}Open logs</button>
          <button id="stop" class="ghost">${iconMarkup("stop")}<span id="stopLabel">Stop room</span></button>
        </div>
      </div>
    </header>
    <div id="findbar" class="findbar" role="search" hidden>
      <span class="findbar-icon" aria-hidden="true">${iconMarkup("search")}</span>
      <input id="findInput" type="text" placeholder="Find in conversation" aria-label="Find in conversation" spellcheck="false" autocomplete="off">
      <span id="findCount" class="find-count num" role="status" aria-live="polite"></span>
      <button id="findPrevious" class="icon" type="button" title="Previous match (Shift+Enter)" aria-label="Previous match">${iconMarkup("up")}</button>
      <button id="findNext" class="icon" type="button" title="Next match (Enter)" aria-label="Next match">${iconMarkup("down")}</button>
      <button id="findClose" class="icon" type="button" title="Close (Escape)" aria-label="Close find">${iconMarkup("x")}</button>
    </div>
    <div id="reconnecting" role="status" hidden>Reconnecting…</div>
    <main id="conversation" aria-label="Conversation"></main>
    <div id="announcer" class="sr-only" role="status" aria-live="polite"></div>
    <footer>
      <div id="status" class="agent-status" hidden></div>
      <button id="pending" class="pending-pill" type="button"></button>
      <div id="plan" class="plan-tray" aria-label="Tasks"></div>
      <div id="queue" aria-label="Up next"></div>
      <div id="composer" class="composer">
        <div id="mentions" class="mentions" role="listbox" aria-label="Files to mention" hidden></div>
        <div id="commands" class="mentions commands" role="listbox" aria-label="Room commands" hidden></div>
        <div id="usagePanel" class="mentions usage-panel" role="dialog" aria-label="Usage in this room" hidden></div>
        <div id="attachments" class="attachments" aria-label="Attached images" hidden></div>
        <textarea id="prompt" rows="1" placeholder="Ask the agent or describe a change…" aria-label="Prompt" aria-autocomplete="list" aria-controls="mentions commands"></textarea>
        <div class="composerbar">
          <button id="mention" class="icon mention-button" type="button" title="Mention a file (@)" aria-label="Mention a file">${iconMarkup("mention")}</button>
          <button id="commandsButton" class="icon mention-button" type="button" title="Room commands (/)" aria-label="Room commands" aria-haspopup="listbox">${iconMarkup("slash")}</button>
          <span id="watchingNote" class="watching-note" hidden></span>
          <span class="model-group" id="modelGroup">
            <label class="picker" id="modelPicker"><select id="model" aria-label="Model"></select>${iconMarkup("down")}</label>
            <label class="picker effort" id="effortPicker"><select id="effort" aria-label="Reasoning level"></select>${iconMarkup("down")}</label>
          </span>
          <button id="usageChip" class="usage-chip" type="button" aria-haspopup="dialog" hidden>${iconMarkup("gauge")}<span id="usageText"></span></button>
          <span id="contextChip" class="context-chip num" role="img" hidden></span>
          <span class="spacer"></span>
          <label class="picker mode" id="modePicker"><span id="modeIcon" class="picker-icon"></span><select id="agentMode" aria-label="Approval mode"></select></label>
          <button id="send" class="send" title="Send (Enter)" aria-label="Send prompt">${iconMarkup("send")}</button>
        </div>
      </div>
    </footer>
  </div>
  <script nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
  }
}

/** An item's HTML, or its text as it was written if that fails: one item must never keep the rest of the room off the screen. */
function renderedOrPlain(renderer: (source: string) => string, source: string): string {
  try { return renderer(source); } catch { return `<pre>${escapeHtml(source)}</pre>`; }
}

/*
 * The webview's messages are checked field by field: a field the type says is a string may hold anything, and a
 * number's missing trim() would throw instead of the message being ignored.
 */
const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.length > 0;
/** A string field without its surrounding space, or undefined when it is not a string or only space. */
const trimmed = (value: unknown): string | undefined => typeof value === "string" ? value.trim() || undefined : undefined;
/** The model and effort a message names, each only when it is a non-blank string. */
function agentSettings(message: { model?: unknown; effort?: unknown }): { model?: string; effort?: string } {
  const model = trimmed(message.model), effort = trimmed(message.effort);
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/** The images a webview message carries, if they are what a prompt may take; anything else is dropped. */
export function webviewImages(value: unknown): PromptImage[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const images = value.slice(0, maxPromptImages).filter((image): image is PromptImage => {
    const candidate = image as Partial<PromptImage> | null;
    return typeof candidate?.data === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(candidate.data)
      && (promptImageMediaTypes as readonly string[]).includes(candidate.mediaType ?? "");
  }).map((image) => ({ mediaType: image.mediaType, data: image.data }));
  const total = images.reduce((sum, image) => sum + image.data.length, 0);
  return images.length && total <= promptImageBudgetBytes ? images : undefined;
}
