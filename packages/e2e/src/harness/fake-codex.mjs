#!/usr/bin/env node
// A stand-in for the Codex CLI, for process-level e2e tests. The host runs it
// as MULTICODE_CODEX_EXECUTABLE, without a shell, so this file needs its
// shebang and the executable bit.
//
// `login status`         prints "Logged in using an API key".
// `app-server --stdio`   speaks Codex's line-delimited JSON-RPC: initialize,
//                        model/list, thread/start, thread/resume, turn/start,
//                        turn/interrupt. Any other request is acknowledged with
//                        an empty result, so older and newer CLIs can use it.
//
// What a turn does depends on its prompt text: the first word picks the script
// (`say`, `approve` or `hang`; anything else says), unless FAKE_CODEX_SCRIPT
// (inline JSON) maps the whole prompt text to a script under "prompts".
// FAKE_CODEX_SCRIPT may also hold "stderr": a line written to stderr at start.
// A `say` turn reports a model reroute before its reply.
// Nothing else goes to stderr, because the host reports Codex's stderr.
//
// Every inbound message is appended, with this process's pid, to the JSON-lines
// file FAKE_CODEX_LOG.

import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const logFile = process.env.FAKE_CODEX_LOG;
let script = {};
try { script = process.env.FAKE_CODEX_SCRIPT ? JSON.parse(process.env.FAKE_CODEX_SCRIPT) : {}; } catch { script = {}; }

function log(entry) {
  if (!logFile) return;
  try { appendFileSync(logFile, `${JSON.stringify({ pid: process.pid, at: Date.now(), ...entry })}\n`); } catch { /* the log is best effort */ }
}

if (args[0] === "login" && args[1] === "status") {
  log({ argv: args });
  process.stdout.write("Logged in using an API key - sk-fake***\n");
  process.exit(0);
}

if (args[0] === "--version") {
  process.stdout.write("codex-cli 0.0.0-fake\n");
  process.exit(0);
}

if (args[0] !== "app-server") {
  log({ argv: args });
  process.exit(2);
}

log({ argv: args });
if (typeof script.stderr === "string") process.stderr.write(`${script.stderr}\n`);

let threads = 0;
let turns = 0;
let serverRequests = 0;
/** The running turn: `{ threadId, turnId }`. */
let active;
/** Server requests this process sent and is waiting on, by id: what to do with the reply. */
const awaiting = new Map();

function send(message) { process.stdout.write(`${JSON.stringify(message)}\n`); }
function notify(method, params) { send({ method, params }); }

function complete(status) {
  if (!active) return;
  const { threadId, turnId } = active;
  active = undefined;
  notify("turn/completed", { threadId, turn: { id: turnId, status, items: [] } });
}

function scriptFor(text) {
  const mapped = script.prompts && typeof script.prompts === "object" ? script.prompts[text] : undefined;
  if (typeof mapped === "string") return mapped;
  // The note MultiCode puts before a prompt after room members changed files is not the prompt.
  const first = text.replace(/^\(Since your last turn[\s\S]*?\)\n\n/, "").trim().split(/\s+/, 1)[0]?.toLowerCase();
  return first === "hang" || first === "approve" || first === "say" ? first : "say";
}

function runTurn(threadId, turnId, text) {
  active = { threadId, turnId };
  notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress", items: [] } });
  const kind = scriptFor(text);
  if (kind === "hang") return;
  if (kind === "approve") {
    const id = `approval-${process.pid}-${++serverRequests}`;
    awaiting.set(id, () => {
      notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: `msg-${turnId}`, text: "approval answered" } });
      complete("completed");
    });
    send({ id, method: "item/commandExecution/requestApproval", params: { threadId, turnId, itemId: `cmd-${turnId}`, command: "echo approved", cwd: process.cwd(), reason: "e2e approval" } });
    return;
  }
  const reply = `fake reply: ${text}`;
  // A per-turn reroute, which the host shows as an agent.status (live and in a joiner's history).
  notify("model/rerouted", { threadId, turnId, fromModel: "fake-model", toModel: "fake-model-mini", reason: "highRiskCyberActivity" });
  notify("item/agentMessage/delta", { threadId, turnId, itemId: `msg-${turnId}`, delta: reply });
  notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: `msg-${turnId}`, text: reply } });
  complete("completed");
}

function handle(message) {
  const { id, method } = message;
  const params = message.params && typeof message.params === "object" ? message.params : {};
  if (!method) {
    // A reply to one of our server requests.
    const next = awaiting.get(id);
    if (next) { awaiting.delete(id); next(message.result); }
    return;
  }
  if (id === undefined) return; // a notification, such as `initialized`
  switch (method) {
    case "initialize":
      send({ id, result: {} });
      return;
    case "model/list":
      send({ id, result: { data: [{ id: "fake-model", model: "fake-model", displayName: "Fake model", description: "", isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "" }] }] } });
      return;
    case "config/read":
      send({ id, result: { config: { mcp_servers: {} } } });
      return;
    case "thread/start": {
      const threadId = `thr-${process.pid}-${++threads}`;
      send({ id, result: { thread: { id: threadId }, model: "fake-model", reasoningEffort: "medium" } });
      return;
    }
    case "thread/resume":
      send({ id, result: { thread: { id: params.threadId }, model: "fake-model", reasoningEffort: "medium" } });
      return;
    case "turn/start": {
      const turnId = `turn-${process.pid}-${++turns}`;
      const input = Array.isArray(params.input) ? params.input : [];
      const text = input.map((part) => (part && typeof part.text === "string" ? part.text : "")).join("\n");
      send({ id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
      setImmediate(() => runTurn(String(params.threadId ?? ""), turnId, text));
      return;
    }
    case "turn/interrupt":
      send({ id, result: {} });
      complete("interrupted");
      return;
    default:
      send({ id, result: {} });
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { log({ invalid: line }); return; }
  log({ message });
  handle(message);
});
// The host is gone (or killed): exit with it.
lines.on("close", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
