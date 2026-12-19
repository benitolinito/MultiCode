/** FIFO for an adapter's input or event stream. Closing drains buffered values first. */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly values: IteratorResult<T>[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  /**
   * With `closedError`, a write after close throws it: Claude's input stream,
   * where a late prompt must fail loudly. Without it, a late write is dropped:
   * the event streams, which a reader stops reading once they close.
   */
  constructor(private readonly closedError?: string) {}

  get isClosed(): boolean {
    return this.closed;
  }

  /** Enqueues `value`; false when the queue had closed and dropped it. */
  push(value: T): boolean {
    if (this.closed) {
      if (this.closedError !== undefined) throw new Error(this.closedError);
      return false;
    }
    const result = { value, done: false } as const;
    const waiter = this.waiters.shift();
    if (waiter) waiter(result);
    else this.values.push(result);
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: async () => {
        const result = this.values.shift();
        if (result) return result;
        if (this.closed) return { value: undefined, done: true };
        return new Promise<IteratorResult<T>>((resolve) => this.waiters.push(resolve));
      },
    };
  }
}
