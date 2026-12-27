/**
 * What a room still holds for its connections that are no longer open.
 *
 * The Workers runtime cannot drop a connection outright. A close waits behind whatever is already queued, and the
 * runtime keeps that backlog for as long as the TCP connection lasts, even after the other end has answered the close
 * (or sent its own) without reading anything: the socket then leaves getWebSockets(), but its queue stays. Without
 * this a reader could join, stall, be closed or close itself, and join again, leaving another backlog each time.
 *
 * So each closed connection's backlog, as it was when the connection closed, is charged here until all of it has been
 * delivered, its connection has dropped, or `holdMs` has passed. A backlog that only shrinks is still charged in full:
 * what left the runtime's queue may just be waiting in the kernel's buffers for a reader that still reads nothing. The runtime only says a connection dropped while it is still open or closing; one that answered
 * its close and dropped later stops being charged at the time limit.
 *
 * The charge is saved, because hibernation forgets the sockets' objects but not their queues. It is saved per
 * minute of expiry, so it stays small however many connections close. Only the bytes are saved, so a charge held when
 * the room hibernates can no longer be matched to its socket: it lasts until `holdMs` even if its backlog is delivered.
 * Only plain data is used here, so it can be tested without the runtime.
 */

/** The part of a socket this needs: what is still queued for it, which reaches 0 once all of it is delivered. */
export interface Backlogged {
  readonly bufferedAmount: number;
}

/**
 * Bytes still charged, by when they stop counting (rounded up to the minute) and the network they were for (absent for a
 * host's, and in state saved before it was kept). `host` is the latest host connection's
 * backlog, kept apart so a host's resume does not count its own previous connection; an older host connection's
 * backlog counts like any other.
 */
export interface HeldState {
  slots: Array<[until: number, bytes: number, network?: string]>;
  host?: [until: number, bytes: number];
}

export interface HeldOptions {
  /** How long a closed connection's backlog counts at most. */
  holdMs: number;
  /** The bytes that make one place: the relay's per-connection bound. One connection counts for at most this much. */
  placeBytes: number;
  /** The most places one network's backlogs count for together, so that they can't take the whole room. */
  networkPlaces: number;
  now?: () => number;
}

interface Charge {
  until: number;
  bytes: number;
  network?: string;
  /** Whether the bytes are in `HeldState.host` rather than a slot. */
  host: boolean;
}

const minuteMs = 60_000;

export class HeldBacklogs<Socket extends Backlogged> {
  /** Charges whose socket object is still at hand, so they can be freed once their backlog is delivered. */
  private readonly charges = new Map<Socket, Charge>();
  private readonly now: () => number;

  constructor(private readonly state: HeldState, private readonly save: (state: HeldState) => void, private readonly options: HeldOptions) {
    this.now = options.now ?? Date.now;
  }

  /**
   * A connection that is no longer open: charge what is still queued for it. `role` is undefined for a socket that
   * is not a host or participant any more; it is only read again if it was already charged. `network`: a participant's.
   */
  closed(socket: Socket, role: "host" | "participant" | undefined, network?: string): void {
    if (this.charges.has(socket)) {
      if (this.refresh()) this.persist();
      return;
    }
    if (!role) return;
    const bytes = Math.min(socket.bufferedAmount, this.options.placeBytes);
    if (!(bytes > 0)) return;
    const until = Math.ceil((this.now() + this.options.holdMs) / minuteMs) * minuteMs;
    if (role === "host") {
      if (this.state.host) {
        this.addToSlot(...this.state.host);
        for (const charge of this.charges.values()) charge.host = false;
      }
      this.state.host = [until, bytes];
    } else this.addToSlot(until, bytes, network);
    this.charges.set(socket, { until, bytes, host: role === "host", ...(role !== "host" && network !== undefined ? { network } : {}) });
    this.persist();
  }

  /** The connection dropped, and what was queued for it went with it. */
  dropped(socket: Socket): void {
    const charge = this.charges.get(socket);
    if (!charge) return;
    this.charges.delete(socket);
    this.release(charge, charge.bytes);
    this.persist();
  }

  /**
   * How many places the held backlogs take: their bytes in whole `placeBytes`, each network's up to `networkPlaces`.
   * `exceptHost` leaves out the latest host connection's, for a resume by that host. `network` counts only that
   * network's participants, and all of theirs.
   */
  places(options: { exceptHost?: boolean; network?: string } = {}): number {
    let changed = this.refresh();
    const now = this.now();
    const slots = this.state.slots.filter(([until, bytes]) => until > now && bytes > 0);
    if (slots.length !== this.state.slots.length) { this.state.slots = slots; changed = true; }
    if (this.state.host && (this.state.host[0] <= now || this.state.host[1] <= 0)) { delete this.state.host; changed = true; }
    if (changed) this.persist();
    const { placeBytes, networkPlaces } = this.options;
    // `undefined` holds what is no known network's: earlier hosts', and what was saved without one.
    const networks = new Map<string | undefined, number>();
    for (const [, bytes, network] of slots) networks.set(network, (networks.get(network) ?? 0) + bytes);
    if (options.network !== undefined) return Math.floor((networks.get(options.network) ?? 0) / placeBytes);
    let total = !options.exceptHost && this.state.host ? this.state.host[1] : 0;
    for (const [network, bytes] of networks) total += network === undefined ? bytes : Math.min(bytes, networkPlaces * placeBytes);
    return Math.floor(total / placeBytes);
  }

  /** Free the charges of sockets at hand whose backlog has all been delivered. Returns whether anything changed. */
  private refresh(): boolean {
    let changed = false;
    const now = this.now();
    for (const [socket, charge] of this.charges) {
      if (socket.bufferedAmount <= 0) {
        this.release(charge, charge.bytes);
        changed = true;
        this.charges.delete(socket);
      } else if (charge.until <= now) this.charges.delete(socket);
    }
    return changed;
  }

  private addToSlot(until: number, bytes: number, network?: string): void {
    const slot = this.state.slots.find(([slotUntil, , slotNetwork]) => slotUntil === until && slotNetwork === network);
    if (slot) slot[1] += bytes;
    else this.state.slots.push(network === undefined ? [until, bytes] : [until, bytes, network]);
  }

  private release(charge: Charge, bytes: number): void {
    const target = charge.host && this.state.host?.[0] === charge.until ? this.state.host : this.state.slots.find(([until, , network]) => until === charge.until && network === charge.network);
    if (target) target[1] = Math.max(0, target[1] - bytes);
  }

  private persist(): void {
    this.save({ slots: this.state.slots.map((slot) => [...slot]), ...(this.state.host ? { host: [...this.state.host] } : {}) });
  }
}
