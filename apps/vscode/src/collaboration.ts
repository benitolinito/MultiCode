import { createHash } from "node:crypto";
import * as vscode from "vscode";
import { RoomClient, type RoomClientNotice, type RoomClientStatus } from "@multicode/room-client";
import { openContent, parseInvite, workspaceDiffSchema, type SealedContent } from "@multicode/protocol";
import type {
  AgentInputAnswers,
  ApprovalDecision,
  CollaborationEvent,
  ProtocolCapability,
  RoomClientMessage,
  RoomServerMessage,
  WorkspaceAction,
  WorkspaceCheckpointDescriptor,
  WorkspaceDiff,
} from "@multicode/protocol";
import { applyPortableWorkspaceCheckpoint, decryptWorkspaceCheckpointBundle, type MirroredWorkspaceState } from "@multicode/workspace";

/** Starts with "Host connection interrupted", which `receive` watches for. */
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
export class CollaborationBridge implements vscode.Disposable {
  private readonly statusChanged = new vscode.EventEmitter<"connecting" | "connected" | "reconnecting" | "disconnected">();
  readonly onDidChangeStatus = this.statusChanged.event;

  private readonly previewOutput = vscode.window.createOutputChannel("MultiCode Preview");
  private readonly previewChanged = new vscode.EventEmitter<vscode.Uri>();
  private readonly previewUri = vscode.Uri.parse("multicode-preview:/Agent changes.patch");
  private previewText = "The agent has not produced a preview yet.";
  private readonly disposables: vscode.Disposable[];

  private room: RoomClient | undefined;
  private relayUrl = "";
  private inviteToken = "";
  private displayName = "";
  private requestedRole: "viewer" | "participant" = "participant";
  /** Sent to the host only, so it can credit this person as a co-author in pull requests. */
  private author: { name: string; email: string } | undefined;
  private welcomed = false;
  private latestPreviewRevision = 0;
  private latestPreviewTurn = "";
  private roomId = "";
  /** Whether this client keeps a local mirror of the host workspace (participants); the host's own extension does not. */
  private mirrorWorkspace = true;
  private requestedCheckpointSequence = 0;
  private checkpointTransfer: { descriptor: WorkspaceCheckpointDescriptor; chunks: Buffer[]; nextIndex: number; receivedBytes: number } | undefined;

  constructor(
    private readonly onRoomMessage?: (message: RoomServerMessage) => void,
    private readonly onAgentPreview?: (turnId: string, revision: number, diff: WorkspaceDiff) => void,
    private readonly onWorkspaceSynchronized?: (workspace: MirroredWorkspaceState) => void | Promise<void>,
    private readonly workspaceDataDirectory?: string,
    private readonly onDiagnostic?: (event: string, details: Record<string, unknown>) => void,
    private readonly onFatalRoomError?: (message: string) => void | Promise<void>,
  ) {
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
   * workspace-mirror-v1 and requests workspace checkpoints.
   */
  connect(
    relayUrl: string,
    inviteToken: string,
    name: string,
    options: { role?: "viewer" | "participant"; mirrorWorkspace?: boolean } = {},
  ): void {
    const requestedRole = options.role ?? "participant";
    const mirrorWorkspace = options.mirrorWorkspace ?? true;
    if (
      this.relayUrl === relayUrl
      && this.inviteToken === inviteToken
      && this.displayName === name
      && this.requestedRole === requestedRole
      && this.mirrorWorkspace === mirrorWorkspace
      && this.room && !this.room.closed
    ) return;

    this.room?.close();
    const invite = parseInvite(inviteToken, relayUrl);
    this.relayUrl = relayUrl;
    this.inviteToken = inviteToken;
    this.displayName = name;
    this.requestedRole = requestedRole;
    this.mirrorWorkspace = mirrorWorkspace;
    this.latestPreviewRevision = 0;
    this.latestPreviewTurn = "";
    this.welcomed = false;
    this.roomId = "";
    this.resetCheckpointTransfer();
    this.diagnostic("connection.requested", { relay: this.safeRelayLabel(invite.baseUrl), room: invite.code, role: requestedRole, mirrorWorkspace });
    this.room = new RoomClient({
      invite,
      hello: {
        name,
        ...(this.author ? { author: this.author } : {}),
        requestedRole,
        protocolCapabilities: this.protocolCapabilities(),
      },
      onMessage: (message, bytes) => this.receive(message, bytes),
      onStatus: (status) => this.connectionStatus(status),
      onNotice: (notice) => this.connectionNotice(notice),
      onFatal: (message) => this.fatalRoomError(message),
      onError: (error) => this.messageFailed(error),
      onDiagnostic: (event, details) => this.diagnostic(event, details),
    });
    this.room.start();
  }

  setAuthor(author: { name: string; email: string } | undefined): void {
    this.author = author;
  }

  disconnect(): void {
    this.inviteToken = "";
    this.relayUrl = "";
    this.displayName = "";
    this.welcomed = false;
    this.roomId = "";
    this.resetCheckpointTransfer();
    const room = this.room;
    this.room = undefined;
    room?.close();
    this.statusChanged.fire("disconnected");
  }

  dispose(): void {
    this.disconnect();
    this.statusChanged.dispose();
    this.previewOutput.dispose();
    for (const disposable of this.disposables) disposable.dispose();
  }

  async showPreview(): Promise<void> {
    await vscode.window.showTextDocument(this.previewUri, { preview: false, viewColumn: vscode.ViewColumn.Beside });
  }

  sendPrompt(text: string, settings: { model?: string; effort?: string } = {}): boolean {
    const promptId = crypto.randomUUID();
    if (!this.send({ type: "prompt.submit", promptId, text, ...settings })) return false;
    this.diagnostic("queue.prompt_submitted", { promptId, model: settings.model, effort: settings.effort, textLength: text.length });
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

  resolveApproval(requestId: string | number, decision: ApprovalDecision): boolean {
    if (!this.send({ type: "approval.resolve", requestId, decision })) return false;
    this.diagnostic("approval.response_sent", { requestId, decision });
    return true;
  }

  resolveInput(requestId: string, answers: AgentInputAnswers | null): boolean {
    if (!this.welcomed || !this.send({ type: "input.resolve", requestId, answers })) return false;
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
    } else if (notice.kind === "error") {
      this.notifyRoomMessage({ type: "room.error", message: notice.message });
    }
  }

  private messageFailed(error: Error): void {
    this.diagnostic("room.message_failed", { message: error.message });
    console.error(`MultiCode could not apply a room event: ${error.message}`);
    if (/workspace checkpoint|workspace mirror|shared workspace/i.test(error.message)) {
      this.resetCheckpointTransfer();
      void vscode.window.showErrorMessage(`MultiCode could not synchronize the shared workspace: ${error.message}`);
    }
  }

  private resetCheckpointTransfer(): void {
    this.requestedCheckpointSequence = 0;
    this.checkpointTransfer = undefined;
  }

  private async receive(message: RoomServerMessage, bytes: number): Promise<void> {
    if (message.type !== "agent.event" || !message.event.type.endsWith(".delta")) {
      this.diagnostic("room.message_received", { type: message.type, eventType: message.type === "agent.event" ? message.event.type : undefined, bytes });
    }
    this.notifyRoomMessage(message);
    if (message.type === "room.welcome") {
      this.welcomed = true;
      this.roomId = message.roomId;
      this.diagnostic("room.welcomed", { roomId: message.roomId, selfId: message.selfId, participants: message.participants.length, queuedPrompts: message.queue.length, hasActivePrompt: Boolean(message.activePrompt), checkpointSequence: message.latestCheckpoint?.sequence });
      for (const event of message.collabHistory) await this.applyReadOnlyEvent(event, false);
      if (message.latestCheckpoint) this.requestWorkspaceCheckpoint(message.latestCheckpoint);
      return;
    }
    if (message.type === "workspace.checkpoint.available") {
      this.requestWorkspaceCheckpoint(message.checkpoint);
      return;
    }
    if (message.type === "workspace.checkpoint.start") {
      this.beginWorkspaceCheckpoint(message.checkpoint);
      return;
    }
    if (message.type === "workspace.checkpoint.chunk") {
      this.acceptWorkspaceCheckpointChunk(message.chunk);
      return;
    }
    if (message.type === "workspace.checkpoint.complete") {
      await this.completeWorkspaceCheckpoint(message.sequence);
      return;
    }
    if (message.type === "room.error" && /host connection interrupted/i.test(message.message)) {
      this.resetCheckpointTransfer();
      return;
    }
    if (message.type === "collab.event") await this.applyReadOnlyEvent(message.event);
  }

  /** Show a room error that reconnecting cannot fix, then leave the room. */
  private async fatalRoomError(message: string): Promise<void> {
    if (!this.inviteToken) return;
    this.notifyRoomMessage({ type: "room.error", message, fatal: true });
    this.disconnect();
    await this.onFatalRoomError?.(message);
  }

  private requestWorkspaceCheckpoint(checkpoint: WorkspaceCheckpointDescriptor): void {
    if (
      !this.mirrorWorkspace
      || !this.workspaceDataDirectory
      || checkpoint.sequence <= this.requestedCheckpointSequence
    ) return;
    if (!this.send({ type: "workspace.checkpoint.request", sequence: checkpoint.sequence })) return;
    this.requestedCheckpointSequence = checkpoint.sequence;
    this.diagnostic("workspace.checkpoint_requested", { sequence: checkpoint.sequence, commit: checkpoint.commit.slice(0, 12), bundleBytes: checkpoint.bundleBytes, chunkCount: checkpoint.chunkCount });
  }

  private beginWorkspaceCheckpoint(descriptor: WorkspaceCheckpointDescriptor): void {
    if (descriptor.sequence !== this.requestedCheckpointSequence) throw new Error("Received an unexpected workspace checkpoint");
    this.checkpointTransfer = { descriptor, chunks: [], nextIndex: 0, receivedBytes: 0 };
  }

  private acceptWorkspaceCheckpointChunk(chunk: { sequence: number; index: number; data: string }): void {
    const transfer = this.checkpointTransfer;
    if (!transfer || chunk.sequence !== transfer.descriptor.sequence || chunk.index !== transfer.nextIndex) throw new Error("Workspace checkpoint chunks arrived out of order");
    const decoded = Buffer.from(chunk.data, "base64");
    if (decoded.toString("base64") !== chunk.data) throw new Error("Workspace checkpoint chunk encoding is invalid");
    transfer.chunks.push(decoded);
    transfer.nextIndex += 1;
    transfer.receivedBytes += decoded.byteLength;
    if (transfer.receivedBytes > transfer.descriptor.bundleBytes) throw new Error("Workspace checkpoint exceeds its declared size");
  }

  private async completeWorkspaceCheckpoint(sequence: number): Promise<void> {
    const transfer = this.checkpointTransfer;
    this.checkpointTransfer = undefined;
    if (!transfer || sequence !== transfer.descriptor.sequence) throw new Error("Workspace checkpoint completion is invalid");
    const encrypted = Buffer.concat(transfer.chunks);
    if (
      transfer.nextIndex !== transfer.descriptor.chunkCount
      || encrypted.byteLength !== transfer.descriptor.bundleBytes
      || createHash("sha256").update(encrypted).digest("hex") !== transfer.descriptor.bundleHash
    ) throw new Error("Workspace checkpoint failed integrity validation");
    if (!this.room || !this.workspaceDataDirectory || !this.roomId) throw new Error("Workspace checkpoint arrived before the room was ready");
    const bundle = decryptWorkspaceCheckpointBundle(this.room.contentKeys.checkpoint, sequence, encrypted);
    const workspace = await applyPortableWorkspaceCheckpoint({
      dataDirectory: this.workspaceDataDirectory,
      roomId: this.roomId,
      checkpoint: {
        sequence,
        baseCommit: transfer.descriptor.baseCommit,
        commit: transfer.descriptor.commit,
        ref: transfer.descriptor.ref,
        bundle: bundle.toString("base64"),
        createdAt: transfer.descriptor.createdAt,
      },
    });
    this.send({ type: "workspace.ack", sequence, commit: transfer.descriptor.commit });
    this.diagnostic("workspace.checkpoint_applied", { sequence, commit: transfer.descriptor.commit.slice(0, 12), bundleBytes: encrypted.byteLength, chunks: transfer.nextIndex });
    await this.onWorkspaceSynchronized?.(workspace);
  }

  private diagnostic(event: string, details: Record<string, unknown>): void {
    this.onDiagnostic?.(event, details);
  }

  private safeRelayLabel(relayUrl: string): string {
    try { const url = new URL(relayUrl); return `${url.protocol}//${url.host}${url.pathname}`; }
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
    this.previewOutput.clear();
    this.previewOutput.append(diff.text);
    if (notifyAgentPreview) this.onAgentPreview?.(preview.turnId, preview.revision, diff);
  }
}
