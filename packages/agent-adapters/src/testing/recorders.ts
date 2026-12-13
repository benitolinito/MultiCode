import type { Readable } from "node:stream";
import { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import type { CanUseTool, HookCallback, HookCallbackMatcher, HookEvent, Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeQuery, ClaudeQueryFactory } from "../claude.js";
import type { CodexProcess, CodexSpawn, JsonRpcMessage } from "../codex.js";
import { type ClaudeCallMethod, type ClaudeEntry, type CodexEntry, unorderedClaudeCalls } from "./timeline.js";

/**
 * Recorder tees: they sit between an adapter and its real agent and write
 * what passes into timeline entries, in the order the replay players expect.
 * Codex is captured at the JSON-RPC stdio boundary, Claude at the SDK
 * boundary. The tees change nothing that passes through them.
 *
 * A sink keeps the entries it is given by reference: an ordered 'call' entry
 * is pushed when the adapter makes the call (that is its place in the order)
 * and gets its result or error when the call settles. Serialize a recording
 * only once the session has ended.
 */
export type EntrySink<E> = (entry: E) => void;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Calls `onLine` for each complete line written to it. */
function lineSplitter(onLine: (line: string) => void): { push(chunk: Buffer | string): void } {
  let buffered = "";
  return {
    push(chunk) {
      buffered += chunk.toString();
      let newline = buffered.indexOf("\n");
      while (newline >= 0) {
        const line = buffered.slice(0, newline).replace(/\r$/, "");
        buffered = buffered.slice(newline + 1);
        if (line.trim()) onLine(line);
        newline = buffered.indexOf("\n");
      }
    },
  };
}

/** JSON-RPC lines become entries; anything else on stdout is noise the timeline cannot hold, and is skipped. */
function jsonLines(kind: "in" | "out", sink: EntrySink<CodexEntry>) {
  return lineSplitter((line) => {
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { return; }
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) sink({ k: kind, msg: parsed as JsonRpcMessage });
  });
}

const ended = (stream: Readable): Promise<void> => finished(stream).catch(() => undefined);

/**
 * A CodexSpawn that records one Codex process: stdout lines as 'out', the
 * adapter's stdin lines as 'in', stderr chunks as 'stderr', then 'exit' once
 * stdout and stderr have drained. An exit after the adapter's kill() is
 * recorded with that signal (whatever exit code Codex chose on SIGTERM), so
 * replay waits for the kill.
 */
export function teeCodexSpawn(real: CodexSpawn, sink: EntrySink<CodexEntry>): CodexSpawn {
  let spawned = false;
  return (command, args, options) => {
    if (spawned) throw new Error("teeCodexSpawn records one Codex process, and the adapter spawned a second");
    spawned = true;
    const child = real(command, args, options);
    let killedWith: NodeJS.Signals | undefined;
    // Registered before the adapter's own listeners, so each line is recorded before the adapter acts on it.
    const out = jsonLines("out", sink);
    child.stdout.on("data", (chunk: Buffer | string) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer | string) => sink({ k: "stderr", text: chunk.toString() }));
    child.onExit((code, signal) => {
      const killed = killedWith;
      void Promise.all([ended(child.stdout), ended(child.stderr)]).then(() => {
        sink(killed ? { k: "exit", code: null, signal: killed } : { k: "exit", code, signal });
      });
    });
    const input = jsonLines("in", sink);
    const stdin = new Writable({
      write(chunk: Buffer | string, _encoding, callback) {
        input.push(chunk);
        child.stdin.write(chunk, (error) => callback(error ?? undefined));
      },
      final(callback) { child.stdin.end(() => callback()); },
    });
    child.stdin.on("error", (error) => stdin.destroy(error));
    const process: CodexProcess = {
      stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      kill: (signal = "SIGTERM") => {
        killedWith ??= signal;
        child.kill(signal);
      },
      onExit: (listener) => { child.onExit(listener); },
      onError: (listener) => { child.onError(listener); },
    };
    return process;
  };
}

/** Records `abort` for `id` if `signal` aborts before `untilSettled` does. */
function recordAbort(signal: AbortSignal, id: string, sink: EntrySink<ClaudeEntry>, untilSettled: Promise<unknown>): void {
  const onAbort = () => sink({ k: "abort", id });
  signal.addEventListener("abort", onAbort, { once: true });
  void untilSettled.finally(() => signal.removeEventListener("abort", onAbort)).catch(() => undefined);
}

/**
 * A ClaudeQueryFactory that records one SDK session: the frames the query
 * yields and how its stream ends, the user messages the adapter sends
 * (without uuid and session_id), canUseTool and hook calls with their
 * results and aborts, and the adapter's control calls. Frames after close()
 * are dropped: the adapter has stopped listening, and the player ends the
 * stream there too.
 */
export function teeClaudeQueryFactory(real: ClaudeQueryFactory, sink: EntrySink<ClaudeEntry>): ClaudeQueryFactory {
  return (params) => {
    let closed = false;
    let hookCount = 0;
    let permissionCount = 0;
    const options = params.options;

    const canUseTool = options.canUseTool;
    const teedCanUseTool: CanUseTool | undefined = canUseTool && (async (toolName, input, permissionOptions) => {
      const { signal, ...rest } = permissionOptions;
      permissionCount += 1;
      const id = permissionOptions.requestId || permissionOptions.toolUseID || `permission-${permissionCount}`;
      sink({ k: "permission", id, toolName, input, options: rest });
      const pending = canUseTool(toolName, input, permissionOptions);
      recordAbort(signal, id, sink, pending);
      const result = await pending;
      sink({ k: "permission.result", id, result: { ...result } });
      return result;
    });

    const teeHook = (callback: HookCallback): HookCallback => async (input, toolUseId, hookOptions) => {
      hookCount += 1;
      const id = `hook-${hookCount}`;
      sink({ k: "hook", id, input: { ...input } });
      const pending = callback(input, toolUseId, hookOptions);
      recordAbort(hookOptions.signal, id, sink, pending);
      const output = await pending;
      sink({ k: "hook.result", id, result: output });
      return output;
    };
    const hooks = options.hooks && Object.fromEntries(Object.entries(options.hooks).map(([event, matchers]: [string, HookCallbackMatcher[]]) => [
      event,
      matchers.map((matcher) => ({ ...matcher, hooks: matcher.hooks.map(teeHook) })),
    ])) as Partial<Record<HookEvent, HookCallbackMatcher[]>>;

    const prompt = (async function* (): AsyncGenerator<SDKUserMessage> {
      for await (const user of params.prompt) {
        const recorded: Record<string, unknown> = { ...user };
        delete recorded.uuid;
        delete recorded.session_id;
        sink({ k: "prompt", message: recorded });
        yield user;
      }
    })();

    const teedOptions: Options = { ...options, ...(teedCanUseTool ? { canUseTool: teedCanUseTool } : {}), ...(hooks ? { hooks } : {}) };
    const query = real({ prompt, options: teedOptions });

    // An ordered call is recorded when it is made, which is its place in the order; an unordered one
    // (supportedModels, getContextUsage, initializationResult) only once it settles, since replay answers it whenever it comes.
    const call = async <T>(method: ClaudeCallMethod, args: unknown[] | undefined, run: () => Promise<T>): Promise<T> => {
      const entry: Extract<ClaudeEntry, { k: "call" }> = { k: "call", method, ...(args ? { args } : {}) };
      const ordered = !(unorderedClaudeCalls as readonly string[]).includes(method);
      if (ordered) sink(entry);
      try {
        const result = await run();
        if (result !== undefined) entry.result = result;
        return result;
      } catch (error) {
        entry.error = message(error);
        throw error;
      } finally {
        if (!ordered) sink(entry);
      }
    };

    const frames = (): AsyncIterator<SDKMessage> => {
      const iterator = query[Symbol.asyncIterator]();
      let done = false;
      const finish = (error?: string) => {
        if (done || closed) return;
        done = true;
        sink(error === undefined ? { k: "end" } : { k: "end", error });
      };
      return {
        next: async () => {
          try {
            const next = await iterator.next();
            if (next.done) finish();
            else if (!closed && !done) sink({ k: "frame", frame: next.value });
            return next;
          } catch (error) {
            finish(message(error));
            throw error;
          }
        },
        return: async (value?: unknown) => {
          finish();
          return iterator.return ? await iterator.return(value) : { done: true, value: undefined };
        },
      };
    };

    const getContextUsage = query.getContextUsage?.bind(query);
    const initializationResult = query.initializationResult?.bind(query);
    // Only what the adapter reads: the whole answer names the account, its models and its commands.
    const initialization = initializationResult && (async () => {
      const { claude_code_version, hooks_applied } = await initializationResult();
      return { ...(claude_code_version !== undefined ? { claude_code_version } : {}), ...(hooks_applied !== undefined ? { hooks_applied } : {}) };
    });
    const teed: ClaudeQuery = {
      [Symbol.asyncIterator]: frames,
      supportedModels: () => call("supportedModels", undefined, () => query.supportedModels()),
      setModel: (model) => call("setModel", [model], () => query.setModel(model)),
      applyFlagSettings: (settings) => call("applyFlagSettings", [settings], () => query.applyFlagSettings(settings)),
      setPermissionMode: (mode) => call("setPermissionMode", [mode], () => query.setPermissionMode(mode)),
      interrupt: () => call("interrupt", undefined, () => query.interrupt()),
      close: () => {
        sink({ k: "call", method: "close" });
        closed = true;
        query.close();
      },
      ...(getContextUsage ? { getContextUsage: () => call("getContextUsage", undefined, getContextUsage) } : {}),
      ...(initialization ? { initializationResult: () => call("initializationResult", undefined, initialization) } : {}),
    };
    return teed;
  };
}
