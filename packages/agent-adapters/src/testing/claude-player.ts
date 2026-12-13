import type { CanUseTool, HookEvent, HookInput, ModelInfo, Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeQuery, ClaudeQueryFactory } from "../claude.js";
import { FixtureStream } from "./fake-claude.js";
import {
  assertPlayed,
  brief,
  type ClaudeCallMethod,
  type ClaudeEntry,
  type ClaudeTimeline,
  describeEntry,
  expandPlaceholders,
  nextTurn,
  orderedClaudeCalls,
  placeholderValues,
  PlayerFailure,
  type PlayerOptions,
  type ReplayPlayer,
  sameJson,
  timelineMismatch,
  unorderedClaudeCalls,
} from "./timeline.js";

export interface ClaudePlayer extends ReplayPlayer {
  /** Give this to the adapter as queryFactory; playback starts when it is called. */
  readonly queryFactory: ClaudeQueryFactory;
  /** The SDK options of the adapter's query. */
  options(): Options;
}

type OrderedMethod = typeof orderedClaudeCalls[number];

/** Something the adapter did that the timeline must have recorded in order. */
type AdapterAction =
  | { kind: "prompt"; message: SDKUserMessage }
  | { kind: "call"; method: OrderedMethod; args: unknown[]; resolve: (value: unknown) => void; reject: (error: Error) => void };

type Outcome = { value: unknown } | { error: Error };

function settle(promise: Promise<unknown>): Promise<Outcome> {
  return promise.then((value) => ({ value }), (error: unknown) => ({ error: error instanceof Error ? error : new Error(String(error)) }));
}

function describeAction(action: AdapterAction): string {
  if (action.kind === "prompt") return `prompt ${brief(JSON.stringify(action.message.message.content), 120)}`;
  return `${action.method}(${action.args.length ? brief(action.args, 80) : ""})`;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** What a hook decided, without its wording: the part a replay must reproduce. */
function hookDecision(output: unknown): unknown {
  if (Array.isArray(output)) return output.map(hookDecision);
  const value = object(output) ?? {};
  return { continue: value.continue, decision: value.decision, permissionDecision: object(value.hookSpecificOutput)?.permissionDecision };
}

function matcherApplies(matcher: string | undefined, target: string | undefined): boolean {
  if (!matcher || matcher === "*") return true;
  try { return new RegExp(`^(?:${matcher})$`).test(target ?? ""); }
  catch { return matcher === target; }
}

/**
 * Plays a recorded Claude SDK session to the adapter as its ClaudeQuery.
 *
 * - 'frame' entries are yielded in order, each on its own setImmediate turn; 'end' ends the stream.
 * - 'prompt' waits for the adapter's next user message, which must have the recorded content and origin.
 * - Ordered 'call' entries (interrupt, setModel, applyFlagSettings, setPermissionMode, close) wait for
 *   that invocation, with the recorded args when recorded; the call then returns the recorded result.
 *   supportedModels, getContextUsage and initializationResult are answered whenever they come, from the next recorded result
 *   for the method; with none left they reject, as an older Claude Code that does not answer them.
 * - 'permission' calls the adapter's canUseTool with a fresh AbortController and the expanded input,
 *   without waiting; 'permission.result' waits for it and checks `behavior` (and `interrupt` when
 *   recorded). 'hook' and 'hook.result' do the same for the adapter's hooks, checking the decision.
 *   'abort' aborts that controller.
 *
 * close() always ends the stream at once, as the SDK's does; after the timeline it needs no entry.
 * The first mismatch stops playback and is reported by failure(), whenFailed() and assertConsumed().
 */
export function playClaude(timeline: ClaudeTimeline, options: PlayerOptions): ClaudePlayer {
  const values = placeholderValues(options);
  const entries: ClaudeEntry[] = timeline.entries.map((entry) => expandPlaceholders(entry, values));
  const failure = new PlayerFailure();
  const frames = new FixtureStream<SDKMessage>();
  const actions: AdapterAction[] = [];
  const actionWaiters: Array<(action: AdapterAction) => void> = [];
  const outcomes = new Map<string, Promise<Outcome>>();
  const controllers = new Map<string, AbortController>();
  const unordered = new Map<ClaudeCallMethod, number[]>();
  const unusedUnordered = new Set<number>();
  let sdkOptions: Options | undefined;
  let streamEnded = false;
  let timelineDone = false;
  let cursor = 0;

  entries.forEach((entry, index) => {
    if (entry.k !== "call" || !(unorderedClaudeCalls as readonly string[]).includes(entry.method)) return;
    const queue = unordered.get(entry.method) ?? [];
    queue.push(index);
    unordered.set(entry.method, queue);
    unusedUnordered.add(index);
  });

  const mismatch = (sent: string, expected: string): void => { failure.fail(timelineMismatch(entries, cursor, sent, expected)); };

  const act = (action: AdapterAction): void => {
    const waiter = actionWaiters.shift();
    if (waiter) waiter(action);
    else actions.push(action);
  };
  const nextAction = (): Promise<AdapterAction> => {
    const action = actions.shift();
    return action ? Promise.resolve(action) : new Promise((resolve) => actionWaiters.push(resolve));
  };

  const orderedCall = (method: OrderedMethod, args: unknown[]): Promise<unknown> => new Promise((resolve, reject) => {
    if (method === "close" && timelineDone) { resolve(undefined); return; }
    act({ kind: "call", method, args, resolve, reject });
  });

  const unorderedCall = async (method: ClaudeCallMethod): Promise<unknown> => {
    const index = unordered.get(method)?.shift();
    const entry = index === undefined ? undefined : entries[index];
    await nextTurn();
    if (index === undefined || entry?.k !== "call") throw new Error(`${method} was not recorded`);
    unusedUnordered.delete(index);
    if (entry.error !== undefined) throw new Error(entry.error);
    return entry.result;
  };

  const query: ClaudeQuery = {
    [Symbol.asyncIterator]: () => frames[Symbol.asyncIterator](),
    supportedModels: async () => await unorderedCall("supportedModels") as ModelInfo[],
    getContextUsage: async () => await unorderedCall("getContextUsage") as Awaited<ReturnType<NonNullable<ClaudeQuery["getContextUsage"]>>>,
    // Fixtures recorded before the adapter asked have none: that reads as an older Claude Code, so skill shell stays off.
    initializationResult: async () => await unorderedCall("initializationResult") as Awaited<ReturnType<NonNullable<ClaudeQuery["initializationResult"]>>>,
    setModel: async (model) => { await orderedCall("setModel", [model]); },
    applyFlagSettings: (settings) => orderedCall("applyFlagSettings", [settings]),
    // The recorded answer names the mode Claude Code reported in effect (none from older SDKs).
    setPermissionMode: async (mode) => await orderedCall("setPermissionMode", [mode]) as Awaited<ReturnType<ClaudeQuery["setPermissionMode"]>>,
    interrupt: () => orderedCall("interrupt", []),
    close: () => {
      streamEnded = true;
      frames.close();
      // close() is synchronous in the SDK; its order is still checked.
      void orderedCall("close", []).catch(() => undefined);
    },
  };

  const playEntry = async (entry: ClaudeEntry): Promise<boolean> => {
    switch (entry.k) {
      case "frame": {
        await nextTurn();
        if (streamEnded) { mismatch("close()", describeEntry(entry)); return false; }
        frames.push(entry.frame as SDKMessage);
        return true;
      }
      case "end": {
        await nextTurn();
        if (streamEnded) return true;
        streamEnded = true;
        if (entry.error !== undefined) frames.fail(new Error(entry.error));
        else frames.close();
        return true;
      }
      case "prompt": {
        const action = await nextAction();
        if (action.kind !== "prompt") { mismatch(describeAction(action), describeEntry(entry)); return false; }
        const recorded = object(entry.message) ?? {};
        const sameContent = sameJson(action.message.message.content, object(recorded.message)?.content);
        if (!sameContent || !sameJson(action.message.origin, recorded.origin)) {
          mismatch(`${describeAction(action)} with origin ${brief(action.message.origin)}`, `${describeEntry(entry)} with origin ${brief(recorded.origin)}`);
          return false;
        }
        return true;
      }
      case "call": {
        if ((unorderedClaudeCalls as readonly string[]).includes(entry.method)) return true;
        const action = await nextAction();
        if (action.kind !== "call" || action.method !== entry.method || (entry.args !== undefined && !sameJson(action.args, entry.args))) {
          mismatch(describeAction(action), describeEntry(entry));
          return false;
        }
        if (entry.error !== undefined) action.reject(new Error(entry.error));
        else action.resolve(entry.result);
        return true;
      }
      case "permission": {
        const canUseTool: CanUseTool | undefined = sdkOptions?.canUseTool;
        if (!canUseTool) { mismatch("no canUseTool to the SDK", describeEntry(entry)); return false; }
        await nextTurn();
        const controller = new AbortController();
        controllers.set(entry.id, controller);
        const permissionOptions = { toolUseID: entry.id, requestId: entry.id, ...entry.options, signal: controller.signal } as Parameters<CanUseTool>[2];
        outcomes.set(entry.id, settle(canUseTool(entry.toolName, entry.input, permissionOptions)));
        return true;
      }
      case "hook": {
        const eventName = String(entry.input.hook_event_name) as HookEvent;
        // Matchers test the tool name for tool hooks, and the trigger or source for the others (PreCompact, SessionStart).
        const target = [entry.input.tool_name, entry.input.trigger, entry.input.source].find((value): value is string => typeof value === "string");
        const toolUseId = typeof entry.input.tool_use_id === "string" ? entry.input.tool_use_id : undefined;
        const callbacks = (sdkOptions?.hooks?.[eventName] ?? []).filter((matcher) => matcherApplies(matcher.matcher, target)).flatMap((matcher) => matcher.hooks);
        await nextTurn();
        const controller = new AbortController();
        controllers.set(entry.id, controller);
        outcomes.set(entry.id, settle((async () => {
          const outputs: unknown[] = [];
          for (const callback of callbacks) outputs.push(await callback(entry.input as HookInput, toolUseId, { signal: controller.signal }));
          return outputs.length === 1 ? outputs[0] : outputs;
        })()));
        return true;
      }
      case "permission.result":
      case "hook.result": {
        const pending = outcomes.get(entry.id);
        if (!pending) { mismatch("nothing", `${describeEntry(entry)}, but no ${entry.k === "hook.result" ? "hook" : "permission"} ${entry.id} was played before it`); return false; }
        const outcome = await pending;
        if ("error" in outcome) { mismatch(`an error (${outcome.error.message})`, describeEntry(entry)); return false; }
        if (entry.k === "hook.result") {
          if (!sameJson(hookDecision(outcome.value), hookDecision(entry.result))) { mismatch(`hook output ${brief(outcome.value)}`, describeEntry(entry)); return false; }
          return true;
        }
        const live = object(outcome.value);
        const recorded = entry.result;
        const sameBehavior = live?.behavior === recorded?.behavior;
        const sameInterrupt = !recorded || !("interrupt" in recorded) || live?.interrupt === recorded.interrupt;
        if (!sameBehavior || !sameInterrupt) {
          mismatch(`permission ${entry.id} answered ${brief({ behavior: live?.behavior, interrupt: live?.interrupt })}`, describeEntry(entry));
          return false;
        }
        return true;
      }
      case "abort": {
        const controller = controllers.get(entry.id);
        if (!controller) { mismatch("nothing", `${describeEntry(entry)}, but no permission or hook ${entry.id} was played before it`); return false; }
        await nextTurn();
        controller.abort();
        return true;
      }
    }
  };

  const play = async (): Promise<void> => {
    for (; cursor < entries.length; cursor += 1) {
      if (failure.current()) return;
      const entry = entries[cursor];
      if (!entry || !await playEntry(entry)) return;
    }
    timelineDone = true;
    // Everything after the timeline is unexpected, except closing the query.
    while (true) {
      const action = await Promise.race([nextAction(), failure.when().then(() => undefined)]);
      if (!action) return;
      if (action.kind === "call" && action.method === "close") { action.resolve(undefined); continue; }
      mismatch(describeAction(action), "the end of the timeline");
      return;
    }
  };

  const queryFactory: ClaudeQueryFactory = (params) => {
    if (sdkOptions) {
      failure.fail(new Error("Timeline mismatch: the adapter started a second query; a timeline records one"));
      return query;
    }
    sdkOptions = params.options;
    void (async () => {
      for await (const message of params.prompt) act({ kind: "prompt", message });
    })().catch((error: unknown) => { failure.fail(new Error(`The adapter's prompt stream failed: ${error instanceof Error ? error.message : String(error)}`)); });
    void play().catch((error: unknown) => { failure.fail(error instanceof Error ? error : new Error(String(error))); });
    return query;
  };

  return {
    queryFactory,
    options: () => {
      if (!sdkOptions) throw new Error("The adapter has not started a query");
      return sdkOptions;
    },
    entryCount: entries.length,
    cursor: () => cursor,
    failure: () => failure.current(),
    whenFailed: () => failure.when(),
    assertConsumed: () => {
      if (!sdkOptions && !failure.current()) throw new Error("Timeline not consumed: the adapter never started a query");
      assertPlayed(entries, cursor, failure.current(), [...unusedUnordered].sort((left, right) => left - right));
    },
    stderrTexts: () => [],
  };
}
