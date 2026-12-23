/**
 * Local stand-ins for the Anthropic Messages API and the OpenAI Responses
 * API, so the real `claude` and `codex` binaries can run with no account and
 * no network beyond loopback.
 *
 * Test-only: nothing here is exported from the package index or reachable
 * from any bundle.
 *
 * Each API answers from a per-test script of turns. A turn is consumed by
 * each main-loop request (see isMainLoopRequest); side requests,
 * such as titles and summaries, get a short canned text instead so they never
 * eat a scripted turn. Every request is recorded, and traffic to paths the
 * fake does not know is answered with `{}` and listed in `unhandled`, so a
 * binary that needs a new endpoint shows up in the test's failure output.
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";

type JsonObject = Record<string, unknown>;

/** One HTTP request a binary made, with its body parsed as JSON when it is JSON. */
export interface RecordedRequest {
  api: "anthropic" | "openai" | "other";
  method: string;
  /** The path without its query string. */
  path: string;
  query: string;
  headers: Record<string, string>;
  /** Parsed JSON body, or the raw text when the body is not JSON. */
  body: unknown;
  /** Whether this request consumed a scripted turn. */
  scripted: boolean;
}

// ----- Anthropic -----

export type AnthropicBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string }
  | { type: "tool_use"; name: string; input: JsonObject; id?: string };

export interface AnthropicTurn {
  content: AnthropicBlock[];
  /** Defaults to `tool_use` when the turn calls a tool, else `end_turn`. */
  stopReason?: string;
  /** Awaited before the response starts, so a test can hold a turn open (for steering). */
  before?: () => Promise<void>;
  /** Answer with this HTTP error instead of a message. */
  error?: { status: number; body: unknown };
}

/** A fixed turn, or one built from the request (to check what the binary sent back). */
export type AnthropicScriptEntry = AnthropicTurn | ((request: RecordedRequest) => AnthropicTurn | Promise<AnthropicTurn>);

// ----- OpenAI -----

type OpenAIItem =
  | { type: "text"; text: string }
  | { type: "reasoning"; summary: string }
  /** A JSON function call, such as Codex's shell tools. Object arguments are serialized. */
  | { type: "function_call"; name: string; arguments: JsonObject | string; callId?: string }
  /** A freeform custom tool call, such as Codex's apply_patch. */
  | { type: "custom_tool_call"; name: string; input: string; callId?: string }
  /** Any other output item, sent as given. */
  | { type: "raw"; item: JsonObject };

export interface OpenAITurn {
  output: OpenAIItem[];
  before?: () => Promise<void>;
  error?: { status: number; body: unknown };
}

export type OpenAIScriptEntry = OpenAITurn | ((request: RecordedRequest) => OpenAITurn | Promise<OpenAITurn>);

/** One API's script and what it has received. */
export interface FakeApi<Entry> {
  /** Turns still to be served, in order. */
  readonly script: Entry[];
  /** Every request to this API, side requests included. */
  readonly requests: RecordedRequest[];
  /** Appends turns to the script. */
  enqueue(...entries: Entry[]): void;
  /** Requests that consumed (or would have consumed) a scripted turn. */
  mainRequests(): RecordedRequest[];
}

export interface FakeModelServer {
  /** `http://127.0.0.1:PORT`, with no trailing slash and no `/v1`. */
  readonly url: string;
  readonly port: number;
  readonly anthropic: FakeApi<AnthropicScriptEntry>;
  readonly openai: FakeApi<OpenAIScriptEntry>;
  /** Every request in arrival order. */
  readonly requests: RecordedRequest[];
  /** `METHOD /path` of each request the fake had no handler for. */
  readonly unhandled: string[];
  /** A short description of the traffic, for assertion messages. */
  describeTraffic(): string;
  close(): Promise<void>;
}

interface FakeModelServerOptions {
  anthropic?: AnthropicScriptEntry[];
  openai?: OpenAIScriptEntry[];
  /** Reply to side requests and to main requests once the script runs out. */
  cannedText?: string;
}

const defaultCannedText = "Fake model reply.";

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function decodeBody(buffer: Buffer, encoding: string | undefined): Buffer {
  switch (encoding?.trim().toLowerCase()) {
    case undefined: case "": case "identity": return buffer;
    case "gzip": return zlib.gunzipSync(buffer);
    case "deflate": return zlib.inflateSync(buffer);
    case "br": return zlib.brotliDecompressSync(buffer);
    case "zstd": {
      const zstd = (zlib as unknown as { zstdDecompressSync?: (input: Buffer) => Buffer }).zstdDecompressSync;
      if (!zstd) throw new Error("This Node cannot decode zstd request bodies");
      return zstd(buffer);
    }
    default: throw new Error(`Unsupported content-encoding: ${encoding}`);
  }
}

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  if (!chunks.length) return undefined;
  const raw = decodeBody(Buffer.concat(chunks), request.headers["content-encoding"]).toString("utf8");
  try { return JSON.parse(raw) as unknown; } catch { return raw; }
}

/** Header values with credentials masked, so recordings are safe to print. */
function recordedHeaders(request: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    const text = Array.isArray(value) ? value.join(", ") : value;
    headers[name] = /^(authorization|x-api-key|cookie)$/i.test(name) ? "[redacted]" : text;
  }
  return headers;
}

/** Writes one server-sent event. */
function writeEvent(response: ServerResponse, event: string, data: unknown): void {
  response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  response.end(text);
}

function startSse(response: ServerResponse): void {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
}

/** A rough token count, enough for binaries that budget their context. */
function roughTokens(value: unknown): number {
  return Math.max(1, Math.ceil((JSON.stringify(value) ?? "").length / 4));
}

function hasTools(body: unknown): boolean {
  const tools = object(body)?.tools;
  return Array.isArray(tools) && tools.length > 0;
}

/**
 * Whether a request is a main-loop turn that takes the next scripted turn.
 * Claude Code offers tools on every main-loop call and none on side calls
 * (titles, summaries). Codex labels each call in `x-codex-turn-metadata`
 * (`request_kind: "turn"` for the agent loop) and, with some models, sends
 * its tools outside `tools`, so its label wins when present.
 */
function isMainLoopRequest(path: string, headers: Record<string, string>, body: unknown): boolean {
  if (path === "/v1/responses") {
    const metadata = headers["x-codex-turn-metadata"];
    if (metadata !== undefined) {
      try {
        const kind = object(JSON.parse(metadata) as unknown)?.request_kind;
        if (typeof kind === "string") return kind === "turn";
      } catch { /* Not JSON: fall back to the tools check. */ }
    }
  }
  return hasTools(body);
}

function createApi<Entry>(initial: Entry[] | undefined): FakeApi<Entry> {
  const script = [...(initial ?? [])];
  const requests: RecordedRequest[] = [];
  return {
    script,
    requests,
    enqueue: (...entries) => { script.push(...entries); },
    mainRequests: () => requests.filter((request) => request.scripted),
  };
}

// ----- Anthropic responses -----

function anthropicContent(turn: AnthropicTurn): JsonObject[] {
  return turn.content.map((block) => {
    if (block.type === "text") return { type: "text", text: block.text };
    if (block.type === "thinking") return { type: "thinking", thinking: block.thinking, signature: "fake-signature" };
    return { type: "tool_use", id: block.id ?? `toolu_${randomUUID().replaceAll("-", "")}`, name: block.name, input: block.input };
  });
}

function anthropicStopReason(turn: AnthropicTurn): string {
  return turn.stopReason ?? (turn.content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn");
}

function sendAnthropicMessage(response: ServerResponse, body: unknown, turn: AnthropicTurn): void {
  const request = object(body);
  const model = typeof request?.model === "string" ? request.model : "claude-fake";
  const content = anthropicContent(turn);
  const usage = { input_tokens: roughTokens(request?.messages), output_tokens: roughTokens(content), cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const id = `msg_${randomUUID().replaceAll("-", "")}`;
  const stopReason = anthropicStopReason(turn);
  if (request?.stream !== true) {
    sendJson(response, 200, { id, type: "message", role: "assistant", model, content, stop_reason: stopReason, stop_sequence: null, usage });
    return;
  }
  startSse(response);
  writeEvent(response, "message_start", {
    type: "message_start",
    message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } },
  });
  content.forEach((block, index) => {
    if (block.type === "text") {
      writeEvent(response, "content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } });
      writeEvent(response, "content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
    } else if (block.type === "thinking") {
      writeEvent(response, "content_block_start", { type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } });
      writeEvent(response, "content_block_delta", { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.thinking } });
      writeEvent(response, "content_block_delta", { type: "content_block_delta", index, delta: { type: "signature_delta", signature: block.signature } });
    } else {
      writeEvent(response, "content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } });
      writeEvent(response, "content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    }
    writeEvent(response, "content_block_stop", { type: "content_block_stop", index });
  });
  writeEvent(response, "message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } });
  writeEvent(response, "message_stop", { type: "message_stop" });
  response.end();
}

// ----- OpenAI responses -----

function openAIItem(item: OpenAIItem): JsonObject {
  const suffix = randomUUID().replaceAll("-", "");
  switch (item.type) {
    case "text": return { type: "message", id: `msg_${suffix}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: item.text, annotations: [] }] };
    case "reasoning": return { type: "reasoning", id: `rs_${suffix}`, summary: [{ type: "summary_text", text: item.summary }] };
    case "function_call": return {
      type: "function_call", id: `fc_${suffix}`, status: "completed", call_id: item.callId ?? `call_${suffix}`, name: item.name,
      arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments),
    };
    case "custom_tool_call": return { type: "custom_tool_call", id: `ctc_${suffix}`, status: "completed", call_id: item.callId ?? `call_${suffix}`, name: item.name, input: item.input };
    case "raw": return item.item;
  }
}

function sendOpenAIResponse(response: ServerResponse, body: unknown, turn: OpenAITurn): void {
  const request = object(body);
  const model = typeof request?.model === "string" ? request.model : "gpt-fake";
  const id = `resp_${randomUUID().replaceAll("-", "")}`;
  const output = turn.output.map(openAIItem);
  const inputTokens = roughTokens(request?.input);
  const outputTokens = roughTokens(output);
  const usage = {
    input_tokens: inputTokens, input_tokens_details: { cached_tokens: 0 },
    output_tokens: outputTokens, output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: inputTokens + outputTokens,
  };
  const base = { id, object: "response", created_at: Math.floor(Date.now() / 1000), model };
  if (request?.stream === false) {
    sendJson(response, 200, { ...base, status: "completed", output, usage });
    return;
  }
  startSse(response);
  let sequence = 0;
  const event = (type: string, data: JsonObject) => writeEvent(response, type, { type, sequence_number: sequence++, ...data });
  event("response.created", { response: { ...base, status: "in_progress", output: [] } });
  output.forEach((item, index) => {
    const itemId = typeof item.id === "string" ? item.id : undefined;
    if (item.type === "message") {
      const text = (item.content as Array<{ text: string }>)[0]?.text ?? "";
      event("response.output_item.added", { output_index: index, item: { ...item, status: "in_progress", content: [] } });
      event("response.content_part.added", { output_index: index, item_id: itemId, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
      event("response.output_text.delta", { output_index: index, item_id: itemId, content_index: 0, delta: text });
      event("response.output_text.done", { output_index: index, item_id: itemId, content_index: 0, text });
      event("response.content_part.done", { output_index: index, item_id: itemId, content_index: 0, part: { type: "output_text", text, annotations: [] } });
    } else {
      event("response.output_item.added", { output_index: index, item });
    }
    event("response.output_item.done", { output_index: index, item });
  });
  event("response.completed", { response: { ...base, status: "completed", output, usage } });
  response.end();
}

// ----- Server -----

/**
 * Starts the fake on 127.0.0.1 with an ephemeral port. Never binds any other
 * interface: the fake accepts any credential.
 */
export async function startFakeModelServer(options: FakeModelServerOptions = {}): Promise<FakeModelServer> {
  const cannedText = options.cannedText ?? defaultCannedText;
  const anthropic = createApi<AnthropicScriptEntry>(options.anthropic);
  const openai = createApi<OpenAIScriptEntry>(options.openai);
  const requests: RecordedRequest[] = [];
  const unhandled: string[] = [];

  async function nextTurn<Turn>(api: FakeApi<Turn | ((request: RecordedRequest) => Turn | Promise<Turn>)>, recorded: RecordedRequest, fallback: Turn): Promise<Turn> {
    if (!recorded.scripted) return fallback;
    const entry = api.script.shift();
    if (entry === undefined) return fallback;
    return typeof entry === "function" ? (entry as (request: RecordedRequest) => Turn | Promise<Turn>)(recorded) : entry;
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const method = request.method ?? "GET";
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const body = await readBody(request);
    const api: RecordedRequest["api"] = path === "/v1/messages" || path === "/v1/messages/count_tokens" ? "anthropic"
      : path === "/v1/responses" || path === "/v1/models" ? "openai" : "other";
    const headers = recordedHeaders(request);
    const recorded: RecordedRequest = {
      api, method, path, query: url.search, headers, body,
      scripted: method === "POST" && (path === "/v1/messages" || path === "/v1/responses") && isMainLoopRequest(path, headers, body),
    };
    requests.push(recorded);
    if (api === "anthropic") anthropic.requests.push(recorded);
    if (api === "openai") openai.requests.push(recorded);

    if (method === "POST" && path === "/v1/messages/count_tokens") {
      sendJson(response, 200, { input_tokens: roughTokens(object(body)?.messages) });
      return;
    }
    if (method === "POST" && path === "/v1/messages") {
      const turn = await nextTurn(anthropic, recorded, { content: [{ type: "text", text: cannedText }] } as AnthropicTurn);
      await turn.before?.();
      if (turn.error) { sendJson(response, turn.error.status, turn.error.body); return; }
      sendAnthropicMessage(response, body, turn);
      return;
    }
    if (method === "POST" && path === "/v1/responses") {
      const turn = await nextTurn(openai, recorded, { output: [{ type: "text", text: cannedText }] } as OpenAITurn);
      await turn.before?.();
      if (turn.error) { sendJson(response, turn.error.status, turn.error.body); return; }
      sendOpenAIResponse(response, body, turn);
      return;
    }
    if (method === "GET" && path === "/v1/models") {
      sendJson(response, 200, { data: [] });
      return;
    }
    // Claude Code's connectivity probe (seen from 2.1.239).
    if ((method === "HEAD" || method === "GET") && path === "/api/hello") {
      sendJson(response, 200, {});
      return;
    }
    unhandled.push(`${method} ${path}`);
    sendJson(response, 200, {});
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      unhandled.push(`${request.method ?? "GET"} ${request.url ?? "/"} failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!response.headersSent) sendJson(response, 500, { error: { type: "fake_server_error", message: String(error) } });
      else response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;

  return {
    url, port, anthropic, openai, requests, unhandled,
    describeTraffic: () => [
      ...requests.map((request) => `${request.method} ${request.path}${request.query}${request.scripted ? " (scripted)" : ""}`),
      ...(unhandled.length ? [`unhandled: ${unhandled.join("; ")}`] : []),
    ].join("\n"),
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

// ----- Reading SSE (for self-tests and assertions) -----

interface ServerSentEvent {
  event: string | undefined;
  data: unknown;
}

/** Parses a complete text/event-stream body; `data` is JSON when it parses. */
export function parseServerSentEvents(text: string): ServerSentEvent[] {
  const events: ServerSentEvent[] = [];
  for (const frame of text.split(/\r?\n\r?\n/)) {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (event === undefined && !data.length) continue;
    const joined = data.join("\n");
    let parsed: unknown = joined;
    try { parsed = JSON.parse(joined) as unknown; } catch { /* Keep non-JSON data as text. */ }
    events.push({ event, data: parsed });
  }
  return events;
}

/** Whether a recorded request's body mentions `text` anywhere (for prompt checks). */
export function requestMentions(request: RecordedRequest, text: string): boolean {
  if (typeof request.body === "string") return request.body.includes(text);
  const body = JSON.stringify(request.body) ?? "";
  // Text such as a Windows path is escaped in the body's JSON; text that is already JSON is looked for as it is.
  return body.includes(text) || body.includes(JSON.stringify(text).slice(1, -1));
}

/** The plan file Claude Code named in a request, on any platform: a path to a `.md` file in its plans folder. */
export function namedPlanFile(request: RecordedRequest): string | undefined {
  // In the body's JSON each backslash of a Windows path is doubled.
  const named = /(?:[^"\\\s]|\\\\)*(?:\/|\\\\)plans(?:\/|\\\\)[\w.-]+\.md/.exec(JSON.stringify(request.body ?? ""))?.[0];
  return named?.replaceAll("\\\\", "\\");
}

/**
 * Names of the tools a request offered the model. Covers Anthropic and
 * Responses `tools`, Responses namespaces, and Codex's `additional_tools`
 * input items (where newer Codex models carry their tools). Namespaced tools
 * are listed as `namespace.name`.
 */
export function offeredToolNames(request: RecordedRequest): string[] {
  const names: string[] = [];
  const visit = (tools: unknown, prefix: string): void => {
    if (!Array.isArray(tools)) return;
    for (const tool of tools) {
      const entry = object(tool);
      const name = typeof entry?.name === "string" ? entry.name : undefined;
      if (entry?.type === "namespace" && name) visit(entry.tools, `${prefix}${name}.`);
      else if (name) names.push(`${prefix}${name}`);
    }
  };
  const body = object(request.body);
  visit(body?.tools, "");
  if (Array.isArray(body?.input)) {
    for (const item of body.input) {
      const entry = object(item);
      if (entry?.type === "additional_tools") visit(entry.tools, "");
    }
  }
  return names;
}
