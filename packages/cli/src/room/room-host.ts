import { randomBytes, randomUUID } from "node:crypto";
import {
  HostChannel,
  HostSession,
  SessionKeyError,
  checkpointChunkBytes,
  maxSealedPayloadBytes,
  roomClientMessageSchema,
  verifiedRejoinKey,
  type AgentConfig,
  type AgentEvent,
  type AgentInputAnswers,
  type ApprovalDecision,
  type CollaborationEvent,
  type ParticipantUsage,
  type QueuedPrompt,
  type RoomClientMessage,
  type RoomParticipant,
  type RoomServerMessage,
  type WorkspaceAction,
  type WorkspaceCheckpoint,
  type WorkspaceCheckpointDescriptor,
  type WorkspaceDiff,
} from "@multicode/protocol";
import { workspaceCheckpointDescriptor } from "../checkpoint-transfer.js";
import { RoomTranscript, belongsInTranscript } from "./transcript.js";

/**
 * Carries opaque frames between the host and its participants: through the
 * relay, or directly when the host listens on the local network. Connections
 * are numbered by the transport.
 */
export interface RoomTransport {
  attach(events: RoomTransportEvents): void;
  send(conn: number, frame: Uint8Array): void;
  broadcast(frame: Uint8Array): void;
  /** Close a connection; `reason` is shown to it in plain text. */
  kick(conn: number, reason: string): void;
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
  /** How much conversation to keep for late joiners, in bytes. */
  transcriptBytes?: number;
  onPrompt: (prompt: QueuedPrompt) => Promise<void>;
  onSteer: (prompt: QueuedPrompt) => Promise<void>;
  onInterrupt: (participant: RoomParticipant) => Promise<void>;
  onWorkspaceAction: (participant: RoomParticipant, action: WorkspaceAction) => Promise<void>;
  onApproval: (participant: RoomParticipant, requestId: string | number, decision: ApprovalDecision) => Promise<void>;
  onInput: (participant: RoomParticipant, requestId: string, answers: AgentInputAnswers | null) => Promise<void>;
  onCheckpointRequest: (participantId: string, sequence: number) => Promise<void> | void;
  /** Every message the room broadcasts, for the host's own terminal and bookkeeping. */
  onRoomEvent?: (message: RoomServerMessage) => void;
  onWarning?: (message: string) => void;
}

type Connection =
  | { stage: "challenged"; challenge: string; timer: ReturnType<typeof setTimeout> }
  | { stage: "admitted"; channel: HostChannel; participant: RoomParticipant; rates: Map<string, { startedAt: number; count: number }>; author?: GitAuthor; history?: boolean };

export interface GitAuthor { name: string; email: string }

/** A prompt that ran in the room, for the pull request description and co-author credit. */
export interface PromptRecord { name: string; text: string; author?: GitAuthor }

const maxPromptRecords = 500;

/** People remembered for a reconnect, so a blip does not cost them their ID or roles. */
const maxReturningParticipants = 256;

const maxEventText = 60_000;

/** Keep agent output small enough that a sealed event always fits in one frame. */
function fitEvent(event: AgentEvent): AgentEvent {
  const fitted = { ...event } as AgentEvent & { text?: string; output?: string; truncated?: boolean };
  if (typeof fitted.text === "string" && fitted.text.length > maxEventText) { fitted.text = fitted.text.slice(0, maxEventText); fitted.truncated = true; }
  if (typeof fitted.output === "string" && fitted.output.length > maxEventText) { fitted.output = fitted.output.slice(0, maxEventText); fitted.truncated = true; }
  return fitted;
}

/**
 * The room itself, run by the host: who is here and what they may do, the
 * prompt queue, agent settings, and workspace checkpoints. Participants talk
 * to it through an end-to-end encrypted session, so the transport in between
 * (including a hosted relay) only ever carries ciphertext.
 */
export class RoomHost {
  private readonly session: HostSession;
  private readonly connections = new Map<number, Connection>();
  private readonly queue: QueuedPrompt[] = [];
  private readonly steeringPromptIds = new Set<string>();
  private readonly seenPromptIds = new Set<string>();
  private activePrompt: QueuedPrompt | null = null;
  private latestDiff: WorkspaceDiff | null = null;
  private latestPreview: CollaborationEvent | undefined;
  private latestCheckpoint: WorkspaceCheckpointDescriptor | null = null;
  private agentConfig: AgentConfig | undefined;
  private readonly host: RoomParticipant;
  private readonly maxParticipants: number;
  private closed = false;
  private readonly usage = new Map<string, ParticipantUsage>();
  private readonly turnOwners = new Map<string, string>();
  private lastPromptOwner: string | undefined;
  private promptLimit: number | null;
  private readonly promptRecords: PromptRecord[] = [];
  /** This run of the room: transcript `seq` numbers only mean something within it. */
  private readonly epoch = randomBytes(12).toString("base64url");
  private readonly transcript: RoomTranscript;
  /** Participant ID and roles by verified rejoin key. */
  private readonly returning = new Map<string, { id: string; capabilities: RoomParticipant["capabilities"] }>();

  constructor(private readonly options: RoomHostOptions) {
    this.session = new HostSession(options.key);
    this.transcript = new RoomTranscript(options.transcriptBytes);
    this.maxParticipants = Math.max(1, options.maxParticipants ?? 32);
    this.promptLimit = normalizeLimit(options.promptLimit);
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

  participants(): RoomParticipant[] {
    return [...this.connections.values()].flatMap((connection) => connection.stage === "admitted" ? [connection.participant] : []);
  }

  submitHostPrompt(text: string, settings: { model?: string; effort?: string } = {}): string {
    const promptId = randomUUID();
    this.enqueue({ promptId, participantId: this.host.id, participantName: this.host.name, text: text.trim(), ...settings, submittedAt: new Date().toISOString() });
    return promptId;
  }

  /** Usage per person, most active first. */
  usageReport(): { usage: ParticipantUsage[]; promptLimit: number | null } {
    return { usage: [...this.usage.values()].map((entry) => ({ ...entry })).sort((a, b) => b.prompts - a.prompts || b.tokens - a.tokens), promptLimit: this.promptLimit };
  }

  /** Every prompt that has run here, oldest first. */
  promptHistory(): PromptRecord[] {
    return this.promptRecords.map((record) => ({ ...record, ...(record.author ? { author: { ...record.author } } : {}) }));
  }

  setPromptLimit(limit: number | null): void {
    this.promptLimit = normalizeLimit(limit);
    this.broadcastUsage();
  }

  publishAgentEvent(event: AgentEvent): void {
    if (event.type === "turn.usage") {
      const owner = this.turnOwners.get(event.turnId) ?? this.activePrompt?.participantName ?? this.lastPromptOwner ?? this.host.name;
      const entry = this.usageFor(owner);
      entry.tokens += Math.max(0, event.tokens);
      if (event.costUsd !== undefined) entry.costUsd = (entry.costUsd ?? 0) + Math.max(0, event.costUsd);
      this.broadcastUsage();
      return;
    }
    if (event.type === "turn.started") {
      const owner = this.activePrompt?.participantName ?? this.lastPromptOwner;
      if (owner) this.turnOwners.set(event.turnId, owner);
      if (this.turnOwners.size > 1_000) this.turnOwners.delete(this.turnOwners.keys().next().value as string);
    }
    this.broadcast({ type: "agent.event", event: fitEvent(event) });
    if (event.type === "turn.completed" && event.status !== "pending-conflict") {
      this.activePrompt = null;
      this.dispatchNext();
    } else if (event.type === "agent.exited") {
      this.activePrompt = null;
    }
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
   * workspace then ask for it. With a target, stream the bundle to that participant.
   */
  publishWorkspaceCheckpoint(checkpoint: WorkspaceCheckpoint, targetParticipantId?: string): void {
    const { descriptor, bundle } = workspaceCheckpointDescriptor(checkpoint);
    if (!targetParticipantId) {
      if (this.latestCheckpoint && descriptor.sequence <= this.latestCheckpoint.sequence) throw new Error("Workspace checkpoint sequence must increase");
      this.latestCheckpoint = descriptor;
      for (const participant of this.participants()) {
        if (!participant.protocolCapabilities?.includes("workspace-mirror-v1")) continue;
        participant.synced = false;
        this.broadcast({ type: "participant.syncing", participantId: participant.id, sequence: descriptor.sequence });
      }
      this.broadcast({ type: "workspace.checkpoint.available", checkpoint: descriptor });
      return;
    }
    const target = this.findParticipant(targetParticipantId);
    if (!target) throw new Error("Checkpoint target participant is no longer connected");
    this.sendTo(target.conn, { type: "workspace.checkpoint.start", checkpoint: descriptor });
    for (let index = 0; index < descriptor.chunkCount; index += 1) {
      const data = bundle.subarray(index * checkpointChunkBytes, (index + 1) * checkpointChunkBytes).toString("base64");
      this.sendTo(target.conn, { type: "workspace.checkpoint.chunk", chunk: { sequence: descriptor.sequence, index, data } });
    }
    this.sendTo(target.conn, { type: "workspace.checkpoint.complete", sequence: descriptor.sequence });
  }

  setParticipantCapabilities(participantId: string, capabilities: RoomParticipant["capabilities"]): void {
    const target = this.findParticipant(participantId);
    if (!target) throw new Error("Participant is no longer connected");
    target.participant.capabilities = [...new Set(capabilities.filter((capability) => capability !== "host"))];
    for (const remembered of this.returning.values()) if (remembered.id === participantId) remembered.capabilities = [...target.participant.capabilities];
    this.broadcast({ type: "participant.capabilities", participantId, capabilities: target.participant.capabilities });
  }

  /**
   * After the host's own connection to the relay was down, frames it sent in
   * the meantime may never have arrived. Ask every participant that can catch
   * up from history to reconnect, so each gets exactly what it missed. Call
   * this before the transport flushes its backlog, so those participants don't
   * receive part of it first. Older clients stay and get the backlog.
   */
  resync(): void {
    for (const [conn, connection] of this.connections) {
      // The relay reports the close, which announces the departure as usual.
      if (connection.stage === "admitted" && connection.history) this.options.transport.kick(conn, "The host reconnected; catching you up");
    }
  }

  close(): void {
    this.closed = true;
    for (const [conn, connection] of this.connections) {
      if (connection.stage === "challenged") clearTimeout(connection.timer);
      else this.options.transport.kick(conn, "The host ended the room");
    }
    this.connections.clear();
  }

  private opened(conn: number): void {
    if (this.closed || this.connections.has(conn)) return;
    const { challenge, frame } = this.session.challenge();
    const timer = setTimeout(() => {
      if (this.connections.get(conn)?.stage !== "challenged") return;
      this.connections.delete(conn);
      this.options.transport.kick(conn, "The room handshake timed out");
    }, this.options.handshakeTimeoutMs ?? 15_000);
    timer.unref?.();
    this.connections.set(conn, { stage: "challenged", challenge, timer });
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
    if (!parsed.success) { this.sendTo(conn, { type: "room.error", message: "Invalid room message" }); return; }
    this.handle(conn, connection, parsed.data);
  }

  private admit(conn: number, connection: Extract<Connection, { stage: "challenged" }>, frame: Uint8Array): void {
    clearTimeout(connection.timer);
    let accepted: ReturnType<HostSession["acceptHello"]>;
    try {
      accepted = this.session.acceptHello(connection.challenge, frame);
    } catch (error) {
      this.connections.delete(conn);
      this.options.transport.kick(conn, error instanceof SessionKeyError ? "Invalid room key. Ask the host for a new invite." : "Invalid room handshake");
      return;
    }
    const { hello, channel } = accepted;
    const author = hello.author ? { name: hello.author.name, email: hello.author.email } : undefined;
    const protocolCapabilities = hello.protocolCapabilities ?? [];
    const rejoinKey = verifiedRejoinKey(hello);
    const remembered = rejoinKey ? this.returning.get(rejoinKey) : undefined;
    if (remembered) {
      // The same person on a new connection: retire the old one, which is usually already dead.
      const previous = this.findParticipant(remembered.id);
      if (previous) {
        this.connections.delete(previous.conn);
        this.options.transport.kick(previous.conn, "Replaced by a newer connection");
        this.broadcast({ type: "participant.left", participantId: remembered.id, name: previous.participant.name });
      }
    }
    if (this.participants().length >= this.maxParticipants) {
      this.options.transport.send(conn, channel.seal({ type: "room.error", message: `Room participant limit of ${this.maxParticipants} reached`, fatal: true }));
      this.connections.delete(conn);
      this.options.transport.kick(conn, "Room participant limit reached");
      return;
    }
    const participant: RoomParticipant = {
      id: remembered?.id ?? randomUUID(),
      name: hello.name,
      joinedAt: new Date().toISOString(),
      host: false,
      synced: !(this.latestCheckpoint && protocolCapabilities.includes("workspace-mirror-v1")),
      capabilities: remembered ? [...remembered.capabilities] : hello.requestedRole === "viewer" ? ["viewer"] : ["viewer", "prompter"],
      protocolCapabilities,
    };
    if (rejoinKey) {
      this.returning.delete(rejoinKey);
      this.returning.set(rejoinKey, { id: participant.id, capabilities: [...participant.capabilities] });
      if (this.returning.size > maxReturningParticipants) this.returning.delete(this.returning.keys().next().value as string);
    }
    // Announce the arrival before admitting, so the newcomer is not told about itself.
    this.broadcast({ type: "participant.joined", participant });
    this.connections.set(conn, { stage: "admitted", channel, participant, rates: new Map(), ...(author ? { author } : {}), ...(hello.history ? { history: true } : {}) });
    this.options.transport.send(conn, this.session.accepted(channel));
    this.sendTo(conn, {
      type: "room.welcome",
      roomId: this.options.roomId,
      selfId: participant.id,
      participants: [this.host, ...this.participants()],
      activePrompt: this.activePrompt,
      queue: [...this.queue],
      latestDiff: this.latestDiff,
      latestCheckpoint: this.latestCheckpoint,
      collabHistory: this.latestPreview ? [this.latestPreview] : [],
      ...(this.agentConfig ? { agentConfig: this.agentConfig } : {}),
      ...this.usageReport(),
      epoch: this.epoch,
      ...(hello.history ? { history: true } : {}),
    });
    // Sent before anything else can be broadcast, so the replay and the live conversation join up exactly.
    if (hello.history) {
      const after = hello.history.epoch === this.epoch ? hello.history.after ?? 0 : 0;
      for (const message of this.transcript.replay(this.epoch, after)) this.sendTo(conn, message);
    }
  }

  private handle(conn: number, connection: Extract<Connection, { stage: "admitted" }>, message: RoomClientMessage): void {
    const participant = connection.participant;
    const fail = (text: string) => this.sendTo(conn, { type: "room.error", message: text });
    const failWith = (prefix: string) => (error: unknown) => fail(`${prefix}${error instanceof Error ? error.message : String(error)}`);
    const can = (capability: "prompter" | "reviewer") => {
      if (participant.capabilities.includes(capability)) return true;
      fail(`You need the ${capability} role in this room to do that`);
      return false;
    };
    const allow = (key: string, limit: number) => {
      if (this.allowRate(connection, key, limit)) return true;
      fail("Slow down: too many requests");
      return false;
    };

    switch (message.type) {
      case "workspace.ack": {
        if (!this.latestCheckpoint || message.sequence !== this.latestCheckpoint.sequence || message.commit !== this.latestCheckpoint.commit) {
          fail("Workspace acknowledgement does not match the latest checkpoint");
          return;
        }
        participant.synced = true;
        this.broadcast({ type: "participant.synced", participantId: participant.id, sequence: message.sequence, commit: message.commit });
        return;
      }
      case "workspace.checkpoint.request": {
        if (!this.latestCheckpoint || message.sequence !== this.latestCheckpoint.sequence) { fail("Requested workspace checkpoint is no longer available"); return; }
        if (!allow("checkpoint", 30)) return;
        void Promise.resolve(this.options.onCheckpointRequest(participant.id, message.sequence)).catch(failWith(""));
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
        if (!can("reviewer")) return;
        void this.options.onApproval(participant, message.requestId, message.decision).catch(failWith(""));
        return;
      }
      case "input.resolve": {
        if (!can("reviewer")) return;
        void this.options.onInput(participant, message.requestId, message.answers).catch(failWith(""));
        return;
      }
      case "agent.settings.update": {
        if (!can("prompter")) return;
        if (!this.agentConfig) { fail("Agent settings are not available yet"); return; }
        const selectedModel = this.agentConfig.models.find((model) => model.model === message.model);
        if (this.agentConfig.models.length && !selectedModel) { fail("Selected model is not available in this room"); return; }
        if (selectedModel?.supportedReasoningEfforts.length && !selectedModel.supportedReasoningEfforts.some((option) => option.reasoningEffort === message.effort)) {
          fail("Selected reasoning level is not available for this model");
          return;
        }
        this.publishAgentConfig({ ...this.agentConfig, model: message.model, effort: message.effort });
        return;
      }
      case "prompt.update":
      case "prompt.remove":
      case "prompt.steer": {
        if (!allow("queue", 60) || !can("prompter")) return;
        const index = this.queue.findIndex((prompt) => prompt.promptId === message.promptId);
        const queued = this.queue[index];
        if (!queued) { fail("Queued prompt was not found"); return; }
        if (this.steeringPromptIds.has(queued.promptId)) { fail("That prompt is already steering the active turn"); return; }
        if (message.type === "prompt.update") {
          const updated: QueuedPrompt = { ...queued, text: message.text, ...(message.model ? { model: message.model } : {}), ...(message.effort ? { effort: message.effort } : {}) };
          this.queue[index] = updated;
          this.broadcast({ type: "prompt.updated", prompt: updated });
          return;
        }
        if (message.type === "prompt.remove") {
          this.queue.splice(index, 1);
          this.broadcast({ type: "prompt.removed", promptId: queued.promptId });
          return;
        }
        if (!this.activePrompt) { fail("There is no active turn to steer"); return; }
        this.steeringPromptIds.add(queued.promptId);
        void this.options.onSteer(queued).then(() => {
          this.steeringPromptIds.delete(queued.promptId);
          const current = this.queue.findIndex((prompt) => prompt.promptId === queued.promptId);
          if (current >= 0) this.queue.splice(current, 1);
          this.broadcast({ type: "prompt.steered", prompt: queued });
          this.recordPrompt(queued);
          this.dispatchNext();
        }).catch((error: unknown) => {
          this.steeringPromptIds.delete(queued.promptId);
          fail(`Could not steer: ${error instanceof Error ? error.message : String(error)}`);
          this.dispatchNext();
        });
        return;
      }
      case "prompt.submit": {
        if (!allow("prompt", 20) || !can("prompter")) return;
        if (this.seenPromptIds.has(message.promptId)) { fail("That prompt was already submitted"); return; }
        const limit = this.promptLimit;
        if (limit !== null && !participant.capabilities.includes("reviewer")) {
          const key = participant.name.toLocaleLowerCase();
          const used = (this.usage.get(key)?.prompts ?? 0) + this.queue.filter((prompt) => prompt.participantName.toLocaleLowerCase() === key).length;
          if (used >= limit) { fail(`You've reached this room's limit of ${limit === 1 ? "1 prompt" : `${limit} prompts`} per participant. Ask the host to raise it.`); return; }
        }
        this.enqueue({
          promptId: message.promptId,
          participantId: participant.id,
          participantName: participant.name,
          text: message.text,
          ...(message.model ? { model: message.model } : {}),
          ...(message.effort ? { effort: message.effort } : {}),
          submittedAt: new Date().toISOString(),
        });
        return;
      }
    }
  }

  private disconnected(conn: number): void {
    const connection = this.connections.get(conn);
    if (!connection) return;
    this.connections.delete(conn);
    if (connection.stage === "challenged") { clearTimeout(connection.timer); return; }
    this.broadcast({ type: "participant.left", participantId: connection.participant.id, name: connection.participant.name });
  }

  private findParticipant(participantId: string): { conn: number; participant: RoomParticipant } | undefined {
    for (const [conn, connection] of this.connections) {
      if (connection.stage === "admitted" && connection.participant.id === participantId) return { conn, participant: connection.participant };
    }
    return undefined;
  }

  private allowRate(connection: Extract<Connection, { stage: "admitted" }>, key: string, limit: number): boolean {
    const now = Date.now();
    let window = connection.rates.get(key);
    if (!window || now - window.startedAt >= 60_000) { window = { startedAt: now, count: 0 }; connection.rates.set(key, window); }
    window.count += 1;
    return window.count <= limit;
  }

  private enqueue(prompt: QueuedPrompt): void {
    if (!prompt.text) throw new Error("Prompt cannot be empty");
    this.seenPromptIds.add(prompt.promptId);
    if (this.seenPromptIds.size > 10_000) this.seenPromptIds.delete(this.seenPromptIds.values().next().value as string);
    this.queue.push(prompt);
    this.broadcast({ type: "prompt.queued", prompt, position: this.queue.length + (this.activePrompt ? 1 : 0) });
    this.dispatchNext();
  }

  private dispatchNext(): void {
    if (this.closed || this.activePrompt || this.queue.length === 0) return;
    if (this.steeringPromptIds.has(this.queue[0]?.promptId ?? "")) return;
    const prompt = this.queue.shift();
    if (!prompt) return;
    this.activePrompt = prompt;
    this.broadcast({ type: "prompt.started", prompt });
    this.recordPrompt(prompt);
    void this.options.onPrompt(prompt).catch((error: unknown) => {
      this.broadcast({ type: "room.error", message: `Could not start prompt: ${error instanceof Error ? error.message : String(error)}` });
      this.activePrompt = null;
      this.dispatchNext();
    });
  }

  private usageFor(name: string): ParticipantUsage {
    const key = name.toLocaleLowerCase();
    let entry = this.usage.get(key);
    if (!entry) { entry = { name, prompts: 0, tokens: 0 }; this.usage.set(key, entry); }
    return entry;
  }

  /** Counts a prompt that started (or steered the active turn) against its author. */
  private recordPrompt(prompt: QueuedPrompt): void {
    this.lastPromptOwner = prompt.participantName;
    this.usageFor(prompt.participantName).prompts += 1;
    const connection = prompt.participantId === this.host.id ? undefined : this.findConnection(prompt.participantId);
    this.promptRecords.push({ name: prompt.participantName, text: prompt.text, ...(connection?.author ? { author: { ...connection.author } } : {}) });
    if (this.promptRecords.length > maxPromptRecords) this.promptRecords.shift();
    this.broadcastUsage();
  }

  private broadcastUsage(): void {
    this.broadcast({ type: "room.usage", ...this.usageReport() });
  }

  private findConnection(participantId: string): Extract<Connection, { stage: "admitted" }> | undefined {
    for (const connection of this.connections.values()) {
      if (connection.stage === "admitted" && connection.participant.id === participantId) return connection;
    }
    return undefined;
  }

  private sendTo(conn: number, message: RoomServerMessage): void {
    const connection = this.connections.get(conn);
    if (connection?.stage !== "admitted") return;
    const frame = connection.channel.seal(message);
    if (frame.byteLength > maxSealedPayloadBytes) { this.options.onWarning?.(`Dropped an oversized ${message.type} message`); return; }
    this.options.transport.send(conn, frame);
  }

  private broadcast(original: RoomServerMessage): void {
    const message = belongsInTranscript(original) ? this.transcript.record(original) : original;
    this.options.onRoomEvent?.(message);
    const frame = this.session.broadcast(message);
    if (frame.byteLength > maxSealedPayloadBytes) {
      if (message.seq !== undefined) this.transcript.forget(message.seq);
      this.options.onWarning?.(`Dropped an oversized ${message.type} message`);
      return;
    }
    this.options.transport.broadcast(frame);
  }
}

function normalizeLimit(limit: number | null | undefined): number | null {
  if (limit === null || limit === undefined || !Number.isFinite(limit) || limit <= 0) return null;
  return Math.floor(limit);
}
