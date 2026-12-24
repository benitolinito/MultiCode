import {
  ParticipantSession,
  checkHistoryEntries,
  checkRoomServerMessage,
  newRejoinIdentity,
  HostProofError,
  HostVerifier,
  SessionKeyError,
  keepAlive,
  maxPipeFrameBytes,
  maxSealedPayloadBytes,
  roomContentKeys,
  sessionKey,
  type ParsedInvite,
  type ParticipantControl,
  type ParticipantHelloFields,
  type RoomClientMessage,
  type RoomServerMessage,
} from "@multicode/protocol";
import { closeCode, closeDisposition, connectTimeoutMs, controlDisposition, type Disposition, messageBytes } from "@multicode/protocol/pipe";
import WebSocket from "ws";

/**
 * A participant's connection to a room, shared by the terminal and VS Code
 * clients.
 *
 * It opens the relay (or direct host) socket, runs the end-to-end encrypted
 * handshake, and hands each room message to `onMessage` in order. A dropped
 * connection is retried with a fresh session until the room is gone for good
 * (wrong secret, not the host, room ended, relay refusal), which is reported once through
 * `onFatal`, after which the client stays closed.
 */

export type RoomClientStatus = "connecting" | "connected" | "reconnecting" | "closed";

/** Something the relay or the connection said that is not a room message. */
export type RoomClientNotice =
  /** `waitMs`: how long the relay keeps the room open for the host, when it says. */
  | { kind: "host-away"; waitMs?: number }
  | { kind: "host-back" }
  /** A connection attempt ended without getting through at all. Said once until an attempt does; the client keeps trying. */
  | { kind: "unreachable" }
  /** A relay error or close reason that reconnecting may fix. Repeats are suppressed until the next admission. */
  | { kind: "error"; message: string; code?: number };

/** Why the room cannot be reached again. `outdated`: this MultiCode is too old for the relay or host, so the UI should offer an update. */
export interface RoomClientFatalInfo {
  code?: number;
  outdated: boolean;
}

export interface RoomClientOptions {
  invite: ParsedInvite;
  hello: ParticipantHelloFields;
  /** This MultiCode's version, sent in the hello for the host to show (`productVersion`). Informational only. */
  clientVersion?: string;
  /** Each room message, in order. A returned promise is awaited before the next message is handled. */
  onMessage: (message: RoomServerMessage, frameBytes: number) => void | Promise<void>;
  onStatus?: (status: RoomClientStatus) => void;
  onNotice?: (notice: RoomClientNotice) => void;
  /** The room cannot be reached again. The client has already closed. */
  onFatal?: (message: string, info?: RoomClientFatalInfo) => void | Promise<void>;
  /** `onMessage` threw or rejected. The connection carries on. */
  onError?: (error: Error) => void;
  onDiagnostic?: (event: string, details: Record<string, unknown>) => void;
  reconnectDelayMs?: number;
  /** How long a connection attempt may go unanswered before it is given up and tried again. */
  connectTimeoutMs?: number;
}

export const oversizedMessage = "That message is too large to send to the room. Shorten it and try again.";

/**
 * How much may wait for `onMessage` before the socket stops being read, and how far that must drain before it is read
 * again. Far above what a room sends while a checkpoint is applied; past it the relay holds the rest, up to its own limit.
 */
const maxWaitingBytes = 16 * 1024 * 1024;
const resumeWaitingBytes = maxWaitingBytes / 2;
/** What a waiting frame costs besides its bytes, so a flood of tiny ones counts too. */
const waitingFrameOverheadBytes = 1024;

export const wrongSecretMessage = "This invite's secret doesn't match the room. Ask the host for a new invite.";

export class RoomClient {
  /** Keys for previews and workspace checkpoints the host sends inside the session. */
  readonly contentKeys: { content: Buffer; checkpoint: Buffer };
  private readonly key: Buffer;
  /** Kept across reconnects, so a room that changed hosts doesn't fall for the earlier one. */
  private readonly verifier: HostVerifier | undefined;
  private socket: WebSocket | undefined;
  private session: ParticipantSession | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  /** Bumped whenever the socket is replaced or closed, so frames from an old socket are dropped. */
  private generation = 0;
  private receiveTail: Promise<void> = Promise.resolve();
  private lastNotice = "";
  /** The last `unreachable` notice still stands: nothing has got through since. */
  private saidUnreachable = false;
  private stopped = false;
  private started = false;

  /** Kept across reconnects, so the host gives back the same participant and roles. */
  private readonly hello: ParticipantHelloFields;
  /** The room run and the last conversation message seen, so a reconnect asks only for what it missed. */
  private historyEpoch: string | undefined;
  private historySeq = 0;

  constructor(private readonly options: RoomClientOptions) {
    const invite = options.invite;
    this.hello = {
      ...options.hello,
      rejoin: options.hello.rejoin ?? newRejoinIdentity(),
      ...(options.clientVersion ? { client: { ...options.hello.client, version: options.clientVersion } } : {}),
      ...(invite.reviewerSecret ? { reviewer: { secret: invite.reviewerSecret, code: invite.code } } : {}),
    };
    this.key = sessionKey(options.invite.secret, options.invite.code);
    this.verifier = HostVerifier.fromInvite(options.invite);
    this.contentKeys = roomContentKeys(options.invite.secret, options.invite.code);
  }

  get code(): string { return this.options.invite.code; }

  /** True once the host has admitted the current connection. */
  get admitted(): boolean {
    return this.socket?.readyState === WebSocket.OPEN && Boolean(this.session?.accepted);
  }

  get closed(): boolean { return this.stopped; }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.open("connecting");
  }

  /** Leave the room. No reconnects follow, and no further callbacks are made. */
  close(reason = "Participant left"): void {
    if (this.stopped) return;
    this.stopped = true;
    this.dropSocket(reason);
    this.options.onStatus?.("closed");
  }

  /**
   * Seal and send a message to the host. False until the host has admitted this
   * connection, or when the sealed message is too large for the relay (an
   * `error` notice says so), since an oversized frame would cost the connection.
   *
   * An answer to an approval or question needs the `digest` of the request the person was shown (`decisionDigest`).
   * Only the UI that drew it knows that, so sending an answer without one is a mistake in the caller, and throws.
   */
  send(message: RoomClientMessage): boolean {
    if ((message.type === "approval.resolve" || message.type === "input.resolve") && message.digest === undefined) throw new Error("This answer doesn't say which request it was for, so it wasn't sent.");
    const socket = this.socket;
    const session = this.session;
    if (!socket || socket.readyState !== WebSocket.OPEN || !session?.accepted) return false;
    const frame = session.seal(message);
    if (frame.byteLength > maxSealedPayloadBytes) {
      this.diagnostic("send.oversized", { type: message.type, bytes: frame.byteLength });
      this.options.onNotice?.({ kind: "error", message: oversizedMessage });
      return false;
    }
    socket.send(frame);
    return true;
  }

  private open(status: "connecting" | "reconnecting"): void {
    if (this.stopped) return;
    this.options.onStatus?.(status);
    const generation = ++this.generation;
    const history = this.historyEpoch ? { epoch: this.historyEpoch, after: this.historySeq } : {};
    const session = new ParticipantSession(this.key, { ...this.hello, history }, this.verifier);
    const socket = new WebSocket(this.options.invite.joinUrl, { maxPayload: maxPipeFrameBytes, handshakeTimeout: this.options.connectTimeoutMs ?? connectTimeoutMs });
    socket.binaryType = "nodebuffer";
    this.socket = socket;
    this.session = session;

    let opened = false;
    /** Received on this socket and not yet handled. */
    let waitingBytes = 0;
    socket.on("open", () => {
      if (this.socket !== socket) return;
      opened = true;
      this.saidUnreachable = false;
      keepAlive(socket);
      this.diagnostic("connection.opened", { room: this.code, role: this.options.hello.requestedRole });
    });
    socket.on("message", (data, isBinary) => {
      if (this.generation !== generation) return;
      const bytes = messageBytes(data);
      const cost = bytes.byteLength + waitingFrameOverheadBytes;
      waitingBytes += cost;
      if (waitingBytes > maxWaitingBytes && !socket.isPaused) {
        this.diagnostic("receive.paused", { bytes: waitingBytes });
        socket.pause();
      }
      this.enqueue(async () => {
        try {
          // Frames that arrived just before the socket closed (often the reason it closed) still count.
          if (this.generation !== generation) return;
          if (isBinary) await this.receiveFrame(socket, session, generation, bytes);
          else await this.receiveControl(new TextDecoder().decode(bytes));
        } finally {
          waitingBytes -= cost;
          if (socket.isPaused && waitingBytes <= resumeWaitingBytes) socket.resume();
        }
      });
    });
    socket.on("close", (code, reasonBytes) => {
      if (this.socket !== socket) return;
      // Sends fail from now on, but what to do about the close waits for every frame and control received before it.
      this.socket = undefined;
      this.session = undefined;
      const reason = reasonBytes.toString().slice(0, 200);
      const disposition = closeDisposition({ code, reason });
      const fatal = disposition.kind === "fatal";
      this.diagnostic("connection.closed", { code, reason, fatal, reconnecting: !this.stopped && !fatal });
      this.enqueue(() => this.decideClose(disposition, opened));
    });
    socket.on("error", (error) => {
      if (this.socket !== socket) return;
      this.diagnostic("connection.error", { message: error.message });
    });
  }

  /** Runs `task` after everything already received, in order. */
  private enqueue(task: () => void | Promise<void>): void {
    this.receiveTail = this.receiveTail
      .then(task)
      .catch((error: unknown) => this.options.onError?.(error instanceof Error ? error : new Error(String(error))));
  }

  /** The socket closed and everything received before the close has been handled. A fatal control or room error may already have closed the client. */
  private async decideClose(disposition: Disposition, opened: boolean): Promise<void> {
    if (this.stopped) return;
    if (disposition.kind === "fatal") {
      await this.fatal(disposition.message ?? "", disposition);
      return;
    }
    if (!opened && !this.saidUnreachable) {
      this.saidUnreachable = true;
      this.options.onNotice?.({ kind: "unreachable" });
    }
    // routine: a reconnect the host asked for (to catch up, or because a newer connection took over), not an error.
    if (disposition.kind === "reconnect" && disposition.message) this.notice({ kind: "error", message: disposition.message, ...(disposition.code !== undefined ? { code: disposition.code } : {}) });
    this.options.onStatus?.("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.open("reconnecting");
    }, this.options.reconnectDelayMs ?? 5_000);
  }

  private dropSocket(reason: string): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const socket = this.socket;
    this.generation += 1;
    this.socket = undefined;
    this.session = undefined;
    if (!socket) return;
    // A paused socket would never read the other end's close. What else it still holds is dropped unqueued.
    if (socket.isPaused) socket.resume();
    if (socket.readyState !== WebSocket.CLOSED && socket.readyState !== WebSocket.CLOSING) socket.close(1000, reason);
  }

  /** A sealed frame from the host, by way of the relay. */
  private async receiveFrame(socket: WebSocket, session: ParticipantSession, generation: number, bytes: Uint8Array): Promise<void> {
    const wasAccepted = session.accepted;
    let result: ReturnType<ParticipantSession["receive"]>;
    try {
      result = session.receive(bytes);
    } catch (error) {
      // Before admission a frame we cannot open means the invite holds the wrong secret.
      // Afterwards the key is known good, so treat it as a damaged frame and drop it.
      if (error instanceof SessionKeyError && !wasAccepted) {
        this.diagnostic("session.key_mismatch", {});
        await this.fatal(wrongSecretMessage);
        return;
      }
      // From someone else in the room. Before admission there is no telling who is answering, so don't go on;
      // afterwards the host's own frames still arrive, so drop it.
      if (error instanceof HostProofError) {
        this.diagnostic("session.not_the_host", { accepted: wasAccepted });
        if (!wasAccepted) await this.fatal(error.message);
        return;
      }
      throw error;
    }
    if (result.reply && socket.readyState === WebSocket.OPEN) socket.send(result.reply);
    if (!wasAccepted && session.accepted) {
      this.lastNotice = "";
      this.options.onStatus?.("connected");
      this.diagnostic("session.accepted", { room: this.code, ...(session.reviewerStatus ? { reviewer: session.reviewerStatus } : {}) });
      if (session.reviewerStatus === "refused") this.notice({ kind: "error", message: "The host didn't accept this reviewer invite (it was replaced, or the host runs an older MultiCode), so you joined without reviewer rights." });
    }
    // The session only decrypts: what is inside comes from whoever holds the room key, so check it before anything reads it.
    for (const value of result.messages as unknown[]) {
      if (this.generation !== generation) return;
      if (!isRecord(value) || typeof value.type !== "string") {
        this.diagnostic("message.invalid", {});
        continue;
      }
      // Before the check, so a message this client cannot handle (a newer type, say) is still not asked for again.
      this.trackHistory(value);
      const check = checkRoomServerMessage(value);
      if (!check.ok) {
        this.diagnostic("message.invalid", { type: check.type, issue: check.issue });
        continue;
      }
      let message = check.message;
      if (message.type === "room.history") {
        const entries = checkHistoryEntries(message.entries);
        if (entries.length < message.entries.length) this.diagnostic("message.invalid", { type: message.type, issue: "entries", dropped: message.entries.length - entries.length });
        message = { ...message, entries };
      }
      if (message.type === "room.error" && message.fatal) {
        // Sealed end to end, so it is final whatever the relay does next. Hosts that know the close-code table add `code`.
        await this.fatal(message.message, message.code !== undefined ? { code: message.code, outdated: message.code === closeCode.outdated } : undefined);
        return;
      }
      await this.options.onMessage(message, bytes.byteLength);
    }
  }

  /** Raw values, not yet checked: only well-formed epochs and seqs (safe non-negative integers) count. */
  private trackHistory(message: Record<string, unknown>): void {
    if (message.type === "room.welcome" && typeof message.epoch === "string" && message.epoch && message.epoch !== this.historyEpoch) {
      this.historyEpoch = message.epoch;
      this.historySeq = 0;
    }
    if (message.type !== "room.history") this.trackSeq(message.seq);
    else if (Array.isArray(message.entries)) for (const entry of message.entries) this.trackSeq(isRecord(entry) ? entry.seq : undefined);
  }

  private trackSeq(seq: unknown): void {
    if (typeof seq === "number" && Number.isSafeInteger(seq) && seq > this.historySeq) this.historySeq = seq;
  }

  /** A plaintext notice from the relay itself. */
  private async receiveControl(raw: string): Promise<void> {
    const control = parseControl(raw);
    if (!control) {
      this.diagnostic("relay.control_invalid", { bytes: raw.length });
      return;
    }
    if (control.t === "host") {
      this.diagnostic("relay.host_status", { status: control.status });
      this.options.onNotice?.(control.status === "away" ? { kind: "host-away", ...(control.waitMs !== undefined && control.waitMs > 0 ? { waitMs: control.waitMs } : {}) } : { kind: "host-back" });
      return;
    }
    const disposition = controlDisposition(control);
    if (disposition.kind === "fatal") {
      await this.fatal(disposition.message ?? control.message, disposition);
      return;
    }
    if (disposition.kind !== "notice") return;
    this.diagnostic("relay.error", { message: control.message });
    this.notice({ kind: "error", message: control.message });
  }

  private notice(notice: Extract<RoomClientNotice, { kind: "error" }>): void {
    if (notice.message === this.lastNotice) return;
    this.lastNotice = notice.message;
    this.options.onNotice?.(notice);
  }

  private async fatal(message: string, info?: { code?: number; outdated: boolean }): Promise<void> {
    if (this.stopped) return;
    const fatalInfo: RoomClientFatalInfo = { ...(info?.code !== undefined ? { code: info.code } : {}), outdated: info?.outdated ?? false };
    this.diagnostic("connection.fatal", { message, ...fatalInfo });
    this.close("Room ended");
    try {
      await this.options.onFatal?.(message, fatalInfo);
    } catch (error) {
      this.options.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private diagnostic(event: string, details: Record<string, unknown>): void {
    this.options.onDiagnostic?.(event, details);
  }
}

/** A relay control of a known shape, or undefined. Anything else is ignored, so a relay bug cannot crash or mislead the client. */
function parseControl(raw: string): ParticipantControl | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const control = value;
  if (control.t === "host") {
    const { status, waitMs } = control;
    if (status !== "away" && status !== "back") return undefined;
    if (waitMs !== undefined && (typeof waitMs !== "number" || !Number.isFinite(waitMs))) return undefined;
    return { t: "host", status, ...(waitMs !== undefined ? { waitMs } : {}) };
  }
  if (control.t === "error") {
    const { message, fatal, code } = control;
    if (typeof message !== "string") return undefined;
    if (fatal !== undefined && typeof fatal !== "boolean") return undefined;
    if (code !== undefined && (typeof code !== "number" || !Number.isInteger(code))) return undefined;
    return { t: "error", message, ...(fatal !== undefined ? { fatal } : {}), ...(code !== undefined ? { code } : {}) };
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
