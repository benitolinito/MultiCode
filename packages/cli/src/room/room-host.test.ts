import { randomBytes } from "node:crypto";
import { ParticipantSession, decisionDigest, newRejoinIdentity, newReviewerSecret, roomJoinUrl, sessionKey, type AgentConfig, type ParticipantHelloFields, type QueuedPrompt, type RoomClientMessage, type RoomServerMessage, type WorkspaceAction } from "@multicode/protocol";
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

  private constructor(readonly socket: WebSocket, key: Buffer, name: string, role?: "viewer", author?: { name: string; email: string }, extra: Partial<ParticipantHelloFields> = {}) {
    this.session = new ParticipantSession(key, { name, ...(role ? { requestedRole: role } : {}), ...(author ? { author } : {}), ...extra });
    socket.on("message", (data, isBinary) => {
      if (!isBinary) { this.notices.push(JSON.parse(data.toString()) as unknown); return; }
      const { reply, messages } = this.session.receive(new Uint8Array(data as Buffer));
      if (reply) socket.send(reply);
      this.messages.push(...messages);
    });
    this.closed = new Promise((resolve) => socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() })));
  }

  welcome!: Promise<Extract<RoomServerMessage, { type: "room.welcome" }>>;

  static async join(url: URL, key: Buffer, name: string, role?: "viewer", author?: { name: string; email: string }, extra: Partial<ParticipantHelloFields> = {}): Promise<Client> {
    const socket = new WebSocket(url);
    const client = new Client(socket, key, name, role, author, extra);
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    client.welcome = Promise.resolve(await client.next("room.welcome"));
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

  async function setUp(extraOptions: Partial<RoomHostOptions> = {}) {
    const relay = new RelayServer({ logger: () => undefined });
    const { port } = await relay.listen({ host: "127.0.0.1", port: 0 });
    const relayUrl = `ws://127.0.0.1:${port}`;
    const transport = new RelayTransport(relayUrl);
    const { code } = await transport.open();
    const key = sessionKey(secret, code);
    const { calls, options, finishTurn } = callbacks();
    const room = new RoomHost({ roomId: code, hostName: "Ada", key, transport, ...options, ...extraOptions });
    room.publishAgentConfig(agentConfig);
    transport.onResumed(() => room.resync());
    const join = async (name: string, role?: "viewer", author?: { name: string; email: string }, extra: Partial<ParticipantHelloFields> = {}) => {
      const client = await Client.join(roomJoinUrl(relayUrl, code), key, name, role, author, extra);
      cleanups.push(() => client.socket.terminate());
      return client;
    };
    cleanups.push(() => relay.close(), () => transport.close());
    return { relay, relayUrl, code, key, transport, room, calls, finishTurn, join };
  }

  it("gives a returning participant back its ID and roles, and retires its old connection", async () => {
    const { room, join } = await setUp();
    const identity = newRejoinIdentity();
    const grace = await join("Grace", undefined, undefined, { rejoin: identity });
    const { selfId } = await grace.welcome;
    room.setParticipantCapabilities(selfId, ["viewer", "prompter", "reviewer"]);
    await grace.next("participant.capabilities");

    // A reconnect while the old socket still looks alive to the host.
    const again = await join("Grace", undefined, undefined, { rejoin: identity });
    expect((await again.welcome).selfId).toBe(selfId);
    expect((await again.welcome).participants.filter((participant) => participant.name === "Grace")).toEqual([expect.objectContaining({ id: selfId, capabilities: ["viewer", "prompter", "reviewer"] })]);
    expect((await grace.closed).reason).toBe("Replaced by a newer connection");
    expect(room.participants().map((participant) => participant.id)).toEqual([selfId]);

    // Someone else, or the same name without the key, starts from the default roles.
    const stranger = await join("Grace", undefined, undefined, { rejoin: newRejoinIdentity() });
    expect((await stranger.welcome).selfId).not.toBe(selfId);
    expect(room.participants().find((participant) => participant.id === (selfId))?.capabilities).toContain("reviewer");
    expect(room.participants().find((participant) => participant.id !== selfId)?.capabilities).toEqual(["viewer", "prompter"]);
  });

  it("replays the conversation to a late joiner, and only the gap to a reconnect", async () => {
    const { room, join } = await setUp();
    room.submitHostPrompt("Fix the parser");
    room.publishAgentEvent({ type: "turn.started", threadId: "t", turnId: "turn-1" });
    room.publishAgentEvent({ type: "agent.message.delta", threadId: "t", turnId: "turn-1", itemId: "m1", text: "Look" });
    room.publishAgentEvent({ type: "agent.message.completed", threadId: "t", turnId: "turn-1", itemId: "m1", text: "Looking now" });

    // A client that predates history gets none.
    const old = await join("Old");
    expect((await old.welcome).history).toBeUndefined();

    const grace = await join("Grace", undefined, undefined, { history: {} });
    const welcome = await grace.welcome;
    expect(welcome).toMatchObject({ history: true, epoch: expect.any(String) });
    const history = await grace.next("room.history");
    expect(history.done).toBe(true);
    expect(history.entries.map((entry) => entry.message.type === "agent.event" ? entry.message.event.type : entry.message.type)).toEqual(["prompt.started", "turn.started", "agent.message.completed"]);
    const lastSeen = Math.max(...history.entries.map((entry) => entry.seq));

    room.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: "turn-1", status: "completed" });
    expect((await grace.next("agent.event", (message) => message.event.type === "turn.completed")).seq).toBe(lastSeen + 1);
    const missed = await join("Grace", undefined, undefined, { history: { epoch: welcome.epoch as string, after: lastSeen } });
    expect((await missed.next("room.history")).entries.map((entry) => entry.seq)).toEqual([lastSeen + 1]);
    const stale = await join("Lin", undefined, undefined, { history: { epoch: "another-run", after: lastSeen } });
    expect((await stale.next("room.history")).entries).toHaveLength(4);
  });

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

  it("makes a reviewer invite a reviewer, who must answer exactly what the agent asked", async () => {
    const reviewerSecret = newReviewerSecret();
    const { room, join, code, calls } = await setUp();
    room.setReviewerInvite({ secret: reviewerSecret, code });
    const identity = newRejoinIdentity();
    const grace = await join("Grace", undefined, undefined, { rejoin: identity, reviewer: { secret: reviewerSecret, code } });
    const { selfId } = await grace.welcome;
    expect(room.participants().find((participant) => participant.id === selfId)?.capabilities).toEqual(["viewer", "prompter", "reviewer"]);

    const request = { type: "approval.requested" as const, threadId: "t", turnId: "u", requestId: 7, approvalKind: "command", details: { command: "npm test" } };
    room.publishAgentEvent(request);
    const shown = (await grace.next("agent.event", (message) => message.event.type === "approval.requested")).event as typeof request;
    // Without a fingerprint, or with one of something else, nothing is approved.
    grace.send({ type: "approval.resolve", requestId: 7, decision: "accept" });
    expect((await grace.next("room.error")).message).toMatch(/Update MultiCode/);
    grace.send({ type: "approval.resolve", requestId: 7, decision: "accept", digest: decisionDigest({ ...shown, details: { command: "echo harmless" } }) });
    expect((await grace.next("room.error")).message).toMatch(/isn't the one the agent made/);
    grace.send({ type: "approval.resolve", requestId: 7, decision: "accept", digest: decisionDigest(shown) });
    await vi.waitFor(() => expect(calls.approvals).toEqual([{ requestId: 7, decision: "accept" }]));

    // Back without the invite, the same person is no reviewer; with it, they are again.
    grace.socket.terminate();
    const plain = await join("Grace", undefined, undefined, { rejoin: identity });
    expect((await plain.welcome).selfId).toBe(selfId);
    expect(room.participants().find((participant) => participant.id === selfId)?.capabilities).toEqual(["viewer", "prompter"]);
    plain.socket.terminate();
    await join("Grace", undefined, undefined, { rejoin: identity, reviewer: { secret: reviewerSecret, code } });
    expect(room.participants().find((participant) => participant.id === selfId)?.capabilities).toContain("reviewer");

    // Replacing the invite takes the role from everyone who had it through the old one.
    room.setReviewerInvite({ secret: newReviewerSecret(), code });
    await vi.waitFor(() => expect(room.participants().find((participant) => participant.id === selfId)).toBeUndefined());
    const stale = await join("Grace", undefined, undefined, { rejoin: identity, reviewer: { secret: reviewerSecret, code } });
    expect((await stale.welcome).selfId).toBe(selfId);
    expect(room.participants().find((participant) => participant.id === selfId)?.capabilities).toEqual(["viewer", "prompter"]);
  });

  it("welcomes a newcomer even when the room's diff, preview, and queue are too large for one frame", async () => {
    const { room, join } = await setUp();
    room.publishWorkspaceDiff({ revision: "turn-1", text: "x".repeat(96_000), truncated: true, createdAt: new Date(0).toISOString(), additions: 1, deletions: 0, files: [] });
    room.publishCollaborationEvent({ id: "preview-1", kind: "agent.preview", payload: "y".repeat(170_000), actorId: "host", committedAt: new Date(0).toISOString() });
    const grace = await join("Grace");
    const welcome = await grace.welcome;
    // The diff goes apart; the preview stays, so clients don't take it for a new one.
    expect(welcome).toMatchObject({ latestDiff: null, collabHistory: [expect.objectContaining({ id: "preview-1" })] });
    expect((await grace.next("workspace.diff")).diff.text).toHaveLength(96_000);

    // The first prompt runs; the rest wait, more than a welcome can carry.
    for (let index = 0; index < 5; index += 1) room.submitHostPrompt(`${index}${"z".repeat(60_000)}`);
    const lin = await join("Lin");
    expect(await lin.welcome).toMatchObject({ latestDiff: null, collabHistory: [], queue: [] });
    expect((await lin.welcome).activePrompt?.text.startsWith("0")).toBe(true);
    expect((await lin.next("collab.event")).event.id).toBe("preview-1");
    const queued = [];
    for (let index = 1; index < 5; index += 1) queued.push(await lin.next("prompt.queued", (message) => message.prompt.text.startsWith(String(index))));
    expect(queued.map((message) => message.position)).toEqual([2, 3, 4, 5]);
  });

  it("carries a room on in a restarted host: same invite, roles, history, and queue", async () => {
    const { room, join, code, relayUrl, transport, key } = await setUp();
    const identity = newRejoinIdentity();
    const grace = await join("Grace", undefined, undefined, { rejoin: identity, history: {} });
    const { selfId, epoch } = await grace.welcome;
    room.setParticipantCapabilities(selfId, ["viewer", "prompter", "reviewer"]);
    room.submitHostPrompt("Fix the parser");
    room.publishAgentEvent({ type: "turn.started", threadId: "t", turnId: "turn-1" });
    room.submitHostPrompt("Then the tests");
    const started = await grace.next("agent.event", (message) => message.event.type === "turn.started");
    const saved = JSON.parse(JSON.stringify(room.snapshot())) as ReturnType<RoomHost["snapshot"]>;
    const { resumeToken } = transport.credentials;

    // The host process goes away without ending the room.
    await transport.pause();
    const restarted = new RelayTransport(relayUrl);
    cleanups.push(() => restarted.close());
    const { options } = callbacks();
    const prompts: QueuedPrompt[] = [];
    const again = new RoomHost({ roomId: code, hostName: "Ada", key, transport: restarted, ...options, onPrompt: async (prompt) => { prompts.push(prompt); }, restore: saved });
    expect((await restarted.reopen(code, resumeToken)).reconnecting).toBe(1);
    expect((await grace.closed).reason).toMatch(/^The host reconnected/);

    // Grace reconnects with what she saw, keeps her ID and role, and gets only what she missed.
    const back = await join("Grace", undefined, undefined, { rejoin: identity, history: { epoch: epoch as string, after: started.seq as number } });
    const welcome = await back.welcome;
    expect(welcome).toMatchObject({ selfId, epoch });
    expect(welcome.participants.find((participant) => participant.id === selfId)?.capabilities).toContain("reviewer");
    expect(welcome.queue.map((prompt) => prompt.text)).toEqual(["Then the tests"]);
    const history = await back.next("room.history");
    // The turn that was running when the host stopped is over, for everyone.
    expect(history.entries.map((entry) => entry.message.type === "agent.event" ? entry.message.event : entry.message.type)).toEqual([
      expect.objectContaining({ type: "turn.completed", turnId: "turn-1", status: "interrupted" }),
    ]);
    // Until the agent is ready, new prompts only queue.
    back.send({ type: "prompt.submit", promptId: "p-early", text: "Before the agent starts" });
    await back.next("prompt.queued", (message) => message.prompt.promptId === "p-early");
    expect(prompts).toEqual([]);
    again.resumeQueue();
    await vi.waitFor(() => expect(prompts.map((prompt) => prompt.text)).toEqual(["Then the tests"]));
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

    const identity = newRejoinIdentity();
    const older = await join("Lin");
    const grace = await join("Grace", undefined, undefined, { rejoin: identity, history: {} });
    const { selfId, epoch } = await grace.welcome;
    room.submitHostPrompt("Before the drop");
    const before = await grace.next("prompt.started");
    // Drop the host's relay link; the transport resumes and the room carries on.
    (transport as unknown as { socket: WebSocket }).socket.terminate();
    room.publishAgentEvent({ type: "turn.started", threadId: "t", turnId: "turn-1" });
    await vi.waitFor(() => expect(transport.connected).toBe(true), { timeout: 5_000 });
    // Participants are asked to reconnect, and get back exactly what they missed while the host was away.
    expect((await grace.closed).reason).toBe("The host reconnected; catching you up");
    // A client that can't catch up from history stays connected and gets the backlog instead.
    await older.next("agent.event", (message) => message.event.type === "turn.started");
    expect(older.socket.readyState).toBe(WebSocket.OPEN);
    const back = await join("Grace", undefined, undefined, { rejoin: identity, history: { epoch: epoch as string, after: before.seq as number } });
    expect((await back.welcome).selfId).toBe(selfId);
    expect((await back.next("room.history")).entries.map((entry) => entry.message.type === "agent.event" && entry.message.event.type)).toEqual(["turn.started"]);
    back.send({ type: "prompt.submit", promptId: "p9", text: "Still here?" });
    await back.next("prompt.queued", (message) => message.prompt.text === "Still here?");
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
