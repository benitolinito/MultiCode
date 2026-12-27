import { randomBytes, randomUUID } from "node:crypto";
import {
  HostChannel,
  HostSession,
  type HostIdentity,
  agentStatus,
  describeSpend,
  formatCost,
  formatSpendLimit,
  approvalView,
  decisionDigest,
  decisionKey,
  fitAgentEvent,
  shortParticipantId,
  shortParticipantIdLength,
  participantLabel,
  sameParticipantName,
  trackDecisions,
  SessionKeyError,
  DisplayNameError,
  clientFeature,
  closeCode,
  currentHostFeatures,
  imageMatchesType,
  helloFloorRefusal,
  isProtocolCapability,
  maxSealedPayloadBytes,
  promptOwner,
  roleRefusal,
  roomClientMessageSchema,
  verifiedRejoinKey,
  type AgentConfig,
  type AgentEvent,
  type AgentStatusEvent,
  type Capability,
  type AgentInputAnswers,
  type ApprovalDecision,
  type ApprovalScope,
  type CollaborationEvent,
  type DecisionKey,
  type KickKind,
  type ParticipantUsage,
  type PromptEditor,
  type PromptImage,
  type QueuedPrompt,
  type ReviewerExchange,
  type ReviewerVerifier,
  PromptNotSentError,
  type RolePerson,
  type RoomClientMessage,
  type RoomParticipant,
  type RoomServerMessage,
  type UsageReport,
  type WorkspaceAction,
  type WorkspaceCheckpoint,
  type WorkspaceCheckpointDescriptor,
  type WorkspaceDiff,
} from "@multicode/protocol";
import { relayDefaults } from "@multicode/protocol/limits";
import { workspaceCheckpointDescriptor } from "./mirror-publisher.js";
import type { TransferClientMessage } from "./transfer-sender.js";
import { CheckpointSender } from "./checkpoint-sender.js";
import { RoomTranscript, belongsInTranscript, type TranscriptSnapshot } from "./transcript.js";
import { ReturningParticipants, admissionRoles, maxReturningParticipants, type AdmittedRoles, type Remembered } from "./returning-participants.js";
import { RoomUsage, type GitAuthor, type Person, type PromptRecord } from "./room-usage.js";

export type { GitAuthor, PromptRecord, Remembered };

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
  /** Signs what the host sends, so clients can tell it from another invitee's. A room from before host signing has none. */
  identity?: HostIdentity;
  transport: RoomTransport;
  /** Whether a connection can only be the window the host hosts from; `grantOwnWindow` says so for any other. */
  isOwnWindow?: (conn: number) => boolean;
  /** People who can be here at once, besides the host and their own window. */
  maxParticipants?: number;
  handshakeTimeoutMs?: number;
  /** Prompts each person may run; the host and reviewers are exempt. */
  promptLimit?: number | null;
  /** The room's spending cap in US dollars: the queue pauses once the agent's cost estimate reaches it. A restored room keeps its own. */
  spendLimitUsd?: number | null;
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
   * `stopped`: whether someone has stopped the turn since. Ask just before the agent gets the prompt, which can't be
   * interrupted sooner, and reject with `PromptStoppedError` instead of sending it.
   */
  onPrompt: (prompt: QueuedPrompt, images: PromptImage[] | undefined, stopped: () => boolean) => Promise<void>;
  onSteer: (prompt: QueuedPrompt, images?: PromptImage[]) => Promise<void>;
  onInterrupt: (participant: RoomParticipant) => Promise<void>;
  /** Stops what the agent does while no prompt runs (see `AgentAdapter.stopBackground`); false when there is nothing. */
  onStopBackground?: () => boolean;
  onWorkspaceAction: (participant: RoomParticipant, action: WorkspaceAction) => Promise<void>;
  /**
   * `scope: "session"`: an accept of a request that offered `accept-session` (checked here), to make a session grant.
   * `feedback`: a decline of a plan approval (checked here) that sends the plan back with changes; counted as the
   * participant's prompt once the agent has it.
   */
  onApproval: (participant: RoomParticipant, requestId: string | number, decision: ApprovalDecision, options: { scope?: ApprovalScope; feedback?: string }) => Promise<void>;
  onInput: (participant: RoomParticipant, requestId: string, answers: AgentInputAnswers | null) => Promise<void>;
  /** A participant asked for the latest checkpoint; answer with `sendWorkspaceCheckpoint`. A rejection is shown to that participant only. */
  onCheckpointRequest: (participantId: string, sequence: number, transfer: { windowed: boolean; have?: string }) => Promise<void> | void;
  /** A participant that mirrors the workspace (workspace-mirror-v1) was admitted. */
  onMirrorParticipant?: (participantId: string) => void;
  /** Every message the room broadcasts, for the host's own terminal and bookkeeping. */
  onRoomEvent?: (message: RoomServerMessage) => void;
  /** A message about a room handoff from a participant (see transfer-sender.ts); the host answers it there. */
  onTransfer?: (participantId: string, message: TransferClientMessage) => void;
  onWarning?: (message: string) => void;
}

/** Who a handoff can go to: an admitted participant with a verified rejoin key whose client can take a room over. */
export interface TransferPeer { participantId: string; name: string; rejoinKey: string }

/** Thrown by `RoomHostOptions.onPrompt` for a prompt someone stopped before the agent got it: it leaves the room and counts for nobody. */
export class PromptStoppedError extends Error { override readonly name = "PromptStoppedError"; }

type Connection =
  | { stage: "challenged"; challenge: string; timer: ReturnType<typeof setTimeout>; exchange?: ReviewerExchange }
  | { stage: "admitted"; channel: HostChannel; participant: RoomParticipant; author?: GitAuthor; history?: boolean; roles: Pick<AdmittedRoles, "reviewerByInvite" | "held">; rejoinKey?: string; features: ReadonlySet<string>; windowedCheckpoints?: boolean; unreadable?: number };

/** The room's own state, as saved for a restarted host. Connections are not part of it: every participant reconnects. */
export interface RoomHostSnapshot {
  epoch: string;
  transcript: TranscriptSnapshot;
  returning: Array<[string, Remembered]>;
  queue: QueuedPrompt[];
  usage: ParticipantUsage[];
  promptRecords: PromptRecord[];
  promptLimit: number | null;
  /** Absent from rooms saved before spending caps. */
  spendLimitUsd?: number | null;
  /** Git identities of queued prompts' authors, by prompt ID, so credit survives the author leaving. Absent from rooms saved before it. */
  promptAuthors?: Array<[string, GitAuthor]>;
  /** Participant IDs of the people whose prompter role the host took away; see `RoomHost.newcomersView`. Absent when there are none. */
  demoted?: string[];
  /** The latest prompt IDs the room has taken, oldest first, so none is taken again. Absent from rooms saved before it. */
  promptIds?: string[];
  /** Every name someone was admitted under; see `RoomHost.names`. Absent from rooms saved before it. */
  names?: string[];
}

/**
 * Why the queue is holding its prompts: the agent's usage limit was reached
 * (until it resets, when known), or the agent exited. Sending the next prompt
 * would only fail, and each failure would cost its author a prompt. Or the
 * room has spent the host's spending cap, which only the host can lift.
 */
export type QueueHold = { reason: "rate-limited"; until?: number } | { reason: "agent-exited" } | { reason: "spend-limit" };

/** Longest a timer can wait (about 24.8 days); a later reset is rechecked then. */
const maxTimerMs = 2 ** 31 - 1;
/**
 * A usage limit that came with no reset time (Codex's spend limits, or a
 * reset already past by this host's clock) is tried again after this long,
 * doubling up to `maxLimitRetryMs` while the limit holds, so a room whose
 * host is away doesn't wait forever on a limit that has lifted.
 */
const firstLimitRetryMs = 5 * 60_000;
const maxLimitRetryMs = 60 * 60_000;

/**
 * How many prompts may wait in the queue. `perParticipant` counts one
 * participant's prompts (by participant ID, which a reconnect with the same
 * rejoin key keeps); `prompts` and `bytes` count the whole room's. Prompts
 * from the host's terminal or control socket (`submitHostPrompt`) are counted
 * but never refused; the host's own window joins as a participant like anyone.
 */
export interface QueueLimits { perParticipant: number; prompts: number; bytes: number }

/**
 * Every joiner is sent the whole queue, so `bytes` bounds that replay: well
 * inside the 2.5 MiB a host may keep in flight to one reader
 * (`relayReaderInFlightBudgetBytes`), and a full room of joiners at once
 * (`relayDefaults.maxParticipantsPerRoom`) stays inside the relay's host
 * burst (`relayLimits.hostBytes`). One prompt (60,000 characters) always fits.
 */
export const defaultQueueLimits: Readonly<QueueLimits> = Object.freeze({ perParticipant: 10, prompts: 50, bytes: 1024 * 1024 });

/** People whose prompter role the host took away, by participant ID; one is enough to keep newcomers from prompting. */
const maxDemoted = 512;

/**
 * Whose the prompts are that the host who started the room had waiting when they handed it over. No prompt limit held for
 * them, so none does now. Those of a host who got the room from someone else are `previous-host`'s, for whom one does
 * as for anyone else.
 */
export const originalHostId = "original-host";

/** One fewer than the transports carry, so that someone can still reach a full room to be given another's place (see `takePlace`). */
const defaultMaxParticipants = relayDefaults.maxParticipantsPerRoom - 1;

/** Prompt IDs a host remembers while it runs, and how many of them it saves. */
const maxSeenPromptIds = 10_000;
const maxSavedPromptIds = 1_000;

/** Names of people who were here that the room remembers. */
const maxNames = 1_000;

/** The latest people named as having changed a queued prompt. */
const maxPromptEditors = 8;

/** Participants whose request rates are remembered, so a reconnect keeps its window. */
const maxRateParticipants = 512;

/** How long a request counts against its rate limit. */
const rateWindowMs = 60_000;

/** How many people's worth of prompts and changes to the queue or settings everyone who arrived within `rateWindowMs` may make together. */
const newcomerRateShare = 4;

type RateWindows = Map<string, { startedAt: number; count: number }>;

/** Frames in a row that a connection may send unreadable before it has to reconnect. */
const maxUnreadableFrames = 20;

/** A queued prompt's size as it goes out in a message. */
function queuedBytes(prompt: QueuedPrompt): number {
  return Buffer.byteLength(JSON.stringify(prompt));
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
  private readonly queue: QueuedPrompt[] = [];
  private readonly steeringPromptIds = new Set<string>();
  /** The git identity each queued prompt's author had when it was submitted, by prompt ID. Host-only: never broadcast. */
  private readonly promptAuthors = new Map<string, GitAuthor>();
  /** Queued prompts' images, by prompt ID; never broadcast or saved, so they go when the prompt runs or leaves. */
  private readonly promptImages = new Map<string, PromptImage[]>();
  private queueHold: (QueueHold & { timer?: ReturnType<typeof setTimeout> }) | undefined;
  /** How long the next usage-limit hold with no reset time waits before trying again. */
  private limitRetryMs = firstLimitRetryMs;
  /** The agent's thread, for the room notices the host itself adds to the conversation. */
  private threadId = "";
  private readonly seenPromptIds = new Set<string>();
  private readonly admittedNames: Set<string>;
  private activePrompt: QueuedPrompt | null = null;
  /** The active prompt while the agent is still taking it: not yet counted in usage, so the prompt limit counts it here. */
  private startingPrompt: QueuedPrompt | null = null;
  /** Whether someone stopped `startingPrompt`; see `RoomHostOptions.onPrompt`. */
  private startStopped = false;
  private latestDiff: WorkspaceDiff | null = null;
  private latestPreview: CollaborationEvent | undefined;
  private currentStatus: AgentStatusEvent | undefined;
  private latestCheckpoint: WorkspaceCheckpointDescriptor | null = null;
  private agentConfig: AgentConfig | undefined;
  private readonly host: RoomParticipant;
  private readonly maxParticipants: number;
  private closed = false;
  private readonly usage: RoomUsage;
  /** This room's transcript numbering: `seq` numbers only mean something within it. A restarted host keeps it. */
  private readonly epoch: string;
  private readonly transcript: RoomTranscript;
  private readonly returning: ReturningParticipants;
  /** The older-client warning each reviewer last got, by participant ID, so a reconnect on the same client doesn't repeat it. */
  private readonly warnedReviewers = new Map<string, string>();
  private reviewer: ReviewerVerifier | undefined;
  /** The participant IDs the host's own VS Code window has had; see `grantOwnWindow`. */
  private readonly ownWindows = new Set<string>();
  /** Whose prompter role the host took away, by participant ID; see `newcomersView`. */
  private readonly demoted: Set<string>;
  /** Who starts as a viewer for now and the host was told of, by participant ID, so a reconnect doesn't repeat it. */
  private readonly toldHeld = new Set<string>();
  /** The key the window the host hosts from proved itself with (`grantOwnWindow`). */
  private ownWindowKey: string | undefined;
  /**
   * Open approvals and questions by request ID: the `decisionDigest` a remote answer must carry, whether the request went
   * out cut, and whether it offered "Allow for this session" (only then may an accept carry that scope).
   */
  private readonly openDecisions = new Map<DecisionKey, { digest: string; truncated?: true; cautions?: true; session?: true; plan?: true }>();
  /** When a drop notice last went out, per message type (keyed "<conn>:<type>" for one connection's). */
  private readonly droppedNotices = new Map<string, number>();
  /** Whether prompts may start; see `holdDispatch`. */
  private ready: boolean;
  private readonly checkpointSender: CheckpointSender;
  private readonly queueLimits: QueueLimits;
  /** Set while the room is being handed off: why prompts don't start and room members can't change the files. */
  private handoff: string | undefined;
  /** Set once that handoff has packed the room's state; see `sealForHandoff`. */
  private sealed = false;
  /** Request rate windows by participant ID, so reconnects share one budget. */
  private readonly rates = new Map<string, RateWindows>();
  /** When the people the room didn't know arrived, by participant ID, and the windows they share; see `allowRate`. */
  private readonly arrivals = new Map<string, number>();
  private readonly newcomerRates: RateWindows = new Map();
  /** When the host was last told about frames that can't be read. */
  private unreadableWarnedAt = 0;
  /** When the host was last told the room is full. */
  private fullWarnedAt = 0;

  constructor(private readonly options: RoomHostOptions) {
    this.checkpointSender = new CheckpointSender({ transport: options.transport, send: (conn, message) => this.sendTo(conn, message) });
    // Frames in flight when the transport drops may be lost; the receivers reset and ask again.
    options.transport.onOutage?.((affects) => this.checkpointSender.cancelAll(affects));
    this.ready = !options.restore && !options.holdDispatch;
    this.session = new HostSession(options.key, options.identity);
    this.reviewer = options.reviewer;
    const restore = options.restore;
    this.epoch = restore?.epoch ?? randomBytes(12).toString("base64url");
    this.transcript = restore ? RoomTranscript.restore(restore.transcript, options.transcriptBytes) : new RoomTranscript(options.transcriptBytes);
    this.maxParticipants = Math.max(1, options.maxParticipants ?? defaultMaxParticipants);
    this.usage = new RoomUsage(options.promptLimit, restore, options.spendLimitUsd);
    this.returning = new ReturningParticipants(restore?.returning, { connected: (id) => this.findParticipant(id) !== undefined, prompted: (id) => this.usage.promptsRun(id) > 0 });
    this.demoted = new Set(restore?.demoted);
    this.admittedNames = new Set(restore?.names?.slice(-maxNames));
    this.queueLimits = { ...defaultQueueLimits, ...options.queueLimits };
    if (restore) {
      // The saved queue is held to the same limits as live submissions.
      let dropped = 0;
      for (const promptId of restore.promptIds ?? []) this.seenPromptIds.add(promptId);
      // A room saved before it kept the ids: those of the prompts its conversation still shows.
      for (const { message } of restore.transcript.entries) if (message.type === "prompt.started" || message.type === "prompt.steered") this.seenPromptIds.add(message.prompt.promptId);
      const authors = new Map(restore.promptAuthors ?? []);
      for (const prompt of restore.queue) {
        if (prompt.participantId !== "host" && this.queueRefusal(prompt)) { dropped += 1; continue; }
        this.queue.push(prompt);
        this.seenPromptIds.add(prompt.promptId);
        const author = authors.get(prompt.promptId);
        if (author) this.promptAuthors.set(prompt.promptId, { ...author });
      }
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
    this.usage.recognised(this.host);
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
      returning: this.returning.snapshot(),
      queue: [...this.queue],
      ...this.usage.snapshot(),
      promptAuthors: [...this.promptAuthors].map(([promptId, author]) => [promptId, { ...author }]),
      ...(this.demoted.size ? { demoted: [...this.demoted] } : {}),
      ...(this.seenPromptIds.size ? { promptIds: [...this.seenPromptIds].slice(-maxSavedPromptIds) } : {}),
      ...(this.admittedNames.size ? { names: [...this.admittedNames] } : {}),
    };
  }

  /** The model and reasoning level the room has chosen, which may differ from the agent's defaults. */
  agentSettings(): { model?: string; effort?: string } {
    return { ...(this.agentConfig?.model ? { model: this.agentConfig.model } : {}), ...(this.agentConfig?.effort ? { effort: this.agentConfig.effort } : {}) };
  }

  /** Why the queue is holding its prompts, or undefined while prompts start as usual. */
  queueHoldState(): QueueHold | undefined {
    const hold = this.queueHold;
    if (!hold) return undefined;
    return hold.reason === "rate-limited" ? { reason: hold.reason, ...(hold.until !== undefined ? { until: hold.until } : {}) } : { reason: hold.reason };
  }

  /**
   * Start queued prompts again after a usage limit, before it resets by
   * itself (the host knows their plan best). A queue held because the agent
   * exited stays held: only restarting the room brings the agent back.
   */
  resumeQueue(byName = this.host.name): { resumed: boolean; reason?: string } {
    if (!this.queueHold) return { resumed: false, reason: "The queue isn't paused." };
    if (this.queueHold.reason === "agent-exited") return { resumed: false, reason: "The agent has stopped, so the queue stays paused. To carry on, the host restarts the room: reloading the VS Code window keeps this room; from the terminal, the host ends it and hosts the conversation again in a new one." };
    if (this.queueHold.reason === "spend-limit") return { resumed: false, reason: `The room has spent its cap of ${formatSpendLimit(this.usage.spendLimitUsd ?? 0)}, so the queue stays paused. Raise or remove the spending cap to carry on.` };
    this.releaseQueue(`${byName} resumed the queue.`);
    return { resumed: true };
  }

  /** Start running queued prompts (a restored room's included). Call once the agent has started. */
  startDispatch(): void {
    this.ready = true;
    this.dispatchNext();
  }

  /**
   * The participant a handoff can go to, by id or the start of one. Never by name, which is a label anyone can choose,
   * also that of someone who isn't here: a name throws a message for the host with the ids of who uses it. So does
   * someone who can't take the room (no verified rejoin key, or a client that can't host).
   */
  transferPeer(query: string): TransferPeer {
    const admitted = [...this.connections.values()].filter((connection): connection is Extract<Connection, { stage: "admitted" }> => connection.stage === "admitted");
    const picked = query.length >= shortParticipantIdLength ? admitted.filter((connection) => connection.participant.id.startsWith(query.toLowerCase())) : [];
    const match = picked[0];
    if (!match || new Set(picked.map((connection) => connection.participant.id)).size > 1) {
      const people = new Map(admitted.map(({ participant }) => [participant.id, participant]));
      const named = [...people.values()].filter((participant) => sameParticipantName(participant.name, query));
      if (!named.length) throw new Error(`No one with the id ${query} is in the room. /participants lists who is.`);
      const line = ({ id, name, joinedAt, capabilities }: RoomParticipant) => `  ${shortParticipantId(id)}  ${name}, connected since ${new Date(joinedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}, ${capabilities.includes("prompter") ? "can prompt" : "watching"}${capabilities.includes("reviewer") ? " and review" : ""}`;
      throw new Error(`Anyone can call themselves ${query}, so say who gets the room by id. ${named.length === 1 ? "The one here now is" : "The ones here now are"}:\n${named.map(line).join("\n")}\nThen: /handoff ${shortParticipantId((named[0] as RoomParticipant).id)} full|summary`);
    }
    const { participant, rejoinKey, features } = match;
    if (!features.has(clientFeature.hostTransfer)) throw new Error(`${participant.name}'s MultiCode can't take a room over. They need to be in the room as a participant, not a viewer, with multicode join 0.7.0 or newer, or with a MultiCode VS Code extension that has MultiCode: Accept Room Handoff.`);
    // Its people's invites name this host's key, and only a client that knows about it can carry that on.
    if (this.options.identity && !features.has(clientFeature.hostIdentity)) throw new Error(`${participant.name}'s MultiCode is too old to take this room over. Ask them to update MultiCode and rejoin, then try again.`);
    if (!rejoinKey) throw new Error(`${participant.name}'s client didn't prove who it is, so the room can't be handed to it`);
    return { participantId: participant.id, name: this.labelOf(participant), rejoinKey };
  }

  /** Send to one participant's connections; false when none is connected. */
  sendToParticipant(participantId: string, message: RoomServerMessage): boolean {
    let sent = false;
    for (const [conn, connection] of this.connections) {
      if (connection.stage !== "admitted" || connection.participant.id !== participantId) continue;
      this.sendTo(conn, message);
      sent = true;
    }
    return sent;
  }

  /** Why the room can't be handed off now (a turn running, a request waiting), or undefined when it can. */
  handoffBlocker(): string | undefined {
    if (this.activePrompt || this.startingPrompt) return "A turn is running. Wait for it to finish, or stop it, then hand the room off.";
    if (this.openDecisions.size) return "A request is waiting for an answer. Answer it, then hand the room off.";
    if (this.steeringPromptIds.size) return "A prompt is steering the running turn. Wait for it, then hand the room off.";
    return undefined;
  }

  /**
   * Hold the room for a handoff (`refusal`, said to whoever tries): no prompt starts and no one changes settings or
   * files, while the queue still takes prompts, which travel with the room. Undefined lets the room carry on.
   */
  holdForHandoff(refusal: string | undefined): void {
    this.handoff = refusal;
    this.sealed = false;
    if (!refusal) this.dispatchNext();
  }

  /**
   * The handoff packs the room's state now. What changes here afterwards would never reach the new host, so the queue
   * and the roles stay as they are until the handoff ends.
   */
  sealForHandoff(): void { this.sealed = this.handoff !== undefined; }

  private requireUnsealed(): void { if (this.sealed) throw new Error(sealedMessage); }

  /** A line in the room's conversation from the host itself (see `notice`). */
  announce(kind: string, text: string, tone: "muted" | "warning" = "muted"): void { this.notice(kind, text, tone); }

  /** Whether a participant is a reviewer: as they are connected now, else as the room remembers them. */
  isReviewer(participantId: string): boolean {
    const connected = this.participants().find((participant) => participant.id === participantId);
    return connected ? connected.capabilities.includes("reviewer") : this.returning.hadRole(participantId, "reviewer");
  }

  participants(): RoomParticipant[] {
    return [...this.connections.values()].flatMap((connection) => connection.stage === "admitted" ? [connection.participant] : []);
  }

  /** Every name someone was here under, people who have left included, so a share can leave them all out. */
  names(): string[] { return [...this.admittedNames]; }

  /** The people the room remembers who aren't here, with the roles they come back with, for the host to see and change. */
  awayParticipants(): RolePerson[] {
    return this.returning.people(this.newcomersView()).filter(({ id }) => !this.findParticipant(id));
  }

  /** `images`: what the host's terminal UI attached (already checked against their types), kept as a participant's are. */
  submitHostPrompt(text: string, settings: { model?: string; effort?: string } = {}, images: readonly PromptImage[] = []): string {
    this.requireUnsealed();
    const promptId = randomUUID();
    const attachments = images.map((image) => ({ kind: "image" as const, mediaType: image.mediaType, bytes: Buffer.byteLength(image.data, "base64") }));
    // Kept before it is queued, which may start it at once; an empty prompt is refused there, keeping nothing.
    if (images.length && text.trim()) this.promptImages.set(promptId, images.map((image) => ({ mediaType: image.mediaType, data: image.data })));
    this.enqueue({ promptId, participantId: this.host.id, participantName: this.host.name, text: text.trim(), ...settings, submittedAt: new Date().toISOString(), ...(attachments.length ? { attachments } : {}) });
    return promptId;
  }

  /** Usage per person, most active first. */
  usageReport(): UsageReport {
    return this.usage.report();
  }

  /** Every prompt that has run here, oldest first. */
  promptHistory(): PromptRecord[] {
    return this.usage.history();
  }

  /** The host is stopping the turn, or between turns what the agent does by itself: as `noteStop`, for the host. */
  noteHostInterrupt(): void { this.noteStop(this.host); }

  /** Tells the room who stops the turn. Between turns, stops what the agent left running first; false when that is nothing. */
  private noteStop({ id, name }: RoomParticipant): boolean {
    if (!this.activePrompt && !this.options.onStopBackground?.()) return false;
    if (this.startingPrompt) this.startStopped = true;
    this.broadcast({ type: "agent.interrupt.requested", participantId: id, name });
    return true;
  }

  setPromptLimit(limit: number | null): void {
    this.usage.setPromptLimit(limit);
    this.broadcastUsage();
  }

  /**
   * Sets the room's spending cap (null removes it) and tells the room. A queue paused at the old cap runs again once
   * the room is under the new one; a cap the room has already spent pauses it now.
   */
  setSpendLimit(limitUsd: number | null): void {
    const before = this.usage.spendLimitUsd;
    this.usage.setSpendLimit(limitUsd);
    const after = this.usage.spendLimitUsd;
    this.broadcastUsage();
    if (after !== before) {
      this.notice("spend-limit", after === null
        ? "The host removed the room's spending cap."
        : `The host set the room's spending cap to ${formatSpendLimit(after)} (${formatCost(this.usage.spentUsd())} spent so far). The queue pauses once the agent's cost estimate reaches it.`, "muted");
    }
    if (this.queueHold?.reason === "spend-limit" && !this.usage.overSpendLimit()) this.releaseQueue("The room is under its spending cap again, so the queue is running again.");
    else this.checkSpendLimit();
    this.stopSpentBackground();
  }

  publishAgentEvent(event: AgentEvent): void {
    if (event.type === "turn.usage") {
      this.usage.chargeTurn(event, this.activePrompt ? promptOwner(this.activePrompt) : undefined, this.host);
      this.broadcastUsage();
      this.checkSpendLimit();
      this.stopSpentBackground();
      return;
    }
    if ("threadId" in event && typeof event.threadId === "string" && event.threadId) this.threadId = event.threadId;
    if (event.type === "turn.started") this.usage.turnStarted(event.turnId, this.activePrompt ? promptOwner(this.activePrompt) : undefined);
    this.trackStatus(event);
    const fitted = fitAgentEvent(event);
    trackDecisions(this.openDecisions, fitted, (request) => {
      const view = request.type === "approval.requested" ? approvalView(request) : undefined;
      return {
        digest: decisionDigest(request),
        ...(request.type === "approval.requested" && request.truncated ? { truncated: true as const } : {}),
        ...(view?.cautions ? { cautions: true as const } : {}),
        ...(view?.sessionOption ? { session: true as const } : {}),
        ...(view?.isPlan ? { plan: true as const } : {}),
      };
    });
    if (this.openDecisions.size > 500) this.openDecisions.delete(this.openDecisions.keys().next().value as DecisionKey);
    this.broadcast({ type: "agent.event", event: fitted });
    if (event.type === "agent.status" && event.kind === "rate-limited") {
      // A transient status with no text: the agent is allowed again.
      if (event.text) this.holdQueue({ reason: "rate-limited", ...(event.until !== undefined ? { until: event.until } : {}) });
      else if (this.queueHold?.reason === "rate-limited") this.releaseQueue("The usage limit has lifted, so the queue is running again.");
    }
    if (event.type === "turn.completed") {
      this.activePrompt = null;
      // A turn the usage limit didn't stop: the next limit with no reset time starts from the first wait again.
      if (!this.queueHold) this.limitRetryMs = firstLimitRetryMs;
      // The agent's process is gone, or its input is (Codex's stdin failing without an exit), so the next prompt
      // would only fail. agent.exited usually follows; holding here as well covers the times it doesn't.
      if (event.status === "process-exited") this.holdQueue({ reason: "agent-exited" });
      else this.dispatchNext();
    } else if (event.type === "agent.exited") {
      this.activePrompt = null;
      this.holdQueue({ reason: "agent-exited" });
    } else if (event.type === "agent.started" && this.queueHold?.reason === "agent-exited") {
      this.releaseQueue("The agent is back, so the queue is running again.");
    }
    this.stopSpentBackground();
  }

  /**
   * Once the cap is spent the queue holds the prompts, but not what the agent does by itself between them, such as a
   * background subagent or a reply about a finished command.
   */
  private stopSpentBackground(): void {
    if (this.activePrompt || !this.usage.overSpendLimit() || !this.options.onStopBackground?.()) return;
    this.notice("background-stopped", "The room has spent its cap, so what the agent still did in the background was stopped.", "warning");
  }

  /** Pauses the queue once the room has spent its cap; the turn running then finishes. */
  private checkSpendLimit(): boolean {
    if (!this.usage.overSpendLimit()) return false;
    if (this.queueHold?.reason !== "spend-limit") this.holdQueue({ reason: "spend-limit" });
    return true;
  }

  /**
   * Why nothing more may be sent to the agent, or undefined when it may: once the cap is spent, a turn already running
   * finishes, but takes no new instructions (a steer, or changes to a plan).
   */
  spendRefusal(): string | undefined {
    return this.checkSpendLimit() ? `The room has spent its cap of ${formatSpendLimit(this.usage.spendLimitUsd ?? 0)}, so nothing more is sent to the agent until the host raises or removes the spending cap.` : undefined;
  }

  /**
   * Stop starting prompts until the hold is released; see `QueueHold`. An exited agent outranks the rest, and a spent
   * cap outranks a usage limit: only the host lifts it, so a limit resetting must not start the queue. `announce`
   * false re-arms the hold's timer without telling the room again.
   */
  private holdQueue(hold: QueueHold, announce = true): void {
    const current = this.queueHold;
    if (current?.reason === "agent-exited") return;
    if (current?.reason === "spend-limit" && hold.reason === "rate-limited") return;
    const until = hold.reason === "rate-limited" ? hold.until : undefined;
    if (current && current.reason === hold.reason && (current.reason === "rate-limited" ? current.until : undefined) === until) return;
    if (current?.timer) clearTimeout(current.timer);
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A limit that resets later lifts then. One with no reset time, or one already past (a clock that disagrees),
    // is tried again after limitRetryMs; the agent holds the queue again if the limit is still there.
    const resets = until !== undefined && until > Date.now();
    const retryMs = this.limitRetryMs;
    if (hold.reason === "rate-limited") {
      timer = setTimeout(() => {
        if (this.queueHold?.timer !== timer) return;
        // A timer can fire a little early (Windows): wait out the rest without pausing the queue again for the room.
        if (resets && Date.now() < (until as number)) { this.queueHold = undefined; this.holdQueue({ reason: "rate-limited", until }, false); return; }
        if (!resets) this.limitRetryMs = Math.min(retryMs * 2, maxLimitRetryMs);
        this.releaseQueue(resets ? "The usage limit has reset, so the queue is running again." : "Trying the queue again in case the usage limit has lifted.");
      }, Math.min(resets ? (until as number) - Date.now() : retryMs, maxTimerMs));
      timer.unref?.();
    }
    this.queueHold = { ...hold, ...(timer ? { timer } : {}) };
    if (!announce) return;
    const waiting = this.queue.length === 0 ? "New prompts wait in the queue" : `${this.queue.length === 1 ? "The queued prompt waits" : `The ${this.queue.length} queued prompts wait`}`;
    const text = hold.reason === "agent-exited"
      ? `The agent stopped. ${waiting}; nothing more runs until the host restarts the room (reloading their VS Code window keeps this room; a host in the terminal ends it and hosts the conversation again in a new one).`
      : hold.reason === "spend-limit"
      ? `The room has spent its cap (${describeSpend(this.usage.spentUsd(), this.usage.spendLimitUsd ?? 0)}), so the queue is paused. ${waiting}. The host can raise or remove the spending cap to carry on.`
      : `The host's usage limit was reached, so the queue is paused. ${waiting}. ${resets ? `The queue starts again ${resetPhrase((until as number) - Date.now())}` : `MultiCode tries the queue again ${resetPhrase(retryMs)} in case the limit has lifted`}, or sooner if the host resumes it.`;
    this.notice("queue-paused", text, "warning");
  }

  private releaseQueue(text: string): void {
    if (!this.queueHold) return;
    if (this.queueHold.timer) clearTimeout(this.queueHold.timer);
    this.queueHold = undefined;
    this.notice("queue-resumed", text, "muted");
    this.dispatchNext();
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

  /** The diff the room sees now. */
  get shownDiff(): WorkspaceDiff | null { return this.latestDiff; }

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
   * Whether people the room doesn't recognise start as viewers: since the host took the prompter role from someone here,
   * who could otherwise rejoin with the same invite as someone new and have it back. Ends when nobody is without the role
   * by the host's hand, or with `allowNewcomers`. It holds for whoever was away at the time too (`Remembered.held`): the
   * room knows them, but the person who was stopped may be one of them.
   */
  newcomersView(): boolean { return this.demoted.size > 0; }

  /** Lets newcomers prompt again; false when they already could. */
  allowNewcomers(): { allowed: boolean } {
    this.requireUnsealed();
    const allowed = this.newcomersView();
    this.demoted.clear();
    if (allowed) { this.releaseHeld(); this.options.onChange?.(); }
    return { allowed };
  }

  /** Newcomers can prompt again: so can everyone here who had to start as a viewer meanwhile, as they could by joining again. */
  private releaseHeld(): void {
    this.returning.release();
    this.toldHeld.clear();
    for (const connection of this.connections.values()) {
      if (connection.stage !== "admitted" || !connection.roles.held) continue;
      connection.roles = { ...connection.roles, held: false };
      const { participant } = connection;
      if (participant.capabilities.includes("prompter")) continue;
      participant.capabilities = [...participant.capabilities, "prompter"];
      this.broadcast({ type: "participant.capabilities", participantId: participant.id, capabilities: participant.capabilities });
    }
  }

  /**
   * Set someone's roles, whether they are here or the room only remembers them. Returns a warning for the host when
   * the change is not what it seems: someone who joined with the reviewer
   * invite and loses the role gets it back by rejoining with the invite, until
   * the host replaces it (`setReviewerInvite`). It also says when newcomers
   * start as viewers from now on; see `newcomersView`.
   */
  setParticipantCapabilities(participantId: string, capabilities: RoomParticipant["capabilities"]): { warning?: string } {
    this.requireUnsealed();
    return this.changeRoles(participantId, capabilities);
  }

  private changeRoles(participantId: string, capabilities: RoomParticipant["capabilities"]): { warning?: string } {
    const target = this.findParticipant(participantId);
    const person = target?.participant ?? this.returning.people(this.newcomersView()).find(({ id }) => id === participantId);
    if (!person) throw new Error("Participant is no longer connected");
    const hadReviewer = person.capabilities.includes("reviewer"), hadPrompter = person.capabilities.includes("prompter");
    person.capabilities = [...new Set(capabilities.filter((capability) => capability !== "host"))];
    const hasReviewer = person.capabilities.includes("reviewer"), hasPrompter = person.capabilities.includes("prompter");
    const newcomersPrompted = !this.newcomersView();
    if (hasPrompter) this.demoted.delete(participantId);
    else if (hadPrompter) {
      if (this.demoted.size < maxDemoted) this.demoted.add(participantId);
      this.returning.holdAway();
    }
    if (target) target.connection.roles = { ...target.connection.roles, held: false };
    if (target && !hadReviewer && hasReviewer) this.warnOlderReviewer(target.participant, target.connection.features);
    if (!hasReviewer) this.warnedReviewers.delete(participantId);
    // The connection may have been admitted without the invite role (after a revoke) while the person still holds the invite.
    // A reconnect with the same rejoin key keeps the role away. The invite still proves itself under any other key.
    const rememberedInvite = this.returning.rolesChanged(participantId, person.capabilities, hadReviewer && !hasReviewer);
    const invited = target?.connection.roles.reviewerByInvite === true || rememberedInvite;
    if (target) this.broadcast({ type: "participant.capabilities", participantId, capabilities: person.capabilities, ...(target.participant.hostWindow ? { hostWindow: true as const } : {}) });
    else this.options.onChange?.();
    if (hadPrompter && !hasPrompter) this.dropRefusedPrompts();
    if (!newcomersPrompted && !this.newcomersView()) this.releaseHeld();
    const name = this.labelOf(person), warnings: string[] = [];
    // The invite proves itself under any key, so a newcomer who proves it isn't held to viewing either.
    if (invited && ((hadReviewer && !hasReviewer) || (hadPrompter && !hasPrompter))) {
      warnings.push(`${name} joined with the reviewer invite and can ${hadReviewer && !hasReviewer ? "become a reviewer" : "prompt"} again by rejoining with it. To stop that, replace the invite with /reviewer-invite new (multicode reviewer-invite --new) and give the new one to the reviewers you keep.`);
    }
    if (newcomersPrompted && this.newcomersView()) {
      warnings.push(`${name} can't prompt any more. They could rejoin as someone new, so from now on people this room doesn't recognise start as viewers, and so does whoever is away now: give each the prompter role yourself, or let newcomers prompt again with /allow-newcomers (multicode allow-newcomers, or MultiCode: Let Newcomers Prompt in VS Code).`);
    }
    return warnings.length ? { warning: warnings.join(" ") } : {};
  }

  /** Give the host's own window every role: the connection admitted under `rejoinKey`, which only that window holds. */
  grantOwnWindow(rejoinKey: string): void {
    // So nobody takes it for someone who copied the host's name. Kept for a window that is still to connect, or reconnects.
    this.ownWindowKey = rejoinKey;
    const own = [...this.connections.values()].find((connection): connection is Extract<Connection, { stage: "admitted" }> => connection.stage === "admitted" && connection.rejoinKey === rejoinKey);
    if (!own) return;
    this.ownWindows.add(own.participant.id);
    const known = own.participant.hostWindow;
    own.participant.hostWindow = true;
    // The prompter role too: a window that reloads is a newcomer, who may start as a viewer.
    if (!["prompter", "reviewer"].every((role) => own.participant.capabilities.some((capability) => capability === role))) this.changeRoles(own.participant.id, [...own.participant.capabilities, "prompter", "reviewer"]);
    else if (!known) this.broadcast({ type: "participant.capabilities", participantId: own.participant.id, capabilities: own.participant.capabilities, hostWindow: true });
  }

  /**
   * Tells the host what a newcomer's join means for their earlier decisions, since anyone can come back as someone new:
   * that they only view (see `newcomersView`), or that they start their own count of prompts while someone here or gone
   * has used theirs up, or someone of their name is gone.
   */
  private noteNewcomer(participant: RoomParticipant, wantsToPrompt: boolean, known = false): void {
    const { capabilities } = participant, name = this.labelOf(participant), limit = this.usage.promptLimit;
    if (!wantsToPrompt || capabilities.includes("reviewer")) return;
    const handle = shortParticipantId(participant.id);
    if (!capabilities.includes("prompter")) {
      this.options.onWarning?.(`${name} ${known ? "is back as a viewer, because you stopped someone from prompting when they weren't here" : "is new to this room and joined as a viewer, because you stopped someone from prompting"}. To let them prompt: /grant ${handle} prompter. To let every newcomer: /allow-newcomers.`);
      return;
    }
    if (limit === null) return;
    const here = (other: { id?: string }) => Boolean(other.id && this.findParticipant(other.id));
    const earlier = this.usage.prompters().find((other) => !(other.id && (this.isHostSelf(other.id) || this.isReviewer(other.id)))
      && (other.prompts >= limit || (!here(other) && sameParticipantName(other.name, participant.name))));
    if (earlier) this.options.onWarning?.(`${name} is new to this room and has ${limit === 1 ? "1 prompt" : `${limit} prompts`} of their own. If they are ${earlier.name}, who ${here(earlier) ? "is here and has run" : "left after"} ${earlier.prompts === 1 ? "1 prompt" : `${earlier.prompts} prompts`}, you can stop them with /revoke ${handle} prompter.`);
  }

  /**
   * Tells the host when a reviewer runs a MultiCode that can't decide, or that shows some requests incompletely. The
   * host still takes that client's decisions: refusing them would leave its prompt stuck. `repeat: false` skips a
   * warning this participant already got; losing the reviewer role forgets it, so a later grant warns again.
   */
  private warnOlderReviewer(participant: RoomParticipant, features: ReadonlySet<string>, repeat = true): void {
    const warning = !features.has(clientFeature.decisionDigest) ? `${this.labelOf(participant)} runs an older MultiCode and can't approve or answer until they update.`
      : !features.has(clientFeature.approvalViewV2) ? `${this.labelOf(participant)} runs an older MultiCode that doesn't show a tool's arguments, hidden characters, or a command that skips the sandbox; ask them to update before they review.`
      : undefined;
    const already = this.warnedReviewers.get(participant.id) === warning;
    this.warnedReviewers.delete(participant.id);
    if (!warning) return;
    if (repeat || !already) this.options.onWarning?.(warning);
    this.warnedReviewers.set(participant.id, warning);
    if (this.warnedReviewers.size > maxReturningParticipants) this.warnedReviewers.delete(this.warnedReviewers.keys().next().value as string);
  }

  /**
   * Replace the reviewer invites (after one leaked, say). Everyone whose
   * reviewer role came from an old invite loses it, and the prompter role if only the invite gave them that while
   * newcomers start as viewers; give the new invite to the
   * people who should keep it. `revoke: false` only adds invites (another v2
   * key), so the earlier ones keep working.
   */
  setReviewerInvite(reviewer: ReviewerVerifier | undefined, revoke = true): void {
    this.reviewer = reviewer;
    if (!revoke) return;
    for (const [conn, connection] of this.connections) {
      if (connection.stage !== "admitted" || !connection.roles.reviewerByInvite) continue;
      const { held } = connection.roles;
      connection.roles = { reviewerByInvite: false, held: false };
      this.warnedReviewers.delete(connection.participant.id);
      const lost = (capability: Capability) => capability === "reviewer" || (capability === "prompter" && held && this.newcomersView());
      if (!connection.participant.capabilities.some(lost)) continue;
      // Take the roles away here, so whatever still arrives on this connection before the transport closes it is refused.
      connection.participant.capabilities = connection.participant.capabilities.filter((capability) => !lost(capability));
      this.broadcast({ type: "participant.capabilities", participantId: connection.participant.id, capabilities: connection.participant.capabilities });
      // Their channel is keyed by the old invite: ask them to reconnect, which admits them without it.
      this.options.transport.kick(conn, "The host replaced the reviewer invite", "reconnect"); // FROZEN: matched by deployed clients
    }
    for (const participantId of this.returning.inviteReplaced(this.newcomersView())) this.warnedReviewers.delete(participantId);
    this.dropRefusedPrompts();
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
    const { challenge, frame, exchange } = this.session.challenge(Boolean(this.reviewer?.keys?.length));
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
      // Anyone can send these as fast as the transport carries them: the host hears of it now and then, and a
      // connection that only sends them starts over, which also mends one that lost its place in the sequence.
      const now = Date.now();
      if (now - this.unreadableWarnedAt >= droppedNoticeMs) {
        this.unreadableWarnedAt = now;
        this.options.onWarning?.(`Ignored a room frame from ${this.labelOf(connection.participant)}: ${error instanceof Error ? error.message : String(error)}`);
      }
      connection.unreadable = (connection.unreadable ?? 0) + 1;
      if (connection.unreadable >= maxUnreadableFrames) {
        this.disconnected(conn);
        this.options.transport.kick(conn, "The host couldn't read what this connection sent", "reconnect");
      }
      return;
    }
    connection.unreadable = 0;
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
      accepted = this.session.acceptHello(connection.challenge, frame, this.reviewer, connection.exchange);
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
    const remembered = this.returning.get(rejoinKey);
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
    const ownWindow = this.options.isOwnWindow?.(conn) === true || (rejoinKey !== undefined && rejoinKey === this.ownWindowKey);
    if (!ownWindow && !this.takePlace(rejoinKey)) {
      this.warnFull(hello.name);
      // `code` is additive: clients that predate it read only `fatal`.
      this.options.transport.send(conn, channel.seal({ type: "room.error", message: `Room participant limit of ${this.maxParticipants} reached`, fatal: true, code: closeCode.full }));
      this.connections.delete(conn);
      this.options.transport.kick(conn, "Room participant limit reached", "removed"); // FROZEN: matched by deployed clients
      return;
    }
    if (ownWindow && rejoinKey) this.ownWindowKey = rejoinKey;
    const { capabilities: admitted, ...roles } = admissionRoles(remembered, hello.requestedRole, accepted.reviewer === "verified", this.newcomersView());
    const capabilities = ownWindow ? [...new Set([...admitted, "prompter" as const, "reviewer" as const])] : admitted;
    const participant: RoomParticipant = {
      id: remembered?.id ?? randomUUID(),
      name: hello.name,
      joinedAt: new Date().toISOString(),
      host: false,
      synced: !(this.latestCheckpoint && protocolCapabilities.includes("workspace-mirror-v1")),
      capabilities,
      protocolCapabilities,
      ...(hello.client?.version ? { version: hello.client.version } : {}),
      ...(ownWindow ? { hostWindow: true as const } : {}),
    };
    if (ownWindow) this.ownWindows.add(participant.id);
    this.admittedNames.add(participant.name);
    if (this.admittedNames.size > maxNames) this.admittedNames.delete(this.admittedNames.values().next().value as string);
    if (remembered) this.usage.recognised(participant);
    else this.noteArrival(participant.id);
    if (rejoinKey) this.returning.admitted(rejoinKey, participant, roles);
    // Announce the arrival before admitting, so the newcomer is not told about itself.
    this.broadcast({ type: "participant.joined", participant });
    this.connections.set(conn, { stage: "admitted", channel, participant, features, roles, ...(author ? { author } : {}), ...(hello.history ? { history: true } : {}), ...(rejoinKey ? { rejoinKey } : {}) });
    // Any reviewer, remembered ones included: a room resumed after the host updated may have them rejoin on an older client.
    if (capabilities.includes("reviewer")) this.warnOlderReviewer(participant, features, false);
    else this.warnedReviewers.delete(participant.id);
    const held = roles.held && !capabilities.includes("prompter");
    if (!remembered || (held && !this.toldHeld.has(participant.id))) this.noteNewcomer(participant, hello.requestedRole !== "viewer", Boolean(remembered));
    if (held) this.toldHeld.add(participant.id);
    if (this.toldHeld.size > maxReturningParticipants) this.toldHeld.delete(this.toldHeld.values().next().value as string);
    this.options.transport.send(conn, this.session.accepted(channel));
    this.welcome(conn, {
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
    // Any refusal of an answer names it, so the client offers it again rather than showing it as being sent.
    const decision = message.type === "approval.resolve" ? { kind: "approval" as const, requestId: message.requestId } : message.type === "input.resolve" ? { kind: "input" as const, requestId: message.requestId } : undefined;
    const fail = (text: string) => this.sendTo(conn, { type: "room.error", message: text, ...(decision ? { decision } : {}) });
    const failWith = (prefix: string) => (error: unknown) => fail(`${prefix}${error instanceof Error ? error.message : String(error)}`);
    const can = (capability: "prompter" | "reviewer") => {
      if (participant.capabilities.includes(capability)) return true;
      fail(roleRefusal(capability));
      return false;
    };
    // `share`: for what costs the host or everyone in the room. The rest is only bounded so that joining again and again
    // gets no more than a full room of people: they all ask for the files, and may all press stop, as soon as they are in.
    const allow = (key: string, limit: number, share = this.maxParticipants) => {
      if (this.allowRate(participant, key, limit, share)) return true;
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
        // Said once: every one of these goes to the whole room.
        if (participant.synced) return;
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
        if (!this.noteStop(participant)) { fail("There is no active turn to stop"); return; }
        void this.options.onInterrupt(participant).catch(failWith("Could not stop the turn: "));
        return;
      }
      case "workspace.action": {
        if (!can("reviewer") || !allow("workspace-action", 30)) return;
        if (this.handoff) { fail(this.handoff); return; }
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
        // Feedback sends a plan back to be revised; on anything else it would be dropped, so it is refused.
        const feedback = message.feedback;
        if (feedback !== undefined && (message.decision !== "decline" || !open?.plan)) { fail("Only a plan that is declined can be sent back with changes."); return; }
        // Feedback is instructions the agent acts on, at a prompt's trust: a reviewer who can't prompt can't send it.
        if (feedback !== undefined && !can("prompter")) return;
        const spent = feedback !== undefined && this.spendRefusal();
        if (spent) { fail(spent); return; }
        const author = connection.author;
        void this.options.onApproval(participant, message.requestId, message.decision, { ...(session ? { scope: "session" as const } : {}), ...(feedback !== undefined ? { feedback } : {}) })
          .then(() => { if (feedback !== undefined) this.recordPlanFeedback(participant, feedback, author); })
          .catch(failWith(""));
        return;
      }
      case "input.resolve": {
        if (!can("reviewer") || !this.matchesDecision(decisionKey(message), message.digest, fail)) return;
        void this.options.onInput(participant, message.requestId, message.answers).catch(failWith(""));
        return;
      }
      case "agent.settings.update": {
        if (!allow("settings", 20, newcomerRateShare) || !can("prompter")) return;
        if (!this.agentConfig) { fail("Agent settings are not available yet"); return; }
        if (this.handoff) { fail(this.handoff); return; }
        const refusal = this.settingsRefusal(message.model, message.effort);
        if (refusal) { fail(refusal); return; }
        const before = this.agentConfig;
        const changed = settingsChange(before, message.model, message.effort);
        // Nothing to tell the room, but whoever asked may be waiting for the answer.
        if (!changed) { this.sendTo(conn, { type: "agent.config", config: before }); return; }
        this.publishAgentConfig({ ...before, model: message.model, effort: message.effort });
        // Everyone's prompts run on the host's account: say who changed what they cost.
        this.notice("settings-changed", `${this.labelOf(participant)} ${changed}.`, "muted");
        return;
      }
      case "prompt.update":
      case "prompt.remove":
      case "prompt.steer": {
        if (!allow("queue", 60, newcomerRateShare) || !can("prompter")) return;
        if (this.sealed) { fail(sealedMessage); return; }
        const index = this.queue.findIndex((prompt) => prompt.promptId === message.promptId);
        const queued = this.queue[index];
        if (!queued) { fail("Queued prompt was not found"); return; }
        if (this.steeringPromptIds.has(queued.promptId)) { fail("That prompt is already steering the active turn"); return; }
        if (message.type === "prompt.update") {
          const refusal = this.settingsRefusal(message.model, message.effort, true);
          if (refusal) { fail(refusal); return; }
          const changed: QueuedPrompt = { ...queued, text: message.text, ...(message.model ? { model: message.model } : {}), ...(message.effort ? { effort: message.effort } : {}) };
          const edited = changed.text !== queued.text || changed.model !== queued.model || changed.effort !== queued.effort;
          // It counts as the last editor's, so changing someone else's prompt takes room in the editor's own limit.
          const limited = edited && promptOwner(queued).id !== participant.id ? this.promptLimitRefusal(participant) : undefined;
          if (limited) { fail(limited); return; }
          const editors = edited ? editorsAfter(queued, participant) : undefined;
          const updated: QueuedPrompt = editors ? { ...changed, editedBy: editors } : changed;
          // Only an edit that grows the prompt can be refused: the host's prompts may already have taken the queue past its bytes.
          if (queuedBytes(updated) > queuedBytes(queued) && this.queuedBytes() - queuedBytes(queued) + queuedBytes(updated) > this.queueLimits.bytes) { fail(queueFullMessage); return; }
          this.queue[index] = updated;
          this.broadcast({ type: "prompt.updated", prompt: updated });
          // Clients that don't show `editedBy` still show this. Once per editor, not for each change they save.
          if (editors && !queued.editedBy?.some((editor) => editor.participantId === participant.id)) {
            this.notePromptAction(participant, queued, (owner) => `edited ${owner}'s queued prompt.`);
          }
          return;
        }
        if (message.type === "prompt.remove") {
          this.dropQueued(queued);
          this.notePromptAction(participant, queued, (owner) => `removed ${owner}'s queued prompt.`);
          return;
        }
        if (!this.activePrompt) { fail("There is no active turn to steer"); return; }
        if (this.handoff) { fail(this.handoff); return; }
        const refused = this.spendRefusal() ?? this.ownerRefusal(queued);
        if (refused) { fail(refused); return; }
        this.steeringPromptIds.add(queued.promptId);
        void this.options.onSteer(queued, this.promptImages.get(queued.promptId)).then(() => {
          this.steeringPromptIds.delete(queued.promptId);
          this.promptImages.delete(queued.promptId);
          const current = this.queue.findIndex((prompt) => prompt.promptId === queued.promptId);
          if (current >= 0) this.queue.splice(current, 1);
          this.broadcast({ type: "prompt.steered", prompt: queued });
          this.notePromptAction(participant, queued, (owner) => `sent ${owner}'s queued prompt into the running turn.`);
          this.recordPrompt(queued);
          this.dispatchNext();
        }).catch((error: unknown) => {
          this.steeringPromptIds.delete(queued.promptId);
          fail(`Could not steer: ${error instanceof Error ? error.message : String(error)}`);
          this.dispatchNext();
        });
        return;
      }
      case "room.transfer.answer":
      case "room.transfer.progress":
      case "room.transfer.ready":
      case "room.transfer.failed": {
        if (!allow("transfer", 2_000)) return;
        this.options.onTransfer?.(participant.id, message);
        return;
      }
      case "prompt.submit": {
        if (!allow("prompt", 20, newcomerRateShare) || !can("prompter")) return;
        if (this.sealed) { fail(sealedMessage); return; }
        if (this.seenPromptIds.has(message.promptId)) { fail("That prompt was already submitted"); return; }
        const limited = this.promptLimitRefusal(participant);
        if (limited) { fail(limited); return; }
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
          ...(images.length ? { attachments: images.map((image) => ({ kind: "image" as const, mediaType: image.mediaType, bytes: Buffer.byteLength(image.data, "base64") })) } : {}),
        };
        const refusal = this.queueRefusal(prompt);
        if (refusal) { fail(refusal); return; }
        if (connection.author) this.promptAuthors.set(prompt.promptId, { ...connection.author });
        if (images.length) this.promptImages.set(prompt.promptId, images.map((image) => ({ mediaType: image.mediaType, data: image.data })));
        this.enqueue(prompt);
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
   * Throws unless the request a host's own answer names is open and is the one its window showed. An answer that doesn't
   * say which (`multicode approve`) passes, but allows a request nobody can plainly see only with an acknowledgement.
   */
  requireShown(answer: { type: "approval.resolve" | "input.resolve"; requestId: string | number; digest?: string; decision?: ApprovalDecision; acknowledgeTruncated?: true }): void {
    if (answer.digest !== undefined) this.matchesDecision(decisionKey(answer), answer.digest, (text) => { throw new Error(text); });
    else if (answer.decision === "accept" && !answer.acknowledgeTruncated && this.openDecisions.get(decisionKey(answer))?.cautions) {
      throw new Error(`Nothing was allowed: you can't plainly see all that request ${answer.requestId} does. To allow it anyway, add --partial.`);
    }
  }

  /**
   * Whether an answer is to the request the agent actually made: every remote
   * answer must carry the digest of an open request. Host-local answers come
   * through `requireShown`.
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

  /** Someone's name for a line everyone reads, told apart from anyone here whose name looks the same. */
  labelOf(person: { id: string; name: string }): string { return participantLabel({ participants: [this.host, ...this.participants()] }, person); }

  private findParticipant(participantId: string): { conn: number; participant: RoomParticipant; connection: Extract<Connection, { stage: "admitted" }> } | undefined {
    for (const [conn, connection] of this.connections) {
      if (connection.stage === "admitted" && connection.participant.id === participantId) return { conn, participant: connection.participant, connection };
    }
    return undefined;
  }

  /**
   * Whether someone who arrives gets a place in the room. Anyone with the invite can join as many people, so in a full
   * room the least known of those here makes room for someone the room knows better.
   */
  private takePlace(rejoinKey: string | undefined): boolean {
    const here = [...this.connections].flatMap(([conn, connection]) => connection.stage === "admitted" && !connection.participant.hostWindow ? [{ conn, connection, standing: this.returning.standingOf(connection.rejoinKey, this.newcomersView()) }] : []);
    if (here.length < this.maxParticipants) return true;
    const last = here.reduce((least, other) => other.standing >= least.standing ? other : least);
    if (last.standing <= this.returning.standingOf(rejoinKey, this.newcomersView())) return false;
    const { name } = last.connection.participant;
    this.sendTo(last.conn, { type: "room.error", message: "The room is full, and someone it knew before you came back.", fatal: true, code: closeCode.full });
    this.disconnected(last.conn);
    this.options.transport.kick(last.conn, "Room participant limit reached", "removed"); // FROZEN: matched by deployed clients
    this.warnFull(name);
    return true;
  }

  private warnFull(name: string): void {
    const now = Date.now();
    if (now - this.fullWarnedAt < droppedNoticeMs) return;
    this.fullWarnedAt = now;
    this.options.onWarning?.(`The room is full (${this.maxParticipants} people), so ${name} has no place in it. People you gave a role, and those who were here first, keep theirs. If you don't know the others, /participants lists them.`);
  }

  private noteArrival(participantId: string): void {
    const now = Date.now();
    for (const [id, at] of this.arrivals) { if (now - at < rateWindowMs) break; this.arrivals.delete(id); }
    this.arrivals.set(participantId, now);
  }

  /**
   * A 60-second window per participant and key, shared by every connection that participant opens. Leaving and joining
   * again as someone new costs nothing, so people the room met less than a window ago share a further one, `share` people
   * wide. The host's own window is no newcomer.
   */
  private allowRate({ id: participantId, hostWindow }: RoomParticipant, key: string, limit: number, share: number): boolean {
    let windows = this.rates.get(participantId);
    if (!windows) {
      windows = new Map();
      this.rates.set(participantId, windows);
      if (this.rates.size > maxRateParticipants) this.rates.delete(this.rates.keys().next().value as string);
    }
    if (!countRequest(windows, key, limit)) return false;
    return hostWindow === true || Date.now() - (this.arrivals.get(participantId) ?? -Infinity) >= rateWindowMs || countRequest(this.newcomerRates, key, limit * share);
  }

  /** Why the prompt limit keeps a participant from one more prompt, or undefined when it doesn't; reviewers are exempt. */
  private promptLimitRefusal(participant: RoomParticipant): string | undefined {
    const limit = this.usage.promptLimit;
    if (limit === null || participant.capabilities.includes("reviewer")) return undefined;
    const waiting = [...(this.startingPrompt ? [this.startingPrompt] : []), ...this.queue].filter((prompt) => promptOwner(prompt).id === participant.id).length;
    if (this.usage.promptsRun(participant.id) + waiting < limit) return undefined;
    return `You've reached this room's limit of ${limit === 1 ? "1 prompt" : `${limit} prompts`} per participant. Ask the host to raise it.`;
  }

  /** Tells the room what someone did to a prompt another person queued; their own is theirs to change. */
  private notePromptAction(actor: RoomParticipant, prompt: QueuedPrompt, text: (owner: string) => string): void {
    if (actor.id !== prompt.participantId) this.notice("prompt-edited", `${this.labelOf(actor)} ${text(this.labelOf({ id: prompt.participantId, name: prompt.participantName }))}`, "muted");
  }

  /**
   * Whether someone may prompt: as they are here, or as the room remembers them. Someone it doesn't remember left with
   * the role they had, unless the host took it.
   */
  private mayPrompt(participantId: string): boolean {
    if (this.isHostSelf(participantId)) return true;
    const person = this.findParticipant(participantId)?.participant ?? this.returning.people(false).find(({ id }) => id === participantId);
    return person ? person.capabilities.includes("prompter") : !this.demoted.has(participantId);
  }

  /**
   * Why a waiting prompt can't go to the agent, or undefined when it can. A prompt was allowed when it was queued; the
   * host may have taken its owner's role, or lowered the prompt limit, since.
   */
  private ownerRefusal(prompt: QueuedPrompt): string | undefined {
    const owner = promptOwner(prompt), limit = this.usage.promptLimit;
    if (!this.mayPrompt(owner.id)) return `${this.labelOf(owner)} can't prompt any more.`;
    if (limit === null || this.isHostSelf(owner.id) || owner.id === originalHostId || this.isReviewer(owner.id) || this.usage.promptsRun(owner.id) < limit) return undefined;
    return `${this.labelOf(owner)} has reached the room's limit of ${limit === 1 ? "1 prompt" : `${limit} prompts`} per participant.`;
  }

  /** Takes a prompt out of the queue, with what the host kept for it, and tells the room. */
  private dropQueued(prompt: QueuedPrompt): void {
    const index = this.queue.indexOf(prompt);
    if (index >= 0) this.queue.splice(index, 1);
    this.promptAuthors.delete(prompt.promptId);
    this.promptImages.delete(prompt.promptId);
    this.broadcast({ type: "prompt.removed", promptId: prompt.promptId });
  }

  /** Someone lost the prompter role: their waiting prompts go with it. */
  private dropRefusedPrompts(): void {
    const dropped = new Map<string, { label: string; count: number }>();
    for (const prompt of [...this.queue]) {
      const owner = promptOwner(prompt);
      if (this.steeringPromptIds.has(prompt.promptId) || this.mayPrompt(owner.id)) continue;
      dropped.set(owner.id, { label: this.labelOf(owner), count: (dropped.get(owner.id)?.count ?? 0) + 1 });
      this.dropQueued(prompt);
    }
    for (const { label, count } of dropped.values()) this.notice("prompts-removed", `${label} can't prompt any more, so ${count === 1 ? "their queued prompt was" : `their ${count} queued prompts were`} removed.`, "muted");
  }

  private queuedBytes(): number {
    return this.queue.reduce((sum, prompt) => sum + queuedBytes(prompt), 0);
  }

  /** Why a participant's prompt can't join the queue now, or undefined when it can. */
  private queueRefusal(prompt: QueuedPrompt): string | undefined {
    const { perParticipant, prompts, bytes } = this.queueLimits;
    const own = this.queue.filter((queued) => queued.participantId === prompt.participantId).length;
    if (own >= perParticipant && prompt.participantId !== originalHostId) return `You already have ${perParticipant === 1 ? "1 prompt" : `${perParticipant} prompts`} waiting in the queue. Wait for one to run, or remove one.`;
    if (this.queue.length >= prompts || this.queuedBytes() + queuedBytes(prompt) > bytes) return queueFullMessage;
    return undefined;
  }

  private enqueue(prompt: QueuedPrompt): void {
    if (!prompt.text) throw new Error("Prompt cannot be empty");
    this.seenPromptIds.add(prompt.promptId);
    if (this.seenPromptIds.size > maxSeenPromptIds) this.seenPromptIds.delete(this.seenPromptIds.values().next().value as string);
    this.queue.push(prompt);
    this.broadcast({ type: "prompt.queued", prompt, position: this.queue.length + (this.activePrompt ? 1 : 0) });
    this.dispatchNext();
  }

  private dispatchNext(): void {
    if (!this.ready || this.closed || this.queueHold || this.handoff || this.activePrompt || this.queue.length === 0) return;
    // A restored room, or a usage limit lifting, can find the cap already spent.
    if (this.checkSpendLimit()) return;
    if (this.steeringPromptIds.has(this.queue[0]?.promptId ?? "")) return;
    const prompt = this.queue.shift();
    if (!prompt) return;
    const images = this.promptImages.get(prompt.promptId);
    this.promptImages.delete(prompt.promptId);
    // A prompt queued before the agent published its settings has its model and reasoning level checked now,
    // before anyone is told it started.
    const refused = this.ownerRefusal(prompt) ?? (prompt.model || prompt.effort ? this.settingsRefusal(prompt.model, prompt.effort, true) : undefined);
    if (refused) {
      this.broadcast({ type: "room.error", message: `Could not start prompt: ${refused}` });
      this.dropQueued(prompt);
      this.dispatchNext();
      return;
    }
    this.activePrompt = prompt;
    this.broadcast({ type: "prompt.started", prompt });
    this.startingPrompt = prompt;
    this.startStopped = false;
    const settled = () => { if (this.startingPrompt === prompt) this.startingPrompt = null; };
    // Counted once the agent has it: a prompt that never started costs its author nothing.
    void this.options.onPrompt(prompt, images, () => this.startingPrompt === prompt && this.startStopped).then(() => { settled(); this.recordPrompt(prompt); }, (error: unknown) => {
      settled();
      if (error instanceof PromptNotSentError) { this.putBack(prompt, images); return; }
      this.promptAuthors.delete(prompt.promptId);
      if (!(error instanceof PromptStoppedError)) this.broadcast({ type: "room.error", message: `Could not start prompt: ${error instanceof Error ? error.message : String(error)}` });
      if (this.activePrompt?.promptId === prompt.promptId) {
        this.activePrompt = null;
        // Clients showed it as started; no turn will complete it, so tell them it is gone.
        this.broadcast({ type: "prompt.removed", promptId: prompt.promptId });
      }
      this.dispatchNext();
    });
  }

  /** Puts a prompt back at the front of the queue, which waits for the room to be restarted: the agent ended before it got it. */
  private putBack(prompt: QueuedPrompt, images: PromptImage[] | undefined): void {
    if (this.activePrompt?.promptId === prompt.promptId) this.activePrompt = null;
    this.queue.unshift(prompt);
    if (images) this.promptImages.set(prompt.promptId, images);
    // Clients showed it as started; older ones now show it last, until the room is restarted.
    this.broadcast({ type: "prompt.removed", promptId: prompt.promptId });
    this.broadcast({ type: "prompt.queued", prompt, position: 1 });
    this.holdQueue({ reason: "agent-exited" });
  }

  /**
   * Counts the changes someone asked for when they sent a plan back, once the agent has them: instructions the agent
   * works from, like a steer, so they go in the usage and the prompt records (pull request credit) under their name. The
   * prompt limit never applies, as only the host and reviewers, who are exempt from it, can send a plan back. The turn's
   * cost stays with whoever's prompt started it. `participant`: undefined for the host. `author`: their git identity, if
   * they shared one.
   */
  recordPlanFeedback(participant: Person = this.host, text: string, author?: GitAuthor): void {
    this.usage.recordPrompt({ id: participant.id, name: participant.name }, { name: participant.name, text, ...(this.isHostSelf(participant.id) ? { byHost: true } : {}), ...(author ? { author } : {}) });
    this.broadcastUsage();
  }

  /** Who in the room is the host's own window, for a reader that has only ids (the shared page). */
  ownWindowIds(): string[] { return [...this.ownWindows]; }

  private isHostSelf(participantId: string): boolean { return participantId === this.host.id || this.ownWindows.has(participantId); }

  /** Counts a prompt that started (or steered the active turn) against whoever's it is; see `promptOwner`. */
  private recordPrompt(prompt: QueuedPrompt): void {
    const connected = (id: string) => id === this.host.id ? undefined : this.findParticipant(id)?.connection.author;
    // The identity the author had when they submitted it: they may have left by the time it runs.
    const author = this.promptAuthors.get(prompt.promptId) ?? connected(prompt.participantId);
    this.promptAuthors.delete(prompt.promptId);
    const editors = (prompt.editedBy ?? []).filter((editor) => editor.participantId !== prompt.participantId).map((editor) => {
      const identity = connected(editor.participantId);
      return { name: editor.participantName, ...(identity ? { author: identity } : {}) };
    });
    this.usage.recordPrompt(promptOwner(prompt), { name: prompt.participantName, text: prompt.text, ...([prompt, ...(prompt.editedBy ?? [])].every(({ participantId }) => this.isHostSelf(participantId)) ? { byHost: true } : {}), ...(author ? { author } : {}), ...(editors.length ? { editors } : {}) });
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

/** `editedBy` after `participant` changed a queued prompt: none while its author is the only one who has. */
function editorsAfter(prompt: QueuedPrompt, participant: RoomParticipant): PromptEditor[] | undefined {
  const before = prompt.editedBy ?? [];
  if (!before.length && prompt.participantId === participant.id) return undefined;
  return [...before.filter((editor) => editor.participantId !== participant.id), { participantId: participant.id, participantName: participant.name }].slice(-maxPromptEditors);
}

/** Counts a request in its window; false once that is past `limit`. */
function countRequest(windows: RateWindows, key: string, limit: number): boolean {
  const now = Date.now();
  let window = windows.get(key);
  if (!window || now - window.startedAt >= rateWindowMs) { window = { startedAt: now, count: 0 }; windows.set(key, window); }
  window.count += 1;
  return window.count <= limit;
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

/** "in about 40 minutes", from the host's clock: participants' clocks and time zones may differ, so no time of day. */
export function resetPhrase(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return `in about ${minutes === 1 ? "a minute" : `${minutes} minutes`}`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in about ${hours === 1 ? "an hour" : `${hours} hours`}`;
  return `in about ${Math.round(hours / 24)} days`;
}

const sealedMessage = "The room is on its way to its new host, with its queue and roles as they are. Try again once it has arrived.";
const queueFullMessage = "The room's prompt queue is full. Wait for a prompt to run, or remove one.";
