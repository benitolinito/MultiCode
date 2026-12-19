/**
 * FIFO for an adapter's input or event stream. Closing drains buffered values first.
 * A value pushed after close throws `closedError` when one is given (an input
 * stream, where the caller must learn its write was lost), and is dropped
 * otherwise (an event stream: abort listeners and exit paths can fire after
 * the stream ended, and nothing may follow agent.exited).
 */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly values: IteratorResult<T>[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  constructor(private readonly closedError?: string) {}

  get isClosed(): boolean {
    return this.closed;
  }

  push(value: T): void {
    if (this.closed) {
      if (this.closedError !== undefined) throw new Error(this.closedError);
      return;
    }
    const result = { value, done: false } as const;
    const waiter = this.waiters.shift();
    if (waiter) waiter(result);
    else this.values.push(result);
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
