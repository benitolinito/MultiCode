import path from "node:path";
import * as vscode from "vscode";
import { RoomClient, type RoomClientFatalInfo, type RoomClientNotice, type RoomClientStatus } from "@multicode/room-client";
import { hostingClientFeatures, newRejoinIdentity, openContent, parseInvite, productVersion, rejoinPublicKey, workspaceDiffSchema, type RejoinIdentity, type SealedContent } from "@multicode/protocol";
import type {
  AgentInputAnswers,
  ApprovalDecision,
  ApprovalScope,
  CollaborationEvent,
  PromptImage,
  ProtocolCapability,
  RoomClientMessage,
  RoomServerMessage,
  WorkspaceAction,
  WorkspaceDiff,
} from "@multicode/protocol";
import { gitDiffArgs, gitRaw, MirrorReceiver, readMirrorState, type MirroredWorkspaceState } from "@multicode/workspace";
import { plainNotice, unreachableMessage } from "./notice.js";
import { manageTrustAction, MirrorChangeWarnings, nullSeparatedPaths, reviewChangesAction } from "./workspace-trust.js";

/** What the host sends about a room handoff (see transfer.ts): only to a client that said it can take a room over. */
export type TransferServerMessage = Extract<RoomServerMessage, { type: "room.transfer.offer" | "room.transfer.chunk" | "room.transfer.cancelled" }>;

/** A synchronized mirror, with a note for the status bar when the checkpoint changed control files in an untrusted mirror. */
export type SynchronizedWorkspace = MirroredWorkspaceState & { controlFilesNote?: string };

const hostAwayMessage = (waitMs?: number) => waitMs
  ? `Host connection interrupted; the room waits up to ${Math.max(1, Math.round(waitMs / 60_000))} min for the host to come back`
  : "Host connection interrupted; waiting for it to resume";

/**
 * Thin room client for shared agent sessions.
 *
 * Workspace editing intentionally does not pass through this bridge. The host
 * owns the coding workspace; participants share prompts, agent activity,
 * approvals, and read-only agent previews only.
 *
 * The connection itself (handshake, reconnects, fatal errors) is the shared
 * `RoomClient`; this bridge adds what VS Code needs on top of it: agent
 * previews, the participant's workspace mirror, and editor notifications.
 */
const noPreviewText = "The agent has not produced a preview yet.";

export class CollaborationBridge implements vscode.Disposable {
  private readonly statusChanged = new vscode.EventEmitter<"connecting" | "connected" | "reconnecting" | "disconnected">();
  readonly onDidChangeStatus = this.statusChanged.event;

  private readonly previewChanged = new vscode.EventEmitter<vscode.Uri>();
  private readonly previewUri = vscode.Uri.parse("multicode-preview:/Agent changes.patch");
  private previewText = noPreviewText;
  private readonly disposables: vscode.Disposable[];

  private room: RoomClient | undefined;
  private relayUrl = "";
  private inviteToken = "";
  private displayName = "";
  private requestedRole: "viewer" | "participant" = "participant";
  /** Whether this connection told the host it can take the room over (see `connect`). */
  private hostTransfer = false;
  /** The key the host admits this connection under; a handoff's answer is signed with it. One per `connect`. */
  private identity: RejoinIdentity | undefined;
  /** The room code of the invite this client joined with, for a handoff's keys. */
  private inviteCode = "";
  /** Sent to the host only, so it can credit this person as a co-author in pull requests. */
  private author: { name: string; email: string } | undefined;
  private welcomed = false;
  private latestPreviewRevision = 0;
  private latestPreviewTurn = "";
  /** The room's mirror ID, set on the welcome; empty until then. */
  private roomId = "";
  /** The ID the invite's room code gives (as hosts derive it), which names the mirror. */
  private inviteRoomId = "";
  /** The relay or direct host address the invite reaches the room at, which also names the mirror. */
  private inviteOrigin = "";
  /** Whether this client keeps a local mirror of the host workspace (participants); the host's own extension does not. */
  private mirrorWorkspace = true;
  /** Receives workspace checkpoints into the participant mirror; present when there is a data directory to mirror into. */
  private readonly mirror: MirrorReceiver | undefined;
  /** The commit the mirror held before the checkpoint being applied, for the control-file check. */
  private previousMirrorCommit: string | undefined;
  private readonly mirrorWarnings = new MirrorChangeWarnings();

  constructor(
    private readonly onRoomMessage?: (message: RoomServerMessage) => void,
    private readonly onAgentPreview?: (turnId: string, revision: number, diff: WorkspaceDiff) => void,
    private readonly onWorkspaceSynchronized?: (workspace: SynchronizedWorkspace) => void | Promise<void>,
    private readonly workspaceDataDirectory?: string,
    private readonly onDiagnostic?: (event: string, details: Record<string, unknown>) => void,
    private readonly onFatalRoomError?: (message: string, info?: RoomClientFatalInfo) => void | Promise<void>,
    /** The host's handoff messages, which go nowhere else (not to the chat). */
    private readonly onTransfer?: (message: TransferServerMessage) => void,
  ) {
    this.mirror = workspaceDataDirectory
      ? new MirrorReceiver({
        dataDirectory: workspaceDataDirectory,
        roomId: () => this.roomId || undefined,
        checkpointKey: () => this.room?.contentKeys.checkpoint,
        origin: () => this.inviteOrigin || undefined,
        send: (message) => this.send(message),
        onApplied: (workspace) => this.mirrorApplied(workspace),
        onDiagnostic: (event, details) => this.diagnostic(event, details),
        // Windowed transfers: progress goes only to hosts whose `start` carries a transfer ID.
        // `have` lets hosts that read it send thin bundles; older hosts strip it and send full ones.
        features: { windowed: true, have: true, skipUnchanged: true },
      })
      : undefined;
    this.disposables = [
      this.previewChanged,
      vscode.workspace.registerTextDocumentContentProvider("multicode-preview", {
        onDidChange: this.previewChanged.event,
        provideTextDocumentContent: () => this.previewText,
      }),
    ];
  }

  /**
   * Join a room. `relayUrl` is the relay base (or a direct host base such as
   * `ws://192.168.1.5:7337`); `inviteToken` is `CODE.secret`. `role`
   * defaults to participant; `mirrorWorkspace` (default true) advertises
   * workspace-mirror-v1 and requests workspace checkpoints. `hostTransfer`
   * tells the host this window can take the room over (`clientFeature.hostTransfer`),
   * so it may be offered a handoff; the host's own window never says so.
   */
  connect(
    relayUrl: string,
    inviteToken: string,
    name: string,
    options: { role?: "viewer" | "participant"; mirrorWorkspace?: boolean; hostTransfer?: boolean } = {},
  ): void {
    const requestedRole = options.role ?? "participant";
    const mirrorWorkspace = options.mirrorWorkspace ?? true;
    const hostTransfer = requestedRole === "participant" && options.hostTransfer === true;
    if (
      this.relayUrl === relayUrl
      && this.inviteToken === inviteToken
      && this.displayName === name
      && this.requestedRole === requestedRole
      && this.mirrorWorkspace === mirrorWorkspace
      && this.hostTransfer === hostTransfer
      && this.room && !this.room.closed
    ) return;

    this.room?.close();
    const invite = parseInvite(inviteToken, relayUrl);
    this.relayUrl = relayUrl;
    this.inviteToken = inviteToken;
    this.displayName = name;
    this.requestedRole = requestedRole;
    this.mirrorWorkspace = mirrorWorkspace;
    this.hostTransfer = hostTransfer;
    this.identity = newRejoinIdentity();
    this.inviteCode = invite.code;
    this.latestPreviewRevision = 0;
    this.latestPreviewTurn = "";
    this.welcomed = false;
    this.roomId = "";
    this.inviteRoomId = invite.code.replace("-", "");
    this.inviteOrigin = invite.baseUrl;
    this.resetCheckpointTransfer();
    this.diagnostic("connection.requested", { relay: this.safeRelayLabel(invite.baseUrl), room: invite.code, role: requestedRole, mirrorWorkspace });
    this.room = new RoomClient({
      invite,
      hello: {
        name,
        ...(this.author ? { author: this.author } : {}),
        requestedRole,
        protocolCapabilities: this.protocolCapabilities(),
        rejoin: this.identity,
        ...(hostTransfer ? { client: { features: [...hostingClientFeatures] } } : {}),
      },
      clientVersion: productVersion,
      onMessage: (message, bytes) => this.receive(message, bytes),
      onStatus: (status) => this.connectionStatus(status),
      onNotice: (notice) => this.connectionNotice(notice),
      onFatal: (message, info) => this.fatalRoomError(message, info),
      onError: (error) => this.messageFailed(error),
      onDiagnostic: (event, details) => this.diagnostic(event, details),
    });
    this.room.start();
  }

  setAuthor(author: { name: string; email: string } | undefined): void {
    this.author = author;
  }

  /**
   * What a handoff to this window needs from its connection: the room code it joined with and the key the host
   * admitted it under. Undefined unless it is connected and told the host it can take the room over.
   */
  get transferIdentity(): { code: string; identity: RejoinIdentity } | undefined {
    return this.hostTransfer && this.identity && this.room && !this.room.closed ? { code: this.inviteCode, identity: this.identity } : undefined;
  }

  /** The key this window's connection proves itself with (`rejoinPublicKey`), or undefined when there is no connection. */
  get rejoinKey(): string | undefined { return this.identity && this.room && !this.room.closed ? rejoinPublicKey(this.identity) : undefined; }

  /** A handoff message for the host (`room.transfer.*`), on this connection only. False when it isn't admitted. */
  sendTransfer(message: RoomClientMessage): boolean {
    return message.type.startsWith("room.transfer.") && this.send(message);
  }

  disconnect(): void {
    this.inviteToken = "";
    this.relayUrl = "";
    this.displayName = "";
    this.hostTransfer = false;
    this.identity = undefined;
    this.inviteCode = "";
    this.welcomed = false;
    this.roomId = "";
    this.resetCheckpointTransfer();
    const room = this.room;
    this.room = undefined;
    room?.close();
    // The last room's preview belongs to it: the next room starts with none.
    if (this.previewText !== noPreviewText) {
      this.previewText = noPreviewText;
      this.latestPreviewRevision = 0;
      this.latestPreviewTurn = "";
      this.previewChanged.fire(this.previewUri);
      void vscode.commands.executeCommand("setContext", "multicode.hasPreview", false);
    }
    this.statusChanged.fire("disconnected");
  }

  dispose(): void {
    this.disconnect();
    this.statusChanged.dispose();
    for (const disposable of this.disposables) disposable.dispose();
  }

  async showPreview(): Promise<void> {
    await vscode.window.showTextDocument(this.previewUri, { preview: false, viewColumn: vscode.ViewColumn.Beside });
  }

  sendPrompt(text: string, settings: { model?: string; effort?: string } = {}, images?: PromptImage[]): boolean {
    const promptId = crypto.randomUUID();
    if (!this.send({ type: "prompt.submit", promptId, text, ...settings, ...(images?.length ? { images } : {}) })) return false;
    this.diagnostic("queue.prompt_submitted", { promptId, model: settings.model, effort: settings.effort, textLength: text.length, images: images?.length ?? 0 });
    return true;
  }

  updateAgentSettings(model: string, effort: string): boolean {
    if (!model || !effort || !this.send({ type: "agent.settings.update", model, effort })) return false;
    this.diagnostic("agent.settings_update_sent", { model, effort });
    return true;
  }

  updateQueuedPrompt(promptId: string, text: string, settings: { model?: string; effort?: string } = {}): boolean {
    if (!this.send({ type: "prompt.update", promptId, text, ...settings })) return false;
    this.diagnostic("queue.prompt_update_sent", { promptId, model: settings.model, effort: settings.effort, textLength: text.length });
    return true;
  }

  removeQueuedPrompt(promptId: string): boolean {
    if (!this.send({ type: "prompt.remove", promptId })) return false;
    this.diagnostic("queue.prompt_remove_sent", { promptId });
    return true;
  }

  steerQueuedPrompt(promptId: string): boolean {
    if (!this.send({ type: "prompt.steer", promptId })) return false;
    this.diagnostic("queue.prompt_steer_sent", { promptId });
    return true;
  }

  /** Ask the host to stop the active turn; the host checks the prompter capability. */
  requestInterrupt(): boolean {
    if (!this.send({ type: "agent.interrupt.request" })) return false;
    this.diagnostic("agent.interrupt_request_sent", {});
    return true;
  }

  /** Send an undo, revert, or accept request to the host inside the encrypted session. */
  sendWorkspaceAction(action: WorkspaceAction): boolean {
    if (!this.welcomed || !this.send({ type: "workspace.action", action })) return false;
    this.diagnostic("workspace.action_sent", { action: action.action });
    return true;
  }

  /**
   * `acknowledgeTruncated`: the user confirmed allowing a request that arrived cut; the host refuses that accept without it.
   * `scope: "session"`: allow the command for the session too, when the request offered it; older hosts do a plain accept.
   * `feedback`: a declined plan sent back with changes; offered only when the host lists `hostFeature.planFeedback`.
   * `digest`: the request the person was shown (`decisionDigest`); an answer without one isn't sent.
   */
  resolveApproval(requestId: string | number, decision: ApprovalDecision, options: { acknowledgeTruncated?: true; scope?: ApprovalScope; feedback?: string; digest?: string } = {}): boolean {
    const acknowledged = decision === "accept" && options.acknowledgeTruncated === true, session = decision === "accept" && options.scope === "session";
    const feedback = decision === "decline" ? options.feedback?.trim() : undefined;
    if (!this.send({ type: "approval.resolve", requestId, decision, ...(acknowledged ? { acknowledgeTruncated: true as const } : {}), ...(session ? { scope: "session" as const } : {}), ...(feedback ? { feedback } : {}), ...(options.digest ? { digest: options.digest } : {}) })) return false;
    this.diagnostic("approval.response_sent", { requestId, decision });
    return true;
  }

  resolveInput(requestId: string, answers: AgentInputAnswers | null, digest?: string): boolean {
    if (!this.welcomed || !this.send({ type: "input.resolve", requestId, answers, ...(digest ? { digest } : {}) })) return false;
    this.diagnostic("input.response_sent", { requestId, cancelled: answers === null, answerFields: answers ? Object.keys(answers).length : 0 });
    return true;
  }

  /** Seal and send a message to the host. False until the host has admitted this connection. */
  private send(message: RoomClientMessage): boolean {
    return this.room?.send(message) ?? false;
  }

  private protocolCapabilities(): ProtocolCapability[] {
    return [
      "agent-config-v1",
      "generic-tools-v1",
      "structured-input-v1",
      ...(this.mirrorWorkspace && this.workspaceDataDirectory ? ["workspace-mirror-v1" as const] : []),
    ];
  }

  private connectionStatus(status: RoomClientStatus): void {
    if (status === "closed") return;
    if (status === "reconnecting") {
      this.welcomed = false;
      this.resetCheckpointTransfer();
    }
    this.statusChanged.fire(status);
  }

  private connectionNotice(notice: RoomClientNotice): void {
    if (notice.kind === "host-away") {
      this.resetCheckpointTransfer();
      this.notifyRoomMessage({ type: "room.error", message: hostAwayMessage(notice.waitMs) });
    } else if (notice.kind === "host-back") {
      this.mirror?.hostBack();
    } else if (notice.kind === "unreachable") {
      // Once the room has answered, the connection status says it. The host's own loopback address is on this machine: no network to check.
      if (!this.roomId && !new URL(this.relayUrl).pathname.startsWith("/host-ui/")) this.notifyRoomMessage({ type: "room.error", message: unreachableMessage(this.inviteOrigin) });
    } else if (notice.kind === "error") {
      this.notifyRoomMessage({ type: "room.error", message: notice.message });
    }
  }

  private messageFailed(error: Error): void {
    this.diagnostic("room.message_failed", { message: error.message });
    console.error(`MultiCode could not apply a room event: ${error.message}`);
    if (/workspace checkpoint|workspace mirror|shared workspace/i.test(error.message)) {
      this.resetCheckpointTransfer();
      void vscode.window.showErrorMessage(`MultiCode could not synchronize the shared workspace: ${plainNotice(error.message)}`);
    }
  }

  private resetCheckpointTransfer(): void {
    this.mirror?.reset();
  }

  /** The mirror receiver for an incoming transfer; without one, no checkpoint was ever requested. */
  private checkpointReceiver(): MirrorReceiver {
    if (!this.mirror) throw new Error("Received an unexpected workspace checkpoint");
    return this.mirror;
  }

  private async receive(message: RoomServerMessage, bytes: number): Promise<void> {
    if (message.type === "room.transfer.offer" || message.type === "room.transfer.chunk" || message.type === "room.transfer.cancelled") {
      // Chunks are the room's files and credentials, sealed for this window alone: never logged, only passed on.
      if (message.type !== "room.transfer.chunk") this.diagnostic("room.transfer_received", { type: message.type });
      if (this.hostTransfer) this.onTransfer?.(message);
      return;
    }
    if (message.type !== "agent.event" || !message.event.type.endsWith(".delta")) {
      this.diagnostic("room.message_received", { type: message.type, eventType: message.type === "agent.event" ? message.event.type : undefined, bytes });
    }
    this.notifyRoomMessage(message);
    if (message.type === "room.welcome") {
      this.welcomed = true;
      // The mirror is named after the room this person was invited to, never the ID the host sends: another host
      // could send the ID of a room it knows the code of, and have this mirror opened as that room's workspace.
      this.roomId = this.inviteRoomId;
      if (message.roomId.toLowerCase() !== this.inviteRoomId.toLowerCase()) this.diagnostic("room.welcome_room_mismatch", { roomId: message.roomId, invited: this.inviteRoomId });
      this.diagnostic("room.welcomed", { roomId: message.roomId, selfId: message.selfId, participants: message.participants.length, queuedPrompts: message.queue.length, hasActivePrompt: Boolean(message.activePrompt), checkpointSequence: message.latestCheckpoint?.sequence });
      for (const event of message.collabHistory) {
        // One unreadable old preview must not stop the rest, or the mirror below from syncing.
        try {
          await this.applyReadOnlyEvent(event, false);
        } catch (error) {
          this.diagnostic("room.history_event_skipped", { kind: event.kind, error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (message.latestCheckpoint && this.mirrorWorkspace) await this.mirror?.announced(message.latestCheckpoint);
      return;
    }
    if (message.type === "workspace.checkpoint.available") {
      if (this.mirrorWorkspace) await this.mirror?.announced(message.checkpoint);
      return;
    }
    if (message.type === "workspace.checkpoint.start") {
      this.checkpointReceiver().start(message.checkpoint);
      return;
    }
    if (message.type === "workspace.checkpoint.chunk") {
      this.checkpointReceiver().chunk(message.chunk);
      return;
    }
    if (message.type === "workspace.checkpoint.complete") {
      const receiver = this.checkpointReceiver();
      // The commit the mirror held, from its marker, so a window reloaded into the mirror still compares against it.
      const checkpointKey = this.room?.contentKeys.checkpoint;
      this.previousMirrorCommit = this.workspaceDataDirectory && this.roomId && checkpointKey && this.inviteOrigin
        ? (await readMirrorState({ dataDirectory: this.workspaceDataDirectory, roomId: this.roomId, checkpointKey, origin: this.inviteOrigin }))?.commit
        : undefined;
      await receiver.complete(message.sequence);
      return;
    }
    if (message.type === "collab.event") await this.applyReadOnlyEvent(message.event);
  }

  /**
   * After a checkpoint is applied: when it changed control files (.vscode/,
   * .devcontainer/, .envrc and the rest of policy's list), warn in a trusted
   * mirror, where VS Code may run them, and leave a status-bar note otherwise.
   */
  private async mirrorApplied(workspace: MirroredWorkspaceState): Promise<void> {
    const previous = this.previousMirrorCommit;
    this.previousMirrorCommit = undefined;
    let controlFilesNote: string | undefined;
    if (previous && previous !== workspace.commit) {
      try {
        const changed = nullSeparatedPaths(await gitRaw(workspace.root, gitDiffArgs(["--name-only", "-z", previous, workspace.commit])));
        // Windows paths compare without case: Uri.fsPath lowercases the drive letter, realpath does not.
        const comparable = (value: string) => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
        const trusted = vscode.workspace.isTrusted && (vscode.workspace.workspaceFolders ?? []).some((folder) => comparable(folder.uri.fsPath) === comparable(workspace.root));
        const warning = this.mirrorWarnings.next({ roomId: workspace.roomId, sequence: workspace.sequence, changed, trusted });
        if (warning?.kind === "note") controlFilesNote = warning.note;
        if (warning?.kind === "warning") {
          this.diagnostic("workspace.control_files_changed", { sequence: workspace.sequence, files: warning.files.length });
          void vscode.window.showWarningMessage(plainNotice(warning.message), reviewChangesAction, manageTrustAction).then((choice) => {
            if (choice === reviewChangesAction) return this.reviewMirrorChanges(workspace.root, previous, workspace.commit, warning.files);
            if (choice === manageTrustAction) return vscode.commands.executeCommand("workbench.trust.manage");
            return undefined;
          }).then(undefined, (error: unknown) => this.diagnostic("workspace.control_files_review_failed", { message: error instanceof Error ? error.message : String(error) }));
        }
      } catch (error) {
        this.diagnostic("workspace.control_files_check_failed", { message: error instanceof Error ? error.message : String(error) });
      }
    }
    await this.onWorkspaceSynchronized?.(controlFilesNote ? { ...workspace, controlFilesNote } : workspace);
  }

  /** Open the changed control files as one multi-diff, the previous checkpoint against the new one, through the Git extension's `git:` documents. */
  private async reviewMirrorChanges(root: string, previous: string, next: string, files: readonly string[]): Promise<unknown> {
    const at = (file: string, ref: string) => {
      const uri = vscode.Uri.file(path.join(root, file));
      return uri.with({ scheme: "git", query: JSON.stringify({ path: uri.fsPath, ref }) });
    };
    return vscode.commands.executeCommand("vscode.changes", "MultiCode: changed workspace settings", files.map((file) => [vscode.Uri.file(path.join(root, file)), at(file, previous), at(file, next)]));
  }

  /** Show a room error that reconnecting cannot fix, then leave the room. When this MultiCode is too old for the room, offer the update. */
  private async fatalRoomError(message: string, info?: RoomClientFatalInfo): Promise<void> {
    if (!this.inviteToken) return;
    this.notifyRoomMessage({ type: "room.error", message, fatal: true });
    this.disconnect();
    if (info?.outdated) void this.offerUpdate(message).catch((error: unknown) => this.diagnostic("room.update_failed", { message: error instanceof Error ? error.message : String(error) }));
    await this.onFatalRoomError?.(message, info);
  }

  private async offerUpdate(message: string): Promise<void> {
    const update = "Update MultiCode";
    if (await vscode.window.showErrorMessage(plainNotice(message), update) === update) await vscode.commands.executeCommand("workbench.extensions.action.checkForUpdates");
  }

  private diagnostic(event: string, details: Record<string, unknown>): void {
    this.onDiagnostic?.(event, details);
  }

  /** The relay or host address for logs; the path secret of the host's loopback listener is left out. */
  private safeRelayLabel(relayUrl: string): string {
    try { const url = new URL(relayUrl); return `${url.protocol}//${url.host}${url.pathname.replace(/^\/host-ui\/[^/]*/, "/host-ui/…")}`; }
    catch { return "invalid-relay-url"; }
  }

  private notifyRoomMessage(message: RoomServerMessage): void {
    this.onRoomMessage?.(message);
  }

  private async applyReadOnlyEvent(event: CollaborationEvent, notifyAgentPreview = true): Promise<void> {
    if (event.kind !== "agent.preview") return;
    const sealed = JSON.parse(Buffer.from(event.payload, "base64url").toString()) as SealedContent;
    if (sealed.file !== "__preview__") throw new Error("Invalid agent preview");
    if (!this.room) throw new Error("Room content key is unavailable");
    const preview = JSON.parse(Buffer.from(openContent(this.room.contentKeys.content, sealed)).toString()) as { turnId?: unknown; revision?: unknown; diff?: unknown };
    if (typeof preview.turnId !== "string" || typeof preview.revision !== "number" || !Number.isInteger(preview.revision)) {
      throw new Error("Invalid agent preview metadata");
    }
    const parsedDiff = workspaceDiffSchema.parse(preview.diff);
    const diff: WorkspaceDiff = {
      revision: parsedDiff.revision,
      text: parsedDiff.text,
      truncated: parsedDiff.truncated,
      createdAt: parsedDiff.createdAt,
      ...(parsedDiff.additions !== undefined ? { additions: parsedDiff.additions } : {}),
      ...(parsedDiff.deletions !== undefined ? { deletions: parsedDiff.deletions } : {}),
      ...(parsedDiff.files ? { files: parsedDiff.files.map((file) => ({
        path: file.path,
        additions: file.additions,
        deletions: file.deletions,
        ...(file.binary !== undefined ? { binary: file.binary } : {}),
      })) } : {}),
    };
    if (preview.turnId === this.latestPreviewTurn && preview.revision <= this.latestPreviewRevision) return;
    this.latestPreviewTurn = preview.turnId;
    this.latestPreviewRevision = preview.revision;
    this.previewText = `# Preview — host workspace not modified\n# Turn ${preview.turnId} · revision ${preview.revision}\n\n${diff.text || "No changed files."}`;
    this.previewChanged.fire(this.previewUri);
    void vscode.commands.executeCommand("setContext", "multicode.hasPreview", true);
    if (notifyAgentPreview) this.onAgentPreview?.(preview.turnId, preview.revision, diff);
  }
}
