import type { RoomServerMessage } from "@multicode/protocol";
import type { RoomStateStore, SavedRoom } from "./room-state.js";

/**
 * Broadcasts a restart must not miss: something a person decided, or a turn boundary. A host doesn't always get to save
 * as it stops: a VS Code window that reloads on Windows ends it outright.
 */
const urgentMessages = new Set<RoomServerMessage["type"]>([
  "prompt.queued", "prompt.updated", "prompt.removed", "prompt.steered", "prompt.started",
  "agent.config", "room.usage", "participant.capabilities", "workspace.checkpoint.available",
]);
const urgentEvents = new Set(["turn.started", "turn.completed", "approval.requested", "input.requested", "agent.exited"]);
/** A change that came without a message is the host's decision about someone away, or about who may join. */
const urgent = (message?: RoomServerMessage) => message === undefined
  || urgentMessages.has(message.type) || (message.type === "agent.event" && urgentEvents.has(message.event.type));

/**
 * Keeps a hosted room's saved state current for a restart: 5 s after anything
 * changes, at once after a decision or turn boundary, and marked alive every
 * minute. Saves run one at a time, with at most one waiting for the running
 * one, and one that fails is reported without blocking the next. Saving on change starts at `enable()`; every save stops
 * at `close()`, which can make a last one.
 */
export class RoomSaver {
  private enabled = false;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The timer is for an urgent save, due as soon as what is running now is done. */
  private due = false;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private tail: Promise<void> = Promise.resolve();
  private last: SavedRoom | undefined;
  /** A save waits for the running one; it takes the room as it is when its turn comes. */
  private waiting = false;
  /** The room as it was at `close()`, for the save that is still to start. */
  private final: SavedRoom | undefined;

  constructor(private readonly store: Pick<RoomStateStore, "save" | "touch">, private readonly snapshot: () => SavedRoom, private readonly warn: (message: string) => void) {}

  /** Save on change from now on, and keep the last saved room marked alive. */
  enable(): void {
    if (this.enabled || this.closed) return;
    this.enabled = true;
    this.heartbeat = setInterval(() => { if (this.last) void this.store.touch(this.last.workspace, this.last.roomId).catch(() => undefined); }, 60_000);
    this.heartbeat.unref();
  }

  /** Something changed: save soon, or at once when `message` is one a restart must not miss. */
  saveSoon(message?: RoomServerMessage): void {
    if (!this.enabled || this.closed) return;
    const due = urgent(message);
    if (this.timer && (this.due || !due)) return;
    clearTimeout(this.timer);
    this.due = due;
    // Even an urgent one waits for the current task: a prompt is queued, started and announced in one go, which is one save.
    this.timer = setTimeout(() => { void this.saveNow(); }, due ? 0 : 5_000);
    this.timer.unref();
  }

  /** Save the room as it is now or later, after any save already running, unless closed. Never rejects. */
  saveNow(): Promise<void> {
    clearTimeout(this.timer); this.timer = undefined;
    if (this.closed || this.waiting) return this.tail;
    this.waiting = true;
    this.tail = this.tail.then(() => {
      this.waiting = false;
      this.last = this.final ?? this.snapshot();
      return this.store.save(this.last);
    }).catch((error: unknown) => this.warn(`Could not save the room for a restart: ${error instanceof Error ? error.message : String(error)}`));
    return this.tail;
  }

  /** Stop saving and the heartbeat, after one `last` save if asked; resolves once the saves already started have finished. */
  close(last = false): Promise<void> {
    if (last && !this.closed) void this.saveNow();
    if (this.waiting) this.final ??= this.snapshot();
    this.closed = true;
    clearTimeout(this.timer); this.timer = undefined;
    clearInterval(this.heartbeat);
    return this.tail;
  }
}
