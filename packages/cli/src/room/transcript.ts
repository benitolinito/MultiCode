import { decisionKey, fitAgentEvent, trackDecisions, type AgentEvent, type DecisionKey, type RoomServerMessage, type TranscriptEntry } from "@multicode/protocol";

/** Roughly what a late joiner is sent, in UTF-8 bytes: small enough for the relay's per-socket buffer. */
export const defaultTranscriptBytes = 1_500_000;

/** How much of the transcript goes in one `room.history` message, in UTF-8 bytes: well under a sealed frame. */
const chunkBytes = 150_000;

const utf8Bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

type AgentMessage = Extract<RoomServerMessage, { type: "agent.event" }>;
type Delta = Extract<AgentEvent, { type: "agent.message.delta" | "agent.reasoning.delta" }>;

/** The broadcasts that make up the conversation, as opposed to room state the welcome already carries. */
export function belongsInTranscript(message: RoomServerMessage): boolean {
  switch (message.type) {
    case "prompt.started":
    case "prompt.steered":
    case "agent.interrupt.requested":
    case "workspace.diff":
    case "room.error":
      return true;
    case "agent.event":
      // A transient status lives on the working line only: a joiner gets the current one from the host, not history.
      if (message.event.type === "agent.status") return message.event.transient !== true;
      return message.event.type !== "context.usage" && message.event.type !== "turn.usage";
    default:
      return false;
  }
}

/** What a restarted host needs to carry the conversation on; see `RoomTranscript.snapshot`. */
export interface TranscriptSnapshot {
  seq: number;
  droppedThrough: number;
  entries: TranscriptEntry[];
}

/**
 * How far a restored transcript skips its numbering ahead. Messages broadcast
 * after the last save were seen by clients but not saved; skipping past them
 * means a client never mistakes a new message for one it already has.
 */
export const restoredSeqGap = 1_000_000;

const isDelta = (event: AgentEvent): event is Delta => event.type === "agent.message.delta" || event.type === "agent.reasoning.delta";

/**
 * The room's conversation so far, kept by the host so that people who join
 * late, or reconnect, see it. It compacts as it goes: streamed text and
 * output collapse into their final event once that arrives, only the latest
 * workspace diff and plan are kept, and the oldest messages are dropped past
 * a byte budget. Decisions still waiting on someone, and the start of the
 * running turn, are never dropped.
 */
export class RoomTranscript {
  private entries: Array<TranscriptEntry & { bytes: number }> = [];
  private bytes = 0;
  private seq = 0;
  /** The highest `seq` dropped for space, so a replay that reaches back past it says so. */
  private droppedThrough = 0;
  private readonly openDecisions = new Map<DecisionKey, true>();
  /** Turns that started and haven't completed (turn ID to thread ID), so a restarted host can tell they were cut short. */
  private readonly openTurns = new Map<string, string>();

  constructor(private readonly maxBytes = defaultTranscriptBytes, private readonly now: () => number = Date.now) {}

  /** Number a conversation message and keep it. Returns the message to broadcast, with its `seq`. */
  record(original: RoomServerMessage): RoomServerMessage {
    const message = original.type === "agent.event" ? this.compactFor(original) : original;
    // Each diff is the whole workspace's, so only the latest is worth replaying.
    if (message.type === "workspace.diff") this.remove((entry) => entry.message.type === "workspace.diff");
    const stamped = { ...message, seq: ++this.seq } as RoomServerMessage;
    this.push(stamped);
    this.trim();
    return stamped;
  }

  /** `room.history` messages for a participant that last saw `after` (0 for a newcomer). */
  replay(epoch: string, after = 0): RoomServerMessage[] {
    const entries = this.entries.filter((entry) => entry.seq > after);
    const truncated = this.droppedThrough > after;
    const chunks: TranscriptEntry[][] = [[]];
    let size = 0;
    for (const { bytes, ...entry } of entries) {
      const current = chunks[chunks.length - 1] as TranscriptEntry[];
      if (current.length && size + bytes > chunkBytes) { chunks.push([entry]); size = bytes; continue; }
      current.push(entry);
      size += bytes;
    }
    return chunks.map((chunk, index) => ({
      type: "room.history",
      epoch,
      entries: chunk,
      done: index === chunks.length - 1,
      ...(truncated && index === 0 ? { truncated: true } : {}),
    }));
  }

  get size(): number { return this.bytes; }

  /** The highest `seq` handed out so far. */
  get lastSeq(): number { return this.seq; }

  /** Turns that started and never completed: in a restored transcript, the ones the previous host was running when it stopped. */
  unfinishedTurns(): Array<{ turnId: string; threadId: string }> { return [...this.openTurns].map(([turnId, threadId]) => ({ turnId, threadId })); }

  /** Everything needed to rebuild this transcript in a restarted host. */
  snapshot(): TranscriptSnapshot {
    return { seq: this.seq, droppedThrough: this.droppedThrough, entries: this.entries.map(({ bytes: _bytes, ...entry }) => entry) };
  }

  /**
   * Rebuild a saved transcript. Numbering resumes `restoredSeqGap` past the
   * saved position, so messages broadcast after the last save (which clients
   * may have seen) never share a `seq` with new ones.
   */
  static restore(snapshot: TranscriptSnapshot, maxBytes = defaultTranscriptBytes, now: () => number = Date.now): RoomTranscript {
    const transcript = new RoomTranscript(maxBytes, now);
    for (const entry of snapshot.entries) transcript.push(entry.message, entry.at);
    transcript.seq = snapshot.seq + restoredSeqGap;
    transcript.droppedThrough = snapshot.droppedThrough;
    transcript.trim();
    return transcript;
  }

  /** Drop a message that could not be broadcast after all, so replay doesn't show what nobody saw. */
  forget(seq: number): void {
    this.remove((entry) => entry.seq === seq);
  }

  private push(message: RoomServerMessage, at = this.now(), index = this.entries.length): void {
    const entry = { seq: message.seq ?? this.seq, at, message };
    const bytes = utf8Bytes(entry);
    this.entries.splice(index, 0, { ...entry, bytes });
    this.bytes += bytes;
    if (message.type === "agent.event") this.trackDecision(message.event);
  }

  private remove(drop: (entry: TranscriptEntry) => boolean): void {
    this.entries = this.entries.filter((entry) => {
      if (!drop(entry)) return true;
      this.bytes -= entry.bytes;
      return false;
    });
  }

  /** Before keeping `message`, drop what it supersedes. Returns the message to keep. */
  private compactFor(message: AgentMessage): AgentMessage {
    const event = message.event;
    const agent = (entry: TranscriptEntry) => entry.message.type === "agent.event" ? entry.message.event : undefined;
    if (event.type === "agent.message.completed" || event.type === "agent.reasoning.completed") {
      const deltaType = event.type === "agent.message.completed" ? "agent.message.delta" : "agent.reasoning.delta";
      const streamed: string[] = [];
      this.remove((entry) => {
        const e = agent(entry);
        if (e?.type !== deltaType || e.itemId !== event.itemId || e.turnId !== event.turnId) return false;
        streamed.push((e as Delta).text);
        return true;
      });
      // Clients fall back to the streamed text when the final event has none; keep that text, fitted like any live event.
      if (!event.text && streamed.length) return { ...message, event: fitAgentEvent({ ...event, text: streamed.join("") }) };
    } else if (event.type === "command.exited" || event.type === "tool.completed") {
      const outputType = event.type === "command.exited" ? "command.output" : "tool.output";
      // Keep streamed output only when the final event doesn't carry it.
      if (event.output !== undefined) this.remove((entry) => { const e = agent(entry); return e?.type === outputType && e.itemId === event.itemId; });
    } else if (event.type === "plan.updated" || event.type === "workspace.undoable") {
      this.remove((entry) => agent(entry)?.type === event.type);
    } else if (event.type === "turn.completed" || event.type === "agent.exited") {
      this.foldUnfinishedText(event.type === "turn.completed" ? event.turnId : undefined);
    }
    return message;
  }

  /** Text that streamed without a final event (an interrupted turn, say) collapses into one, so replay shows it once. */
  private foldUnfinishedText(turnId: string | undefined): void {
    const groups = new Map<string, Delta[]>();
    for (const entry of this.entries) {
      if (entry.message.type !== "agent.event") continue;
      const event = entry.message.event;
      if (!isDelta(event) || (turnId !== undefined && event.turnId !== turnId)) continue;
      const key = `${event.type}\u0000${event.itemId}`;
      groups.set(key, [...(groups.get(key) ?? []), event]);
    }
    if (!groups.size) return;
    for (const deltas of groups.values()) {
      const first = deltas[0] as Delta;
      // Keep the text where and when it started, ahead of the steps that followed it.
      const index = this.entries.findIndex((entry) => entry.message.type === "agent.event" && entry.message.event === first);
      const at = this.entries[index]?.at;
      const members = new Set<AgentEvent>(deltas);
      this.remove((entry) => entry.message.type === "agent.event" && members.has(entry.message.event));
      const type = first.type === "agent.message.delta" ? "agent.message.completed" : "agent.reasoning.completed";
      const text = deltas.map((delta) => delta.text).join("");
      const event = fitAgentEvent({ type, threadId: first.threadId, turnId: first.turnId, itemId: first.itemId, text });
      this.push({ type: "agent.event", event, seq: ++this.seq }, at, Math.max(0, index));
    }
  }

  private trackDecision(event: AgentEvent): void {
    if (event.type === "turn.started") this.openTurns.set(event.turnId, event.threadId);
    else if (event.type === "turn.completed") this.openTurns.delete(event.turnId);
    else if (event.type === "agent.exited") this.openTurns.clear();
    trackDecisions(this.openDecisions, event, () => true);
  }

  /** A decision still waiting on someone, or the start of a turn still running. */
  private isStillOpen(entry: TranscriptEntry): boolean {
    if (entry.message.type !== "agent.event") return false;
    const event = entry.message.event;
    if (event.type === "turn.started") return this.openTurns.has(event.turnId);
    if (event.type === "approval.requested" || event.type === "input.requested") return this.openDecisions.has(decisionKey(event));
    return false;
  }

  private trim(): void {
    if (this.bytes <= this.maxBytes) return;
    const kept: typeof this.entries = [];
    for (const entry of this.entries) {
      if (this.bytes > this.maxBytes && entry.message.type !== "workspace.diff" && !this.isStillOpen(entry)) {
        this.bytes -= entry.bytes;
        this.droppedThrough = Math.max(this.droppedThrough, entry.seq);
        continue;
      }
      kept.push(entry);
    }
    this.entries = kept;
  }
}
