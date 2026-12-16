/** FIFO for an adapter's input or event stream. Closing drains buffered values first. */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly values: IteratorResult<T>[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  // Claude rejects late writes. Codex can still enqueue a final event after close.
  constructor(private readonly closedError?: string) {}

  get isClosed(): boolean {
    return this.closed;
  }

  push(value: T): void {
    if (this.closed && this.closedError !== undefined) throw new Error(this.closedError);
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
