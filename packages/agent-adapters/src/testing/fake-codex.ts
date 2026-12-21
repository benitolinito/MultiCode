import { PassThrough, Writable } from "node:stream";
import type { AgentStartOptions } from "@multicode/protocol";
import { CodexAppServerAdapter, type CodexAppServerAdapterOptions, type CodexProcess, type CodexSpawn, type JsonRpcMessage } from "../codex.js";

/**
 * A scripted Codex app-server for tests: everything the adapter writes is
 * parsed and kept, and the test plays Codex's side through send/stderr/exit.
 */
export interface ScriptedCodex {
  readonly spawn: CodexSpawn;
  /** Each spawn's command line, in order. */
  readonly spawned: Array<{ command: string; args: readonly string[]; cwd: string; env?: NodeJS.ProcessEnv }>;
  /** Signals passed to kill(), in order. */
  readonly killed: NodeJS.Signals[];
  /** Every message the adapter has written so far. */
  written(): JsonRpcMessage[];
  /** The next message the adapter writes that no earlier nextWrite() returned. */
  nextWrite(): Promise<JsonRpcMessage>;
  /** Sends a JSON-RPC message from Codex. */
  send(message: JsonRpcMessage): void;
  /** Writes one raw line to Codex's stdout, such as non-JSON noise. */
  sendLine(line: string): void;
  /** Writes text to Codex's stderr. */
  stderr(text: string): void;
  /** Codex exits; stdout and stderr close just after, as they can with a real process. */
  exit(code: number | null, signal?: NodeJS.Signals | null): void;
  /** Codex's stdin fails, as a write racing its exit does with EPIPE. */
  stdinError(error: Error): void;
  /** Lets the adapter read everything sent so far. */
  flush(): Promise<void>;
}

export function scriptedCodex(): ScriptedCodex {
  const all: JsonRpcMessage[] = [];
  const unread: JsonRpcMessage[] = [];
  const readers: Array<(message: JsonRpcMessage) => void> = [];
  const killed: NodeJS.Signals[] = [];
  const spawned: ScriptedCodex["spawned"] = [];
  const exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let buffered = "";
  let exited = false;

  const stdin = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      buffered += chunk.toString();
      let newline = buffered.indexOf("\n");
      while (newline >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (line.trim()) {
          const message = JSON.parse(line) as JsonRpcMessage;
          all.push(message);
          const reader = readers.shift();
          if (reader) reader(message);
          else unread.push(message);
        }
        newline = buffered.indexOf("\n");
      }
      callback();
    },
  });

  const exit = (code: number | null, signal: NodeJS.Signals | null = null) => {
    if (exited) return;
    exited = true;
    for (const listener of exitListeners) listener(code, signal);
    setImmediate(() => { stdout.end(); stderr.end(); });
  };

  const child: CodexProcess = {
    stdin,
    stdout,
    stderr,
    kill: (signal = "SIGTERM") => { killed.push(signal); setImmediate(() => exit(null, signal)); },
    onExit: (listener) => { exitListeners.push(listener); },
    onError: () => undefined,
  };

  return {
    spawn: (command, args, options) => {
      spawned.push({ command, args, cwd: options.cwd, ...(options.env ? { env: options.env } : {}) });
      return child;
    },
    spawned,
    killed,
    written: () => [...all],
    nextWrite: () => {
      const message = unread.shift();
      return message ? Promise.resolve(message) : new Promise((resolve) => readers.push(resolve));
    },
    send: (message) => { stdout.write(`${JSON.stringify(message)}\n`); },
    sendLine: (line) => { stdout.write(`${line}\n`); },
    stderr: (text) => { stderr.write(text); },
    exit,
    stdinError: (error) => { stdin.destroy(error); },
    flush: () => new Promise((resolve) => setTimeout(resolve, 5)),
  };
}

/** The model catalog startScripted reports, so start() never falls back to a cached one. */
export const scriptedCodexModels = [{
  id: "gpt-test",
  model: "gpt-test",
  displayName: "GPT Test",
  description: "Fixture",
  isDefault: true,
  defaultReasoningEffort: "medium",
  supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Balanced" }],
}];

/** The config/read answer startScripted gives: a Codex with no MCP servers configured. */
export const scriptedCodexConfig = { config: { mcp_servers: {} }, origins: {}, layers: null };

/**
 * Starts an adapter on `fake`, answering initialize, model/list, config/read
 * and thread/start (thread `thr_1`), and returns it with the startup messages read.
 */
export async function startScripted(
  fake: ScriptedCodex,
  options: Omit<CodexAppServerAdapterOptions, "spawnProcess"> = {},
  startOptions: AgentStartOptions = { cwd: process.cwd() },
  configRead: Record<string, unknown> = scriptedCodexConfig,
): Promise<CodexAppServerAdapter> {
  const adapter = new CodexAppServerAdapter({ ...options, spawnProcess: fake.spawn });
  const started = adapter.start(startOptions);
  const answer = async (method: string, result: Record<string, unknown>) => {
    const request = await fake.nextWrite();
    if (request.method !== method) throw new Error(`Expected ${method} from the adapter, got ${request.method ?? "a reply"}`);
    fake.send({ id: request.id as string | number, result });
  };
  await answer("initialize", {});
  const initialized = await fake.nextWrite();
  if (initialized.method !== "initialized") throw new Error(`Expected initialized, got ${initialized.method ?? "a reply"}`);
  await answer("model/list", { data: scriptedCodexModels });
  await answer("config/read", configRead);
  await answer("thread/start", { thread: { id: "thr_1" }, model: "gpt-test" });
  await started;
  return adapter;
}
