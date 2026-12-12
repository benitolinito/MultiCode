import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeModelServer, offeredToolNames, parseServerSentEvents, type RecordedRequest, requestMentions, startFakeModelServer } from "./fake-models.js";
import { fakeCodexConfig } from "./binary-agents.js";

type Json = Record<string, any>;

let server: FakeModelServer | undefined;
afterEach(async () => { await server?.close(); server = undefined; });

async function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${server!.url}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
}

async function events(response: Response): Promise<Json[]> {
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  return parseServerSentEvents(await response.text()).map((event) => {
    // The SSE event name always matches the JSON type, as both SDKs expect.
    expect(event.event).toBe((event.data as Json).type);
    return event.data as Json;
  });
}

const tools = [{ name: "Bash", input_schema: { type: "object" } }];

describe("fake model server", () => {
  it("listens on loopback only", async () => {
    server = await startFakeModelServer();
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it("streams scripted Anthropic turns as Messages API SSE that reassemble to the scripted content", async () => {
    server = await startFakeModelServer({
      anthropic: [{ content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Hello there" }, { type: "tool_use", name: "Bash", input: { command: "ls" }, id: "toolu_1" }] }],
    });
    const response = await post("/v1/messages?beta=true", { model: "claude-test", stream: true, tools, messages: [{ role: "user", content: "say hi please" }] });
    const stream = await events(response);
    expect(stream.map((event) => event.type)).toEqual([
      "message_start",
      "content_block_start", "content_block_delta", "content_block_delta", "content_block_stop",
      "content_block_start", "content_block_delta", "content_block_stop",
      "content_block_start", "content_block_delta", "content_block_stop",
      "message_delta", "message_stop",
    ]);
    expect(stream[0]!.message).toMatchObject({ role: "assistant", model: "claude-test", content: [] });
    // Reassemble the blocks the way a streaming client does.
    const blocks: Json[] = [];
    for (const event of stream) {
      if (event.type === "content_block_start") blocks[event.index] = { ...event.content_block };
      if (event.type === "content_block_delta") {
        const block = blocks[event.index]!;
        if (event.delta.type === "text_delta") block.text += event.delta.text;
        if (event.delta.type === "thinking_delta") block.thinking += event.delta.thinking;
        if (event.delta.type === "signature_delta") block.signature = event.delta.signature;
        if (event.delta.type === "input_json_delta") block.partial = (block.partial ?? "") + event.delta.partial_json;
      }
    }
    expect(blocks[0]).toMatchObject({ type: "thinking", thinking: "hmm" });
    expect(blocks[1]).toEqual({ type: "text", text: "Hello there" });
    expect(blocks[2]).toMatchObject({ type: "tool_use", id: "toolu_1", name: "Bash" });
    expect(JSON.parse(blocks[2]!.partial)).toEqual({ command: "ls" });
    expect(stream.at(-2)!.delta.stop_reason).toBe("tool_use");

    expect(server.anthropic.requests).toHaveLength(1);
    const [recorded] = server.anthropic.mainRequests();
    expect(recorded).toMatchObject({ path: "/v1/messages", query: "?beta=true", scripted: true });
    expect(requestMentions(recorded!, "say hi please")).toBe(true);
    expect(server.anthropic.script).toHaveLength(0);
    expect(server.unhandled).toEqual([]);
  });

  it("answers Anthropic side requests (no tools) with canned text without using the script", async () => {
    server = await startFakeModelServer({ anthropic: [{ content: [{ type: "text", text: "scripted" }] }], cannedText: "A title" });
    const stream = await events(await post("/v1/messages", { model: "m", stream: true, messages: [{ role: "user", content: "title this" }] }));
    expect(stream.find((event) => event.type === "content_block_delta")!.delta).toEqual({ type: "text_delta", text: "A title" });
    expect(stream.at(-2)!.delta.stop_reason).toBe("end_turn");
    expect(server.anthropic.script).toHaveLength(1);
    expect(server.anthropic.mainRequests()).toEqual([]);

    const plain = await (await post("/v1/messages", { model: "m", messages: [] })).json() as Json;
    expect(plain).toMatchObject({ type: "message", role: "assistant", content: [{ type: "text", text: "A title" }], stop_reason: "end_turn" });
  });

  it("builds turns from the request, holds them until released, and replays errors", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    server = await startFakeModelServer({
      anthropic: [
        (request) => ({ content: [{ type: "text", text: `saw ${requestMentions(request, "marker") ? "marker" : "nothing"}` }], before: () => held }),
        { content: [], error: { status: 529, body: { type: "error", error: { type: "overloaded_error", message: "busy" } } } },
      ],
    });
    let settled = false;
    const pending = post("/v1/messages", { model: "m", stream: true, tools, messages: [{ role: "user", content: "marker" }] }).then((response) => { settled = true; return response; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false);
    release();
    const stream = await events(await pending);
    expect(stream.find((event) => event.type === "content_block_delta")!.delta.text).toBe("saw marker");

    const failed = await post("/v1/messages", { model: "m", stream: true, tools, messages: [] });
    expect(failed.status).toBe(529);
    expect(await failed.json()).toMatchObject({ error: { type: "overloaded_error" } });
  });

  it("counts tokens", async () => {
    server = await startFakeModelServer();
    const counted = await (await post("/v1/messages/count_tokens?beta=true", { messages: [{ role: "user", content: "hello" }] })).json() as Json;
    expect(counted.input_tokens).toBeGreaterThan(0);
    expect(server.unhandled).toEqual([]);
  });

  it("streams scripted OpenAI turns as Responses API SSE", async () => {
    server = await startFakeModelServer({
      openai: [{
        output: [
          { type: "reasoning", summary: "thinking it over" },
          { type: "text", text: "Hi from Codex" },
          { type: "function_call", name: "shell", arguments: { command: ["ls"] }, callId: "call_1" },
          { type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch\n*** End Patch", callId: "call_2" },
        ],
      }],
    });
    const response = await post("/v1/responses", { model: "gpt-test", stream: true, tools: [{ type: "function", name: "shell" }], input: [{ role: "user", content: [{ type: "input_text", text: "codex prompt" }] }] });
    const stream = await events(response);
    expect(stream[0]!.type).toBe("response.created");
    expect(stream.at(-1)!.type).toBe("response.completed");
    expect(stream.map((event) => event.sequence_number)).toEqual(stream.map((_, index) => index));

    const done = stream.filter((event) => event.type === "response.output_item.done").map((event) => event.item);
    expect(done).toHaveLength(4);
    expect(done[0]).toMatchObject({ type: "reasoning", summary: [{ type: "summary_text", text: "thinking it over" }] });
    expect(done[1]).toMatchObject({ type: "message", role: "assistant", content: [{ type: "output_text", text: "Hi from Codex" }] });
    expect(done[2]).toMatchObject({ type: "function_call", name: "shell", call_id: "call_1" });
    expect(JSON.parse(done[2].arguments)).toEqual({ command: ["ls"] });
    expect(done[3]).toMatchObject({ type: "custom_tool_call", name: "apply_patch", call_id: "call_2", input: "*** Begin Patch\n*** End Patch" });

    const text = stream.filter((event) => event.type === "response.output_text.delta").map((event) => event.delta).join("");
    expect(text).toBe("Hi from Codex");
    const delta = stream.find((event) => event.type === "response.output_text.delta")!;
    expect(delta.item_id).toBe(done[1].id);

    const completed = stream.at(-1)!.response;
    expect(completed).toMatchObject({ status: "completed", model: "gpt-test", output: done });
    expect(completed.usage.total_tokens).toBe(completed.usage.input_tokens + completed.usage.output_tokens);

    const [recorded] = server.openai.mainRequests();
    expect(requestMentions(recorded!, "codex prompt")).toBe(true);
  });

  it("answers OpenAI side requests with canned text and lists no models", async () => {
    server = await startFakeModelServer({ cannedText: "canned" });
    const stream = await events(await post("/v1/responses", { model: "m", stream: true, input: [] }));
    expect(stream.filter((event) => event.type === "response.output_text.delta").map((event) => event.delta).join("")).toBe("canned");
    expect(await (await fetch(`${server.url}/v1/models?client_version=1`)).json()).toEqual({ data: [] });
    expect(server.openai.requests.map((request) => request.path)).toEqual(["/v1/responses", "/v1/models"]);
  });

  it("scripts Codex calls by their request kind, whether or not they carry tools", async () => {
    server = await startFakeModelServer({ openai: [{ output: [{ type: "text", text: "scripted" }] }], cannedText: "canned" });
    const kind = (requestKind: string) => ({ "x-codex-turn-metadata": JSON.stringify({ request_kind: requestKind }) });
    const reply = async (headers: Record<string, string>) => (await events(await post("/v1/responses", { model: "m", stream: true, tools: [{ type: "function", name: "shell" }], input: [] }, headers)))
      .filter((event) => event.type === "response.output_text.delta").map((event) => event.delta).join("");
    expect(await reply(kind("compact"))).toBe("canned");
    expect(server.openai.script).toHaveLength(1);
    const turn = await events(await post("/v1/responses", { model: "m", stream: true, input: [] }, kind("turn")));
    expect(turn.filter((event) => event.type === "response.output_text.delta").map((event) => event.delta).join("")).toBe("scripted");
    expect(server.openai.mainRequests()).toHaveLength(1);
  });

  it("reads compressed request bodies and redacts credentials from recordings", async () => {
    server = await startFakeModelServer();
    await fetch(`${server.url}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": "gzip", authorization: "Bearer secret-key" },
      body: gzipSync(JSON.stringify({ model: "m", stream: true, input: "zipped prompt" })),
    }).then((response) => response.text());
    const [recorded] = server.openai.requests;
    expect(recorded!.body).toMatchObject({ input: "zipped prompt" });
    expect(recorded!.headers.authorization).toBe("[redacted]");
    expect(JSON.stringify(server.requests)).not.toContain("secret-key");
  });

  it("logs unknown paths and answers them with {}", async () => {
    server = await startFakeModelServer();
    const response = await post("/api/oauth/whatever?x=1", { hello: true });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    const fetched = await fetch(`${server.url}/v1/unknown`);
    expect(await fetched.json()).toEqual({});
    expect(server.unhandled).toEqual(["POST /api/oauth/whatever", "GET /v1/unknown"]);
    expect(server.requests.map((request) => request.api)).toEqual(["other", "other"]);
    expect(server.describeTraffic()).toContain("unhandled: POST /api/oauth/whatever; GET /v1/unknown");
  });
});

describe("offeredToolNames", () => {
  const recorded = (body: unknown): RecordedRequest => ({ api: "openai", method: "POST", path: "/v1/responses", query: "", headers: {}, body, scripted: true });

  it("lists top-level, namespaced and Codex additional_tools", () => {
    expect(offeredToolNames(recorded({
      tools: [{ name: "Bash" }, { type: "namespace", name: "mcp", tools: [{ name: "read" }] }],
      input: [
        { type: "message", role: "user", content: [] },
        { type: "additional_tools", tools: [{ type: "namespace", name: "functions", tools: [{ type: "custom", name: "exec" }] }, { type: "function", name: "shell" }] },
      ],
    }))).toEqual(["Bash", "mcp.read", "functions.exec", "shell"]);
    expect(offeredToolNames(recorded("not json"))).toEqual([]);
  });
});

describe("fakeCodexConfig", () => {
  it("points a custom Responses provider at the fake with retries off", async () => {
    server = await startFakeModelServer();
    const config = fakeCodexConfig(server, { model: "gpt-fake", features: { plugins: true, shell_tool: false }, extraConfig: "[projects.\"/w\"]\ntrust_level = \"untrusted\"" });
    expect(config).toContain(`model = "gpt-fake"`);
    expect(config).toContain(`model_provider = "fake"`);
    expect(config).toContain(`[model_providers.fake]`);
    expect(config).toContain(`base_url = "${server.url}/v1"`);
    expect(config).toContain(`wire_api = "responses"`);
    expect(config).toContain(`env_key = "FAKE_OPENAI_KEY"`);
    expect(config).toContain(`request_max_retries = 0`);
    expect(config).toContain(`stream_max_retries = 0`);
    // Network-reaching features stay off unless a test turns one on, and the table appears once.
    expect(config).toContain("[analytics]\nenabled = false");
    expect(config).toContain("apps = false");
    expect(config).toContain("plugins = true");
    expect(config).toContain("shell_tool = false");
    expect(config.match(/^\[features\]$/gm)).toHaveLength(1);
    expect(config.trimEnd().endsWith('[projects."/w"]\ntrust_level = "untrusted"')).toBe(true);
  });
});
