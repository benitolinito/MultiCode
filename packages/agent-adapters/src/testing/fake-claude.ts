import type { ModelInfo, Options, PermissionMode, SDKControlSetPermissionModeResponse, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeQuery, ClaudeQueryFactory } from "../claude.js";
import { agentVersionContracts } from "../versions.js";

/** An async stream the test feeds by hand. */
export class FixtureStream<T> implements AsyncIterable<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;
  private failure: Error | undefined;

  push(value: T): void { const waiter = this.waiters.shift(); if (waiter) waiter({ value, done: false }); else this.values.push(value); }
  close(): void { this.closed = true; for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true }); }
  /** Ends the stream with an error, as the SDK does when Claude Code exits abnormally. */
  fail(error: Error): void {
    this.failure = error;
    this.closed = true;
    // Waiting readers learn of it on their next call.
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: async () => {
        if (this.values.length) return { value: this.values.shift() as T, done: false };
        if (this.failure) throw this.failure;
        if (this.closed) return { value: undefined, done: true };
        return new Promise<IteratorResult<T>>((resolve) => this.waiters.push(resolve)).then((result) => {
          if (result.done && this.failure) throw this.failure;
          return result;
        });
      },
    };
  }
}

/** A scripted SDK query: the test pushes SDK frames and inspects the control calls the adapter made. */
export class FakeQuery implements ClaudeQuery {
  private readonly frames = new FixtureStream<SDKMessage>();
  models: ModelInfo[] = [{ value: "claude-test", displayName: "Claude Test", description: "Fixture", supportsEffort: true, supportedEffortLevels: ["low", "high"], supportsAdaptiveThinking: false, supportsFastMode: false }];
  readonly modelChanges: Array<string | undefined> = [];
  readonly flagChanges: unknown[] = [];
  readonly permissionModes: PermissionMode[] = [];
  /** Claude Code's answer to a mode change; by default it names the mode asked for, as `claude -p` does. */
  answerPermissionMode: (mode: PermissionMode) => Promise<SDKControlSetPermissionModeResponse | undefined> = async (mode) => ({ mode });
  interrupts = 0;
  closed = false;
  getContextUsage?: NonNullable<ClaudeQuery["getContextUsage"]>;
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: NonNullable<ClaudeQuery["usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET"]>;

  supportedModels: () => Promise<ModelInfo[]> = async () => this.models;
  /** The permission mode the adapter passed when it started this query (fakeQueryFactory sets it). */
  startedIn: string | undefined;
  /**
   * Claude Code's initialize answer. By default a version that runs MultiCode's skill-shell hook, which registered
   * it, started in the mode the adapter passed; set it to undefined for an SDK or Claude Code that does not report one.
   */
  initializationResult?: NonNullable<ClaudeQuery["initializationResult"]> = async () => ({
    claude_code_version: agentVersionContracts.claude.builtAgainst, hooks_applied: true,
    ...(this.startedIn === undefined ? {} : { current_permission_mode: this.startedIn }),
  });
  async setModel(model?: string): Promise<void> { this.modelChanges.push(model); }
  async applyFlagSettings(settings: unknown): Promise<void> { this.flagChanges.push(settings); }
  async setPermissionMode(mode: PermissionMode): Promise<SDKControlSetPermissionModeResponse | undefined> {
    this.permissionModes.push(mode);
    return await this.answerPermissionMode(mode);
  }
  async interrupt(): Promise<void> { this.interrupts += 1; }
  readonly stoppedTasks: string[] = [];
  async stopTask(taskId: string): Promise<void> { this.stoppedTasks.push(taskId); }
  close(): void { this.closed = true; this.frames.close(); }

  /**
   * Sends an SDK frame. Tests write frames loosely, as Claude Code does on
   * the wire, so this is the one place that treats them as SDKMessage.
   */
  push(frame: unknown): void { this.frames.push(frame as SDKMessage); }
  /** Claude Code exits on its own. */
  end(): void { this.frames.close(); }
  /** Claude Code exits with an error, which the SDK throws from the stream. */
  fail(error: Error): void { this.frames.fail(error); }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> { return this.frames[Symbol.asyncIterator](); }
}

/** A query factory that records what the adapter passed to the SDK. */
export function fakeQueryFactory(query = new FakeQuery()): {
  query: FakeQuery;
  factory: ClaudeQueryFactory;
  /** The SDK options of the latest start. */
  options(): Options;
  /** The adapter's input stream: the user messages it sends Claude. */
  prompts(): AsyncIterator<SDKUserMessage>;
} {
  let options: Options | undefined;
  let prompts: AsyncIterator<SDKUserMessage> | undefined;
  return {
    query,
    factory: (params) => { options = params.options; query.startedIn = params.options.permissionMode; prompts = params.prompt[Symbol.asyncIterator](); return query; },
    options: () => {
      if (!options) throw new Error("The adapter has not started a query");
      return options;
    },
    prompts: () => {
      if (!prompts) throw new Error("The adapter has not started a query");
      return prompts;
    },
  };
}
