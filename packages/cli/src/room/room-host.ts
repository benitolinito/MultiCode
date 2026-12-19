import { randomBytes, randomUUID } from "node:crypto";
import {
  HostChannel,
  HostSession,
  agentStatus,
  approvalView,
  decisionDigest,
  decisionKey,
  fitAgentEvent,
  trackDecisions,
  SessionKeyError,
  DisplayNameError,
  closeCode,
  currentHostFeatures,
  imageMatchesType,
  helloFloorRefusal,
  isProtocolCapability,
  maxSealedPayloadBytes,
  roleRefusal,
  roomClientMessageSchema,
  verifiedRejoinKey,
  type AgentConfig,
  type AgentEvent,
  type AgentStatusEvent,
  type AgentInputAnswers,
  type ApprovalDecision,
  type ApprovalScope,
  type CollaborationEvent,
  type DecisionKey,
  type KickKind,
  type ParticipantUsage,
  type PromptImage,
  type QueuedPrompt,
  type ReviewerExchange,
  type ReviewerVerifier,
  type RoomClientMessage,
  type RoomParticipant,
  type RoomServerMessage,
  type WorkspaceAction,
  type WorkspaceCheckpoint,
  type WorkspaceCheckpointDescriptor,
  type WorkspaceDiff,
} from "@multicode/protocol";
import { workspaceCheckpointDescriptor } from "./mirror-publisher.js";
import { CheckpointSender } from "./checkpoint-sender.js";
import { RoomTranscript, belongsInTranscript, type TranscriptSnapshot } from "./transcript.js";
import { PromptQueue, promptAttachments, queueFullMessage, type QueueHold, type QueueLimits } from "./prompt-queue.js";
import { UsageLedger, type GitAuthor, type PromptRecord } from "./usage-ledger.js";
import { Roster, admittedRoles, type Remembered } from "./roster.js";
import { RateLimiter } from "./rate-limiter.js";

export { defaultQueueLimits, resetPhrase, type QueueHold, type QueueLimits } from "./prompt-queue.js";
export type { GitAuthor, PromptRecord } from "./usage-ledger.js";
export type { Remembered } from "./roster.js";

/**
 * Carries opaque frames between the host and its participants: through the
 * relay, or directly when the host listens on the local network. Connections
 * are numbered by the transport.
 */
export interface RoomTransport {
  attach(events: RoomTransportEvents): void;
  send(conn: number, frame: Uint8Array): void;
  broadcast(frame: Uint8Array): void;
  /**
   * Close a connection; `reason` is shown to it in plain text. `kind` says what
   * the client should do: leave ('removed', 'ended', 'outdated'), or reconnect,
   * silently ('catch-up') or with a notice of the reason ('reconnect').
   * Transports map it to a close code from `closeCode`.
   */
  kick(conn: number, reason: string, kind: KickKind): void;
  /**
   * The rest is optional, for pacing checkpoint transfers (see
   * `CheckpointSender`); a transport without it is paced like a relay.
   * `kind`: a relay forwards with no backpressure of its own, a direct
   * listener's sockets show each reader's backlog.
   */
  readonly kind?: "relay" | "direct";
  /** False while the transport can't deliver (a relay resuming). */
  readonly connected?: boolean;
  /** Bytes written but not yet on the network: for one connection, or for the whole uplink without `conn`. */
  bufferedAmount?(conn?: number): number;
  /** How long a bulk send of `bytes` should wait to keep the relay's host budget in reserve; 0 to send now. */
  bulkDelayMs?(bytes: number): number;
  /** Called when the transport drops and frames sent to the connections `affects` picks may be lost. */
  onOutage?(handler: (affects: (conn: number) => boolean) => void): void;
  /** The transport that carries `conn`, and its number there, for a transport made of several. */
  partFor?(conn: number): { transport: RoomTransport; conn: number } | undefined;
}

export interface RoomTransportEvents {
  open(conn: number): void;
  data(conn: number, frame: Uint8Array): void;
  close(conn: number): void;
}

export interface RoomHostOptions {
  roomId: string;
  hostName: string;
  key: Buffer;
  transport: RoomTransport;
  maxParticipants?: number;
  handshakeTimeoutMs?: number;
  /** Prompts each person may run; the host and reviewers are exempt. */
  promptLimit?: number | null;
  /** How many prompts may wait in the queue; see `defaultQueueLimits`. */
  queueLimits?: Partial<QueueLimits>;
  /** How much conversation to keep for late joiners, in bytes. */
  transcriptBytes?: number;
  /** The room's reviewer invites (a v1 secret, v2 public keys): who proves one is admitted as a reviewer, on a channel of their own. */
  reviewer?: ReviewerVerifier;
  /** This MultiCode's version (`productVersion`), told to participants in the welcome. Informational only. */
  hostVersion?: string;
  /** Carry on a room saved by an earlier run of the host; see `RoomHost.snapshot`. Holds dispatch like `holdDispatch`. */
  restore?: RoomHostSnapshot;
  /** Start no prompt until `startDispatch()`, so nothing reaches an agent that hasn't started. */
  holdDispatch?: boolean;
  /** Something worth saving changed; `message` is what the room broadcast, when it broadcast something. */
  onChange?: (message?: RoomServerMessage) => void;
  /**
   * `images`: what the prompt's author attached, which only the host keeps. Missing when the prompt has `attachments`
   * the host no longer holds (it was saved and restored); the host says so to the agent.
   */
  onPrompt: (prompt: QueuedPrompt, images?: PromptImage[]) => Promise<void>;
  onSteer: (prompt: QueuedPrompt, images?: PromptImage[]) => Promise<void>;
  onInterrupt: (participant: RoomParticipant) => Promise<void>;
  onWorkspaceAction: (participant: RoomParticipant, action: WorkspaceAction) => Promise<void>;
  /** `scope: "session"`: an accept of a request that offered `accept-session` (checked here), to make a session grant. */
  onApproval: (participant: RoomParticipant, requestId: string | number, decision: ApprovalDecision, options: { scope?: ApprovalScope }) => Promise<void>;
  onInput: (participant: RoomParticipant, requestId: string, answers: AgentInputAnswers | null) => Promise<void>;
  /** A participant asked for the latest checkpoint; answer with `sendWorkspaceCheckpoint`. A rejection is shown to that participant only. */
  onCheckpointRequest: (participantId: string, sequence: number, transfer: { windowed: boolean; have?: string }) => Promise<void> | void;
  /** A participant that mirrors the workspace (workspace-mirror-v1) was admitted. */
  onMirrorParticipant?: (participantId: string) => void;
  /** Every message the room broadcasts, for the host's own terminal and bookkeeping. */
  onRoomEvent?: (message: RoomServerMessage) => void;
  onWarning?: (message: string) => void;
}

type Connection =
  | { stage: "challenged"; challenge: string; timer: ReturnType<typeof setTimeout>; exchange?: ReviewerExchange }
  | { stage: "admitted"; channel: HostChannel; participant: RoomParticipant; author?: GitAuthor; history?: boolean; reviewerByInvite?: boolean; rejoinKey?: string; features: ReadonlySet<string>; windowedCheckpoints?: boolean };

/** The room's own state, as saved for a restarted host. Connections are not part of it: every participant reconnects. */
export interface RoomHostSnapshot {
  epoch: string;
  transcript: TranscriptSnapshot;
  returning: Array<[string, Remembered]>;
  queue: QueuedPrompt[];
  usage: ParticipantUsage[];
  promptRecords: PromptRecord[];
  promptLimit: number | null;
  /** Git identities of queued prompts' authors, by prompt ID, so credit survives the author leaving. Absent from rooms saved before it. */
  promptAuthors?: Array<[string, GitAuthor]>;
}

/** The message types this host understands; anything else comes from a newer client. */
const knownClientMessageTypes: ReadonlySet<string> = new Set(roomClientMessageSchema.options.map((option) => option.shape.type.value));

/** One notice per message type in this long when the host drops a message too large to send. */
const droppedNoticeMs = 60_000;

/** Readable names for the messages a drop notice can be about. */
const droppedLabels: Partial<Record<RoomServerMessage["type"], string>> = {
  "workspace.diff": "the latest changes",
  "collab.event": "a change preview",
  "agent.event": "an agent update",
  "room.history": "part of the conversation history",
  "room.welcome": "the room's state",
};

/**
 * The room itself, run by the host: who is here and what they may do, the
 * prompt queue, agent settings, and workspace checkpoints. Participants talk
 * to it through an end-to-end encrypted session, so the transport in between
 * (including a hosted relay) only ever carries ciphertext.
 */
export class RoomHost {
  private readonly session: HostSession;
  private readonly connections = new Map<number, Connection>();
  private readonly prompts: PromptQueue;
  private readonly ledger: UsageLedger;
  private readonly roster: Roster;
  private readonly rates = new RateLimiter();
  /** The agent's thread, for the room notices the host itself adds to the conversation. */
  private threadId = "";
  private activePrompt: QueuedPrompt | null = null;
  /** The active prompt while the agent is still taking it: not yet counted in usage, so the prompt limit counts it here. */
  private startingPrompt: QueuedPrompt | null = null;
  private latestDiff: WorkspaceDiff | null = null;
  private latestPreview: CollaborationEvent | undefined;
  private currentStatus: AgentStatusEvent | undefined;
  private latestCheckpoint: WorkspaceCheckpointDescriptor | null = null;
  private agentConfig: AgentConfig | undefined;
  private readonly host: RoomParticipant;
  private readonly maxParticipants: number;
  private closed = false;
  /** This room's transcript numbering: `seq` numbers only mean something within it. A restarted host keeps it. */
  private readonly epoch: string;
  private readonly transcript: RoomTranscript;
  /**
   * Open approvals and questions by request ID: the `decisionDigest` a remote answer must carry, whether the request went
   * out cut, and whether it offered "Allow for this session" (only then may an accept carry that scope).
   */
  private readonly openDecisions = new Map<DecisionKey, { digest: string; truncated?: true; session?: true }>();
  /** When a drop notice last went out, per message type (keyed "<conn>:<type>" for one connection's). */
  private readonly droppedNotices = new Map<string, number>();
  /** Whether prompts may start; see `holdDispatch`. */
  private ready: boolean;
  private readonly checkpointSender: CheckpointSender;

  constructor(private readonly options: RoomHostOptions) {
    this.checkpointSender = new CheckpointSender({ transport: options.transport, send: (conn, message) => this.sendTo(conn, message) });
    // Frames in flight when the transport drops may be lost; the receivers reset and ask again.
    options.transport.onOutage?.((affects) => this.checkpointSender.cancelAll(affects));
    this.ready = !options.restore && !options.holdDispatch;
    this.session = new HostSession(options.key);
    const restore = options.restore;
    this.epoch = restore?.epoch ?? randomBytes(12).toString("base64url");
    this.transcript = restore ? RoomTranscript.restore(restore.transcript, options.transcriptBytes) : new RoomTranscript(options.transcriptBytes);
    this.maxParticipants = Math.max(1, options.maxParticipants ?? 32);
    this.roster = new Roster({ reviewer: options.reviewer, restore: restore?.returning, onWarning: options.onWarning });
    this.ledger = new UsageLedger({ promptLimit: options.promptLimit, restore });
    this.prompts = new PromptQueue({
      limits: options.queueLimits,
      notice: (kind, text, tone) => this.notice(kind, text, tone),
      released: () => this.dispatchNext(),
    });
    if (restore) {
      const dropped = this.prompts.restore(restore.queue, restore.promptAuthors);
      if (dropped) options.onWarning?.(`Dropped ${dropped === 1 ? "1 queued prompt" : `${dropped} queued prompts`} from the saved room: the queue was over its limit.`);
      this.endUnfinishedTurns();
    }
    this.host = {
      id: "host",
      name: options.hostName,
      joinedAt: new Date().toISOString(),
      host: true,
      synced: true,
      capabilities: ["viewer", "prompter", "reviewer", "host"],
    };
    options.transport.attach({
      open: (conn) => this.opened(conn),
      data: (conn, frame) => this.received(conn, frame),
      close: (conn) => this.disconnected(conn),
    });
  }

  /** The room's state for a restarted host to carry on with. */
  snapshot(): RoomHostSnapshot {
    return {
      epoch: this.epoch,
      transcript: this.transcript.snapshot(),
      returning: this.roster.snapshot(),
      queue: this.prompts.list(),
      ...this.ledger.snapshot(),
      promptAuthors: this.prompts.authorsSnapshot(),
    };
  }

  /** The model and reasoning level the room has chosen, which may differ from the agent's defaults. */
  agentSettings(): { model?: string; effort?: string } {
    return { ...(this.agentConfig?.model ? { model: this.agentConfig.model } : {}), ...(this.agentConfig?.effort ? { effort: this.agentConfig.effort } : {}) };
  }

  /** Why the queue is holding its prompts, or undefined while prompts start as usual. */
  queueHoldState(): QueueHold | undefined {
    return this.prompts.holdState();
  }

  /**
   * Start queued prompts again after a usage limit, before it resets by
   * itself (the host knows their plan best). A queue held because the agent
   * exited stays held: only restarting the room brings the agent back.
   */
  resumeQueue(byName = this.host.name): { resumed: boolean; reason?: string } {
    const hold = this.prompts.holdState();
    if (!hold) return { resumed: false, reason: "The queue isn't paused." };
    if (hold.reason === "agent-exited") return { resumed: false, reason: "The agent has stopped, so the queue stays paused. Restart the room to carry on: reload the VS Code window, or stop the host and run multicode host --resume." };
    this.prompts.release(`${byName} resumed the queue.`);
    return { resumed: true };
  }

  /** Start running queued prompts (a restored room's included). Call once the agent has started. */
  startDispatch(): void {
    this.ready = true;
    this.dispatchNext();
  }

  participants(): RoomParticipant[] {
    return [...this.connections.values()].flatMap((connection) => connection.stage === "admitted" ? [connection.participant] : []);
  }

  /** `images`: what the host's terminal UI attached (already checked against their types), kept as a participant's are. */
  submitHostPrompt(text: string, settings: { model?: string; effort?: string } = {}, images: readonly PromptImage[] = []): string {
    const promptId = randomUUID();
    this.enqueue({ promptId, participantId: this.host.id, participantName: this.host.name, text: text.trim(), ...settings, submittedAt: new Date().toISOString(), ...promptAttachments(images) }, { images });
    return promptId;
  }

  /** Usage per person, most active first. */
  usageReport(): { usage: ParticipantUsage[]; promptLimit: number | null } {
    return this.ledger.report();
  }

  /** Every prompt that has run here, oldest first. */
  promptHistory(): PromptRecord[] {
    return this.ledger.history();
  }

  /** Tells the room the host is stopping the turn, as a participant's stop does; there is nothing to announce between turns. */
  noteHostInterrupt(): void {
    if (this.activePrompt) this.broadcast({ type: "agent.interrupt.requested", participantId: this.host.id, name: this.host.name });
  }

  setPromptLimit(limit: number | null): void {
    this.ledger.setLimit(limit);
    this.broadcastUsage();
  }

  publishAgentEvent(event: AgentEvent): void {
    if (event.type === "turn.usage") {
      this.ledger.turnUsage(event, this.activePrompt?.participantName, this.host.name);
      this.broadcastUsage();
      return;
    }
    if ("threadId" in event && typeof event.threadId === "string" && event.threadId) this.threadId = event.threadId;
    if (event.type === "turn.started") this.ledger.turnStarted(event.turnId, this.activePrompt?.participantName);
    this.trackStatus(event);
    const fitted = fitAgentEvent(event);
    trackDecisions(this.openDecisions, fitted, (request) => ({
      digest: decisionDigest(request),
      ...(request.type === "approval.requested" && request.truncated ? { truncated: true as const } : {}),
      ...(request.type === "approval.requested" && approvalView(request).sessionOption ? { session: true as const } : {}),
    }));
    if (this.openDecisions.size > 500) this.openDecisions.delete(this.openDecisions.keys().next().value as DecisionKey);
    this.broadcast({ type: "agent.event", event: fitted });
    if (event.type === "agent.status" && event.kind === "rate-limited") {
      // A transient status with no text: the agent is allowed again.
      if (event.text) this.prompts.pause({ reason: "rate-limited", ...(event.until !== undefined ? { until: event.until } : {}) });
      else if (this.prompts.holdState()?.reason === "rate-limited") this.prompts.release("The usage limit has lifted, so the queue is running again.");
    }
    if (event.type === "turn.completed") {
      this.activePrompt = null;
      this.prompts.turnCompleted();
      // The agent's process is gone, or its input is (Codex's stdin failing without an exit), so the next prompt
      // would only fail. agent.exited usually follows; holding here as well covers the times it doesn't.
      if (event.status === "process-exited") this.prompts.pause({ reason: "agent-exited" });
      else this.dispatchNext();
    } else if (event.type === "agent.exited") {
      this.activePrompt = null;
      this.prompts.pause({ reason: "agent-exited" });
    } else if (event.type === "agent.started" && this.prompts.holdState()?.reason === "agent-exited") {
      this.prompts.release("The agent is back, so the queue is running again.");
    }
  }

  /** A line in the room's conversation from the host itself, which every client shows (unknown status kinds included). */
  private notice(kind: string, text: string, tone: "muted" | "warning"): void {
    this.broadcast({ type: "agent.event", event: agentStatus(this.threadId, kind, text, { tone }) });
  }

  /**
   * The transient status on the working line (a retry, a usage limit), so a
   * joiner sees it too. The agent moving on, or its turn ending, clears it.
   */
  private trackStatus(event: AgentEvent): void {
    if (event.type === "agent.status") {
      if (event.transient) this.currentStatus = event.text ? event : undefined;
      return;
    }
    const progress = event.type === "agent.message.delta" || event.type === "agent.reasoning.delta" || event.type === "tool.started" || event.type === "command.started";
    if (progress || event.type === "turn.completed" || event.type === "agent.exited") this.currentStatus = undefined;
  }

  publishAgentConfig(config: AgentConfig): void {
    this.agentConfig = config;
    this.broadcast({ type: "agent.config", config });
  }

  publishWorkspaceDiff(diff: WorkspaceDiff): void {
    this.latestDiff = diff;
    this.broadcast({ type: "workspace.diff", diff });
  }

  /** Agent previews are already encrypted with the room's content key; late joiners get the latest one. */
  publishCollaborationEvent(event: CollaborationEvent): void {
    if (event.kind === "agent.preview") this.latestPreview = event;
    this.broadcast({ type: "collab.event", event });
  }

  /**
   * Without a target, announce a new checkpoint; participants that mirror the
   * workspace then ask for it. With a target, send the bundle to that
   * participant: see `sendWorkspaceCheckpoint`. The host itself uses
   * MirrorPublisher; this one-bundle form serves tests and the e2e compat scenario.
   */
  publishWorkspaceCheckpoint(checkpoint: WorkspaceCheckpoint, targetParticipantId?: string, transfer?: { windowed?: boolean }): void {
    const described = workspaceCheckpointDescriptor(checkpoint, Buffer.from(checkpoint.bundle, "base64"));
    if (targetParticipantId) this.sendWorkspaceCheckpoint(targetParticipantId, described, transfer);
    else this.announceWorkspaceCheckpoint(described.descriptor);
  }

  /** Whether anyone in the room mirrors the workspace, and so wants checkpoints. */
  hasMirrorParticipants(): boolean {
    return this.participants().some((participant) => participant.protocolCapabilities?.includes("workspace-mirror-v1"));
  }

  /** Tell everyone about a problem that isn't any one participant's (a non-fatal room.error). */
  broadcastError(message: string): void {
    this.broadcast({ type: "room.error", message });
  }

  /**
   * Announce a new checkpoint. The descriptor describes one bundle of it
   * (the host's announce bundle); each transfer's own `start` is authoritative.
   * Transfers in flight carry on; see `CheckpointSender`.
   */
  announceWorkspaceCheckpoint(descriptor: WorkspaceCheckpointDescriptor): void {
    if (this.latestCheckpoint && descriptor.sequence <= this.latestCheckpoint.sequence) throw new Error("Workspace checkpoint sequence must increase");
    this.latestCheckpoint = descriptor;
    for (const participant of this.participants()) {
      if (!participant.protocolCapabilities?.includes("workspace-mirror-v1")) continue;
      participant.synced = false;
      this.broadcast({ type: "participant.syncing", participantId: participant.id, sequence: descriptor.sequence });
    }
    this.broadcast({ type: "workspace.checkpoint.available", checkpoint: descriptor });
  }

  /**
   * Stream an encrypted checkpoint to one participant, paced. `windowed`
   * defaults to what their last request asked for.
   */
  sendWorkspaceCheckpoint(participantId: string, checkpoint: { descriptor: WorkspaceCheckpointDescriptor; bundle: Buffer }, transfer: { windowed?: boolean } = {}): void {
    const target = this.findParticipant(participantId);
    if (!target) throw new Error("Checkpoint target participant is no longer connected");
    this.checkpointSender.request({ conn: target.conn, ...checkpoint, windowed: transfer.windowed ?? target.connection.windowedCheckpoints === true });
  }

  /**
   * Set a connected participant's roles. Returns a warning for the host when
   * the change is not what it seems: someone who joined with the reviewer
   * invite and loses the role gets it back by rejoining with the invite, until
   * the host replaces it (`setReviewerInvite`).
   */
  setParticipantCapabilities(participantId: string, capabilities: RoomParticipant["capabilities"]): { warning?: string } {
    const target = this.findParticipant(participantId);
    if (!target) throw new Error("Participant is no longer connected");
    const hadReviewer = target.participant.capabilities.includes("reviewer");
    target.participant.capabilities = [...new Set(capabilities.filter((capability) => capability !== "host"))];
    const hasReviewer = target.participant.capabilities.includes("reviewer");
    if (!hadReviewer && hasReviewer) this.roster.warnOlderReviewer(target.participant, target.connection.features);
    if (!hasReviewer) this.roster.forgetWarning(participantId);
    // The connection may have been admitted without the invite role (after a revoke) while the person still holds the invite.
    const invited = this.roster.rolesChanged(participantId, target.participant.capabilities, hadReviewer) || target.connection.reviewerByInvite === true;
    this.broadcast({ type: "participant.capabilities", participantId, capabilities: target.participant.capabilities });
    if (hadReviewer && !hasReviewer && invited) {
      return { warning: `${target.participant.name} joined with the reviewer invite and can become a reviewer again by rejoining with it. To stop that, replace the invite with /reviewer-invite new (multicode reviewer-invite --new) and give the new one to the reviewers you keep.` };
    }
    return {};
  }

  /**
   * Replace the reviewer invites (after one leaked, say). Everyone whose
   * reviewer role came from an old invite loses it; give the new invite to the
   * people who should keep it. `revoke: false` only adds invites (another v2
   * key), so the earlier ones keep working.
   */
  setReviewerInvite(reviewer: ReviewerVerifier | undefined, revoke = true): void {
    this.roster.reviewer = reviewer;
    if (!revoke) return;
    for (const [conn, connection] of this.connections) {
      if (connection.stage !== "admitted" || !connection.reviewerByInvite) continue;
      connection.reviewerByInvite = false;
      this.roster.forgetWarning(connection.participant.id);
      if (!connection.participant.capabilities.includes("reviewer")) continue;
      // Take the role away here, so whatever still arrives on this connection before the transport closes it is refused.
      connection.participant.capabilities = connection.participant.capabilities.filter((capability) => capability !== "reviewer");
      this.broadcast({ type: "participant.capabilities", participantId: connection.participant.id, capabilities: connection.participant.capabilities });
      // Their channel is keyed by the old invite: ask them to reconnect, which admits them without the role.
      this.options.transport.kick(conn, "The host replaced the reviewer invite", "reconnect"); // FROZEN: matched by deployed clients
    }
    this.roster.revokeInviteRoles();
    this.options.onChange?.();
  }

  /**
   * After the host's own connection to the relay was down, frames it sent in
   * the meantime may never have arrived. Ask every participant that can catch
   * up from history to reconnect, so each gets exactly what it missed. Call
   * this before the transport flushes its backlog, so those participants don't
   * receive part of it first. Older clients stay and get the backlog.
   * `only` limits it to the connections that went through the relay (a
   * loopback client never lost anything).
   */
  resync(only: (conn: number) => boolean = () => true): void {
    for (const [conn, connection] of this.connections) {
      // The relay reports the close, which announces the departure as usual.
      if (connection.stage === "admitted" && connection.history && only(conn)) this.options.transport.kick(conn, "The host reconnected; catching you up", "catch-up"); // FROZEN: matched by deployed clients
    }
  }

  close(): void {
    this.closed = true;
    this.checkpointSender.cancelAll();
    for (const [conn, connection] of this.connections) {
      if (connection.stage === "challenged") clearTimeout(connection.timer);
      else this.options.transport.kick(conn, "The host ended the room", "ended"); // FROZEN: matched by deployed clients
    }
    this.connections.clear();
  }

  private opened(conn: number): void {
    if (this.closed || this.connections.has(conn)) return;
    // Only a room with v2 reviewer invites offers the key exchange they need.
    const { challenge, frame, exchange } = this.session.challenge(Boolean(this.roster.reviewer?.keys?.length));
    const timer = setTimeout(() => {
      if (this.connections.get(conn)?.stage !== "challenged") return;
      this.connections.delete(conn);
      this.options.transport.kick(conn, "The room handshake timed out", "removed"); // FROZEN: matched by deployed clients
    }, this.options.handshakeTimeoutMs ?? 15_000);
    timer.unref?.();
    this.connections.set(conn, { stage: "challenged", challenge, timer, ...(exchange ? { exchange } : {}) });
    this.options.transport.send(conn, frame);
  }

  private received(conn: number, frame: Uint8Array): void {
    const connection = this.connections.get(conn);
    if (!connection) return;
    if (connection.stage === "challenged") { this.admit(conn, connection, frame); return; }
    let value: unknown;
    try {
      value = connection.channel.open(frame);
    } catch (error) {
      this.options.onWarning?.(`Ignored a room frame from ${connection.participant.name}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const parsed = roomClientMessageSchema.safeParse(value);
    if (!parsed.success) {
      const type = (value as { type?: unknown } | null)?.type;
      const newer = typeof type === "string" && !knownClientMessageTypes.has(type);
      this.sendTo(conn, { type: "room.error", message: newer ? "This room's host runs an older MultiCode and can't do that yet." : "Invalid room message" });
      return;
    }
    this.handle(conn, connection, parsed.data);
  }

  private admit(conn: number, connection: Extract<Connection, { stage: "challenged" }>, frame: Uint8Array): void {
    clearTimeout(connection.timer);
    let accepted: ReturnType<HostSession["acceptHello"]>;
    try {
      accepted = this.session.acceptHello(connection.challenge, frame, this.roster.reviewer, connection.exchange);
    } catch (error) {
      this.connections.delete(conn);
      const reason = error instanceof SessionKeyError ? "Invalid room key. Ask the host for a new invite." : error instanceof DisplayNameError ? error.message : "Invalid room handshake";
      this.options.transport.kick(conn, reason, "removed"); // FROZEN: matched by deployed clients
      return;
    }
    const { hello, channel } = accepted;
    // The security floor comes before anything the hello could change: a remembered participant's live connection stays.
    const refusal = helloFloorRefusal(hello);
    if (refusal) {
      // `code` is additive: clients that predate it read only `fatal`.
      this.options.transport.send(conn, channel.seal({ type: "room.error", message: refusal, fatal: true, code: closeCode.outdated }));
      this.connections.delete(conn);
      this.options.transport.kick(conn, refusal, "outdated");
      this.options.onWarning?.(`Turned away ${hello.name}: their MultiCode is too old for this room.`);
      return;
    }
    const author = hello.author ? { name: hello.author.name, email: hello.author.email } : undefined;
    const features = new Set([...(hello.protocolCapabilities ?? []), ...(hello.client?.features ?? [])]);
    const protocolCapabilities = (hello.protocolCapabilities ?? []).filter(isProtocolCapability);
    const rejoinKey = verifiedRejoinKey(hello);
    const remembered = this.roster.recall(rejoinKey);
    if (remembered) {
      // The same person on a new connection: retire the old one, which is usually already dead.
      const previous = this.findParticipant(remembered.id);
      if (previous) {
        this.connections.delete(previous.conn);
        // The client already replaced that socket, so this only tidies up: no fatal control for it.
        this.options.transport.kick(previous.conn, "Replaced by a newer connection", "catch-up"); // FROZEN: matched by deployed clients
        this.broadcast({ type: "participant.left", participantId: remembered.id, name: previous.participant.name });
      }
    }
    if (this.participants().length >= this.maxParticipants) {
      // `code` is additive: clients that predate it read only `fatal`.
      this.options.transport.send(conn, channel.seal({ type: "room.error", message: `Room participant limit of ${this.maxParticipants} reached`, fatal: true, code: closeCode.full }));
      this.connections.delete(conn);
      this.options.transport.kick(conn, "Room participant limit reached", "removed"); // FROZEN: matched by deployed clients
      return;
    }
    const { capabilities, reviewerByInvite } = admittedRoles(remembered, accepted.reviewer === "verified", hello.requestedRole);
    const participant: RoomParticipant = {
      id: remembered?.id ?? randomUUID(),
      name: hello.name,
      joinedAt: new Date().toISOString(),
      host: false,
      synced: !(this.latestCheckpoint && protocolCapabilities.includes("workspace-mirror-v1")),
      capabilities,
      protocolCapabilities,
      ...(hello.client?.version ? { version: hello.client.version } : {}),
    };
    if (rejoinKey) this.roster.remember(rejoinKey, participant, reviewerByInvite, remembered);
    // Announce the arrival before admitting, so the newcomer is not told about itself.
    this.broadcast({ type: "participant.joined", participant });
    this.connections.set(conn, { stage: "admitted", channel, participant, features, ...(author ? { author } : {}), ...(hello.history ? { history: true } : {}), ...(reviewerByInvite ? { reviewerByInvite: true } : {}), ...(rejoinKey ? { rejoinKey } : {}) });
    // Any reviewer, remembered ones included: a room resumed after the host updated may have them rejoin on an older client.
    if (capabilities.includes("reviewer")) this.roster.warnOlderReviewer(participant, features, false);
    else this.roster.forgetWarning(participant.id);
    this.options.transport.send(conn, this.session.accepted(channel));
    this.welcome(conn, {
      type: "room.welcome",
      roomId: this.options.roomId,
      selfId: participant.id,
      participants: [this.host, ...this.participants()],
      activePrompt: this.activePrompt,
      queue: this.prompts.list(),
      latestDiff: this.latestDiff,
      latestCheckpoint: this.latestCheckpoint,
      collabHistory: this.latestPreview ? [this.latestPreview] : [],
      ...(this.agentConfig ? { agentConfig: this.agentConfig } : {}),
      ...this.usageReport(),
      epoch: this.epoch,
      ...(hello.history ? { history: true } : {}),
      host: { ...(this.options.hostVersion ? { version: this.options.hostVersion } : {}), features: [...currentHostFeatures] },
    });
    // Sent before anything else can be broadcast, so the replay and the live conversation join up exactly.
    if (hello.history) {
      const after = hello.history.epoch === this.epoch ? hello.history.after ?? 0 : 0;
      for (const message of this.transcript.replay(this.epoch, after)) this.sendTo(conn, message);
    }
    // Unsequenced (clients read a missing seq as 0): it is live state, not history.
    if (this.currentStatus) this.sendTo(conn, { type: "agent.event", event: this.currentStatus });
    // At once, so a newer checkpoint is being announced before this participant asks for the welcome's.
    if (protocolCapabilities.includes("workspace-mirror-v1")) this.options.onMirrorParticipant?.(participant.id);
  }

  private handle(conn: number, connection: Extract<Connection, { stage: "admitted" }>, message: RoomClientMessage): void {
    const participant = connection.participant;
    const fail = (text: string) => this.sendTo(conn, { type: "room.error", message: text });
    const failWith = (prefix: string) => (error: unknown) => fail(`${prefix}${error instanceof Error ? error.message : String(error)}`);
    const can = (capability: "prompter" | "reviewer") => {
      if (participant.capabilities.includes(capability)) return true;
      fail(roleRefusal(capability));
      return false;
    };
    const allow = (key: string, limit: number) => {
      if (this.rates.allow(participant.id, key, limit)) return true;
      fail("Slow down: too many requests");
      return false;
    };

    switch (message.type) {
      case "workspace.ack": {
        // An ack for an older checkpoint is routine: a newer one was announced while it was in flight.
        if (this.latestCheckpoint && message.sequence < this.latestCheckpoint.sequence) return;
        if (!this.latestCheckpoint || message.sequence !== this.latestCheckpoint.sequence || message.commit !== this.latestCheckpoint.commit) {
          fail("Workspace acknowledgement does not match the latest checkpoint");
          return;
        }
        participant.synced = true;
        this.broadcast({ type: "participant.synced", participantId: participant.id, sequence: message.sequence, commit: message.commit });
        return;
      }
      case "workspace.checkpoint.request": {
        // So is a request for an older one: the client asks for the newer one when its announcement arrives.
        if (this.latestCheckpoint && message.sequence < this.latestCheckpoint.sequence) return;
        if (!this.latestCheckpoint || message.sequence !== this.latestCheckpoint.sequence) { fail("Requested workspace checkpoint is no longer available"); return; }
        if (!allow("checkpoint", 30)) return;
        const windowed = message.windowed === true;
        connection.windowedCheckpoints = windowed;
        void Promise.resolve(this.options.onCheckpointRequest(participant.id, message.sequence, { windowed, ...(message.have ? { have: message.have } : {}) })).catch(failWith(""));
        return;
      }
      case "workspace.checkpoint.progress": {
        // No rate limit and no error: the sender ignores anything but a step forward, and the transport bounds the frame rate.
        this.checkpointSender.progress(conn, message);
        return;
      }
      case "agent.interrupt.request": {
        if (!can("prompter") || !allow("interrupt", 10)) return;
        if (!this.activePrompt) { fail("There is no active turn to stop"); return; }
        this.broadcast({ type: "agent.interrupt.requested", participantId: participant.id, name: participant.name });
        void this.options.onInterrupt(participant).catch(failWith("Could not stop the turn: "));
        return;
      }
      case "workspace.action": {
        if (!can("reviewer") || !allow("workspace-action", 30)) return;
        void this.options.onWorkspaceAction(participant, message.action).catch(failWith(""));
        return;
      }
      case "approval.resolve": {
        if (!can("reviewer") || !this.matchesDecision(decisionKey(message), message.digest, fail)) return;
        const open = this.openDecisions.get(decisionKey(message));
        // A scope means something on an accept only; deny and stop ignore it.
        const session = message.decision === "accept" && message.scope === "session";
        if (session && !open?.session) { fail("That request can't be allowed for the session."); return; }
        // Part of the request never reached this participant: allowing it (for once or the session) needs their explicit say-so. Deny and stop never do.
        if (message.decision === "accept" && open?.truncated && message.acknowledgeTruncated !== true) {
          fail("Part of this request was too large to show, so allowing it needs a confirmation. Update MultiCode, or deny it.");
          return;
        }
        void this.options.onApproval(participant, message.requestId, message.decision, session ? { scope: "session" } : {}).catch(failWith(""));
        return;
      }
      case "input.resolve": {
        if (!can("reviewer") || !this.matchesDecision(decisionKey(message), message.digest, fail)) return;
        void this.options.onInput(participant, message.requestId, message.answers).catch(failWith(""));
        return;
      }
      case "agent.settings.update": {
        if (!can("prompter")) return;
        if (!this.agentConfig) { fail("Agent settings are not available yet"); return; }
        const refusal = this.settingsRefusal(message.model, message.effort);
        if (refusal) { fail(refusal); return; }
        const before = this.agentConfig;
        this.publishAgentConfig({ ...before, model: message.model, effort: message.effort });
        // Everyone's prompts run on the host's account: say who changed what they cost.
        const changed = settingsChange(before, message.model, message.effort);
        if (changed) this.notice("settings-changed", `${participant.name} ${changed}.`, "muted");
        return;
      }
      case "prompt.update":
      case "prompt.remove":
      case "prompt.steer": {
        if (!allow("queue", 60) || !can("prompter")) return;
        const queued = this.prompts.find(message.promptId);
        if (!queued) { fail("Queued prompt was not found"); return; }
        if (this.prompts.isSteering(queued.promptId)) { fail("That prompt is already steering the active turn"); return; }
        if (message.type === "prompt.update") {
          const refusal = this.settingsRefusal(message.model, message.effort, true);
          if (refusal) { fail(refusal); return; }
          const updated: QueuedPrompt = { ...queued, text: message.text, ...(message.model ? { model: message.model } : {}), ...(message.effort ? { effort: message.effort } : {}) };
          if (!this.prompts.update(updated)) { fail(queueFullMessage); return; }
          this.broadcast({ type: "prompt.updated", prompt: updated });
          return;
        }
        if (message.type === "prompt.remove") {
          this.prompts.remove(queued.promptId);
          this.broadcast({ type: "prompt.removed", promptId: queued.promptId });
          return;
        }
        if (!this.activePrompt) { fail("There is no active turn to steer"); return; }
        void this.options.onSteer(queued, this.prompts.startSteering(queued.promptId)).then(() => {
          this.prompts.steered(queued.promptId);
          this.broadcast({ type: "prompt.steered", prompt: queued });
          this.recordPrompt(queued);
          this.dispatchNext();
        }).catch((error: unknown) => {
          this.prompts.steerFailed(queued.promptId);
          fail(`Could not steer: ${error instanceof Error ? error.message : String(error)}`);
          this.dispatchNext();
        });
        return;
      }
      case "prompt.submit": {
        if (!allow("prompt", 20) || !can("prompter")) return;
        if (this.prompts.hasSeen(message.promptId)) { fail("That prompt was already submitted"); return; }
        if (!participant.capabilities.includes("reviewer")) {
          const key = participant.name.toLocaleLowerCase();
          const overLimit = this.ledger.limitRefusal(participant.name, () => (this.startingPrompt?.participantName.toLocaleLowerCase() === key ? 1 : 0) + this.prompts.countBy(participant.name));
          if (overLimit) { fail(overLimit); return; }
        }
        const settingsRefused = this.settingsRefusal(message.model, message.effort, true);
        if (settingsRefused) { fail(settingsRefused); return; }
        const images = message.images ?? [];
        if (!images.every(imageMatchesType)) { fail("An attached image isn't the kind of image it says it is"); return; }
        const prompt: QueuedPrompt = {
          promptId: message.promptId,
          participantId: participant.id,
          participantName: participant.name,
          text: message.text,
          ...(message.model ? { model: message.model } : {}),
          ...(message.effort ? { effort: message.effort } : {}),
          submittedAt: new Date().toISOString(),
          ...promptAttachments(images),
        };
        const refusal = this.prompts.refusal(prompt);
        if (refusal) { fail(refusal); return; }
        this.enqueue(prompt, { images, author: connection.author });
        return;
      }
    }
  }

  /**
   * Why a model and reasoning level can't be used in this room, or undefined
   * when they can. The same check holds for the room's setting and for one
   * prompt's (`perPrompt`, where both are optional): either way the host pays
   * for it, so a prompt can't name a model the room doesn't offer.
   */
  private settingsRefusal(model: string | undefined, effort: string | undefined, perPrompt = false): string | undefined {
    if (perPrompt && !model && !effort) return undefined;
    // A prompt can name its model before the agent has said which it offers; dispatchNext checks it then.
    if (!this.agentConfig) return perPrompt ? undefined : "Agent settings are not available yet";
    const { models } = this.agentConfig;
    const selectedModel = models.find((option) => option.model === (model ?? this.agentConfig?.model));
    if (model && models.length && !selectedModel) return "Selected model is not available in this room";
    if (perPrompt && !effort) return undefined;
    if (selectedModel?.supportedReasoningEfforts.length && !selectedModel.supportedReasoningEfforts.some((option) => option.reasoningEffort === effort)) return "Selected reasoning level is not available for this model";
    return undefined;
  }

  /**
   * Whether an answer is to the request the agent actually made: every remote
   * answer must carry the digest of an open request. Host-local answers don't
   * come through here.
   */
  private matchesDecision(key: DecisionKey, digest: string | undefined, fail: (text: string) => void): boolean {
    if (digest !== undefined && this.openDecisions.get(key)?.digest === digest) return true;
    fail(digest === undefined ? "Update MultiCode to answer requests in this room." : "That request is no longer open, or isn't the one the agent made. Nothing was answered.");
    return false;
  }

  private disconnected(conn: number): void {
    const connection = this.connections.get(conn);
    if (!connection) return;
    this.connections.delete(conn);
    if (connection.stage === "challenged") { clearTimeout(connection.timer); return; }
    this.checkpointSender.cancel(conn);
    this.broadcast({ type: "participant.left", participantId: connection.participant.id, name: connection.participant.name });
  }

  private findParticipant(participantId: string): { conn: number; participant: RoomParticipant; connection: Extract<Connection, { stage: "admitted" }> } | undefined {
    for (const [conn, connection] of this.connections) {
      if (connection.stage === "admitted" && connection.participant.id === participantId) return { conn, participant: connection.participant, connection };
    }
    return undefined;
  }

  /** Queue a prompt (with what only the host keeps of it) and start it if nothing is running. An empty prompt is refused, keeping nothing. */
  private enqueue(prompt: QueuedPrompt, extras: Parameters<PromptQueue["add"]>[1] = {}): void {
    this.prompts.add(prompt, extras);
    this.broadcast({ type: "prompt.queued", prompt, position: this.prompts.length + (this.activePrompt ? 1 : 0) });
    this.dispatchNext();
  }

  private dispatchNext(): void {
    if (!this.ready || this.closed || this.activePrompt) return;
    const next = this.prompts.next();
    if (!next) return;
    const { prompt, images } = next;
    // A prompt queued before the agent published its settings has its model and reasoning level checked now,
    // before anyone is told it started.
    const refused = prompt.model || prompt.effort ? this.settingsRefusal(prompt.model, prompt.effort, true) : undefined;
    if (refused) {
      this.prompts.takeAuthor(prompt.promptId);
      this.broadcast({ type: "room.error", message: `Could not start prompt: ${refused}` });
      this.broadcast({ type: "prompt.removed", promptId: prompt.promptId });
      this.dispatchNext();
      return;
    }
    this.activePrompt = prompt;
    this.broadcast({ type: "prompt.started", prompt });
    this.startingPrompt = prompt;
    const settled = () => { if (this.startingPrompt === prompt) this.startingPrompt = null; };
    // Counted once the agent has it: a prompt that never started costs its author nothing.
    void this.options.onPrompt(prompt, images).then(() => { settled(); this.recordPrompt(prompt); }, (error: unknown) => {
      settled();
      this.prompts.takeAuthor(prompt.promptId);
      this.broadcast({ type: "room.error", message: `Could not start prompt: ${error instanceof Error ? error.message : String(error)}` });
      if (this.activePrompt?.promptId === prompt.promptId) {
        this.activePrompt = null;
        // Clients showed it as started; no turn will complete it, so tell them it is gone.
        this.broadcast({ type: "prompt.removed", promptId: prompt.promptId });
      }
      this.dispatchNext();
    });
  }

  /** Counts a prompt that started (or steered the active turn) against its author. */
  private recordPrompt(prompt: QueuedPrompt): void {
    // The identity the author had when they submitted it: they may have left by the time it runs.
    const author = this.prompts.takeAuthor(prompt.promptId) ?? (prompt.participantId === this.host.id ? undefined : this.findParticipant(prompt.participantId)?.connection.author);
    this.ledger.record(prompt, author);
    this.broadcastUsage();
  }

  private broadcastUsage(): void {
    this.broadcast({ type: "room.usage", ...this.usageReport() });
  }

  private sendTo(conn: number, message: RoomServerMessage): void {
    if (this.sendIfFits(conn, message)) return;
    this.options.onWarning?.(`Dropped an oversized ${message.type} message`);
    const notice = this.droppedNotice(message, `${conn}:`);
    if (notice) this.sendIfFits(conn, notice);
  }

  /**
   * A room.error telling people what the host couldn't send, at most one per
   * message type (per `scope`) a minute, and never about a room.error itself.
   */
  private droppedNotice(message: RoomServerMessage, scope = ""): RoomServerMessage | undefined {
    if (message.type === "room.error") return undefined;
    const key = `${scope}${message.type}`, now = Date.now(), last = this.droppedNotices.get(key);
    if (last !== undefined && now - last < droppedNoticeMs) return undefined;
    this.droppedNotices.set(key, now);
    if (this.droppedNotices.size > 1_000) this.droppedNotices.delete(this.droppedNotices.keys().next().value as string);
    return { type: "room.error", message: `The host couldn't send ${droppedLabels[message.type] ?? `a ${message.type} message`} because it was too large.` };
  }

  /** Send `message` to one connection. False only when it is too large for a sealed frame (and so was not sent). */
  private sendIfFits(conn: number, message: RoomServerMessage): boolean {
    const connection = this.connections.get(conn);
    if (connection?.stage !== "admitted") return true;
    const frame = connection.channel.seal(message);
    if (frame.byteLength > maxSealedPayloadBytes) return false;
    this.options.transport.send(conn, frame);
    return true;
  }

  /**
   * Welcome a newcomer. A large workspace diff and its preview (or a long
   * queue, which `queueLimits` bounds) can take the welcome past one sealed frame; then it goes without
   * them, one at a time, and what it left out follows as messages of their
   * own, which each fit. The preview stays in the welcome when it can, since
   * a preview sent on its own reads to clients as a new one.
   */
  private welcome(conn: number, welcome: Extract<RoomServerMessage, { type: "room.welcome" }>): void {
    if (this.sendIfFits(conn, welcome)) return;
    const withoutDiff = { ...welcome, latestDiff: null };
    const withoutPreview = { ...withoutDiff, collabHistory: [] };
    const withoutQueue = { ...withoutPreview, queue: [] };
    const sent = [withoutDiff, withoutPreview].find((candidate) => this.sendIfFits(conn, candidate)) ?? withoutQueue;
    if (sent === withoutQueue) this.sendTo(conn, withoutQueue);
    // With history, the latest diff arrives in order inside it.
    if (welcome.latestDiff && !welcome.history) this.sendTo(conn, { type: "workspace.diff", diff: welcome.latestDiff });
    if (sent !== withoutDiff) for (const event of welcome.collabHistory) this.sendTo(conn, { type: "collab.event", event });
    if (sent === withoutQueue) {
      welcome.queue.forEach((prompt, index) => this.sendTo(conn, { type: "prompt.queued", prompt, position: index + 1 + (welcome.activePrompt ? 1 : 0) }));
    }
  }

  /** A turn that was running when the previous host stopped never finishes; end it for everyone, live and in replay. */
  private endUnfinishedTurns(): void {
    for (const { turnId, threadId } of this.transcript.unfinishedTurns()) this.broadcast({ type: "agent.event", event: { type: "turn.completed", threadId, turnId, status: "interrupted" } });
  }

  private broadcast(original: RoomServerMessage): void {
    const message = belongsInTranscript(original) ? this.transcript.record(original) : original;
    this.options.onChange?.(message);
    this.options.onRoomEvent?.(message);
    const frame = this.session.broadcast(message);
    if (frame.byteLength > maxSealedPayloadBytes) {
      if (message.seq !== undefined) this.transcript.forget(message.seq);
      this.options.onWarning?.(`Dropped an oversized ${message.type} message`);
      const notice = this.droppedNotice(message);
      if (notice) this.broadcast(notice);
      return;
    }
    this.options.transport.broadcast(frame);
  }
}

/** What a settings update changed, as "switched the model to X", or undefined when it changed nothing. */
function settingsChange(before: AgentConfig, model: string, effort: string | undefined): string | undefined {
  const name = before.models.find((option) => option.model === model)?.displayName || model;
  const modelChanged = model !== before.model;
  const effortChanged = (effort ?? "") !== (before.effort ?? "");
  if (modelChanged && effort) return `switched the model to ${name} (${effort} reasoning)`;
  if (modelChanged) return `switched the model to ${name}`;
  if (effortChanged) return effort ? `set reasoning to ${effort}` : "reset reasoning to the model's default";
  return undefined;
}
