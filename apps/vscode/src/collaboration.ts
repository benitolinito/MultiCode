import { createDecipheriv, createHash, hkdfSync } from "node:crypto";
import * as vscode from "vscode";
import WebSocket from "ws";
import { ParticipantSession, SessionKeyError, keepAlive, parseInvite, sessionKey, workspaceDiffSchema } from "@multicode/protocol";
import type {
  AgentInputAnswers,
  ApprovalDecision,
  CollaborationEvent,
  ParticipantControl,
  ProtocolCapability,
  RoomClientMessage,
  RoomServerMessage,
  WorkspaceAction,
  WorkspaceCheckpointDescriptor,
  WorkspaceDiff,
} from "@multicode/protocol";
import { applyPortableWorkspaceCheckpoint, decryptWorkspaceCheckpointBundle, type MirroredWorkspaceState } from "@multicode/workspace";

interface EncryptedPayload {
  file: string;
  nonce: string;
  tag: string;
  ciphertext: string;
}

const hostAwayMessage = "Host connection interrupted; waiting for it to resume";
const wrongSecretMessage = "This invite's secret doesn't match the room. Ask the host for a new invite.";
/** Close reasons from the relay or host that retrying cannot fix. */
const fatalCloseReason = /room not found|invalid room|room key|participant limit|room (?:has )?(?:ended|closed)|ended the room|did not reconnect|update multicode|expired/i;

/**
 * Thin room client for shared agent sessions.
 *
 * Workspace editing intentionally does not pass through this bridge. The host
 * owns the coding workspace; participants share prompts, agent activity,
 * approvals, and read-only agent previews only.
 *
 * Everything exchanged with the host travels inside an end-to-end encrypted
 * `ParticipantSession`; the relay only forwards sealed binary frames and sends
 * plaintext `ParticipantControl` notices as text frames.
 */
export class CollaborationBridge implements vscode.Disposable {
  private readonly statusChanged = new vscode.EventEmitter<"connecting" | "connected" | "reconnecting" | "disconnected">();
  readonly onDidChangeStatus = this.statusChanged.event;

  private readonly previewOutput = vscode.window.createOutputChannel("MultiCode Preview");
  private readonly previewChanged = new vscode.EventEmitter<vscode.Uri>();
  private readonly previewUri = vscode.Uri.parse("multicode-preview:/Agent changes.patch");
  private previewText = "The agent has not produced a preview yet.";
  private readonly proposalChanged = new vscode.EventEmitter<vscode.Uri>();
  private readonly proposalUri = vscode.Uri.parse("multicode-proposal:/Pending agent proposal.patch");
  private proposalText = "There is no pending agent proposal.";
  private readonly disposables: vscode.Disposable[];

  private socket: WebSocket | undefined;
  private session: ParticipantSession | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private relayUrl = "";
  private inviteToken = "";
  private displayName = "";
  private requestedRole: "viewer" | "participant" = "participant";
  private joinUrl: URL | undefined;
  private roomCode = "";
  private roomSessionKey: Buffer | undefined;
  /** Bumped whenever this bridge replaces or closes its socket, so stale frames are dropped. */
  private connectionGeneration = 0;
  private contentKey: Buffer | undefined;
  private checkpointKey: Buffer | undefined;
  private welcomed = false;
  private latestPreviewRevision = 0;
  private latestPreviewTurn = "";
  private receiveTail: Promise<void> = Promise.resolve();
  private roomId = "";
  private workspaceDiskOwner: "daemon" | "extension" = "extension";
  private requestedCheckpointSequence = 0;
  private checkpointTransfer: { descriptor: WorkspaceCheckpointDescriptor; chunks: Buffer[]; nextIndex: number; receivedBytes: number } | undefined;
  private lastCloseNotice = "";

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
      this.proposalChanged,
      vscode.workspace.registerTextDocumentContentProvider("multicode-preview", {
        onDidChange: this.previewChanged.event,
        provideTextDocumentContent: () => this.previewText,
      }),
      vscode.workspace.registerTextDocumentContentProvider("multicode-proposal", {
        onDidChange: this.proposalChanged.event,
        provideTextDocumentContent: () => this.proposalText,
      }),
    ];
  }

  /**
   * Join a room. `relayUrl` is the relay base (or a direct host base such as
   * `ws://192.168.1.5:7337`); `inviteToken` is `CODE.secret`.
   */
  connect(
    relayUrl: string,
    inviteToken: string,
    name: string,
    requestedRole: "viewer" | "participant" = "participant",
    workspaceDiskOwner: "daemon" | "extension" = "extension",
    _captureLocalText?: boolean,
  ): void {
    if (
      this.relayUrl === relayUrl
      && this.inviteToken === inviteToken
      && this.displayName === name
      && this.requestedRole === requestedRole
      && (this.socket?.readyState === WebSocket.OPEN || this.socket?.readyState === WebSocket.CONNECTING)
    ) return;

    this.closeSocket();
    const invite = parseInvite(inviteToken, relayUrl);
    this.relayUrl = relayUrl;
    this.inviteToken = inviteToken;
    this.displayName = name;
    this.requestedRole = requestedRole;
    this.workspaceDiskOwner = workspaceDiskOwner;
    this.latestPreviewRevision = 0;
    this.latestPreviewTurn = "";
    this.welcomed = false;
    this.roomId = "";
    this.requestedCheckpointSequence = 0;
    this.checkpointTransfer = undefined;
    this.lastCloseNotice = "";
    this.deriveKeys(invite.code, invite.secret);
    this.joinUrl = invite.joinUrl;
    this.diagnostic("connection.requested", { relay: this.safeRelayLabel(invite.baseUrl), room: invite.code, role: requestedRole, workspaceDiskOwner });
    this.openConnection("connecting");
  }

  /** The host checkout remains external; participant mirrors are managed separately. */
  setWorkspaceRoot(_root: vscode.Uri | undefined): void {}

  disconnect(): void {
    this.inviteToken = "";
    this.relayUrl = "";
    this.displayName = "";
    this.welcomed = false;
    this.roomId = "";
    this.roomCode = "";
    this.joinUrl = undefined;
    this.requestedCheckpointSequence = 0;
    this.checkpointTransfer = undefined;
    this.roomSessionKey = undefined;
    this.contentKey = undefined;
    this.checkpointKey = undefined;
    this.closeSocket();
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

  async showProposal(): Promise<void> {
    await vscode.window.showTextDocument(this.proposalUri, { preview: false, viewColumn: vscode.ViewColumn.Beside });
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
    const socket = this.socket;
    const session = this.session;
    if (!socket || socket.readyState !== WebSocket.OPEN || !session?.accepted) return false;
    socket.send(session.seal(message));
    return true;
  }

  private deriveKeys(code: string, secret: string): void {
    // `code` is canonical (`XXXXX-XXXXX`), which is what the host derives these from.
    const secretBytes = Buffer.from(secret, "base64url");
    this.roomCode = code;
    this.roomSessionKey = sessionKey(secret, code);
    this.contentKey = Buffer.from(hkdfSync("sha256", secretBytes, Buffer.from(code), Buffer.from("multicode/v2/content"), 32));
    this.checkpointKey = Buffer.from(hkdfSync("sha256", secretBytes, Buffer.from(code.replace(/-/g, "").toUpperCase()), Buffer.from("multicode/v2/transport"), 32));
  }

  private protocolCapabilities(): ProtocolCapability[] {
    return [
      "agent-config-v1",
      "generic-tools-v1",
      "structured-input-v1",
      ...(this.workspaceDiskOwner === "extension" && this.workspaceDataDirectory ? ["workspace-mirror-v1" as const] : []),
    ];
  }

  private openConnection(status: "connecting" | "reconnecting"): void {
    if (!this.inviteToken || !this.joinUrl || !this.roomSessionKey) return;
    this.statusChanged.fire(status);
    const room = this.roomCode;
    const generation = ++this.connectionGeneration;
    const session = new ParticipantSession(this.roomSessionKey, {
      name: this.displayName,
      requestedRole: this.requestedRole,
      protocolCapabilities: this.protocolCapabilities(),
    });
    const socket = new WebSocket(this.joinUrl);
    socket.binaryType = "nodebuffer";
    this.socket = socket;
    this.session = session;

    socket.on("open", () => {
      if (this.socket !== socket) return;
      keepAlive(socket);
      this.diagnostic("connection.opened", { room, role: this.requestedRole });
    });
    socket.on("message", (data, isBinary) => {
      const bytes = rawBytes(data);
      this.receiveTail = this.receiveTail
        .then(async () => {
          // Frames that arrived just before the socket closed (often the reason it closed) still count.
          if (this.connectionGeneration !== generation) return;
          if (isBinary) await this.receiveFrame(socket, session, generation, bytes);
          else await this.receiveControl(bytes.toString("utf8"));
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          this.diagnostic("room.message_failed", { message });
          console.error(`MultiCode could not apply a room event: ${message}`);
          if (/workspace checkpoint|workspace mirror|shared workspace/i.test(message)) {
            this.requestedCheckpointSequence = 0;
            this.checkpointTransfer = undefined;
            void vscode.window.showErrorMessage(`MultiCode could not synchronize the shared workspace: ${message}`);
          }
        });
    });
    socket.on("close", (code, reasonBytes) => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.session = undefined;
      this.welcomed = false;
      this.requestedCheckpointSequence = 0;
      this.checkpointTransfer = undefined;
      const reason = reasonBytes.toString().slice(0, 200);
      const fatal = Boolean(reason) && fatalCloseReason.test(reason);
      this.diagnostic("connection.closed", { code, reason, fatal, reconnecting: Boolean(this.inviteToken) && !fatal });
      if (!this.inviteToken) return;
      if (fatal) {
        this.receiveTail = this.receiveTail
          .then(() => this.fatalRoomError(reason))
          .catch((error: unknown) => this.diagnostic("room.message_failed", { message: error instanceof Error ? error.message : String(error) }));
        return;
      }
      if (reason && reason !== this.lastCloseNotice) {
        this.lastCloseNotice = reason;
        this.notifyRoomMessage({ type: "room.error", message: reason });
      }
      this.statusChanged.fire("reconnecting");
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        this.openConnection("reconnecting");
      }, 5_000);
    });
    socket.on("error", (error) => {
      if (this.socket !== socket) return;
      this.diagnostic("connection.error", { message: error.message });
    });
  }

  private closeSocket(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const socket = this.socket;
    this.connectionGeneration += 1;
    this.socket = undefined;
    this.session = undefined;
    socket?.close();
  }

  /** A sealed frame from the host, by way of the relay. */
  private async receiveFrame(socket: WebSocket, session: ParticipantSession, generation: number, bytes: Buffer): Promise<void> {
    const wasAccepted = session.accepted;
    let result: ReturnType<ParticipantSession["receive"]>;
    try {
      result = session.receive(bytes);
    } catch (error) {
      // Before admission a frame we cannot open means the invite holds the wrong secret.
      // Afterwards the key is known good, so treat it as a damaged frame and drop it.
      if (error instanceof SessionKeyError && !wasAccepted) {
        this.diagnostic("session.key_mismatch", {});
        await this.fatalRoomError(wrongSecretMessage);
        return;
      }
      throw error;
    }
    if (result.reply && socket.readyState === WebSocket.OPEN) socket.send(result.reply);
    if (!wasAccepted && session.accepted) {
      this.lastCloseNotice = "";
      this.statusChanged.fire("connected");
      this.diagnostic("session.accepted", { room: this.roomCode });
    }
    for (const message of result.messages) {
      if (this.connectionGeneration !== generation) return;
      await this.receive(message, bytes.byteLength);
    }
  }

  /** A plaintext notice from the relay itself. */
  private async receiveControl(raw: string): Promise<void> {
    let control: ParticipantControl;
    try {
      control = JSON.parse(raw) as ParticipantControl;
    } catch {
      this.diagnostic("relay.control_invalid", { bytes: raw.length });
      return;
    }
    if (control.t === "host") {
      this.diagnostic("relay.host_status", { status: control.status });
      if (control.status === "away") {
        this.requestedCheckpointSequence = 0;
        this.checkpointTransfer = undefined;
        this.notifyRoomMessage({ type: "room.error", message: hostAwayMessage });
      }
      return;
    }
    if (control.t === "error") {
      if (control.fatal) {
        await this.fatalRoomError(control.message);
        return;
      }
      this.diagnostic("relay.error", { message: control.message });
      this.notifyRoomMessage({ type: "room.error", message: control.message });
    }
  }

  private async receive(message: RoomServerMessage, bytes: number): Promise<void> {
    if (message.type !== "agent.event" || !message.event.type.endsWith(".delta")) {
      this.diagnostic("room.message_received", { type: message.type, eventType: message.type === "agent.event" ? message.event.type : undefined, bytes });
    }
    if (message.type === "room.error" && message.fatal) {
      await this.fatalRoomError(message.message);
      return;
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
      this.requestedCheckpointSequence = 0;
      this.checkpointTransfer = undefined;
      return;
    }
    if (message.type === "collab.event") await this.applyReadOnlyEvent(message.event);
  }

  /** Show a room error that reconnecting cannot fix, then leave the room. */
  private async fatalRoomError(message: string): Promise<void> {
    if (!this.inviteToken) return;
    this.diagnostic("connection.fatal", { message });
    this.notifyRoomMessage({ type: "room.error", message, fatal: true });
    this.disconnect();
    await this.onFatalRoomError?.(message);
  }

  private requestWorkspaceCheckpoint(checkpoint: WorkspaceCheckpointDescriptor): void {
    if (
      this.workspaceDiskOwner !== "extension"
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
    if (!this.checkpointKey || !this.workspaceDataDirectory || !this.roomId) throw new Error("Workspace checkpoint arrived before the room was ready");
    const bundle = decryptWorkspaceCheckpointBundle(this.checkpointKey, sequence, encrypted);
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
    if (event.kind !== "agent.preview" && event.kind !== "agent.proposal") return;
    const encrypted = JSON.parse(Buffer.from(event.payload, "base64url").toString()) as EncryptedPayload;
    if (event.kind === "agent.preview") {
      if (encrypted.file !== "__preview__") throw new Error("Invalid agent preview");
      const preview = JSON.parse(Buffer.from(this.decryptContent(encrypted)).toString()) as { turnId?: unknown; revision?: unknown; diff?: unknown };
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
      return;
    }

    if (encrypted.file !== "__proposal__") throw new Error("Invalid agent proposal");
    const proposal = JSON.parse(Buffer.from(this.decryptContent(encrypted)).toString()) as { turnId?: unknown; patchText?: unknown; truncated?: unknown };
    if (typeof proposal.turnId !== "string" || typeof proposal.patchText !== "string") throw new Error("Invalid agent proposal");
    this.proposalText = `# Pending host review\n# Turn ${proposal.turnId}${proposal.truncated ? " · preview truncated" : ""}\n\n${proposal.patchText}`;
    this.proposalChanged.fire(this.proposalUri);
    void vscode.commands.executeCommand("setContext", "multicode.hasProposal", true);
  }

  private decryptContent(value: EncryptedPayload): Uint8Array {
    if (!this.contentKey) throw new Error("Room content key is unavailable");
    const decipher = createDecipheriv("aes-256-gcm", this.contentKey, Buffer.from(value.nonce, "base64url"));
    decipher.setAuthTag(Buffer.from(value.tag, "base64url"));
    return new Uint8Array(Buffer.concat([decipher.update(Buffer.from(value.ciphertext, "base64url")), decipher.final()]));
  }
}

function rawBytes(data: WebSocket.RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}
