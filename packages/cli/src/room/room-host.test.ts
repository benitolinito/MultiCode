import { randomBytes } from "node:crypto";
import { ParticipantSession, roomJoinUrl, sessionKey, type AgentConfig, type QueuedPrompt, type RoomClientMessage, type RoomServerMessage, type WorkspaceAction } from "@multicode/protocol";
import { RelayServer } from "@multicode/relay";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { RoomHost, type RoomHostOptions } from "./room-host.js";
import { DirectTransport, RelayTransport } from "./transports.js";

const secret = randomBytes(32).toString("base64url");

const agentConfig: AgentConfig = {
  provider: "claude",
  displayName: "Claude",
  capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true },
  model: "m1",
  effort: "high",
  models: [{ id: "m1", model: "m1", displayName: "M1", description: "", isDefault: true, defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "high", description: "" }] }],
};

/** A participant speaking the real session protocol over a real socket. */
class Client {
  readonly messages: RoomServerMessage[] = [];
  readonly notices: unknown[] = [];
  closed: Promise<{ code: number; reason: string }>;
  private readonly session: ParticipantSession;

  private constructor(readonly socket: WebSocket, key: Buffer, name: string, role?: "viewer", author?: { name: string; email: string }) {
    this.session = new ParticipantSession(key, { name, ...(role ? { requestedRole: role } : {}), ...(author ? { author } : {}) });
    socket.on("message", (data, isBinary) => {
      if (!isBinary) { this.notices.push(JSON.parse(data.toString()) as unknown); return; }
      const { reply, messages } = this.session.receive(new Uint8Array(data as Buffer));
      if (reply) socket.send(reply);
      this.messages.push(...messages);
    });
    this.closed = new Promise((resolve) => socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() })));
  }

  static async join(url: URL, key: Buffer, name: string, role?: "viewer", author?: { name: string; email: string }): Promise<Client> {
    const socket = new WebSocket(url);
    const client = new Client(socket, key, name, role, author);
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    await client.next("room.welcome");
    return client;
  }

  send(message: RoomClientMessage): void { this.socket.send(this.session.seal(message)); }

  async next<T extends RoomServerMessage["type"]>(type: T, predicate: (message: Extract<RoomServerMessage, { type: T }>) => boolean = () => true): Promise<Extract<RoomServerMessage, { type: T }>> {
    let found: Extract<RoomServerMessage, { type: T }> | undefined;
    await vi.waitFor(() => {
      const index = this.messages.findIndex((message) => message.type === type && predicate(message as Extract<RoomServerMessage, { type: T }>));
      expect(index).toBeGreaterThanOrEqual(0);
      found = this.messages.splice(index, 1)[0] as Extract<RoomServerMessage, { type: T }>;
    }, { timeout: 3_000 });
    return found as Extract<RoomServerMessage, { type: T }>;
  }
}

function callbacks() {
  const calls = {
    prompts: [] as QueuedPrompt[],
    interrupts: [] as string[],
    actions: [] as Array<{ name: string; action: WorkspaceAction }>,
    approvals: [] as unknown[],
    inputs: [] as unknown[],
  };
  let finishTurn: () => void = () => undefined;
  const options: Omit<RoomHostOptions, "roomId" | "hostName" | "key" | "transport"> = {
    onPrompt: (prompt) => { calls.prompts.push(prompt); return new Promise<void>((resolve) => { finishTurn = resolve; }); },
    onSteer: async () => undefined,
    onInterrupt: async (participant) => { calls.interrupts.push(participant.name); },
    onWorkspaceAction: async (participant, action) => {
      if (action.action === "undo-turn") throw new Error("Only the most recent turn can be undone.");
      calls.actions.push({ name: participant.name, action });
    },
    onApproval: async (_participant, requestId, decision) => { calls.approvals.push({ requestId, decision }); },
    onInput: async (_participant, requestId, answers) => { calls.inputs.push({ requestId, answers }); },
    onCheckpointRequest: () => undefined,
  };
  return { calls, options, finishTurn: () => finishTurn() };
}

describe("RoomHost over the relay", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  async function setUp() {
    const relay = new RelayServer({ logger: () => undefined });
    const { port } = await relay.listen({ host: "127.0.0.1", port: 0 });
    const relayUrl = `ws://127.0.0.1:${port}`;
    const transport = new RelayTransport(relayUrl);
    const { code } = await transport.open();
    const key = sessionKey(secret, code);
    const { calls, options, finishTurn } = callbacks();
    const room = new RoomHost({ roomId: code, hostName: "Ada", key, transport, ...options });
    room.publishAgentConfig(agentConfig);
    const join = async (name: string, role?: "viewer", author?: { name: string; email: string }) => {
      const client = await Client.join(roomJoinUrl(relayUrl, code), key, name, role, author);
      cleanups.push(() => client.socket.terminate());
      return client;
    };
    cleanups.push(() => relay.close(), () => transport.close());
    return { relay, relayUrl, code, key, transport, room, calls, finishTurn, join };
  }

  it("charges each turn's usage to whoever prompted it and enforces the prompt limit", async () => {
    const { room, finishTurn, join } = await setUp();
    const grace = await join("Grace", undefined, { name: "Grace Hopper", email: "grace@example.com" });
    room.setPromptLimit(2);
    expect((await grace.next("room.usage", (message) => message.promptLimit === 2)).usage).toEqual([]);

    grace.send({ type: "prompt.submit", promptId: "g1", text: "Fix the parser" });
    await grace.next("prompt.started");
    room.publishAgentEvent({ type: "turn.started", threadId: "t", turnId: "turn-1" });
    room.publishAgentEvent({ type: "turn.usage", threadId: "t", turnId: "turn-1", tokens: 1_200, costUsd: 0.25 });
    room.publishAgentEvent({ type: "turn.usage", threadId: "t", turnId: "turn-1", tokens: 300 });
    expect((await grace.next("room.usage", (message) => message.usage[0]?.tokens === 1_500)).usage).toEqual([{ name: "Grace", prompts: 1, tokens: 1_500, costUsd: 0.25 }]);
    expect(grace.messages.some((message) => message.type === "agent.event" && message.event.type === "turn.usage")).toBe(false);

    grace.send({ type: "prompt.submit", promptId: "g2", text: "Then the docs" });
    await grace.next("prompt.queued");
    grace.send({ type: "prompt.submit", promptId: "g3", text: "One too many" });
    expect((await grace.next("room.error")).message).toMatch(/limit of 2 prompts per participant/);
    room.submitHostPrompt("The host is never limited");
    await grace.next("prompt.queued", (message) => message.prompt.participantName === "Ada");

    // Usage that arrives after the turn ends still belongs to that turn's author.
    room.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: "turn-1", status: "completed" });
    finishTurn();
    await grace.next("prompt.started", (message) => message.prompt.text === "Then the docs");
    room.publishAgentEvent({ type: "turn.usage", threadId: "t", turnId: "turn-1", tokens: 100 });
    await vi.waitFor(() => expect(room.usageReport().usage.find((entry) => entry.name === "Grace")).toMatchObject({ prompts: 2, tokens: 1_600 }));

    room.setPromptLimit(null);
    expect(room.usageReport().promptLimit).toBeNull();
    expect(room.promptHistory()).toEqual([
      { name: "Grace", text: "Fix the parser", author: { name: "Grace Hopper", email: "grace@example.com" } },
      { name: "Grace", text: "Then the docs", author: { name: "Grace Hopper", email: "grace@example.com" } },
    ]);
  });

  it("runs the room on the host: queue, roles, stop, workspace actions, and settings", async () => {
    const { room, calls, finishTurn, join } = await setUp();
    const grace = await join("Grace");
    const viewer = await join("Vic", "viewer");
    expect(room.participants().map((participant) => participant.name)).toEqual(["Grace", "Vic"]);
    expect((await grace.next("participant.joined")).participant.name).toBe("Vic");

    grace.send({ type: "prompt.submit", promptId: "p1", text: "Fix the parser", model: "m1", effort: "high" });
    expect((await viewer.next("prompt.started")).prompt).toMatchObject({ participantName: "Grace", text: "Fix the parser" });
    expect(calls.prompts.map((prompt) => prompt.text)).toEqual(["Fix the parser"]);
    grace.send({ type: "prompt.submit", promptId: "p1", text: "replayed id" });
    expect((await grace.next("room.error")).message).toMatch(/already submitted/);

    viewer.send({ type: "agent.interrupt.request" });
    expect((await viewer.next("room.error")).message).toMatch(/prompter role/);
    grace.send({ type: "agent.interrupt.request" });
    expect(await viewer.next("agent.interrupt.requested")).toMatchObject({ name: "Grace" });
    expect(calls.interrupts).toEqual(["Grace"]);

    grace.send({ type: "workspace.action", action: { action: "accept-file", path: "src/a.ts" } });
    expect((await grace.next("room.error")).message).toMatch(/reviewer role/);
    room.setParticipantCapabilities(room.participants().find((participant) => participant.name === "Grace")?.id as string, ["viewer", "prompter", "reviewer"]);
    await grace.next("participant.capabilities");
    grace.send({ type: "workspace.action", action: { action: "accept-file", path: "src/a.ts" } });
    grace.send({ type: "workspace.action", action: { action: "undo-turn", turnId: "t0" } });
    expect((await grace.next("room.error")).message).toBe("Only the most recent turn can be undone.");
    expect(calls.actions).toEqual([{ name: "Grace", action: { action: "accept-file", path: "src/a.ts" } }]);
    grace.send({ type: "approval.resolve", requestId: 7, decision: "accept" });
    grace.send({ type: "input.resolve", requestId: "q1", answers: { color: "blue" } });
    await vi.waitFor(() => expect(calls.inputs).toEqual([{ requestId: "q1", answers: { color: "blue" } }]));
    expect(calls.approvals).toEqual([{ requestId: 7, decision: "accept" }]);

    grace.send({ type: "agent.settings.update", model: "nope", effort: "high" });
    expect((await grace.next("room.error")).message).toMatch(/not available/);

    grace.send({ type: "prompt.submit", promptId: "p2", text: "Then add tests" });
    expect((await viewer.next("prompt.queued", (message) => message.prompt.promptId === "p2")).position).toBe(2);
    finishTurn();
    room.publishAgentEvent({ type: "turn.completed", threadId: "th", turnId: "t1" });
    expect((await viewer.next("prompt.started", (message) => message.prompt.promptId === "p2")).prompt.text).toBe("Then add tests");

    // A late joiner sees the room as it is now, and is not told about its own arrival.
    const late = await join("Lee");
    expect((await grace.next("participant.joined", (message) => message.participant.name === "Lee")).participant.name).toBe("Lee");
    room.publishAgentEvent({ type: "agent.message.delta", threadId: "th", turnId: "t2", itemId: "i", text: "hi" });
    await late.next("agent.event");
    expect(late.messages.filter((message) => message.type === "participant.joined")).toEqual([]);
  });

  it("turns away connections without the room key and keeps the room through a relay restart of the host link", async () => {
    const { relayUrl, code, transport, room, join } = await setUp();
    const outsider = new WebSocket(roomJoinUrl(relayUrl, code));
    cleanups.push(() => outsider.terminate());
    const wrongKey = new ParticipantSession(sessionKey(randomBytes(32).toString("base64url"), code), { name: "Mallory" });
    const notices: unknown[] = [];
    outsider.on("message", (data, isBinary) => {
      if (!isBinary) { notices.push(JSON.parse(data.toString())); return; }
      // The outsider cannot open the challenge, so it answers with junk sealed under its own key.
      try { wrongKey.receive(new Uint8Array(data as Buffer)); } catch { outsider.send(randomBytes(64)); }
    });
    const outsiderClosed = new Promise<string>((resolve) => outsider.once("close", (_code, reason) => resolve(reason.toString())));
    expect(await outsiderClosed).toMatch(/Invalid room key/);
    expect(room.participants()).toHaveLength(0);

    const grace = await join("Grace");
    // Drop the host's relay link; the transport resumes and the room carries on.
    (transport as unknown as { socket: WebSocket }).socket.terminate();
    await vi.waitFor(() => expect(transport.connected).toBe(true), { timeout: 5_000 });
    grace.send({ type: "prompt.submit", promptId: "p9", text: "Still here?" });
    expect((await grace.next("prompt.started")).prompt.text).toBe("Still here?");
  });
});

describe("RoomHost over a direct connection", () => {
  it("serves the same session to participants on the local network", async () => {
    const code = "K7MNP-4XQ2R";
    const key = sessionKey(secret, code);
    const transport = new DirectTransport(code);
    const { calls, options } = callbacks();
    const room = new RoomHost({ roomId: "direct", hostName: "Ada", key, transport, ...options });
    const { port } = await transport.listen({ host: "127.0.0.1", port: 0 });
    try {
      const wrongPath = new WebSocket(`ws://127.0.0.1:${port}/v3/rooms/AAAAA-BBBBB`);
      await new Promise((resolve) => wrongPath.once("error", resolve));
      const grace = await Client.join(roomJoinUrl(`ws://127.0.0.1:${port}`, code), key, "Grace");
      grace.send({ type: "prompt.submit", promptId: "p1", text: "Hello" });
      await vi.waitFor(() => expect(calls.prompts.map((prompt) => prompt.text)).toEqual(["Hello"]));
      expect(room.participants().map((participant) => participant.name)).toEqual(["Grace"]);
      room.close();
      expect((await grace.closed).reason).toBe("The host ended the room");
    } finally {
      await transport.close();
    }
  });
});
