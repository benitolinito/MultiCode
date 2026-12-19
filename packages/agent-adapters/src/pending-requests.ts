/**
 * An adapter's open approvals or questions, by request id, in the order they
 * were asked. Each leaves once, through `take`: an answer, a withdrawal or an
 * abort of its signal, whichever comes first, and its abort listener leaves
 * with it.
 */
export class PendingRequests<K, T> {
  private readonly entries = new Map<K, { value: T; cleanup?: () => void }>();

  /**
   * Adds the request under `id`. With `abort`, an abort of its signal takes
   * the request (when it is still open) and hands it to `onAbort`. A signal
   * that has already aborted never fires: callers check it first.
   */
  add(id: K, value: T, abort?: { signal: AbortSignal; onAbort: (value: T) => void }): void {
    if (!abort) { this.entries.set(id, { value }); return; }
    const { signal, onAbort } = abort;
    const aborted = () => { const taken = this.take(id); if (taken !== undefined) onAbort(taken); };
    signal.addEventListener("abort", aborted, { once: true });
    this.entries.set(id, { value, cleanup: () => signal.removeEventListener("abort", aborted) });
  }

  get(id: K): T | undefined {
    return this.entries.get(id)?.value;
  }

  has(id: K): boolean {
    return this.entries.has(id);
  }

  keys(): IterableIterator<K> {
    return this.entries.keys();
  }

  /** Removes the request and its abort listener; the request when it was still open, undefined otherwise. */
  take(id: K): T | undefined {
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    this.entries.delete(id);
    entry.cleanup?.();
    return entry.value;
  }

  /** Takes every request `match` accepts, oldest first, handing each to `withdrawn` (which settles it and tells the room). */
  withdraw(withdrawn: (id: K, value: T) => void, match: (id: K, value: T) => boolean = () => true): void {
    for (const [id, { value }] of this.entries) {
      if (!match(id, value) || this.take(id) === undefined) continue;
      withdrawn(id, value);
    }
  }

  /** Open requests, oldest first. Taking one while iterating is safe. */
  *[Symbol.iterator](): IterableIterator<[K, T]> {
    for (const [id, { value }] of this.entries) yield [id, value];
  }
}
