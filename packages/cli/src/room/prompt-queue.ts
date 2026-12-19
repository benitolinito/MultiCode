import type { PromptImage, QueuedPrompt } from "@multicode/protocol";
import type { GitAuthor } from "./usage-ledger.js";

/**
 * Why the queue is holding its prompts: the agent's usage limit was reached
 * (until it resets, when known), or the agent exited. Sending the next prompt
 * would only fail, and each failure would cost its author a prompt.
 */
export type QueueHold = { reason: "rate-limited"; until?: number } | { reason: "agent-exited" };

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

export const queueFullMessage = "The room's prompt queue is full. Wait for a prompt to run, or remove one.";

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
/** Prompt IDs remembered so a resubmission is refused. */
const maxSeenPromptIds = 10_000;

/** A queued prompt's size as it goes out in a message. */
export function queuedBytes(prompt: QueuedPrompt): number {
  return Buffer.byteLength(JSON.stringify(prompt));
}

/** The `attachments` a prompt with these images announces, which say what was attached without carrying it. */
export function promptAttachments(images: readonly PromptImage[]): Pick<QueuedPrompt, "attachments"> {
  return images.length ? { attachments: images.map((image) => ({ kind: "image" as const, mediaType: image.mediaType, bytes: Buffer.byteLength(image.data, "base64") })) } : {};
}

/** "in about 40 minutes", from the host's clock: participants' clocks and time zones may differ, so no time of day. */
export function resetPhrase(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return `in about ${minutes === 1 ? "a minute" : `${minutes} minutes`}`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in about ${hours === 1 ? "an hour" : `${hours} hours`}`;
  return `in about ${Math.round(hours / 24)} days`;
}

export interface PromptQueueOptions {
  limits?: Partial<QueueLimits> | undefined;
  /** Say something about the hold in the room's conversation (`RoomHost.notice`). */
  notice: (kind: "queue-paused" | "queue-resumed", text: string, tone: "muted" | "warning") => void;
  /** The hold was released, so the next prompt may start. */
  released: () => void;
}

/**
 * The room's waiting prompts and what goes with them on the host only: their
 * images and their authors' git identities. It decides which prompt may start
 * next (none while the queue is held or its first prompt is steering the
 * active turn); the room announces each change and runs the agent.
 */
export class PromptQueue {
  readonly limits: QueueLimits;
  private readonly prompts: QueuedPrompt[] = [];
  private readonly steering = new Set<string>();
  /** The git identity each queued prompt's author had when it was submitted, by prompt ID. Never broadcast. */
  private readonly authors = new Map<string, GitAuthor>();
  /** Queued prompts' images, by prompt ID; never broadcast or saved, so they go when the prompt runs or leaves. */
  private readonly images = new Map<string, PromptImage[]>();
  private readonly seen = new Set<string>();
  private hold: (QueueHold & { timer?: ReturnType<typeof setTimeout> }) | undefined;
  /** How long the next usage-limit hold with no reset time waits before trying again. */
  private limitRetryMs = firstLimitRetryMs;

  constructor(private readonly options: PromptQueueOptions) {
    this.limits = { ...defaultQueueLimits, ...options.limits };
  }

  /** Carry on a saved queue, held to the same limits as live submissions (the host's prompts are never refused). Returns how many were dropped. */
  restore(queue: readonly QueuedPrompt[], authors: ReadonlyArray<[string, GitAuthor]> = []): number {
    let dropped = 0;
    const byId = new Map(authors);
    for (const prompt of queue) {
      if (prompt.participantId !== "host" && this.refusal(prompt)) { dropped += 1; continue; }
      this.prompts.push(prompt);
      this.seen.add(prompt.promptId);
      const author = byId.get(prompt.promptId);
      if (author) this.authors.set(prompt.promptId, { ...author });
    }
    return dropped;
  }

  get length(): number {
    return this.prompts.length;
  }

  /** The waiting prompts, in the order they run. */
  list(): QueuedPrompt[] {
    return [...this.prompts];
  }

  find(promptId: string): QueuedPrompt | undefined {
    return this.prompts.find((prompt) => prompt.promptId === promptId);
  }

  /** Whether a prompt with this ID was submitted already. */
  hasSeen(promptId: string): boolean {
    return this.seen.has(promptId);
  }

  isSteering(promptId: string): boolean {
    return this.steering.has(promptId);
  }

  /** How many waiting prompts `name` wrote, compared as the prompt limit compares names. */
  countBy(name: string): number {
    const key = name.toLocaleLowerCase();
    return this.prompts.filter((prompt) => prompt.participantName.toLocaleLowerCase() === key).length;
  }

  /** Why a participant's prompt can't join the queue now, or undefined when it can. */
  refusal(prompt: QueuedPrompt): string | undefined {
    const { perParticipant, prompts, bytes } = this.limits;
    const own = this.prompts.filter((queued) => queued.participantId === prompt.participantId).length;
    if (own >= perParticipant) return `You already have ${perParticipant === 1 ? "1 prompt" : `${perParticipant} prompts`} waiting in the queue. Wait for one to run, or remove one.`;
    if (this.prompts.length >= prompts || this.bytes() + queuedBytes(prompt) > bytes) return queueFullMessage;
    return undefined;
  }

  /** Queue a prompt with what only the host keeps of it. An empty prompt is refused, keeping nothing. Limits are the caller's to check. */
  add(prompt: QueuedPrompt, extras: { images?: readonly PromptImage[] | undefined; author?: GitAuthor | undefined } = {}): void {
    if (!prompt.text) throw new Error("Prompt cannot be empty");
    if (extras.author) this.authors.set(prompt.promptId, { ...extras.author });
    if (extras.images?.length) this.images.set(prompt.promptId, extras.images.map((image) => ({ mediaType: image.mediaType, data: image.data })));
    this.seen.add(prompt.promptId);
    if (this.seen.size > maxSeenPromptIds) this.seen.delete(this.seen.values().next().value as string);
    this.prompts.push(prompt);
  }

  /**
   * Replace a waiting prompt with its edit. False when the edit would take the
   * queue past its bytes: only one that grows the prompt can be refused, since
   * the host's prompts may already have taken the queue past them.
   */
  update(updated: QueuedPrompt): boolean {
    const index = this.prompts.findIndex((prompt) => prompt.promptId === updated.promptId);
    const queued = this.prompts[index];
    if (!queued) return false;
    if (queuedBytes(updated) > queuedBytes(queued) && this.bytes() - queuedBytes(queued) + queuedBytes(updated) > this.limits.bytes) return false;
    this.prompts[index] = updated;
    return true;
  }

  /** Take a prompt out of the queue, with its images and author. */
  remove(promptId: string): QueuedPrompt | undefined {
    const index = this.prompts.findIndex((prompt) => prompt.promptId === promptId);
    if (index < 0) return undefined;
    const [removed] = this.prompts.splice(index, 1);
    this.authors.delete(promptId);
    this.images.delete(promptId);
    return removed;
  }

  /** Mark a waiting prompt as steering the active turn and hand over its images. It stays queued, and can't start, until `steered` or `steerFailed`. */
  startSteering(promptId: string): PromptImage[] | undefined {
    this.steering.add(promptId);
    return this.images.get(promptId);
  }

  /** The prompt steered the turn, so it leaves the queue. Its author stays for `takeAuthor`. */
  steered(promptId: string): void {
    this.steering.delete(promptId);
    this.images.delete(promptId);
    const index = this.prompts.findIndex((prompt) => prompt.promptId === promptId);
    if (index >= 0) this.prompts.splice(index, 1);
  }

  /** The agent refused the steer: the prompt waits its turn as before. */
  steerFailed(promptId: string): void {
    this.steering.delete(promptId);
  }

  /** The prompt to start now, taken off the queue with its images; undefined while the queue is held, empty, or its first prompt is steering. */
  next(): { prompt: QueuedPrompt; images?: PromptImage[] } | undefined {
    if (this.hold || this.steering.has(this.prompts[0]?.promptId ?? "")) return undefined;
    const prompt = this.prompts.shift();
    if (!prompt) return undefined;
    const images = this.images.get(prompt.promptId);
    this.images.delete(prompt.promptId);
    return { prompt, ...(images ? { images } : {}) };
  }

  /** The git identity the prompt's author had when they submitted it, forgotten once read. */
  takeAuthor(promptId: string): GitAuthor | undefined {
    const author = this.authors.get(promptId);
    this.authors.delete(promptId);
    return author;
  }

  /** Queued prompts' authors, for the saved room. */
  authorsSnapshot(): Array<[string, GitAuthor]> {
    return [...this.authors].map(([promptId, author]) => [promptId, { ...author }]);
  }

  /** Why the queue is holding its prompts, or undefined while prompts start as usual. */
  holdState(): QueueHold | undefined {
    const hold = this.hold;
    if (!hold) return undefined;
    return hold.reason === "rate-limited" ? { reason: hold.reason, ...(hold.until !== undefined ? { until: hold.until } : {}) } : { reason: hold.reason };
  }

  /** Stop starting prompts until the hold is released; see `QueueHold`. An exited agent outranks a usage limit. */
  pause(hold: QueueHold): void {
    const current = this.hold;
    if (current?.reason === "agent-exited") return;
    const until = hold.reason === "rate-limited" ? hold.until : undefined;
    if (current && current.reason === hold.reason && current.until === until) return;
    if (current?.timer) clearTimeout(current.timer);
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A limit that resets later lifts then. One with no reset time, or one already past (a clock that disagrees),
    // is tried again after limitRetryMs; the agent holds the queue again if the limit is still there.
    const resets = until !== undefined && until > Date.now();
    const retryMs = this.limitRetryMs;
    if (hold.reason === "rate-limited") {
      timer = setTimeout(() => {
        if (this.hold?.timer !== timer) return;
        if (resets && Date.now() < (until as number)) { this.hold = undefined; this.pause({ reason: "rate-limited", until }); return; }
        if (!resets) this.limitRetryMs = Math.min(retryMs * 2, maxLimitRetryMs);
        this.release(resets ? "The usage limit has reset, so the queue is running again." : "Trying the queue again in case the usage limit has lifted.");
      }, Math.min(resets ? (until as number) - Date.now() : retryMs, maxTimerMs));
      timer.unref?.();
    }
    this.hold = { ...hold, ...(timer ? { timer } : {}) };
    const waiting = this.prompts.length === 0 ? "New prompts wait in the queue" : `${this.prompts.length === 1 ? "The queued prompt waits" : `The ${this.prompts.length} queued prompts wait`}`;
    const text = hold.reason === "agent-exited"
      ? `The agent stopped. ${waiting}; nothing more runs until the host restarts the room (reload the VS Code window, or stop the host and run multicode host --resume).`
      : `The host's usage limit was reached, so the queue is paused. ${waiting}. ${resets ? `The queue starts again ${resetPhrase((until as number) - Date.now())}` : `MultiCode tries the queue again ${resetPhrase(retryMs)} in case the limit has lifted`}, or sooner if the host resumes it.`;
    this.options.notice("queue-paused", text, "warning");
  }

  /** Lift the hold, saying why, and let the next prompt start. Nothing happens when the queue isn't held. */
  release(text: string): void {
    if (!this.hold) return;
    if (this.hold.timer) clearTimeout(this.hold.timer);
    this.hold = undefined;
    this.options.notice("queue-resumed", text, "muted");
    this.options.released();
  }

  /** A turn the usage limit didn't stop: the next limit with no reset time starts from the first wait again. */
  turnCompleted(): void {
    if (!this.hold) this.limitRetryMs = firstLimitRetryMs;
  }

  private bytes(): number {
    return this.prompts.reduce((sum, prompt) => sum + queuedBytes(prompt), 0);
  }
}
