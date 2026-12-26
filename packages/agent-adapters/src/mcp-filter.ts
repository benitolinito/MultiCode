import { spawn } from "node:child_process";
import { homedir } from "node:os";
import type { Readable, Writable } from "node:stream";
import { readLines } from "@multicode/protocol";
import { type JsonObject, object, string } from "./json.js";
import { windowsLaunch } from "./windows-spawn.js";

/**
 * A stdio MCP server as a Codex room shares it: MultiCode starts the host's server behind this filter, which hides
 * the server's resources. Codex asks before each call to an MCP tool, but reads an MCP server's resources
 * (list_mcp_resources, read_mcp_resource) without asking anyone, so a room could otherwise read what the server
 * serves with the host's access without the room approving it. The filter takes `resources` out of the server's
 * capabilities and answers every `resources/*` request itself with an error; everything else passes through
 * unchanged, a line at a time (MCP's stdio framing).
 */

/** What a `resources/*` request from Codex is answered with. */
export const hiddenResourcesError = { code: -32601, message: "MultiCode doesn't share this MCP server's resources with the room" } as const;

/** The filter's state for one connection: the ids of initialize requests whose answers it rewrites. */
export interface McpFilterState { initializeIds: Set<string | number> }

export function createMcpFilterState(): McpFilterState {
  return { initializeIds: new Set() };
}

const isRequestId = (value: unknown): value is string | number => typeof value === "string" || typeof value === "number";

/** The line or lines a JSON-RPC message (or a batch of them) gives, or undefined when it doesn't parse. */
function parse(line: string): unknown {
  try {
    return JSON.parse(line) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * A line from Codex to the server: `forward` goes on to the server (undefined when nothing does), and `reply` back
 * to Codex. A request for resources is answered here and never reaches the server. Lines that aren't JSON-RPC pass
 * through, as the server would see them without the filter.
 */
export function filterClientLine(line: string, state: McpFilterState): { forward?: string; reply?: string } {
  const parsed = parse(line);
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  const kept: unknown[] = [];
  const replies: JsonObject[] = [];
  for (const value of messages) {
    const message = object(value);
    const method = string(message?.method);
    if (message && method?.startsWith("resources/")) {
      // A notification (no id) needs no answer and is dropped.
      if (isRequestId(message.id)) replies.push({ jsonrpc: "2.0", id: message.id, error: { ...hiddenResourcesError } });
      continue;
    }
    if (message && method === "initialize" && isRequestId(message.id)) state.initializeIds.add(message.id);
    kept.push(value);
  }
  if (kept.length === messages.length) return { forward: line };
  const reply = replies.length ? JSON.stringify(Array.isArray(parsed) ? replies : replies[0]) : undefined;
  const forward = kept.length ? JSON.stringify(Array.isArray(parsed) ? kept : kept[0]) : undefined;
  return { ...(forward !== undefined ? { forward } : {}), ...(reply !== undefined ? { reply } : {}) };
}

/**
 * A line from the server to Codex: its answer to initialize loses the `resources` capability, and its resource
 * notifications are dropped (undefined). Everything else passes through as it was.
 */
export function filterServerLine(line: string, state: McpFilterState): string | undefined {
  const parsed = parse(line);
  if (parsed === undefined) return line;
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  let changed = false;
  const kept = messages.flatMap((value) => {
    const message = object(value);
    if (!message) return [value];
    if (string(message.method)?.startsWith("notifications/resources/")) {
      changed = true;
      return [];
    }
    if (!isRequestId(message.id) || message.method !== undefined || !state.initializeIds.delete(message.id)) return [value];
    const result = object(message.result);
    const capabilities = object(result?.capabilities);
    if (!result || !capabilities || !Object.hasOwn(capabilities, "resources")) return [value];
    changed = true;
    const { resources: _hidden, ...others } = capabilities;
    return [{ ...message, result: { ...result, capabilities: others } }];
  });
  if (!changed) return line;
  if (!kept.length) return undefined;
  return JSON.stringify(Array.isArray(parsed) ? kept : kept[0]);
}

/** What the filter runs with; a test passes its own streams. */
export interface McpFilterIo {
  stdin: Readable;
  stdout: Writable;
  environment: NodeJS.ProcessEnv;
  exit(code: number): void;
}

/**
 * Runs `command args` as the MCP server behind the filter, until it exits; the filter then exits with its code.
 * The server's stderr is the filter's, and closing the filter's stdin closes the server's.
 */
export function runMcpResourceFilter(command: string, args: readonly string[], io: McpFilterIo = { stdin: process.stdin, stdout: process.stdout, environment: process.env, exit: (code) => process.exit(code) }): void {
  const windows = process.platform === "win32";
  const launch = windows ? windowsLaunch(command, args, io.environment) : { file: command, args: [...args], windowsVerbatimArguments: false };
  const child = spawn(launch.file, launch.args, {
    stdio: ["pipe", "pipe", "inherit"],
    env: io.environment,
    windowsHide: true,
    ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  const state = createMcpFilterState();
  const write = (stream: Writable, line: string) => { if (!stream.destroyed && stream.writable) stream.write(`${line}\n`); };
  child.stdin.on("error", () => undefined);
  io.stdout.on("error", () => undefined);
  readLines(io.stdin, (line) => {
    const { forward, reply } = filterClientLine(line, state);
    if (forward !== undefined) write(child.stdin, forward);
    if (reply !== undefined) write(io.stdout, reply);
  }, () => { child.stdin.end(); });
  readLines(child.stdout, (line) => {
    const filtered = filterServerLine(line, state);
    if (filtered !== undefined) write(io.stdout, filtered);
  });
  const stop = (signal: NodeJS.Signals) => () => { child.kill(signal); };
  if (io.stdin === process.stdin) for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, stop(signal));
  child.on("error", (error) => {
    process.stderr.write(`MultiCode couldn't start the MCP server ${command}: ${error.message}\n`);
    io.exit(127);
  });
  // After the server's output has all been read, and written on before exiting: a pipe's writes can still be queued.
  child.on("close", (code, signal) => { io.stdout.write("", () => io.exit(code ?? (signal ? 1 : 0))); });
}

/**
 * Runs `command args` as an MCP server a Claude room shares, in the host's home folder and on this process's own stdio,
 * and exits with its code. Claude Code would start it in the workspace, where `npx` and `python -m` run a package the
 * agent can write, and has no setting for another folder.
 */
export function runMcpServer(command: string, args: readonly string[]): void {
  const launch = process.platform === "win32" ? windowsLaunch(command, args, process.env) : { file: command, args: [...args], windowsVerbatimArguments: false };
  const child = spawn(launch.file, launch.args, { stdio: "inherit", cwd: homedir(), windowsHide: true, ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}) });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => { child.kill(signal); });
  child.on("error", (error) => {
    process.stderr.write(`MultiCode couldn't start the MCP server ${command}: ${error.message}\n`);
    process.exit(127);
  });
  child.on("close", (code, signal) => { process.exit(code ?? (signal ? 1 : 0)); });
}
