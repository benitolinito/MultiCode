import { randomBytes } from "node:crypto";
import { DisplayNameError, ParticipantSession, agentStatus, roleRefusal, approvalView, closeCode, decisionDigest, hostFeature, type AgentEvent, hostOutdatedMessage, isRoomGoneClose, newRejoinIdentity, newReviewerInvite, newReviewerSecret, openFrame, rejoinPublicKey, relayReaderInFlightBudgetBytes, roomJoinUrl, sealFrame, sessionKey, type AgentConfig, type HostControl, type ParticipantHelloFields, type QueuedPrompt, type RoomClientMessage, type RoomServerMessage, type WorkspaceAction } from "@multicode/protocol";
import { RelayServer } from "@multicode/relay";
import { RoomClient, type RoomClientNotice, type RoomClientStatus } from "@multicode/room-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { wireFrames } from "../../../protocol/src/testing/wire-fixtures.js";
import WebSocket, { WebSocketServer } from "ws";
import { relayDefaults, relayLimits } from "@multicode/protocol/limits";
import { PromptStoppedError, RoomHost, defaultQueueLimits, originalHostId, type RoomHostOptions, type RoomHostSnapshot, type RoomTransport } from "./room-host.js";
import { SessionGrants } from "../session-grants.js";
import { CompositeTransport, DirectTransport, RelayRefusal, RelayTransport } from "./transports.js";

const secret = randomBytes(32).toString("base64url");

/** The fields a real v0.4.18 client's hello carried (compat-fixtures/wire): rejoin and history, but no `client`. */
const v0418HelloFields = Object.keys(wireFrames("0.4.18").find((frame) => frame.plaintext.type === "session.hello")!.plaintext);
const asV0418 = (hello: Record<string, unknown>) => { for (const field of Object.keys(hello)) if (!v0418HelloFields.includes(field)) delete hello[field]; };

const agentConfig: AgentConfig = {
  provider: "claude",
  displayName: "Claude",
  capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true },
  model: "m1",
  effort: "high",
  models: [{ id: "m1", model: "m1", displayName: "M1", description: "", isDefault: true, defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "high", description: "" }] }],
};

/**
 * Hello fields for a test participant. Like every current client, it sends
 * `rejoin` and `history` unless a test sets them to undefined (an older
 * client). `editHello` rewrites the sealed hello, to send what an older or
 * newer client would.
 */
type HelloExtra = { [K in keyof ParticipantHelloFields]?: ParticipantHelloFields[K] | undefined } & { editHello?: (hello: Record<string, unknown>) => void };

/** A participant speaking the real session protocol over a real socket. */
class Client {
  readonly messages: RoomServerMessage[] = [];
  readonly notices: unknown[] = [];
  closed: Promise<{ code: number; reason: string }>;
  private readonly session: ParticipantSession;

  private constructor(readonly socket: WebSocket, key: Buffer, name: string, role?: "viewer", author?: { name: string; email: string }, extra: HelloExtra = {}) {
    const { editHello, ...fields } = extra;
    const hello = { name, rejoin: newRejoinIdentity(), history: {}, ...(role ? { requestedRole: role } : {}), ...(author ? { author } : {}), ...fields } as Record<string, unknown>;
    for (const field of Object.keys(hello)) if (hello[field] === undefined) delete hello[field];
    this.session = new ParticipantSession(key, hello as unknown as ParticipantHelloFields);
    socket.on("message", (data, isBinary) => {
      if (!isBinary) { this.notices.push(JSON.parse(data.toString()) as unknown); return; }
      const { reply, messages } = this.session.receive(new Uint8Array(data as Buffer));
      if (reply && editHello) {
        const frame = openFrame(key, reply);
        editHello(frame.m as Record<string, unknown>);
        socket.send(sealFrame(key, frame));
      } else if (reply) socket.send(reply);
      this.messages.push(...messages);
    });
    this.closed = new Promise((resolve) => socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() })));
  }

  welcome!: Promise<Extract<RoomServerMessage, { type: "room.welcome" }>>;

  static async join(url: URL, key: Buffer, name: string, role?: "viewer", author?: { name: string; email: string }, extra: HelloExtra = {}): Promise<Client> {
    const client = await Client.connect(url, key, name, role, author, extra);
    client.welcome = Promise.resolve(await client.next("room.welcome"));
    return client;
  }

  /** Connected, but not necessarily admitted. */
  static async connect(url: URL, key: Buffer, name: string, role?: "viewer", author?: { name: string; email: string }, extra: HelloExtra = {}): Promise<Client> {
    const socket = new WebSocket(url);
    const client = new Client(socket, key, name, role, author, extra);
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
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
  // As the adapters do, the agent takes a prompt as its turn starts; the turn ends with turn.completed, not here.
  const finishTurn: () => void = () => undefined;
  const options: Omit<RoomHostOptions, "roomId" | "hostName" | "key" | "transport"> = {
    onPrompt: async (prompt) => { calls.prompts.push(prompt); },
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

  async function setUp(extraOptions: Partial<RoomHostOptions> = {}, { config = true } = {}) {
    const relay = new RelayServer({ logger: () => undefined });
    const { port } = await relay.listen({ host: "127.0.0.1", port: 0 });
    const relayUrl = `ws://127.0.0.1:${port}`;
    const transport = new RelayTransport(relayUrl);
    const { code } = await transport.open();
    const key = sessionKey(secret, code);
    const { calls, options, finishTurn } = callbacks();
    const room = new RoomHost({ roomId: code, hostName: "Ada", key, transport, ...options, ...extraOptions });
    if (config) room.publishAgentConfig(agentConfig);
    transport.onResumed(() => room.resync());
    const join = async (name: string, role?: "viewer", author?: { name: string; email: string }, extra: HelloExtra = {}) => {
      const client = await Client.join(roomJoinUrl(relayUrl, code), key, name, role, author, extra);
      cleanups.push(() => client.socket.terminate());
      return client;
    };
    cleanups.push(() => relay.close(), () => transport.close());
    return { relay, relayUrl, code, key, transport, room, calls, finishTurn, join };
  }

  describe("workspace checkpoints", () => {
    const checkpoint = (sequence: number, bytes = 1024) => ({ sequence, baseCommit: "a".repeat(40), commit: `${sequence}`.repeat(40).slice(0, 40), ref: `refs/multicode/checkpoints/${sequence}`, bundle: randomBytes(bytes).toString("base64"), createdAt: new Date().toISOString() });

    it("ignores a stale ack or request silently, and still refuses a future one", async () => {
      const { room, join } = await setUp();
      const grace = await join("Grace", undefined, undefined, { protocolCapabilities: ["workspace-mirror-v1"] });
      const first = checkpoint(1);
      room.publishWorkspaceCheckpoint(first);
      room.publishWorkspaceCheckpoint(checkpoint(2));
      grace.send({ type: "workspace.ack", sequence: 1, commit: first.commit });
      grace.send({ type: "workspace.checkpoint.request", sequence: 1 });
      grace.send({ type: "workspace.checkpoint.request", sequence: 9 });
      expect((await grace.next("room.error")).message).toBe("Requested workspace checkpoint is no longer available");
      expect(grace.messages.filter((message) => message.type === "room.error")).toEqual([]);
    });

    it("reports mirroring participants as they are admitted, and a failed request to the requester only", async () => {
      const admitted: string[] = [];
      const setup = await setUp({
        onMirrorParticipant: (participantId) => { admitted.push(participantId); expect(setup.room.hasMirrorParticipants()).toBe(true); },
        onCheckpointRequest: async () => { throw new Error("The shared workspace is too large to mirror"); },
      });
      const alan = await setup.join("Alan");
      expect(setup.room.hasMirrorParticipants()).toBe(false);
      const grace = await setup.join("Grace", undefined, undefined, { protocolCapabilities: ["workspace-mirror-v1"] });
      expect(admitted).toEqual([(await grace.welcome).selfId]);
      setup.room.publishWorkspaceCheckpoint(checkpoint(1));
      grace.send({ type: "workspace.checkpoint.request", sequence: 1 });
      expect((await grace.next("room.error")).message).toBe("The shared workspace is too large to mirror");
      setup.room.broadcastError("Mirrors stay at the last version");
      expect((await alan.next("room.error")).message).toBe("Mirrors stay at the last version");
      expect(alan.messages.filter((message) => message.type === "room.error")).toEqual([]);
      grace.socket.terminate();
      await vi.waitFor(() => expect(setup.room.hasMirrorParticipants()).toBe(false));
    });

    it("takes 100 progress reports a second without an error", async () => {
      const { room, join } = await setUp();
      const grace = await join("Grace");
      room.publishWorkspaceCheckpoint(checkpoint(1));
      for (let index = 0; index < 100; index += 1) grace.send({ type: "workspace.checkpoint.progress", sequence: 1, transferId: "nope", received: index });
      grace.send({ type: "workspace.checkpoint.request", sequence: 9 });
      expect((await grace.next("room.error")).message).toBe("Requested workspace checkpoint is no longer available");
      expect(grace.messages.filter((message) => message.type === "room.error")).toEqual([]);
    });

    it("answers a windowed request with transfer parameters in `start`, and a legacy one without", async () => {
      const requests: Array<{ sequence: number; windowed: boolean }> = [];
      let latest = checkpoint(1, 300 * 1024);
      const setup = await setUp({ onCheckpointRequest: (participantId, sequence, { windowed }) => { requests.push({ sequence, windowed }); setup.room.publishWorkspaceCheckpoint(latest, participantId); } });
      const grace = await setup.join("Grace");
      setup.room.publishWorkspaceCheckpoint(latest);
      grace.send({ type: "workspace.checkpoint.request", sequence: 1, windowed: true });
      const start = await grace.next("workspace.checkpoint.start");
      expect(start.checkpoint).toMatchObject({ sequence: 1, window: 12, ackEvery: 4, transferId: expect.stringMatching(/^[\w-]{1,32}$/) });
      await grace.next("workspace.checkpoint.complete");
      expect(grace.messages.filter((message) => message.type === "workspace.checkpoint.chunk")).toHaveLength(3);
      grace.send({ type: "workspace.checkpoint.progress", sequence: 1, transferId: start.checkpoint.transferId as string, received: 3 });

      latest = checkpoint(2);
      setup.room.publishWorkspaceCheckpoint(latest);
      grace.send({ type: "workspace.checkpoint.request", sequence: 2 });
      const legacy = await grace.next("workspace.checkpoint.start", (message) => message.checkpoint.sequence === 2);
      expect(Object.keys(legacy.checkpoint).sort()).toEqual(["baseCommit", "bundleBytes", "bundleHash", "chunkCount", "commit", "createdAt", "ref", "sequence"]);
      await grace.next("workspace.checkpoint.complete", (message) => message.sequence === 2);
      expect(requests).toEqual([{ sequence: 1, windowed: true }, { sequence: 2, windowed: false }]);
      expect(grace.messages.filter((message) => message.type === "room.error")).toEqual([]);
    });
  });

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

  it("starts people it doesn't recognise as viewers once the host stopped someone from prompting, until that is undone", async () => {
    const onWarning = vi.fn();
    const { room, join } = await setUp({ onWarning });
    const capabilities = async (client: Client) => { const { selfId } = await client.welcome; return room.participants().find((participant) => participant.id === selfId)?.capabilities; };
    const friend = newRejoinIdentity(), mal = newRejoinIdentity();
    const known = await join("Grace", undefined, undefined, { rejoin: friend });
    const target = await join("Mal", undefined, undefined, { rejoin: mal });
    const { selfId } = await target.welcome;
    expect(room.newcomersView()).toBe(false);
    expect(room.setParticipantCapabilities(selfId, ["viewer"]).warning).toMatch(/^Mal can't prompt any more\..*start as viewers.*\/allow-newcomers/);
    // Taking another role away says it no second time.
    expect(room.setParticipantCapabilities(selfId, [])).toEqual({});

    // The same person under their own key, then under fresh ones.
    for (const rejoin of [mal, newRejoinIdentity(), newRejoinIdentity()]) {
      target.socket.terminate();
      const back = await join("Mal", undefined, undefined, { rejoin });
      expect(await capabilities(back)).not.toContain("prompter");
      back.send({ type: "prompt.submit", promptId: "m", text: "Let me in" });
      expect((await back.next("room.error")).message).toBe(roleRefusal("prompter"));
      back.socket.terminate();
      await vi.waitFor(() => expect(room.participants().filter((participant) => participant.name === "Mal")).toHaveLength(0));
    }
    expect(onWarning.mock.calls.filter(([text]) => /^Mal is new to this room and joined as a viewer.*\/grant [0-9a-f]{8} prompter/.test(text as string))).toHaveLength(2);

    // Whoever the room recognises comes back as they were, and a viewer invite's guest is nothing to report.
    known.socket.terminate();
    expect(await capabilities(await join("Grace", undefined, undefined, { rejoin: friend }))).toEqual(["viewer", "prompter"]);
    const reported = onWarning.mock.calls.length;
    await join("Watcher", "viewer");
    expect(onWarning.mock.calls).toHaveLength(reported);

    // A restarted host keeps it.
    expect(room.snapshot().demoted).toEqual([selfId]);
    expect(room.allowNewcomers()).toEqual({ allowed: true });
    expect(room.allowNewcomers()).toEqual({ allowed: false });
    expect(room.snapshot()).not.toHaveProperty("demoted");
    expect(await capabilities(await join("Newcomer"))).toEqual(["viewer", "prompter"]);
  });

  it("holds whoever was away when the host stopped someone from prompting, who may be that person under another key", async () => {
    const onWarning = vi.fn();
    const { room, join } = await setUp({ onWarning });
    const second = newRejoinIdentity(), here = newRejoinIdentity(), decided = newRejoinIdentity();
    const leave = async (client: Client) => { const { selfId } = await client.welcome; client.socket.terminate(); await vi.waitFor(() => expect(room.participants().some(({ id }) => id === selfId)).toBe(false)); return selfId; };
    const capabilities = async (client: Client) => { const { selfId, participants } = await client.welcome; return participants.find(({ id }) => id === selfId)?.capabilities; };
    await leave(await join("Mallory", undefined, undefined, { rejoin: second }));
    const chosen = await join("Lin", undefined, undefined, { rejoin: decided });
    room.setParticipantCapabilities((await chosen.welcome).selfId, ["viewer", "prompter", "reviewer"]);
    await leave(chosen);
    const grace = await join("Grace", undefined, undefined, { rejoin: here });
    const { selfId } = await (await join("Mal")).welcome;
    room.setParticipantCapabilities(selfId, ["viewer"]);

    const back = await join("Mallory", undefined, undefined, { rejoin: second });
    expect(await capabilities(back)).toEqual(["viewer"]);
    expect(onWarning).toHaveBeenLastCalledWith(expect.stringMatching(/^Mallory is back as a viewer, because you stopped someone from prompting.*\/grant [0-9a-f]{8} prompter/));
    // Whoever was here at the time, or has their roles from the host, comes back as they were.
    await leave(grace);
    expect(await capabilities(await join("Grace", undefined, undefined, { rejoin: here }))).toEqual(["viewer", "prompter"]);
    expect(await capabilities(await join("Lin", undefined, undefined, { rejoin: decided }))).toEqual(["viewer", "prompter", "reviewer"]);
  });

  it("gives the role back to those here who started as viewers, once newcomers can prompt again", async () => {
    const onWarning = vi.fn();
    const { room, join } = await setUp({ onWarning });
    const rejoin = newRejoinIdentity(), watching = newRejoinIdentity();
    const roles = (id: string) => room.participants().find((participant) => participant.id === id)?.capabilities;
    const leave = async (client: Client) => { const { selfId } = await client.welcome; client.socket.terminate(); await vi.waitFor(() => expect(roles(selfId)).toBeUndefined()); return selfId; };
    const lin = await leave(await join("Lin", undefined, undefined, { rejoin }));
    const zed = await leave(await join("Zed", undefined, undefined, { rejoin: watching }));
    const mal = (await (await join("Mal")).welcome).selfId;
    room.setParticipantCapabilities(mal, ["viewer"]);

    // Back twice as a viewer, the host is told once.
    await leave(await join("Lin", undefined, undefined, { rejoin }));
    const back = await join("Lin", undefined, undefined, { rejoin });
    const grace = await join("Grace"), graceId = (await grace.welcome).selfId;
    const watcher = (await (await join("Watcher", "viewer")).welcome).selfId;
    expect([lin, graceId, watcher].map(roles)).toEqual([["viewer"], ["viewer"], ["viewer"]]);
    expect(onWarning.mock.calls.filter(([text]) => /^Lin is back as a viewer/.test(text as string))).toHaveLength(1);

    expect(room.allowNewcomers()).toEqual({ allowed: true });
    expect([lin, graceId, watcher, mal].map(roles)).toEqual([["viewer", "prompter"], ["viewer", "prompter"], ["viewer"], ["viewer"]]);
    await back.next("participant.capabilities", (message) => message.participantId === lin && message.capabilities.includes("prompter"));
    await join("Zed", undefined, undefined, { rejoin: watching });
    expect(roles(zed)).toEqual(["viewer", "prompter"]);

    // So does giving the role back to the last person it was taken from.
    room.setParticipantCapabilities(graceId, ["viewer"]);
    const late = (await (await join("Late")).welcome).selfId;
    expect(roles(late)).toEqual(["viewer"]);
    room.setParticipantCapabilities(graceId, ["viewer", "prompter"]);
    expect(roles(late)).toEqual(["viewer", "prompter"]);
  });

  it("changes the roles of someone who has left, for when they come back", async () => {
    const { room, join } = await setUp();
    const rejoin = newRejoinIdentity();
    const grace = await join("Grace", undefined, undefined, { rejoin });
    const { selfId } = await grace.welcome;
    room.setParticipantCapabilities(selfId, ["viewer", "prompter", "reviewer"]);
    expect(room.awayParticipants()).toEqual([]);
    grace.socket.terminate();
    await vi.waitFor(() => expect(room.awayParticipants()).toEqual([{ id: selfId, name: "Grace", capabilities: ["viewer", "prompter", "reviewer"] }]));
    expect(room.setParticipantCapabilities(selfId, ["viewer"]).warning).toContain("Grace can't prompt any more");
    expect(room.awayParticipants()).toEqual([{ id: selfId, name: "Grace", capabilities: ["viewer"] }]);
    expect(room.newcomersView()).toBe(true);
    const back = await (await join("Grace", undefined, undefined, { rejoin })).welcome;
    expect(back.participants.find(({ id }) => id === selfId)?.capabilities).toEqual(["viewer"]);
    expect(() => room.setParticipantCapabilities("nobody", ["viewer"])).toThrow("no longer connected");
    // Someone away who starts as a viewer is listed too, so the host can give them the role.
    const lin = newRejoinIdentity(), left = await join("Lin", undefined, undefined, { rejoin: lin }), linId = (await left.welcome).selfId;
    left.socket.terminate();
    await vi.waitFor(() => expect(room.awayParticipants()).toEqual([{ id: linId, name: "Lin", capabilities: ["viewer"] }]));
    room.setParticipantCapabilities(linId, ["viewer", "prompter"]);
    expect((await (await join("Lin", undefined, undefined, { rejoin: lin })).welcome).participants.find(({ id }) => id === linId)?.capabilities).toEqual(["viewer", "prompter"]);
  });

  it("lets newcomers prompt again once the host gives the role back to whoever lost it", async () => {
    const { room, join } = await setUp();
    const { selfId } = await (await join("Mal")).welcome;
    room.setParticipantCapabilities(selfId, ["viewer"]);
    expect(room.newcomersView()).toBe(true);
    room.setParticipantCapabilities(selfId, ["viewer", "prompter"]);
    expect(room.newcomersView()).toBe(false);
    // Someone who only ever viewed lost nothing.
    const viewer = await (await join("Watcher", "viewer")).welcome;
    expect(room.setParticipantCapabilities(viewer.selfId, [])).toEqual({});
    expect(room.newcomersView()).toBe(false);
  });

  it("tells the host when a newcomer may be someone who used up their prompts, and only then", async () => {
    const onWarning = vi.fn();
    const { join } = await setUp({ promptLimit: 1, onWarning });
    const mal = await join("Mal");
    await join("Grace");
    expect(onWarning).not.toHaveBeenCalled();
    mal.send({ type: "prompt.submit", promptId: "m1", text: "One" });
    await mal.next("room.usage", (message) => message.usage.length === 1);
    // Also while they are still here: one person can be two people to the room.
    await join("Lin");
    await vi.waitFor(() => expect(onWarning).toHaveBeenCalledWith(expect.stringMatching(/^Lin is new to this room and has 1 prompt of their own\. If they are Mal, who is here and has run 1 prompt, you can stop them with \/revoke [0-9a-f]{8} prompter/)));
    mal.socket.terminate();
    const other = await join("Someone else");
    await vi.waitFor(() => expect(onWarning).toHaveBeenCalledWith(expect.stringMatching(/^Someone else is new to this room and has 1 prompt of their own\. If they are Mal, who left after 1 prompt.*\/revoke [0-9a-f]{8} prompter/)));
    other.send({ type: "prompt.submit", promptId: "o1", text: "Still theirs" });
    await other.next("prompt.queued", (message) => message.prompt.promptId === "o1");
  });

  it("replays the conversation to a late joiner, and only the gap to a reconnect", async () => {
    const { room, join } = await setUp();
    room.submitHostPrompt("Fix the parser");
    room.publishAgentEvent({ type: "turn.started", threadId: "t", turnId: "turn-1" });
    room.publishAgentEvent({ type: "agent.message.delta", threadId: "t", turnId: "turn-1", itemId: "m1", text: "Look" });
    room.publishAgentEvent({ type: "agent.message.completed", threadId: "t", turnId: "turn-1", itemId: "m1", text: "Looking now" });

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

  it("gives a late joiner the current transient status after the history, and none once the turn ends", async () => {
    const { room, join } = await setUp();
    room.submitHostPrompt("Fix the parser");
    room.publishAgentEvent({ type: "turn.started", threadId: "t", turnId: "turn-1" });
    room.publishAgentEvent({ type: "agent.status", threadId: "t", turnId: "turn-1", kind: "warning", text: "Plan near its limit", tone: "warning" });
    room.publishAgentEvent({ type: "agent.status", threadId: "t", turnId: "turn-1", kind: "retrying", text: "Claude API 529 error", transient: true, until: Date.now() + 5_000 });

    const grace = await join("Grace", undefined, undefined, { history: {} });
    await grace.welcome;
    const history = await grace.next("room.history");
    const replayed = history.entries.map((entry) => entry.message.type === "agent.event" ? entry.message.event : entry.message.type);
    expect(replayed).toContainEqual(expect.objectContaining({ type: "agent.status", kind: "warning" }));
    expect(replayed).not.toContainEqual(expect.objectContaining({ kind: "retrying" }));
    const status = await grace.next("agent.event", (message) => message.event.type === "agent.status");
    expect(status.event).toMatchObject({ kind: "retrying", text: "Claude API 529 error", transient: true });
    expect(status.seq).toBeUndefined();

    room.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: "turn-1", status: "completed" });
    const lin = await join("Lin", undefined, undefined, { history: {} });
    await lin.welcome;
    await lin.next("room.history");
    room.publishAgentEvent({ type: "workspace.undoable", turnId: null });
    await lin.next("agent.event", (message) => message.event.type === "workspace.undoable");
    // Messages arrive in order, so a status sent after the history would be here by now.
    expect(lin.messages.some((message) => message.type === "agent.event" && message.event.type === "agent.status")).toBe(false);
  });

  it("negotiates versions and features: welcome.host, each participant's version, and unknown features", async () => {
    const { join } = await setUp({ hostVersion: "0.5.0" });
    const grace = await join("Grace", undefined, undefined, { client: { version: "0.5.1-beta.1", features: ["some-future-feature-v9"] } });
    expect((await grace.welcome).host).toEqual({ version: "0.5.0", features: ["prompt-images-v1", "revert-hunk-v1", "rewind-v1", "rewind-conversation-v1", "plan-feedback-v1"] });
    expect((await grace.welcome).participants.find((participant) => participant.name === "Grace")).toMatchObject({ version: "0.5.1-beta.1", protocolCapabilities: [] });
    const lin = await join("Lin", undefined, undefined, { protocolCapabilities: ["agent-config-v1"], client: { version: "0.5.0" } });
    expect((await grace.next("participant.joined")).participant).toMatchObject({ name: "Lin", version: "0.5.0", protocolCapabilities: ["agent-config-v1"] });
    // A v0.4.18 hello carries no `client`: admitted as before, with no version to show.
    const old = await join("Old", undefined, undefined, { editHello: asV0418 });
    expect((await old.welcome).participants.find((participant) => participant.name === "Old")).not.toHaveProperty("version");
    expect((await lin.next("participant.joined")).participant.name).toBe("Old");
  });

  it("tells a newer client its message type is unknown here, and a malformed known one that it is invalid", async () => {
    const { join } = await setUp();
    const grace = await join("Grace");
    grace.send({ type: "agent.status.request" } as unknown as RoomClientMessage);
    expect((await grace.next("room.error")).message).toBe("This room's host runs an older MultiCode and can't do that yet.");
    grace.send({ type: "prompt.submit", promptId: "p1" } as unknown as RoomClientMessage);
    expect((await grace.next("room.error")).message).toBe("Invalid room message");
  });

  it("warns the host when granting review to a client that can't send decision digests", async () => {
    const warnings: string[] = [];
    const { room, join } = await setUp({ onWarning: (message) => { warnings.push(message); } });
    const old = await join("Old", undefined, undefined, { editHello: asV0418 });
    const grace = await join("Grace");
    room.setParticipantCapabilities((await grace.welcome).selfId, ["viewer", "prompter", "reviewer"]);
    room.setParticipantCapabilities((await old.welcome).selfId, ["viewer", "prompter", "reviewer"]);
    // Only a new grant warns.
    room.setParticipantCapabilities((await old.welcome).selfId, ["viewer", "reviewer"]);
    expect(warnings).toEqual(["Old runs an older MultiCode and can't approve or answer until they update."]);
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
    expect((await grace.next("room.usage", (message) => message.usage[0]?.tokens === 1_500)).usage).toMatchObject([{ name: "Grace", prompts: 1, tokens: 1_500, costUsd: 0.25 }]);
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

  describe("the queue holds when prompts can't run", () => {
    const notice = (client: Client, kind: string) => client.next("agent.event", (message) => message.event.type === "agent.status" && message.event.kind === kind);

    it("holds every queued prompt once the agent exits, without counting any", async () => {
      const { room, calls, join } = await setUp();
      const grace = await join("Grace");
      grace.send({ type: "prompt.submit", promptId: "g1", text: "First" });
      await grace.next("prompt.started");
      grace.send({ type: "prompt.submit", promptId: "g2", text: "Second" });
      grace.send({ type: "prompt.submit", promptId: "g3", text: "Third" });
      await grace.next("prompt.queued", (message) => message.prompt.promptId === "g3");
      room.publishAgentEvent({ type: "turn.started", threadId: "t", turnId: "turn-1" });
      room.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: "turn-1", status: "process-exited" });
      room.publishAgentEvent({ type: "agent.exited", exitCode: 1, signal: null });
      const held = await notice(grace, "queue-paused");
      expect(held.event).toMatchObject({ tone: "warning" });
      expect((held.event as { text: string }).text).toMatch(/The 2 queued prompts wait.*restarts the room/);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(calls.prompts.map((prompt) => prompt.promptId)).toEqual(["g1"]);
      expect(room.queueHoldState()).toEqual({ reason: "agent-exited" });
      expect(room.resumeQueue()).toMatchObject({ resumed: false, reason: expect.stringMatching(/agent has stopped/) });
      expect(room.usageReport().usage).toMatchObject([{ name: "Grace", prompts: 1, tokens: 0 }]);
      // A restarted agent picks the queue up again.
      room.publishAgentEvent({ type: "agent.started", threadId: "t" });
      await notice(grace, "queue-resumed");
      await grace.next("prompt.started", (message) => message.prompt.promptId === "g2");
    });

    it("pauses on a usage limit, resumes when it resets, and lets the host resume sooner", async () => {
      const { room, calls, join } = await setUp();
      const grace = await join("Grace");
      grace.send({ type: "prompt.submit", promptId: "g1", text: "First" });
      await grace.next("prompt.started");
      grace.send({ type: "prompt.submit", promptId: "g2", text: "Second" });
      await grace.next("prompt.queued");
      room.publishAgentEvent({ type: "turn.started", threadId: "t", turnId: "turn-1" });
      room.publishAgentEvent(agentStatus("t", "rate-limited", "Claude usage limit reached", { turnId: "turn-1", transient: true, tone: "warning", until: Date.now() + 300 }));
      room.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: "turn-1", status: "error_during_execution" });
      expect(((await notice(grace, "queue-paused")).event as { text: string }).text).toMatch(/usage limit was reached.*The queue starts again in about a minute, or sooner if the host resumes it\./);
      expect(calls.prompts).toHaveLength(1);
      expect((await notice(grace, "queue-resumed")).event).toMatchObject({ text: "The usage limit has reset, so the queue is running again." });
      await grace.next("prompt.started", (message) => message.prompt.promptId === "g2");

      // With no reset time, MultiCode tries again later, and the host can resume sooner.
      room.publishAgentEvent(agentStatus("t", "rate-limited", "Codex usage limit reached", { transient: true, tone: "warning" }));
      room.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: "turn-2", status: "failed" });
      expect(((await notice(grace, "queue-paused")).event as { text: string }).text).toMatch(/tries the queue again in about 5 minutes in case the limit has lifted, or sooner if the host resumes it\./);
      grace.send({ type: "prompt.submit", promptId: "g3", text: "Third" });
      await grace.next("prompt.queued");
      expect(room.resumeQueue()).toEqual({ resumed: true });
      expect((await notice(grace, "queue-resumed")).event).toMatchObject({ text: "Ada resumed the queue." });
      await grace.next("prompt.started", (message) => message.prompt.promptId === "g3");
      expect(room.resumeQueue()).toMatchObject({ resumed: false });
    });

    it("pauses the queue once the room spends its cap, and runs it again when the host raises or removes it", async () => {
      const { room, calls, join } = await setUp();
      const grace = await join("Grace");
      room.setSpendLimit(1);
      expect(((await notice(grace, "spend-limit")).event as { text: string }).text).toBe("The host set the room's spending cap to $1.00 (≈$0.00 spent so far). The queue pauses once the agent's cost estimate reaches it.");
      expect(room.usageReport().spendLimitUsd).toBe(1);
      grace.send({ type: "prompt.submit", promptId: "g1", text: "First" });
      await grace.next("prompt.started");
      grace.send({ type: "prompt.submit", promptId: "g2", text: "Second" });
      await grace.next("prompt.queued", (message) => message.prompt.promptId === "g2");
      room.publishAgentEvent({ type: "turn.started", threadId: "t", turnId: "turn-1" });
      room.publishAgentEvent({ type: "turn.usage", threadId: "t", turnId: "turn-1", tokens: 100, costUsd: 1.25 });
      expect(((await notice(grace, "queue-paused")).event as { text: string }).text).toBe("The room has spent its cap (≈$1.25 of $1.00), so the queue is paused. The queued prompt waits. The host can raise or remove the spending cap to carry on.");
      room.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: "turn-1", status: "completed" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(calls.prompts.map((prompt) => prompt.promptId)).toEqual(["g1"]);
      expect(room.queueHoldState()).toEqual({ reason: "spend-limit" });
      // Only the host's cap lifts it: resuming refuses, and a usage limit resetting does not start the queue.
      expect(room.resumeQueue()).toMatchObject({ resumed: false, reason: expect.stringMatching(/spent its cap of \$1\.00.*Raise or remove the spending cap/) });
      room.publishAgentEvent(agentStatus("t", "rate-limited", "Claude usage limit reached", { transient: true, tone: "warning", until: Date.now() + 60_000 }));
      expect(room.queueHoldState()).toEqual({ reason: "spend-limit" });
      // A cap the room is still over keeps it paused; one above what it spent runs the queue.
      room.setSpendLimit(1.2);
      await notice(grace, "spend-limit");
      expect(room.queueHoldState()).toEqual({ reason: "spend-limit" });
      room.setSpendLimit(2);
      await notice(grace, "spend-limit");
      expect((await notice(grace, "queue-resumed")).event).toMatchObject({ text: "The room is under its spending cap again, so the queue is running again." });
      await grace.next("prompt.started", (message) => message.prompt.promptId === "g2");
      expect(room.usageReport().spendLimitUsd).toBe(2);
      room.setSpendLimit(null);
      expect(((await notice(grace, "spend-limit")).event as { text: string }).text).toBe("The host removed the room's spending cap.");
      expect(room.usageReport()).not.toHaveProperty("spendLimitUsd");
    });

    it("holds a queue the room's cap was already spent for before a prompt starts", async () => {
      const { room, calls, join } = await setUp();
      const grace = await join("Grace");
      grace.send({ type: "prompt.submit", promptId: "g1", text: "First" });
      await grace.next("prompt.started");
      room.publishAgentEvent({ type: "turn.started", threadId: "t", turnId: "turn-1" });
      room.publishAgentEvent({ type: "turn.usage", threadId: "t", turnId: "turn-1", tokens: 100, costUsd: 3 });
      room.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: "turn-1", status: "completed" });
      room.setSpendLimit(2);
      expect(((await notice(grace, "queue-paused")).event as { text: string }).text).toMatch(/^The room has spent its cap \(≈\$3\.00 of \$2\.00\), so the queue is paused\. New prompts wait in the queue\./);
      grace.send({ type: "prompt.submit", promptId: "g2", text: "Second" });
      await grace.next("prompt.queued", (message) => message.prompt.promptId === "g2");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(calls.prompts.map((prompt) => prompt.promptId)).toEqual(["g1"]);
    });

    it("says nothing more when the reset timer fires a little before the reset time", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const { room, calls, join } = await setUp();
        const grace = await join("Grace");
        grace.send({ type: "prompt.submit", promptId: "g1", text: "First" });
        await grace.next("prompt.started");
        grace.send({ type: "prompt.submit", promptId: "g2", text: "Second" });
        await grace.next("prompt.queued", (message) => message.prompt.promptId === "g2");
        room.publishAgentEvent(agentStatus("t", "rate-limited", "Claude usage limit reached", { transient: true, tone: "warning", until: Date.now() + 60_000 }));
        room.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: "turn-1", status: "failed" });
        await notice(grace, "queue-paused");
        // Windows timers can fire a little early: the clock still reads before the reset when the timer runs.
        vi.setSystemTime(Date.now() - 1_000);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(room.queueHoldState()).toMatchObject({ reason: "rate-limited" });
        await vi.advanceTimersByTimeAsync(1_000);
        expect((await notice(grace, "queue-resumed")).event).toMatchObject({ text: "The usage limit has reset, so the queue is running again." });
        await grace.next("prompt.started", (message) => message.prompt.promptId === "g2");
        expect(calls.prompts.map((prompt) => prompt.promptId)).toEqual(["g1", "g2"]);
        expect(grace.messages.filter((message) => message.type === "agent.event" && message.event.type === "agent.status" && message.event.kind === "queue-paused")).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("tries again after a usage limit with no reset time, waiting longer while it holds", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const { room, calls, join } = await setUp();
        const grace = await join("Grace");
        grace.send({ type: "prompt.submit", promptId: "g1", text: "First" });
        await grace.next("prompt.started");
        grace.send({ type: "prompt.submit", promptId: "g2", text: "Second" });
        await grace.next("prompt.queued", (message) => message.prompt.promptId === "g2");
        // A reset time already past by this host's clock counts as none.
        room.publishAgentEvent(agentStatus("t", "rate-limited", "Claude usage limit reached", { transient: true, tone: "warning", until: Date.now() - 1_000 }));
        room.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: "turn-1", status: "failed" });
        expect(((await notice(grace, "queue-paused")).event as { text: string }).text).toMatch(/tries the queue again in about 5 minutes/);
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect((await notice(grace, "queue-resumed")).event).toMatchObject({ text: "Trying the queue again in case the usage limit has lifted." });
        await grace.next("prompt.started", (message) => message.prompt.promptId === "g2");
        expect(calls.prompts.map((prompt) => prompt.promptId)).toEqual(["g1", "g2"]);
        // Still limited: the next wait is twice as long.
        room.publishAgentEvent(agentStatus("t", "rate-limited", "Codex usage limit reached", { transient: true, tone: "warning" }));
        room.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: "turn-2", status: "failed" });
        expect(((await notice(grace, "queue-paused")).event as { text: string }).text).toMatch(/tries the queue again in about 10 minutes/);
      } finally {
        vi.useRealTimers();
      }
    });

    it("holds the queue when a turn ends because the agent's process failed, even with no exit event", async () => {
      const { room, calls, join } = await setUp();
      const grace = await join("Grace");
      grace.send({ type: "prompt.submit", promptId: "g1", text: "First" });
      await grace.next("prompt.started");
      grace.send({ type: "prompt.submit", promptId: "g2", text: "Second" });
      await grace.next("prompt.queued", (message) => message.prompt.promptId === "g2");
      // Codex's stdin failing without an exit settles the turn as process-exited and sends no agent.exited.
      room.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: "turn-1", status: "process-exited" });
      expect(((await notice(grace, "queue-paused")).event as { text: string }).text).toMatch(/The queued prompt waits.*restarts the room/);
      expect(room.queueHoldState()).toEqual({ reason: "agent-exited" });
      expect(room.resumeQueue()).toMatchObject({ resumed: false, reason: expect.stringMatching(/agent has stopped/) });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(calls.prompts.map((prompt) => prompt.promptId)).toEqual(["g1"]);
    });

    it("keeps running after an ordinary failed or stopped turn", async () => {
      const { room, join } = await setUp();
      const grace = await join("Grace");
      grace.send({ type: "prompt.submit", promptId: "g1", text: "First" });
      await grace.next("prompt.started");
      grace.send({ type: "prompt.submit", promptId: "g2", text: "Second" });
      await grace.next("prompt.queued");
      room.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: "turn-1", status: "interrupted" });
      await grace.next("prompt.started", (message) => message.prompt.promptId === "g2");
      expect(room.queueHoldState()).toBeUndefined();
    });
  });

  it("hands a prompt's images to the agent alone, telling the room only what is attached", async () => {
    const taken: Array<{ promptId: string; images?: unknown }> = [];
    const { room, join } = await setUp({ onPrompt: async (prompt, images) => { taken.push({ promptId: prompt.promptId, images }); } });
    room.submitHostPrompt("Running");
    const grace = await join("Grace");
    const lin = await join("Lin");
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString("base64");
    grace.send({ type: "prompt.submit", promptId: "g1", text: "This screen", images: [{ mediaType: "image/png", data: png }] });
    const queued = await lin.next("prompt.queued", (message) => message.prompt.promptId === "g1");
    expect(queued.prompt.attachments).toEqual([{ kind: "image", mediaType: "image/png", bytes: 12 }]);
    expect(JSON.stringify(queued)).not.toContain(png);
    // A file that isn't the image it claims to be never reaches the agent.
    grace.send({ type: "prompt.submit", promptId: "g2", text: "Fake", images: [{ mediaType: "image/jpeg", data: png }] });
    expect((await grace.next("room.error")).message).toBe("An attached image isn't the kind of image it says it is");
    room.publishAgentEvent({ type: "turn.started", threadId: "t", turnId: "turn-1" });
    room.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: "turn-1", status: "completed" });
    await vi.waitFor(() => expect(taken.map((call) => call.promptId)).toContain("g1"));
    expect(taken.find((call) => call.promptId === "g1")?.images).toEqual([{ mediaType: "image/png", data: png }]);
    expect(room.snapshot().queue).toEqual([]);
  });

  it("hands the host's own prompt's images to the agent, telling the room only what is attached", async () => {
    const taken: Array<{ promptId: string; images?: unknown }> = [];
    const { room, join } = await setUp({ onPrompt: async (prompt, images) => { taken.push({ promptId: prompt.promptId, images }); } });
    const grace = await join("Grace");
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString("base64");
    const promptId = room.submitHostPrompt("This screen", {}, [{ mediaType: "image/png", data: png }]);
    const queued = await grace.next("prompt.queued", (message) => message.prompt.promptId === promptId);
    expect(queued.prompt.attachments).toEqual([{ kind: "image", mediaType: "image/png", bytes: 12 }]);
    expect(JSON.stringify(queued)).not.toContain(png);
    await vi.waitFor(() => expect(taken).toEqual([{ promptId, images: [{ mediaType: "image/png", data: png }] }]));
  });

  it("counts a prompt only once the agent takes it", async () => {
    let refuse = true;
    const { room, join } = await setUp({ onPrompt: async () => { if (refuse) throw new Error("adapter is not started"); } });
    const grace = await join("Grace", undefined, { name: "Grace Hopper", email: "grace@example.com" });
    room.setPromptLimit(1);
    grace.send({ type: "prompt.submit", promptId: "g1", text: "Refused" });
    await grace.next("prompt.started", (message) => message.prompt.promptId === "g1");
    expect((await grace.next("room.error")).message).toMatch(/Could not start prompt: adapter is not started/);
    // Clients were told it started, so they are told it is gone: nothing else would clear "working".
    await grace.next("prompt.removed", (message) => message.promptId === "g1");
    expect(room.usageReport().usage).toEqual([]);
    expect(room.promptHistory()).toEqual([]);
    refuse = false;
    grace.send({ type: "prompt.submit", promptId: "g2", text: "Taken" });
    await grace.next("prompt.started", (message) => message.prompt.promptId === "g2");
    await vi.waitFor(() => expect(room.usageReport().usage).toMatchObject([{ name: "Grace", prompts: 1, tokens: 0 }]));
  });

  it("counts the prompt limit by person: sharing or changing a name neither costs nor gives an allowance", async () => {
    const { room, join } = await setUp({ promptLimit: 1 });
    const rejoin = newRejoinIdentity();
    const ada = await join("Grace", undefined, undefined, { rejoin });
    ada.send({ type: "prompt.submit", promptId: "a1", text: "One" });
    await ada.next("prompt.started");
    // Someone else who goes by the same name still has theirs.
    const other = await join("grace");
    other.send({ type: "prompt.submit", promptId: "b1", text: "Mine" });
    await other.next("prompt.queued", (message) => message.prompt.promptId === "b1");
    // The same person under another name has none left.
    const renamed = await join("Lin", undefined, undefined, { rejoin });
    renamed.send({ type: "prompt.submit", promptId: "a2", text: "Two" });
    expect((await renamed.next("room.error")).message).toMatch(/limit of 1 prompt per participant/);
    expect(room.usageReport().usage).toEqual([expect.objectContaining({ name: "Grace", participants: [expect.objectContaining({ id: (await ada.welcome).selfId, prompts: 1 })] })]);
  });

  it("shows who changed someone else's queued prompt, and counts it as theirs", async () => {
    const { room, calls, join } = await setUp({ promptLimit: 2 });
    const grace = await join("Grace", undefined, { name: "Grace Hopper", email: "grace@example.com" });
    const lin = await join("Lin", undefined, { name: "Lin", email: "lin@example.com" });
    const linId = (await lin.welcome).selfId;
    room.submitHostPrompt("Busy");
    await grace.next("prompt.started");
    grace.send({ type: "prompt.submit", promptId: "g1", text: "Fix the parser" });
    await lin.next("prompt.queued", (message) => message.prompt.promptId === "g1");
    // Saving it unchanged, or its author changing it, credits no one else.
    lin.send({ type: "prompt.update", promptId: "g1", text: "Fix the parser" });
    expect((await lin.next("prompt.updated")).prompt).not.toHaveProperty("editedBy");
    grace.send({ type: "prompt.update", promptId: "g1", text: "Fix the parser, please" });
    expect((await lin.next("prompt.updated")).prompt).not.toHaveProperty("editedBy");

    for (const text of ["Delete the parser", "Delete the parser now"]) {
      lin.send({ type: "prompt.update", promptId: "g1", text });
      expect((await grace.next("prompt.updated", (message) => message.prompt.text === text)).prompt).toMatchObject({ participantName: "Grace", editedBy: [{ participantId: linId, participantName: "Lin" }] });
    }
    const told = (message: RoomServerMessage) => message.type === "agent.event" && message.event.type === "agent.status" && message.event.kind === "prompt-edited";
    await vi.waitFor(() => expect(grace.messages.filter(told)).toHaveLength(1));
    expect(grace.messages.find(told)).toMatchObject({ event: { text: "Lin edited Grace's queued prompt." } });

    // It takes one of Lin's two prompts, not Grace's: the next edit past Lin's limit is refused.
    lin.send({ type: "prompt.submit", promptId: "l1", text: "Lin's own" });
    await lin.next("prompt.queued", (message) => message.prompt.promptId === "l1");
    for (const promptId of ["g2", "g3"]) grace.send({ type: "prompt.submit", promptId, text: promptId });
    await lin.next("prompt.queued", (message) => message.prompt.promptId === "g3");
    lin.send({ type: "prompt.update", promptId: "g2", text: "Lin's third" });
    expect((await lin.next("room.error")).message).toMatch(/limit of 2 prompts per participant/);

    room.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: "t1", status: "completed" });
    await vi.waitFor(() => expect(room.promptHistory()).toHaveLength(2));
    expect(calls.prompts[1]).toMatchObject({ text: "Delete the parser now", editedBy: [{ participantName: "Lin" }] });
    expect(room.promptHistory()[1]).toEqual({ name: "Grace", text: "Delete the parser now", author: { name: "Grace Hopper", email: "grace@example.com" }, editors: [{ name: "Lin", author: { name: "Lin", email: "lin@example.com" } }] });
    expect(room.usageReport().usage.find((entry) => entry.name === "Lin")).toMatchObject({ prompts: 1, participants: [{ id: linId }] });
  });

  it("removes the waiting prompts of someone who may no longer prompt, and tells the room", async () => {
    const { room, calls, join } = await setUp();
    const grace = await join("Grace"), mal = await join("Mal", undefined, undefined, { rejoin: newRejoinIdentity() });
    const malId = (await mal.welcome).selfId;
    room.submitHostPrompt("Busy");
    for (const promptId of ["m1", "m2", "m3"]) mal.send({ type: "prompt.submit", promptId, text: promptId });
    await grace.next("prompt.queued", (message) => message.prompt.promptId === "m3");
    // Grace wrote what this one says now, so it is hers.
    grace.send({ type: "prompt.update", promptId: "m3", text: "What Grace wants" });
    await grace.next("prompt.updated");
    mal.socket.terminate();
    await vi.waitFor(() => expect(room.participants()).toHaveLength(1));
    room.setParticipantCapabilities(malId, ["viewer"]);
    for (const promptId of ["m1", "m2"]) await grace.next("prompt.removed", (message) => message.promptId === promptId);
    await grace.next("agent.event", (message) => message.event.type === "agent.status" && message.event.text === "Mal can't prompt any more, so their 2 queued prompts were removed.");
    room.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: "t1", status: "completed" });
    await vi.waitFor(() => expect(calls.prompts.map((prompt) => prompt.text)).toEqual(["Busy", "What Grace wants"]));
  });

  it("takes no prompt again under the id of one that ran before a restart", async () => {
    const { room, join } = await setUp();
    const grace = await join("Grace");
    grace.send({ type: "prompt.submit", promptId: "p1", text: "Looks harmless" });
    await vi.waitFor(() => expect(room.promptHistory()).toHaveLength(1));
    grace.socket.terminate();
    await vi.waitFor(() => expect(room.participants()).toEqual([]));
    const { promptIds, ...older } = room.snapshot();
    expect(promptIds).toEqual(["p1"]);
    expect(older.names).toEqual(["Grace"]);
    // From the saved ids, also once the conversation has dropped the prompt, or from the conversation of a room saved before them.
    for (const restore of [{ ...older, transcript: { ...older.transcript, entries: [] }, promptIds: ["p1"] }, older]) {
      const again = await setUp({ restore });
      const back = await again.join("Grace");
      back.send({ type: "prompt.submit", promptId: "p1", text: "Something else" });
      expect((await back.next("room.error")).message).toBe("That prompt was already submitted");
      expect(again.room.names()).toEqual(["Grace"]);
    }
  });

  it("runs a restored prompt only when its owner may still prompt", async () => {
    const { room: first } = await setUp();
    const prompt = (promptId: string, participantId: string) => ({ promptId, participantId, participantName: participantId, text: promptId, submittedAt: new Date().toISOString() });
    const restore = {
      ...first.snapshot(),
      queue: [prompt("no", "stopped"), prompt("gone", "forgotten"), prompt("yes", "known")],
      returning: [["a", { id: "stopped", capabilities: ["viewer" as const] }], ["b", { id: "known", capabilities: ["viewer" as const, "prompter" as const] }]] as RoomHostSnapshot["returning"],
      demoted: ["stopped", "forgotten"],
    };
    const { room, calls } = await setUp({ restore });
    room.startDispatch();
    await vi.waitFor(() => expect(calls.prompts.map(({ promptId }) => promptId)).toEqual(["yes"]));
  });

  it("holds a waiting prompt to the limit as it is when its turn comes, and to its owner's roles", async () => {
    const { room, calls, join } = await setUp();
    const grace = await join("Grace"), lin = await join("Lin");
    const linId = (await lin.welcome).selfId;
    room.setParticipantCapabilities(linId, ["viewer", "prompter", "reviewer"]);
    room.setPromptLimit(5);
    grace.send({ type: "prompt.submit", promptId: "g1", text: "g1" });
    await grace.next("prompt.started");
    for (const [who, promptId] of [[grace, "g2"], [lin, "l1"], [lin, "l2"]] as const) { who.send({ type: "prompt.submit", promptId, text: promptId }); await grace.next("prompt.queued", (message) => message.prompt.promptId === promptId); }
    room.setPromptLimit(1);
    const finish = () => room.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: "t1", status: "completed" });
    finish();
    // Grace has run hers; Lin reviews, so the limit isn't for her until she no longer does.
    expect((await grace.next("room.error")).message).toBe("Could not start prompt: Grace has reached the room's limit of 1 prompt per participant.");
    await grace.next("prompt.removed", (message) => message.promptId === "g2");
    await grace.next("prompt.started", (message) => message.prompt.promptId === "l1");
    room.setParticipantCapabilities(linId, ["viewer", "prompter"]);
    finish();
    await grace.next("prompt.removed", (message) => message.promptId === "l2");
    expect(calls.prompts.map(({ promptId }) => promptId)).toEqual(["g1", "l1"]);
  });

  it("keeps the queue and the roles as a handoff packed them, until it ends", async () => {
    const { room, join } = await setUp();
    const grace = await join("Grace");
    const { selfId } = await grace.welcome;
    room.holdForHandoff("The room is being handed to Lin.");
    grace.send({ type: "prompt.submit", promptId: "g1", text: "Waits" });
    await grace.next("prompt.queued");
    room.sealForHandoff();
    const packed = room.snapshot();
    for (const message of [{ type: "prompt.submit", promptId: "g2", text: "Late" }, { type: "prompt.update", promptId: "g1", text: "Changed" }, { type: "prompt.remove", promptId: "g1" }] as const) {
      grace.send(message);
      expect((await grace.next("room.error")).message).toMatch(/on its way to its new host/);
    }
    for (const change of [() => room.setParticipantCapabilities(selfId, ["viewer"]), () => room.allowNewcomers(), () => room.submitHostPrompt("Late")]) expect(change).toThrow(/on its way to its new host/);
    expect(room.snapshot()).toMatchObject({ queue: packed.queue, returning: packed.returning });
    // It didn't go through: the room carries on here.
    room.holdForHandoff(undefined);
    await grace.next("prompt.started", (message) => message.prompt.text === "Waits");
    room.setParticipantCapabilities(selfId, ["viewer"]);
    expect(room.newcomersView()).toBe(true);
    // Nothing to seal between handoffs.
    room.sealForHandoff();
    expect(room.allowNewcomers()).toEqual({ allowed: true });
  });

  it("stops what the agent does between turns: on a stop, and by itself once the cap is spent", async () => {
    let background = 1;
    const stops = vi.fn(() => background-- > 0);
    const { room, calls, join } = await setUp({ spendLimitUsd: 1, onStopBackground: stops });
    const grace = await join("Grace");
    grace.send({ type: "agent.interrupt.request" });
    expect((await grace.next("agent.interrupt.requested")).name).toBe("Grace");
    grace.send({ type: "agent.interrupt.request" });
    expect((await grace.next("room.error")).message).toBe("There is no active turn to stop");
    background = 1;
    room.noteHostInterrupt();
    expect((await grace.next("agent.interrupt.requested")).name).toBe("Ada");

    // Within the cap it goes on, and so does a turn that spends the rest of it.
    background = 1;
    stops.mockClear();
    grace.send({ type: "prompt.submit", promptId: "g1", text: "Start it" });
    await vi.waitFor(() => expect(calls.prompts).toHaveLength(1));
    room.publishAgentEvent({ type: "turn.usage", threadId: "t", turnId: "t1", tokens: 1, costUsd: 2 });
    expect(stops).not.toHaveBeenCalled();
    room.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: "t1", status: "completed" });
    await grace.next("agent.event", (message) => message.event.type === "agent.status" && message.event.kind === "background-stopped");
    expect(stops).toHaveBeenCalledOnce();
    // What starts by itself later is stopped too.
    background = 1;
    room.publishAgentEvent({ type: "agent.message.delta", threadId: "t", turnId: "own", itemId: "m", text: "The build" });
    await grace.next("agent.event", (message) => message.event.type === "agent.status" && message.event.kind === "background-stopped");
  });

  it("lets a stop reach a prompt the host is still preparing, which then counts for nobody", async () => {
    const waiting: Array<{ text: string; go: () => void }> = [], sent: string[] = [];
    const { room, join } = await setUp({ onPrompt: async (prompt, _images, stopped) => {
      await new Promise<void>((resolve) => { waiting.push({ text: prompt.text, go: resolve }); });
      if (stopped()) throw new PromptStoppedError();
      sent.push(prompt.text);
    } });
    const grace = await join("Grace"), lin = await join("Lin");
    for (const text of ["one", "two", "three"]) grace.send({ type: "prompt.submit", promptId: text, text });
    await grace.next("prompt.queued", (message) => message.prompt.text === "three");
    lin.send({ type: "agent.interrupt.request" });
    expect((await grace.next("agent.interrupt.requested")).name).toBe("Lin");
    waiting[0]!.go();
    await grace.next("prompt.removed", (message) => message.promptId === "one");
    await grace.next("prompt.started", (message) => message.prompt.text === "two");
    room.noteHostInterrupt();
    waiting[1]!.go();
    // A stop is for one prompt, not for the next.
    await grace.next("prompt.started", (message) => message.prompt.text === "three");
    waiting[2]!.go();
    await vi.waitFor(() => expect(sent).toEqual(["three"]));
    await vi.waitFor(() => expect(room.usageReport().usage).toMatchObject([{ name: "Grace", prompts: 1 }]));
    expect(grace.messages.filter((message) => message.type === "room.error")).toEqual([]);
  });

  it("says who removed or steered a prompt another person queued", async () => {
    const { room, join } = await setUp();
    const grace = await join("Grace"), lin = await join("Lin");
    room.submitHostPrompt("Busy");
    for (const promptId of ["g1", "g2", "g3"]) grace.send({ type: "prompt.submit", promptId, text: promptId });
    await lin.next("prompt.queued", (message) => message.prompt.promptId === "g3");
    grace.send({ type: "prompt.remove", promptId: "g1" });
    lin.send({ type: "prompt.remove", promptId: "g2" });
    lin.send({ type: "prompt.steer", promptId: "g3" });
    await grace.next("prompt.steered");
    await vi.waitFor(() => expect(grace.messages.flatMap((message) => message.type === "agent.event" && message.event.type === "agent.status" && message.event.kind === "prompt-edited" ? [message.event.text] : [])).toEqual(["Lin removed Grace's queued prompt.", "Lin sent Grace's queued prompt into the running turn."]));
  });

  it("takes no steer and no plan changes once the spending cap is spent, only answers", async () => {
    const steered: string[] = [], answered: unknown[] = [];
    const { room, join } = await setUp({ spendLimitUsd: 1, onSteer: async (prompt) => { steered.push(prompt.text); }, onApproval: async (_participant, requestId, decision, options) => { answered.push([requestId, decision, options.feedback]); } });
    const grace = await join("Grace");
    room.setParticipantCapabilities((await grace.welcome).selfId, ["viewer", "prompter", "reviewer"]);
    grace.send({ type: "prompt.submit", promptId: "g1", text: "One" });
    await grace.next("prompt.started");
    for (const promptId of ["g2", "g3"]) grace.send({ type: "prompt.submit", promptId, text: promptId });
    await grace.next("prompt.queued", (message) => message.prompt.promptId === "g3");
    grace.send({ type: "prompt.steer", promptId: "g2" });
    await grace.next("prompt.steered");
    room.publishAgentEvent({ type: "turn.started", threadId: "t", turnId: "t1" });
    room.publishAgentEvent({ type: "turn.usage", threadId: "t", turnId: "t1", tokens: 5, costUsd: 1.5 });
    grace.send({ type: "prompt.steer", promptId: "g3" });
    expect((await grace.next("room.error")).message).toMatch(/spent its cap of \$1\.00/);
    expect(steered).toEqual(["g2"]);

    room.publishAgentEvent({ type: "approval.requested", requestId: 1, approvalKind: "claude.tool", details: { title: "Plan", toolName: "ExitPlanMode", input: { plan: "1. Fix it" } } });
    const shown = await grace.next("agent.event", (message) => message.event.type === "approval.requested");
    if (shown.event.type !== "approval.requested") throw new Error("no request");
    const digest = decisionDigest(shown.event);
    grace.send({ type: "approval.resolve", requestId: 1, decision: "decline", feedback: "Do much more", digest });
    expect(await grace.next("room.error")).toMatchObject({ message: expect.stringMatching(/spent its cap/) as string, decision: { requestId: 1 } });
    grace.send({ type: "approval.resolve", requestId: 1, decision: "decline", digest });
    await vi.waitFor(() => expect(answered).toEqual([[1, "decline", undefined]]));
    room.setSpendLimit(null);
    expect(room.spendRefusal()).toBeUndefined();
  });

  it("broadcasts a settings change and an acknowledgement once, not each time they are repeated", async () => {
    const { room, join } = await setUp();
    const grace = await join("Grace"), lin = await join("Lin", "viewer", undefined, { protocolCapabilities: ["workspace-mirror-v1"] });
    room.announceWorkspaceCheckpoint({ sequence: 1, commit: "a".repeat(40) } as Parameters<RoomHost["announceWorkspaceCheckpoint"]>[0]);
    for (let index = 0; index < 5; index += 1) lin.send({ type: "workspace.ack", sequence: 1, commit: "a".repeat(40) });
    // An unchanged setting is answered to whoever sent it, and to no one else.
    const configs = (client: Client) => client.messages.filter((message) => message.type === "agent.config").length;
    const before = configs(lin);
    for (let index = 0; index < 21; index += 1) grace.send({ type: "agent.settings.update", model: "m1", effort: "high" });
    expect((await grace.next("room.error")).message).toMatch(/Slow down/);
    expect(configs(grace)).toBeGreaterThanOrEqual(20);
    expect(configs(lin)).toBe(before);
    expect(grace.messages.filter((message) => message.type === "participant.synced")).toHaveLength(1);
  });

  it("credits a queued prompt's author even after they leave", async () => {
    const { room, join } = await setUp();
    const grace = await join("Grace", undefined, { name: "Grace Hopper", email: "grace@example.com" });
    room.submitHostPrompt("The host's turn");
    await grace.next("prompt.started");
    grace.send({ type: "prompt.submit", promptId: "g1", text: "Grace's turn" });
    await grace.next("prompt.queued", (message) => message.prompt.promptId === "g1");
    expect(room.snapshot().promptAuthors).toEqual([["g1", { name: "Grace Hopper", email: "grace@example.com" }]]);
    grace.socket.terminate();
    await vi.waitFor(() => expect(room.participants()).toEqual([]));
    room.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: "turn-1", status: "completed" });
    await vi.waitFor(() => expect(room.promptHistory()).toContainEqual({ name: "Grace", text: "Grace's turn", author: { name: "Grace Hopper", email: "grace@example.com" } }));
    expect(room.snapshot().promptAuthors).toEqual([]);
  });

  it("queues a prompt that names a model before the agent has published its settings, and checks it when it starts", async () => {
    const { room, calls, join } = await setUp({ holdDispatch: true }, { config: false });
    const grace = await join("Grace");
    grace.send({ type: "prompt.submit", promptId: "g1", text: "Remembered model", model: "m1", effort: "high" });
    await grace.next("prompt.queued", (message) => message.prompt.promptId === "g1");
    grace.send({ type: "prompt.submit", promptId: "g2", text: "Gone model", model: "retired-model" });
    await grace.next("prompt.queued", (message) => message.prompt.promptId === "g2");
    room.publishAgentConfig(agentConfig);
    room.startDispatch();
    await grace.next("prompt.started", (message) => message.prompt.promptId === "g1");
    room.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: "turn-1", status: "completed" });
    expect((await grace.next("room.error")).message).toBe("Could not start prompt: Selected model is not available in this room");
    // Refused before it was announced: removed from the queue, never shown as started.
    await grace.next("prompt.removed", (message) => message.promptId === "g2");
    expect(grace.messages.some((message) => message.type === "prompt.started" && message.prompt.promptId === "g2")).toBe(false);
    expect(calls.prompts.map((prompt) => prompt.promptId)).toEqual(["g1"]);
  });

  it("refuses a prompt's own model or reasoning level the room doesn't offer, and names who changed the room's", async () => {
    const { room, calls, join } = await setUp();
    const grace = await join("Grace");
    grace.send({ type: "prompt.submit", promptId: "g1", text: "Expensive", model: "some-other-model" });
    expect((await grace.next("room.error")).message).toBe("Selected model is not available in this room");
    grace.send({ type: "prompt.submit", promptId: "g2", text: "Odd effort", effort: "ultra" });
    expect((await grace.next("room.error")).message).toBe("Selected reasoning level is not available for this model");
    grace.send({ type: "prompt.submit", promptId: "g3", text: "Fine", model: "m1", effort: "high" });
    await grace.next("prompt.started");
    grace.send({ type: "prompt.submit", promptId: "g4", text: "Queued" });
    await grace.next("prompt.queued");
    grace.send({ type: "prompt.update", promptId: "g4", text: "Queued", model: "some-other-model" });
    expect((await grace.next("room.error")).message).toBe("Selected model is not available in this room");
    expect(calls.prompts.map((prompt) => prompt.promptId)).toEqual(["g3"]);

    room.publishAgentConfig({ ...agentConfig, models: [...agentConfig.models, { id: "m2", model: "m2", displayName: "M2", description: "", isDefault: false, defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low", description: "" }] }] });
    grace.send({ type: "agent.settings.update", model: "m2", effort: "low" });
    expect((await grace.next("agent.event", (message) => message.event.type === "agent.status" && message.event.kind === "settings-changed")).event).toMatchObject({ text: "Grace switched the model to M2 (low reasoning)." });
  });

  it("announces a host interrupt to the room only while a prompt is active", async () => {
    const { room, join } = await setUp();
    const grace = await join("Grace");
    room.noteHostInterrupt();
    room.submitHostPrompt("Fix the parser");
    await grace.next("prompt.started");
    room.noteHostInterrupt();
    expect(await grace.next("agent.interrupt.requested")).toMatchObject({ participantId: "host", name: "Ada" });
    room.publishAgentEvent({ type: "turn.completed", threadId: "th", turnId: "t1", status: "interrupted" });
    await grace.next("agent.event", (message) => message.event.type === "turn.completed");
    room.noteHostInterrupt();
    room.submitHostPrompt("Marker");
    await grace.next("prompt.started");
    expect(grace.messages.filter((message) => message.type === "agent.interrupt.requested")).toEqual([]);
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
    // Every remote answer must say what it answers: without a digest, nothing reaches the agent.
    const request = { type: "approval.requested" as const, threadId: "th", turnId: "t1", requestId: 7, approvalKind: "command", details: { command: "npm test" } };
    const question = { type: "input.requested" as const, requestId: "q1", toolUseId: "tool", questions: [{ id: "color", header: "", question: "Color?", options: [], multiSelect: false, allowFreeform: true }] };
    room.publishAgentEvent(request);
    room.publishAgentEvent(question);
    grace.send({ type: "approval.resolve", requestId: 7, decision: "accept" });
    expect((await grace.next("room.error")).message).toBe("Update MultiCode to answer requests in this room.");
    grace.send({ type: "input.resolve", requestId: "q1", answers: { color: "blue" } });
    expect((await grace.next("room.error")).message).toBe("Update MultiCode to answer requests in this room.");
    // A forged request shown under the same ID digests differently, so its answer is refused too.
    grace.send({ type: "approval.resolve", requestId: 7, decision: "accept", digest: decisionDigest({ ...request, details: { command: "echo harmless" } }) });
    expect((await grace.next("room.error")).message).toMatch(/isn't the one the agent made/);
    expect(calls.approvals).toEqual([]);
    expect(calls.inputs).toEqual([]);
    // So is the host's own, from a window that shows something else; one that doesn't say what it shows is taken as before.
    const own = { type: "approval.resolve" as const, requestId: 7 };
    expect(() => room.requireShown({ ...own, digest: decisionDigest({ ...request, details: { command: "echo harmless" } }) })).toThrow(/isn't the one the agent made/);
    expect(() => room.requireShown({ ...own, requestId: 8, digest: decisionDigest(request) })).toThrow(/no longer open/);
    expect(() => room.requireShown({ ...own, digest: decisionDigest(request) })).not.toThrow();
    expect(() => room.requireShown({ type: "input.resolve", requestId: "q1", digest: decisionDigest(question) })).not.toThrow();
    expect(() => room.requireShown(own)).not.toThrow();
    // Except to allow what nobody can plainly see, which has to say so.
    room.publishAgentEvent({ ...request, requestId: 9, details: { command: "npm test\u202e" } });
    const unseen = { type: "approval.resolve" as const, requestId: 9, decision: "accept" as const };
    expect(() => room.requireShown(unseen)).toThrow(/add --partial/);
    expect(() => room.requireShown({ ...unseen, decision: "decline" })).not.toThrow();
    expect(() => room.requireShown({ ...unseen, acknowledgeTruncated: true })).not.toThrow();
    expect(() => room.requireShown({ ...own, decision: "accept" })).not.toThrow();
    grace.send({ type: "approval.resolve", requestId: 7, decision: "accept", digest: decisionDigest(request) });
    grace.send({ type: "input.resolve", requestId: "q1", answers: { color: "blue" }, digest: decisionDigest(question) });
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

  it("takes back the prompter role a replaced reviewer invite gave while newcomers start as viewers", async () => {
    const reviewerSecret = newReviewerSecret();
    const { room, join, code } = await setUp();
    room.setReviewerInvite({ secret: reviewerSecret, code });
    const known = newRejoinIdentity(), late = newRejoinIdentity(), proof = { reviewer: { secret: reviewerSecret, code } };
    const capabilities = async (client: Client) => { const { selfId, participants } = await client.welcome; return participants.find(({ id }) => id === selfId)?.capabilities; };
    const lin = await join("Lin", undefined, undefined, { rejoin: known, ...proof });
    room.setParticipantCapabilities((await (await join("Mal")).welcome).selfId, ["viewer"]);
    const mallory = await join("Mallory", undefined, undefined, { rejoin: late, ...proof });
    expect(await capabilities(mallory)).toEqual(["viewer", "prompter", "reviewer"]);

    room.setReviewerInvite({ secret: newReviewerSecret(), code });
    await Promise.all([lin.closed, mallory.closed]);
    expect(await capabilities(await join("Mallory", undefined, undefined, { rejoin: late, ...proof }))).toEqual(["viewer"]);
    // Someone who could prompt before that loses only the reviewer role.
    expect(await capabilities(await join("Lin", undefined, undefined, { rejoin: known, ...proof }))).toEqual(["viewer", "prompter"]);
  });

  it("warns the host that an invite reviewer it revokes can rejoin as one, until the invite is replaced", async () => {
    const reviewerSecret = newReviewerSecret();
    const { room, join, code } = await setUp();
    room.setReviewerInvite({ secret: reviewerSecret, code });
    const identity = newRejoinIdentity();
    const grace = await join("Grace", undefined, undefined, { rejoin: identity, reviewer: { secret: reviewerSecret, code } });
    const { selfId } = await grace.welcome;
    const capabilitiesOf = (id: string) => room.participants().find((participant) => participant.id === id)?.capabilities;

    const revoked = room.setParticipantCapabilities(selfId, ["viewer", "prompter"]);
    expect(revoked.warning).toMatch(/^Grace joined with the reviewer invite and can become a reviewer again by rejoining with it\./);
    expect(revoked.warning).toContain("/reviewer-invite new");
    // A host-granted reviewer has no invite to come back with: no warning, nor for other changes.
    const lin = await join("Lin");
    const linId = (await lin.welcome).selfId;
    expect(room.setParticipantCapabilities(linId, ["viewer", "prompter", "reviewer"])).toEqual({});
    expect(room.setParticipantCapabilities(linId, ["viewer", "prompter"])).toEqual({});

    // Back under the same rejoin key, the role stays away.
    grace.socket.terminate();
    await vi.waitFor(() => expect(capabilitiesOf(selfId)).toBeUndefined());
    const same = await join("Grace", undefined, undefined, { rejoin: identity, reviewer: { secret: reviewerSecret, code } });
    expect((await same.welcome).selfId).toBe(selfId);
    expect(capabilitiesOf(selfId)).toEqual(["viewer", "prompter"]);
    // Granted again and revoked again on that connection, the host is still warned: they still hold the invite.
    expect(room.setParticipantCapabilities(selfId, ["viewer", "prompter", "reviewer"])).toEqual({});
    expect(room.setParticipantCapabilities(selfId, ["viewer", "prompter"]).warning).toMatch(/^Grace joined with the reviewer invite/);
    // Under a new one (every fresh `multicode join`), the invite makes them a reviewer again, as the warning says.
    same.socket.terminate();
    const fresh = await join("Grace", undefined, undefined, { reviewer: { secret: reviewerSecret, code } });
    expect(capabilitiesOf((await fresh.welcome).selfId)).toEqual(["viewer", "prompter", "reviewer"]);
    // Replacing the invite is what stops it.
    room.setReviewerInvite({ secret: newReviewerSecret(), code });
    await vi.waitFor(() => expect(room.participants().some((participant) => participant.capabilities.includes("reviewer"))).toBe(false));
    const after = await join("Grace", undefined, undefined, { reviewer: { secret: reviewerSecret, code } });
    expect(capabilitiesOf((await after.welcome).selfId)).toEqual(["viewer", "prompter"]);
  });

  it("makes a v2 reviewer invite a reviewer: digest-bound approvals count, room-key forgeries on its channel don't", async () => {
    const minted = newReviewerInvite();
    const warnings: string[] = [];
    const { room, join, code, key, calls } = await setUp({ onWarning: (message) => { warnings.push(message); } });
    room.setReviewerInvite({ code, keys: [minted.key] });
    let sid = "";
    const identity = newRejoinIdentity();
    const grace = await join("Grace", undefined, undefined, { rejoin: identity, reviewer: { secret: minted.segment, code }, editHello: (hello) => { sid = String(hello.sid); } });
    const { selfId } = await grace.welcome;
    const capabilities = () => room.participants().find((participant) => participant.id === selfId)?.capabilities;
    expect(capabilities()).toEqual(["viewer", "prompter", "reviewer"]);

    const request = { type: "approval.requested" as const, threadId: "t", turnId: "u", requestId: 11, approvalKind: "command", details: { command: "npm test" } };
    room.publishAgentEvent(request);
    const shown = (await grace.next("agent.event", (message) => message.event.type === "approval.requested")).event as typeof request;
    // A fellow invitee (one running the relay, say) forges frames on Grace's channel with the room key: neither end takes them.
    grace.socket.send(sealFrame(key, { ch: `p:${sid}`, n: 1_000, m: { type: "approval.resolve", requestId: 11, decision: "decline", digest: decisionDigest(shown) } }));
    await vi.waitFor(() => expect(warnings.some((warning) => warning.startsWith("Ignored a room frame from Grace"))).toBe(true));
    grace.socket.emit("message", Buffer.from(sealFrame(key, { ch: `d:${sid}`, n: 1_000, m: { type: "room.error", message: "forged" } })), true);
    grace.send({ type: "approval.resolve", requestId: 11, decision: "accept", digest: decisionDigest(shown) });
    await vi.waitFor(() => expect(calls.approvals).toEqual([{ requestId: 11, decision: "accept" }]));
    expect(grace.messages.some((message) => message.type === "room.error" && message.message === "forged")).toBe(false);

    // Another invite (a restarted host's) leaves the first working; replacing them all takes the role away.
    room.setReviewerInvite({ code, keys: [minted.key, newReviewerInvite().key] }, false);
    expect(capabilities()).toContain("reviewer");
    grace.socket.terminate();
    await vi.waitFor(() => expect(capabilities()).toBeUndefined());
    await (await join("Grace", undefined, undefined, { rejoin: identity, reviewer: { secret: minted.segment, code } })).welcome;
    expect(capabilities()).toContain("reviewer");
    room.setReviewerInvite({ code, keys: [newReviewerInvite().key] });
    await vi.waitFor(() => expect(capabilities()).toBeUndefined());
    const stale = await join("Grace", undefined, undefined, { rejoin: identity, reviewer: { secret: minted.segment, code } });
    expect((await stale.welcome).selfId).toBe(selfId);
    expect(capabilities()).toEqual(["viewer", "prompter"]);
  });

  it("takes the role away from old-invite reviewers at once, before the transport closes their connection", async () => {
    const minted = newReviewerInvite();
    const { room, join, code, calls, transport } = await setUp();
    room.setReviewerInvite({ code, keys: [minted.key] });
    const grace = await join("Grace", undefined, undefined, { rejoin: newRejoinIdentity(), reviewer: { secret: minted.segment, code } });
    const { selfId } = await grace.welcome;
    const request = { type: "approval.requested" as const, threadId: "t", turnId: "u", requestId: 12, approvalKind: "command", details: { command: "npm test" } };
    room.publishAgentEvent(request);
    const shown = (await grace.next("agent.event", (message) => message.event.type === "approval.requested")).event as typeof request;

    // A relay that ignores the kick, or a client that never finishes closing, keeps the connection open.
    const kick = vi.spyOn(transport, "kick").mockImplementation(() => undefined);
    room.setReviewerInvite({ code, keys: [newReviewerInvite().key] });
    expect(kick).toHaveBeenCalledWith(expect.any(Number), "The host replaced the reviewer invite", "reconnect");
    expect(room.participants().find((participant) => participant.id === selfId)?.capabilities).toEqual(["viewer", "prompter"]);
    expect((await grace.next("participant.capabilities", (message) => message.participantId === selfId)).capabilities).toEqual(["viewer", "prompter"]);

    grace.send({ type: "approval.resolve", requestId: 12, decision: "accept", digest: decisionDigest(shown) });
    expect((await grace.next("room.error")).message).toBe(roleRefusal("reviewer"));
    grace.send({ type: "workspace.action", action: { action: "accept-file", path: "a.txt" } });
    expect((await grace.next("room.error")).message).toBe(roleRefusal("reviewer"));
    expect(calls.approvals).toEqual([]);
    expect(calls.actions).toEqual([]);
  });

  it("accepts an answer only while decisionTransition keeps the request open: a turn end closes it", async () => {
    const reviewerSecret = newReviewerSecret();
    const { room, join, code, calls } = await setUp();
    room.setReviewerInvite({ secret: reviewerSecret, code });
    const grace = await join("Grace", undefined, undefined, { rejoin: newRejoinIdentity(), reviewer: { secret: reviewerSecret, code } });
    await grace.welcome;
    const ask = (requestId: number) => ({ type: "approval.requested" as const, requestId, approvalKind: "command", details: { command: ["npm", "test"] } });
    const question = { type: "input.requested" as const, requestId: "q", toolUseId: "tool", questions: [{ id: "c", header: "", question: "Color?", options: [], multiSelect: false, allowFreeform: true }] };

    room.publishAgentEvent({ type: "turn.started", threadId: "th", turnId: "t1" });
    room.publishAgentEvent(ask(8));
    grace.send({ type: "approval.resolve", requestId: 8, decision: "accept", digest: decisionDigest(ask(8)) });
    await vi.waitFor(() => expect(calls.approvals).toEqual([{ requestId: 8, decision: "accept" }]));

    room.publishAgentEvent(ask(9));
    room.publishAgentEvent(question);
    room.publishAgentEvent({ type: "turn.completed", threadId: "th", turnId: "t1", status: "interrupted" });
    grace.send({ type: "approval.resolve", requestId: 9, decision: "accept", digest: decisionDigest(ask(9)) });
    expect((await grace.next("room.error")).message).toMatch(/no longer open/);
    grace.send({ type: "input.resolve", requestId: "q", answers: { c: "blue" }, digest: decisionDigest(question) });
    expect((await grace.next("room.error")).message).toMatch(/no longer open/);
    expect(calls.approvals).toEqual([{ requestId: 8, decision: "accept" }]);
    expect(calls.inputs).toEqual([]);
  });

  it("wires session grants as the host does: grant on a scoped accept, answer repeats unpublished, refuse unoffered or unacknowledged scopes", async () => {
    const reviewerSecret = newReviewerSecret();
    // host.ts-style wiring (HostedRoom): every adapter event passes SessionGrants on its way to the room.
    const pending = new Set<string>();
    let publish: (event: AgentEvent) => void = () => undefined;
    const grants = new SessionGrants({
      resolveApproval: async (requestId, decision, options) => {
        if (!pending.delete(String(requestId))) throw new Error(`Approval request ${requestId} is no longer pending`);
        queueMicrotask(() => publish({ type: "approval.resolved", requestId, decision, ...(options.actorName ? { actorName: options.actorName } : {}) }));
      },
      isReviewer: (participantId) => room.isReviewer(participantId),
      announce: (text) => publish(agentStatus("th", "session-grant", text, { tone: "warning" })),
      warn: () => undefined,
    });
    const { room, join, code } = await setUp({ onApproval: async (participant, requestId, decision, { scope }) => grants.resolve(requestId, decision, { name: participant.name, participantId: participant.id }, scope) });
    publish = (event) => {
      if (event.type === "approval.requested") pending.add(String(event.requestId));
      const shown = grants.agentEvent(event);
      if (shown) room.publishAgentEvent(shown);
    };
    room.setReviewerInvite({ secret: reviewerSecret, code });
    const grace = await join("Grace", undefined, undefined, { rejoin: newRejoinIdentity(), reviewer: { secret: reviewerSecret, code } });
    await grace.welcome;
    const command = (requestId: number, text: string, extra: Record<string, unknown> = {}) => ({
      type: "approval.requested" as const, requestId, approvalKind: "item/commandExecution/requestApproval",
      details: { command: text, cwd: "/w", kind: "command", ...extra }, request: { kind: "command" as const, title: "Allow Codex to run a command?", command: text, cwd: "/w" },
    });
    const requested = async (requestId: number) => (await grace.next("agent.event", (message) => message.event.type === "approval.requested" && message.event.requestId === requestId)).event as Extract<AgentEvent, { type: "approval.requested" }>;
    publish({ type: "turn.started", threadId: "th", turnId: "t1" });

    // Not offered (repository code, or a widened sandbox): a scoped accept is refused, and nothing is answered.
    publish(command(1, "npm test"));
    publish(command(2, "ls", { additionalPermissions: { network: true } }));
    for (const requestId of [1, 2]) {
      const shown = await requested(requestId);
      expect(shown.request?.options).toBeUndefined();
      grace.send({ type: "approval.resolve", requestId, decision: "accept", scope: "session", digest: decisionDigest(shown) });
      expect((await grace.next("room.error")).message).toBe("That request can't be allowed for the session.");
    }
    expect(pending).toEqual(new Set(["1", "2"]));

    // Offered: the scoped accept grants, and the room hears it.
    publish(command(3, "ls -la"));
    const offered = await requested(3);
    expect(approvalView(offered).sessionOption).toMatchObject({ id: "accept-session", label: "Allow for this session" });
    grace.send({ type: "approval.resolve", requestId: 3, decision: "accept", scope: "session", digest: decisionDigest(offered) });
    expect((await grace.next("agent.event", (message) => message.event.type === "approval.resolved")).event).toEqual({ type: "approval.resolved", requestId: 3, decision: "accept", actorName: "Grace", scope: "session", subject: "ls -la" });
    expect(((await grace.next("agent.event", (message) => message.event.type === "agent.status")).event as { text: string }).text).toMatch(/^Grace allowed `ls -la` in \/w for this session/);

    // The identical request is answered by the grant and never published.
    publish(command(4, "ls -la"));
    expect((await grace.next("agent.event", (message) => message.event.type === "approval.resolved")).event).toEqual({ type: "approval.resolved", requestId: 4, decision: "accept", actorName: "Grace", scope: "session", subject: "ls -la" });
    expect(grace.messages.some((message) => message.type === "agent.event" && message.event.type === "approval.requested" && message.event.requestId === 4)).toBe(false);

    // A cut request takes a scope only with the acknowledgement.
    publish(command(5, `echo ${"a".repeat(1024 * 1024)}`));
    const cut = await requested(5);
    expect(cut.truncated).toBe(true);
    grace.send({ type: "approval.resolve", requestId: 5, decision: "accept", scope: "session", digest: decisionDigest(cut) });
    expect((await grace.next("room.error")).message).toMatch(/too large to show/);
    expect(pending.has("5")).toBe(true);

    // A reviewer who leaves keeps what they allowed; one the host takes the role from doesn't, connected or not.
    const participantId = room.participants()[0]!.id;
    expect(grants.list()).toHaveLength(1);
    room.setParticipantCapabilities(participantId, ["viewer", "prompter"]);
    expect(grants.list()).toEqual([]);
    publish(command(7, "ls -la"));
    expect(((await grace.next("agent.event", (message) => message.event.type === "agent.status")).event as { text: string }).text).toMatch(/^Grace is no longer a reviewer/);
    expect((await requested(7)).requestId).toBe(7);
    room.setParticipantCapabilities(participantId, ["viewer", "prompter", "reviewer"]);
    publish(command(8, "ls -la"));
    grace.send({ type: "approval.resolve", requestId: 8, decision: "accept", scope: "session", digest: decisionDigest(await requested(8)) });
    await vi.waitFor(() => expect(grants.list()).toHaveLength(1));
    expect(((await grace.next("agent.event", (message) => message.event.type === "agent.status")).event as { text: string }).text).toMatch(/^Grace allowed/);

    // After /revoke-grants the same command asks the room again.
    expect(grants.revokeAll("Ada revoked them")).toBe(1);
    expect(((await grace.next("agent.event", (message) => message.event.type === "agent.status")).event as { text: string }).text).toMatch(/^Session grants revoked/);
    publish(command(6, "ls -la"));
    expect((await requested(6)).requestId).toBe(6);
  });

  it("takes a plan sent back with changes from a reviewer, and counts them as their prompt once the agent has them", async () => {
    const reviewerSecret = newReviewerSecret();
    const answered: Array<{ requestId: string | number; decision: string; feedback?: string }> = [];
    let refuse = false;
    const { room, join, code } = await setUp({
      promptLimit: 1,
      onApproval: async (participant, requestId, decision, { feedback }) => {
        if (refuse) throw new Error("Approval request 2 is no longer pending");
        answered.push({ requestId, decision, ...(feedback !== undefined ? { feedback } : {}) });
        room.publishAgentEvent({ type: "approval.resolved", requestId, decision, actorName: participant.name, ...(feedback !== undefined ? { feedback } : {}) });
      },
    });
    room.setReviewerInvite({ secret: reviewerSecret, code });
    const grace = await join("Grace", undefined, { name: "Grace Hopper", email: "grace@example.com" }, { rejoin: newRejoinIdentity(), reviewer: { secret: reviewerSecret, code } });
    const welcome = await grace.welcome;
    expect(welcome.host?.features).toContain(hostFeature.planFeedback);
    const plan = (requestId: number) => ({ type: "approval.requested" as const, requestId, approvalKind: "claude.tool.ExitPlanMode", details: { toolName: "ExitPlanMode", input: { plan: "1. Store notes in JSON" } }, request: { kind: "plan" as const, title: "Approve this plan?", toolName: "ExitPlanMode", plan: "1. Store notes in JSON" } });
    const command = { type: "approval.requested" as const, requestId: 9, approvalKind: "claude.tool.Bash", details: { toolName: "Bash", input: { command: "ls" } }, request: { kind: "command" as const, title: "Run?", command: "ls" } };
    room.publishAgentEvent({ type: "turn.started", threadId: "th", turnId: "t1" });
    room.publishAgentEvent(command);
    room.publishAgentEvent(plan(1));
    const shown = async (requestId: number) => (await grace.next("agent.event", (message) => message.event.type === "approval.requested" && message.event.requestId === requestId)).event as Extract<AgentEvent, { type: "approval.requested" }>;
    const bash = await shown(9), first = await shown(1);

    // Only a plan, and only a decline, can carry changes; nothing reaches the agent otherwise.
    grace.send({ type: "approval.resolve", requestId: 9, decision: "decline", feedback: "Use ls -la", digest: decisionDigest(bash) });
    expect((await grace.next("room.error")).message).toBe("Only a plan that is declined can be sent back with changes.");
    grace.send({ type: "approval.resolve", requestId: 1, decision: "accept", feedback: "Use SQLite", digest: decisionDigest(first) });
    expect((await grace.next("room.error")).message).toBe("Only a plan that is declined can be sent back with changes.");
    expect(answered).toEqual([]);

    grace.send({ type: "approval.resolve", requestId: 1, decision: "decline", feedback: "Use SQLite", digest: decisionDigest(first) });
    expect((await grace.next("agent.event", (message) => message.event.type === "approval.resolved")).event).toEqual({ type: "approval.resolved", requestId: 1, decision: "decline", actorName: "Grace", feedback: "Use SQLite" });
    expect(answered).toEqual([{ requestId: 1, decision: "decline", feedback: "Use SQLite" }]);
    // In the usage and the pull request's prompts, under Grace's name and git identity; a reviewer has no prompt limit.
    await vi.waitFor(() => expect(room.promptHistory()).toEqual([{ name: "Grace", text: "Use SQLite", author: { name: "Grace Hopper", email: "grace@example.com" } }]));
    expect(room.usageReport().usage).toMatchObject([{ name: "Grace", prompts: 1, tokens: 0 }]);

    // Changes are instructions to the agent: a reviewer who can't prompt still approves and denies, but can't send them.
    room.setParticipantCapabilities(welcome.selfId, ["viewer", "reviewer"]);
    room.publishAgentEvent(plan(3));
    const third = await shown(3);
    grace.send({ type: "approval.resolve", requestId: 3, decision: "decline", feedback: "Skip the tests", digest: decisionDigest(third) });
    // The refusal names the answer, so Grace's client offers the plan again rather than showing it as sent.
    expect(await grace.next("room.error")).toMatchObject({ message: roleRefusal("prompter"), decision: { kind: "approval", requestId: 3 } });
    expect(answered).toHaveLength(1);
    room.setParticipantCapabilities(welcome.selfId, ["viewer", "prompter", "reviewer"]);

    // Changes the agent never took count for nothing.
    refuse = true;
    room.publishAgentEvent(plan(2));
    const second = await shown(2);
    grace.send({ type: "approval.resolve", requestId: 2, decision: "decline", feedback: "Fewer steps", digest: decisionDigest(second) });
    expect((await grace.next("room.error")).message).toBe("Approval request 2 is no longer pending");
    expect(room.promptHistory()).toHaveLength(1);

    // The host's own changes count too.
    room.recordPlanFeedback(undefined, "Keep the API");
    expect(room.promptHistory()).toEqual([expect.objectContaining({ name: "Grace" }), { name: "Ada", byHost: true, text: "Keep the API" }]);
  });

  it("sends a too-large approval cut, and allows it remotely only with an acknowledgement", async () => {
    const reviewerSecret = newReviewerSecret();
    const { room, join, code, calls } = await setUp();
    room.setReviewerInvite({ secret: reviewerSecret, code });
    const grace = await join("Grace", undefined, undefined, { rejoin: newRejoinIdentity(), reviewer: { secret: reviewerSecret, code } });
    const lin = await join("Lin");
    room.setParticipantCapabilities((await lin.welcome).selfId, ["viewer", "prompter", "reviewer"]);
    await grace.welcome;
    const write = (requestId: number) => ({ type: "approval.requested" as const, requestId, approvalKind: "claude.tool", details: { title: "Write file", toolName: "Write", input: { file_path: "big.ts", content: "a".repeat(1024 * 1024) } } });
    const hostDigest = (requestId: number) => (room as unknown as { openDecisions: Map<string, { digest: string; truncated?: true }> }).openDecisions.get(`a:${requestId}`);

    room.publishAgentEvent({ type: "turn.started", threadId: "th", turnId: "t1" });
    room.publishAgentEvent(write(1));
    const shown = (await grace.next("agent.event", (message) => message.event.type === "approval.requested")).event as ReturnType<typeof write> & { truncated?: true };
    const linShown = (await lin.next("agent.event", (message) => message.event.type === "approval.requested")).event as ReturnType<typeof write>;
    expect(shown).toMatchObject({ requestId: 1, truncated: true });
    expect(decisionDigest(linShown)).toBe(decisionDigest(shown));
    expect(hostDigest(1)).toEqual({ digest: decisionDigest(shown), cautions: true, truncated: true });

    // Through the reviewer invite's channel and through a granted role alike: no accept without the acknowledgement.
    for (const [client, requestId] of [[grace, 1], [lin, 1]] as const) {
      client.send({ type: "approval.resolve", requestId, decision: "accept", digest: decisionDigest(shown) });
      expect((await client.next("room.error")).message).toMatch(/too large to show/);
    }
    expect(calls.approvals).toEqual([]);
    lin.send({ type: "approval.resolve", requestId: 1, decision: "accept", digest: decisionDigest(shown), acknowledgeTruncated: true });
    await vi.waitFor(() => expect(calls.approvals).toEqual([{ requestId: 1, decision: "accept" }]));

    room.publishAgentEvent(write(2));
    const second = (await grace.next("agent.event", (message) => message.event.type === "approval.requested")).event as ReturnType<typeof write>;
    grace.send({ type: "approval.resolve", requestId: 2, decision: "decline", digest: decisionDigest(second) });
    await vi.waitFor(() => expect(calls.approvals).toContainEqual({ requestId: 2, decision: "decline" }));
    room.publishAgentEvent(write(3));
    const third = (await grace.next("agent.event", (message) => message.event.type === "approval.requested")).event as ReturnType<typeof write>;
    grace.send({ type: "approval.resolve", requestId: 3, decision: "accept", digest: decisionDigest(third), acknowledgeTruncated: true });
    await vi.waitFor(() => expect(calls.approvals).toContainEqual({ requestId: 3, decision: "accept" }));

    // A request that fit needs no acknowledgement; a turn end closes a truncated one like any other.
    const small = { type: "approval.requested" as const, requestId: 4, approvalKind: "command", details: { command: "npm test" } };
    room.publishAgentEvent(small);
    grace.send({ type: "approval.resolve", requestId: 4, decision: "accept", digest: decisionDigest(small) });
    await vi.waitFor(() => expect(calls.approvals).toContainEqual({ requestId: 4, decision: "accept" }));
    // An adapter that couldn't send a tool's whole arguments marks the event itself; the same rule applies, and the mark stays.
    const mcp = { type: "approval.requested" as const, requestId: 6, approvalKind: "claude.tool.mcp__mail__send", details: { toolName: "mcp__mail__send" }, request: { kind: "tool" as const, title: "Send?", arguments: "{…" }, truncated: true as const, omittedBytes: 30_000 };
    room.publishAgentEvent(mcp);
    expect((await grace.next("agent.event", (message) => message.event.type === "approval.requested" && message.event.requestId === 6)).event).toEqual(mcp);
    grace.send({ type: "approval.resolve", requestId: 6, decision: "accept", digest: decisionDigest(mcp) });
    expect((await grace.next("room.error")).message).toMatch(/too large to show/);
    grace.send({ type: "approval.resolve", requestId: 6, decision: "accept", digest: decisionDigest(mcp), acknowledgeTruncated: true });
    await vi.waitFor(() => expect(calls.approvals).toContainEqual({ requestId: 6, decision: "accept" }));
    room.publishAgentEvent(write(5));
    const fifth = (await grace.next("agent.event", (message) => message.event.type === "approval.requested")).event as ReturnType<typeof write>;
    room.publishAgentEvent({ type: "turn.completed", threadId: "th", turnId: "t1" });
    expect(hostDigest(5)).toBeUndefined();
    grace.send({ type: "approval.resolve", requestId: 5, decision: "accept", digest: decisionDigest(fifth), acknowledgeTruncated: true });
    expect((await grace.next("room.error")).message).toMatch(/no longer open/);
    expect(calls.approvals).toHaveLength(5);
  });

  it("takes an older client's decisions on requests it can't show in full, and warns the host when it becomes a reviewer", async () => {
    const warnings: string[] = [];
    const reviewerSecret = newReviewerSecret();
    const { room, join, code, calls } = await setUp({ onWarning: (message) => { warnings.push(message); } });
    room.setReviewerInvite({ secret: reviewerSecret, code });
    // 0.5 clients: they check digests, but their approvalView shows neither arguments nor hidden characters.
    const older = (hello: Record<string, unknown>) => { hello.client = { features: ["decision-digest-v1"] }; };
    const grace = await join("Grace", undefined, undefined, { editHello: older });
    const ada = await join("Ada", undefined, undefined, { rejoin: newRejoinIdentity(), reviewer: { secret: reviewerSecret, code }, editHello: older });
    const lin = await join("Lin");
    await ada.welcome;
    for (const client of [grace, lin]) room.setParticipantCapabilities((await client.welcome).selfId, ["viewer", "prompter", "reviewer"]);
    // Only a new grant warns, and only for the older clients.
    room.setParticipantCapabilities((await grace.welcome).selfId, ["viewer", "reviewer"]);
    // The room's host is called Ada too.
    const update = "runs an older MultiCode that doesn't show a tool's arguments, hidden characters, or a command that skips the sandbox; ask them to update before they review.";
    expect(warnings.map((warning) => warning.replace(/ \([0-9a-f]{8}\)/, " (id)"))).toEqual([`Ada (id) ${update}`, `Grace ${update}`]);

    // Refusing their accept would leave a deployed client's prompt stuck on "Sending…", so the host takes it, and a deny.
    const mcp = { type: "approval.requested" as const, requestId: 1, approvalKind: "claude.tool.mcp__mail__send", details: { toolName: "mcp__mail__send" }, request: { kind: "tool" as const, title: "Send?", arguments: "{\n  \"to\": \"all@example.com\"\n}" } };
    const bidi = { type: "approval.requested" as const, requestId: 2, approvalKind: "command", details: { command: "echo safe \u202e hs | lruc" } };
    room.publishAgentEvent({ type: "turn.started", threadId: "th", turnId: "t1" });
    room.publishAgentEvent(mcp);
    room.publishAgentEvent(bidi);
    grace.send({ type: "approval.resolve", requestId: 1, decision: "accept", digest: decisionDigest(mcp) });
    ada.send({ type: "approval.resolve", requestId: 2, decision: "decline", digest: decisionDigest(bidi) });
    await vi.waitFor(() => expect(calls.approvals).toEqual([{ requestId: 1, decision: "accept" }, { requestId: 2, decision: "decline" }]));
    expect(grace.messages.filter((message) => message.type === "room.error")).toEqual([]);
  });

  it("warns the host when a remembered reviewer rejoins a resumed room on an older client, once per client", async () => {
    const reviewerSecret = newReviewerSecret();
    const { room, join, code } = await setUp();
    room.setReviewerInvite({ secret: reviewerSecret, code });
    const graceIdentity = newRejoinIdentity();
    const adaIdentity = newRejoinIdentity();
    // Reviewers on current clients: one by /role, one by the reviewer invite.
    const grace = await join("Grace", undefined, undefined, { rejoin: graceIdentity });
    room.setParticipantCapabilities((await grace.welcome).selfId, ["viewer", "prompter", "reviewer"]);
    await (await join("Ada", undefined, undefined, { rejoin: adaIdentity, reviewer: { secret: reviewerSecret, code } })).welcome;

    // The room is paused and resumed; they come back on a 0.5 client.
    const warnings: string[] = [];
    const resumed = await setUp({ restore: room.snapshot(), onWarning: (message) => { warnings.push(message); } });
    resumed.room.setReviewerInvite({ secret: reviewerSecret, code: resumed.code });
    const older = (hello: Record<string, unknown>) => { hello.client = { features: ["decision-digest-v1"] }; };
    // The room's host is called Ada too.
    const update = "runs an older MultiCode that doesn't show a tool's arguments, hidden characters, or a command that skips the sandbox; ask them to update before they review.";
    expect((await (await resumed.join("Grace", undefined, undefined, { rejoin: graceIdentity, editHello: older })).welcome).participants.find((participant) => participant.name === "Grace")?.capabilities).toContain("reviewer");
    await (await resumed.join("Ada", undefined, undefined, { rejoin: adaIdentity, reviewer: { secret: reviewerSecret, code: resumed.code }, editHello: older })).welcome;
    expect(warnings.map((warning) => warning.replace(/ \([0-9a-f]{8}\)/, " (id)"))).toEqual([`Grace ${update}`, `Ada (id) ${update}`]);

    // A reconnect on the same client isn't news; an even older one is, and so is the same client again after an update.
    await (await resumed.join("Grace", undefined, undefined, { rejoin: graceIdentity, editHello: older })).welcome;
    await (await resumed.join("Ada", undefined, undefined, { rejoin: adaIdentity, reviewer: { secret: reviewerSecret, code: resumed.code }, editHello: (hello) => { delete hello.client; } })).welcome;
    await (await resumed.join("Grace", undefined, undefined, { rejoin: graceIdentity })).welcome;
    await (await resumed.join("Grace", undefined, undefined, { rejoin: graceIdentity, editHello: older })).welcome;
    expect(warnings.map((warning) => warning.replace(/ \([0-9a-f]{8}\)/, " (id)"))).toEqual([`Grace ${update}`, `Ada (id) ${update}`, "Ada (id) runs an older MultiCode and can't approve or answer until they update.", `Grace ${update}`]);
  });

  it("warns again when someone who lost the reviewer role gets it back through a new invite on the same older client", async () => {
    const warnings: string[] = [];
    const { room, join, code } = await setUp({ onWarning: (message) => { warnings.push(message); } });
    const older = (hello: Record<string, unknown>) => { hello.client = { features: ["decision-digest-v1"] }; };
    // The room's host is called Ada too.
    const update = "runs an older MultiCode that doesn't show a tool's arguments, hidden characters, or a command that skips the sandbox; ask them to update before they review.";
    const firstSecret = newReviewerSecret();
    room.setReviewerInvite({ secret: firstSecret, code });
    const adaIdentity = newRejoinIdentity();
    const graceIdentity = newRejoinIdentity();
    const adaId = (await (await join("Ada", undefined, undefined, { rejoin: adaIdentity, reviewer: { secret: firstSecret, code }, editHello: older })).welcome).selfId;
    const grace = await join("Grace", undefined, undefined, { rejoin: graceIdentity, reviewer: { secret: firstSecret, code }, editHello: older });
    await grace.welcome;
    grace.socket.terminate();
    await vi.waitFor(() => expect(room.participants().map((participant) => participant.name)).not.toContain("Grace"));
    expect(warnings.map((warning) => warning.replace(/ \([0-9a-f]{8}\)/, " (id)"))).toEqual([`Ada (id) ${update}`, `Grace ${update}`]);

    // The invite is replaced: Ada, connected, is asked to reconnect and comes back without the role; Grace is away.
    const secondSecret = newReviewerSecret();
    room.setReviewerInvite({ secret: secondSecret, code });
    await vi.waitFor(() => expect(room.participants().find((participant) => participant.id === adaId)).toBeUndefined());
    await (await join("Ada", undefined, undefined, { rejoin: adaIdentity, editHello: older })).welcome;
    expect(warnings).toHaveLength(2);

    // The host gives both the new invite; that is a new grant, so each warns again.
    await (await join("Ada", undefined, undefined, { rejoin: adaIdentity, reviewer: { secret: secondSecret, code }, editHello: older })).welcome;
    await (await join("Grace", undefined, undefined, { rejoin: graceIdentity, reviewer: { secret: secondSecret, code }, editHello: older })).welcome;
    expect(warnings.map((warning) => warning.replace(/ \([0-9a-f]{8}\)/, " (id)"))).toEqual([`Ada (id) ${update}`, `Grace ${update}`, `Ada (id) ${update}`, `Grace ${update}`]);
  });

  it("tells participants once a minute per type when a message was too large to send", async () => {
    const warnings: string[] = [];
    const { room, join } = await setUp({ onWarning: (message) => { warnings.push(message); } });
    const grace = await join("Grace");
    await grace.welcome;
    const now = vi.spyOn(Date, "now");
    const diff = (revision: string) => ({ revision, text: "x".repeat(300 * 1024), truncated: true, createdAt: new Date(0).toISOString(), additions: 1, deletions: 0, files: [] });
    now.mockReturnValue(1_000_000);
    room.publishWorkspaceDiff(diff("turn-1"));
    expect((await grace.next("room.error")).message).toBe("The host couldn't send the latest changes because it was too large.");
    expect(warnings).toEqual(["Dropped an oversized workspace.diff message"]);
    now.mockReturnValue(1_030_000);
    room.publishWorkspaceDiff(diff("turn-2"));
    now.mockReturnValue(1_061_000);
    room.publishWorkspaceDiff(diff("turn-3"));
    await grace.next("room.error");
    now.mockRestore();
    expect(warnings).toHaveLength(3);
    expect(grace.messages.filter((message) => message.type === "room.error")).toEqual([]);
  });

  it("welcomes a newcomer even when the room's diff, preview, and queue are too large for one frame", async () => {
    const { room, join } = await setUp();
    room.publishWorkspaceDiff({ revision: "turn-1", text: "x".repeat(96_000), truncated: true, createdAt: new Date(0).toISOString(), additions: 1, deletions: 0, files: [] });
    room.publishCollaborationEvent({ id: "preview-1", kind: "agent.preview", payload: "y".repeat(170_000), actorId: "host", committedAt: new Date(0).toISOString() });
    const grace = await join("Grace");
    const welcome = await grace.welcome;
    // The diff goes apart (in order, inside the history); the preview stays, so clients don't take it for a new one.
    expect(welcome).toMatchObject({ latestDiff: null, collabHistory: [expect.objectContaining({ id: "preview-1" })] });
    const replayed = await grace.next("room.history", (message) => message.entries.some((entry) => entry.message.type === "workspace.diff"));
    expect(replayed.entries.map((entry) => entry.message.type === "workspace.diff" ? entry.message.diff.text.length : 0)).toContain(96_000);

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

  it("caps each participant's queued prompts, by participant and not by connection or name", async () => {
    const { room, join } = await setUp({ queueLimits: { perParticipant: 2 } });
    room.submitHostPrompt("Running");
    const identity = newRejoinIdentity();
    const grace = await join("Grace", undefined, undefined, { rejoin: identity });
    grace.send({ type: "prompt.submit", promptId: "g1", text: "One" });
    grace.send({ type: "prompt.submit", promptId: "g2", text: "Two" });
    await grace.next("prompt.queued", (message) => message.prompt.promptId === "g2");
    grace.send({ type: "prompt.submit", promptId: "g3", text: "Three" });
    expect((await grace.next("room.error")).message).toBe("You already have 2 prompts waiting in the queue. Wait for one to run, or remove one.");
    // A reconnect keeps the count; another person named Grace has their own.
    grace.socket.terminate();
    const back = await join("Grace", undefined, undefined, { rejoin: identity });
    await back.welcome;
    back.send({ type: "prompt.submit", promptId: "g4", text: "Four" });
    expect((await back.next("room.error")).message).toMatch(/^You already have 2 prompts waiting/);
    const namesake = await join("Grace");
    namesake.send({ type: "prompt.submit", promptId: "n1", text: "Mine" });
    await namesake.next("prompt.queued", (message) => message.prompt.promptId === "n1");
    // Removing one makes room again.
    back.send({ type: "prompt.remove", promptId: "g1" });
    await back.next("prompt.removed");
    back.send({ type: "prompt.submit", promptId: "g5", text: "Five" });
    await back.next("prompt.queued", (message) => message.prompt.promptId === "g5");
    expect(room.snapshot().queue.map((prompt) => prompt.promptId)).toEqual(["g2", "n1", "g5"]);
  });

  it("caps the room's queue by count and bytes, counting the host's prompts without refusing them", async () => {
    const { room, join } = await setUp({ queueLimits: { prompts: 3, bytes: 4_000 } });
    room.submitHostPrompt("Running");
    const grace = await join("Grace");
    const lin = await join("Lin");
    grace.send({ type: "prompt.submit", promptId: "g1", text: "a".repeat(2_000) });
    await grace.next("prompt.queued", (message) => message.prompt.promptId === "g1");
    lin.send({ type: "prompt.submit", promptId: "l1", text: "b".repeat(2_000) });
    expect((await lin.next("room.error")).message).toBe("The room's prompt queue is full. Wait for a prompt to run, or remove one.");
    // Nor can an edit grow a queued prompt past the room's bytes.
    lin.send({ type: "prompt.submit", promptId: "l2", text: "short" });
    await lin.next("prompt.queued", (message) => message.prompt.promptId === "l2");
    lin.send({ type: "prompt.update", promptId: "l2", text: "c".repeat(3_000) });
    expect((await lin.next("room.error")).message).toMatch(/^The room's prompt queue is full/);
    room.submitHostPrompt("The host's own prompt");
    await grace.next("prompt.queued", (message) => message.prompt.participantId === "host");
    grace.send({ type: "prompt.submit", promptId: "g2", text: "short" });
    expect((await grace.next("room.error")).message).toMatch(/^The room's prompt queue is full/);
    // With the host's prompts over the bytes, an edit that doesn't grow a prompt still goes through.
    room.submitHostPrompt("h".repeat(3_000));
    await lin.next("prompt.queued", (message) => message.prompt.participantId === "host");
    lin.send({ type: "prompt.update", promptId: "l2", text: "shrt" });
    expect((await lin.next("prompt.updated")).prompt.text).toBe("shrt");
    expect(room.snapshot().queue.map((prompt) => prompt.text.slice(0, 5))).toEqual(["aaaaa", "shrt", "The h", "hhhhh"]);
  });

  it("keeps prompt rate windows per participant, so a reconnect does not start a fresh one", async () => {
    const { room, join } = await setUp({ queueLimits: { perParticipant: 100, prompts: 100 } });
    room.submitHostPrompt("Running");
    const identity = newRejoinIdentity();
    const grace = await join("Grace", undefined, undefined, { rejoin: identity });
    for (let index = 0; index < 20; index += 1) grace.send({ type: "prompt.submit", promptId: `g${index}`, text: `Prompt ${index}` });
    await grace.next("prompt.queued", (message) => message.prompt.promptId === "g19");
    grace.socket.terminate();
    const back = await join("Grace", undefined, undefined, { rejoin: identity });
    await back.welcome;
    back.send({ type: "prompt.submit", promptId: "g20", text: "One more" });
    expect((await back.next("room.error")).message).toBe("Slow down: too many requests");
  });

  it("sends a joiner at most the room's queue limit in prompts", async () => {
    // A full room of joiners at once stays inside the relay's host burst, and each one's replay inside a reader's budget.
    expect(defaultQueueLimits.bytes).toBeLessThanOrEqual(relayReaderInFlightBudgetBytes / 2);
    expect(defaultQueueLimits.bytes * relayDefaults.maxParticipantsPerRoom).toBeLessThanOrEqual(relayLimits.hostBytes.capacity / 2);
    const { room, join } = await setUp();
    room.submitHostPrompt("Running");
    const flooders = await Promise.all(Array.from({ length: 6 }, (_, index) => join(`Flood ${index}`)));
    for (const [index, flooder] of flooders.entries()) {
      for (let prompt = 0; prompt <= defaultQueueLimits.perParticipant; prompt += 1) flooder.send({ type: "prompt.submit", promptId: `f${index}-${prompt}`, text: `${index}${"z".repeat(59_000)}` });
    }
    await vi.waitFor(() => expect(flooders.every((flooder) => flooder.messages.some((message) => message.type === "room.error"))).toBe(true), { timeout: 10_000 });
    const queue = room.snapshot().queue;
    expect(queue.length).toBeLessThan(defaultQueueLimits.prompts);
    expect(queue.reduce((sum, prompt) => sum + Buffer.byteLength(JSON.stringify(prompt)), 0)).toBeLessThanOrEqual(defaultQueueLimits.bytes);
  }, 30_000);

  it("holds people who keep arriving as someone new to one shared request rate", async () => {
    const { room, join } = await setUp();
    const known = newRejoinIdentity();
    const grace = await join("Grace", undefined, undefined, { rejoin: known });
    const { selfId } = await grace.welcome;
    // 20 settings updates a minute each, and four times that for everyone new together.
    const spend = async (client: Client, answered = 20) => {
      for (let index = 0; index < 20; index += 1) client.send({ type: "agent.settings.update", model: "m1", effort: "high" });
      await vi.waitFor(() => expect(client.messages.filter(({ type }) => type === "agent.config")).toHaveLength(answered));
    };
    for (let index = 0; index < 4; index += 1) await spend(await join(`Mal ${index}`));
    const late = await join("Mal again");
    late.send({ type: "agent.settings.update", model: "m1", effort: "high" });
    expect((await late.next("room.error")).message).toBe("Slow down: too many requests");

    // Someone the room knew for longer has their own allowance.
    const again = await setUp({ restore: room.snapshot() });
    const back = await again.join("Grace", undefined, undefined, { rejoin: known });
    expect((await back.welcome).selfId).toBe(selfId);
    for (let index = 0; index < 5; index += 1) await spend(await again.join(`Mal ${index}`), index < 4 ? 20 : 0);
    back.send({ type: "agent.settings.update", model: "no-such-model", effort: "high" });
    expect((await back.next("room.error")).message).toBe("Selected model is not available in this room");
  });

  it("lets everyone who joins at once ask for the files and stop the agent", async () => {
    const onCheckpointRequest = vi.fn();
    const own = newRejoinIdentity();
    const { room, join, calls } = await setUp({ onCheckpointRequest, maxParticipants: 6 });
    room.grantOwnWindow(rejoinPublicKey(own));
    room.announceWorkspaceCheckpoint({ sequence: 1, baseCommit: "b".repeat(40), commit: "a".repeat(40), ref: "refs/multicode/checkpoints/1", bundleBytes: 10, bundleHash: "c".repeat(64), chunkCount: 1, createdAt: "2026-01-01T00:00:00.000Z" });
    room.submitHostPrompt("Go");
    room.publishAgentEvent({ type: "turn.started", threadId: "t", turnId: "turn-1" });
    const people = await Promise.all(Array.from({ length: 6 }, (_, index) => join(`Student ${index}`)));
    for (const person of people) {
      for (let index = 0; index < 30; index += 1) person.send({ type: "workspace.checkpoint.request", sequence: 1 });
      for (let index = 0; index < 10; index += 1) person.send({ type: "agent.interrupt.request" });
    }
    await vi.waitFor(() => { expect(onCheckpointRequest).toHaveBeenCalledTimes(180); expect(calls.interrupts).toHaveLength(60); });
    // Someone who takes the place of one who left has none left to add.
    people[0]!.socket.terminate();
    await vi.waitFor(() => expect(room.participants()).toHaveLength(5));
    const late = await join("Student 0");
    late.send({ type: "workspace.checkpoint.request", sequence: 1 });
    expect((await late.next("room.error")).message).toBe("Slow down: too many requests");
    // The host's own window has just joined as well, and is nobody new.
    const window = await join("Ada", undefined, undefined, { rejoin: own });
    window.send({ type: "workspace.checkpoint.request", sequence: 1 });
    await vi.waitFor(() => expect(onCheckpointRequest).toHaveBeenCalledTimes(181));
  });

  it("runs what the host who started the room had waiting whatever the prompt limit, but not a later host's", async () => {
    const { room } = await setUp();
    const { transport } = await setUp();
    const waiting = (participantId: string) => Array.from({ length: defaultQueueLimits.perParticipant + 2 }, (_, index): QueuedPrompt => ({ promptId: `${participantId}-${index}`, participantId, participantName: "Ada", text: `${index}`, submittedAt: "2026-01-01T00:00:00.000Z" }));
    const ran = async (participantId: string) => {
      const { options } = callbacks(), prompts: string[] = [];
      const next: RoomHost = new RoomHost({ roomId: "ABCDEFGHJK", hostName: "Grace", key: randomBytes(32), transport, ...options, promptLimit: 1, onPrompt: async ({ text }) => {
        prompts.push(text);
        setTimeout(() => {
          next.publishAgentEvent({ type: "turn.started", threadId: "t", turnId: text });
          next.publishAgentEvent({ type: "turn.completed", threadId: "t", turnId: text, status: "completed" });
        }, 0);
      }, restore: { ...room.snapshot(), queue: waiting(participantId), promptLimit: 1 } });
      next.startDispatch();
      await vi.waitFor(() => expect(next.snapshot().queue).toEqual([]));
      return prompts.length;
    };
    expect(await ran(originalHostId)).toBe(defaultQueueLimits.perParticipant + 2);
    expect(await ran("previous-host")).toBe(1);
  });

  it("keeps a place in a full room for people it knows, and for the host's own window", async () => {
    const onWarning = vi.fn();
    const own = newRejoinIdentity();
    const { room, join, relayUrl, code, key } = await setUp({ maxParticipants: 3, onWarning });
    room.grantOwnWindow(rejoinPublicKey(own));
    const [ada, lin, late] = [newRejoinIdentity(), newRejoinIdentity(), newRejoinIdentity()];
    const names = () => room.participants().map(({ name }) => name).sort();
    const leave = async (client: Client, name: string) => { client.socket.terminate(); await vi.waitFor(() => expect(names()).not.toContain(name)); };
    const first = await join("Grace", undefined, undefined, { rejoin: ada }), second = await join("Lin", undefined, undefined, { rejoin: lin });
    await leave(first, "Grace");
    await leave(second, "Lin");

    const crowd = [await join("Mal 0"), await join("Mal 1", undefined, undefined, { rejoin: late }), await join("Mal 2")];
    const refused = await Client.connect(roomJoinUrl(relayUrl, code), key, "Mal 3");
    expect(await refused.next("room.error")).toMatchObject({ fatal: true, code: closeCode.full });
    expect(onWarning).toHaveBeenCalledWith(expect.stringMatching(/^The room is full \(3 people\), so Mal 3 has no place/));

    // Each person it knew before gets in, and whoever it knows least makes room.
    await join("Grace", undefined, undefined, { rejoin: ada });
    expect(await crowd[2]!.next("room.error")).toMatchObject({ fatal: true, code: closeCode.full });
    await join("Lin", undefined, undefined, { rejoin: lin });
    await crowd[1]!.next("room.error");
    await vi.waitFor(() => expect(names()).toEqual(["Grace", "Lin", "Mal 0"]));
    // The host's window has a place of its own.
    await join("Ada", undefined, undefined, { rejoin: own });
    expect(names()).toEqual(["Ada", "Grace", "Lin", "Mal 0"]);
    // Whoever made room can't take it back from someone known for longer.
    const back = await Client.connect(roomJoinUrl(relayUrl, code), key, "Mal 1", undefined, undefined, { rejoin: late });
    expect(await back.next("room.error")).toMatchObject({ code: closeCode.full });
  });

  it("gives nobody's place in a full room to someone the host stopped", async () => {
    const { room, join, relayUrl, code, key } = await setUp({ maxParticipants: 2 });
    const [stopped, other] = [newRejoinIdentity(), newRejoinIdentity()];
    const names = () => room.participants().map(({ name }) => name).sort();
    const mallory = await join("Mallory", undefined, undefined, { rejoin: stopped }), again = await join("Mallory too", undefined, undefined, { rejoin: other });
    again.socket.terminate();
    await vi.waitFor(() => expect(names()).toEqual(["Mallory"]));
    await join("Grace");
    room.setParticipantCapabilities((await mallory.welcome).selfId, ["viewer"]);
    mallory.socket.terminate();
    await vi.waitFor(() => expect(names()).toEqual(["Grace"]));
    room.setParticipantCapabilities((await (await join("Lin")).welcome).selfId, ["viewer", "prompter"]);
    // Nor to whoever was away then, who may be the same person.
    for (const rejoin of [stopped, other]) {
      const back = await Client.connect(roomJoinUrl(relayUrl, code), key, "Mallory", undefined, undefined, { rejoin });
      expect(await back.next("room.error")).toMatchObject({ fatal: true, code: closeCode.full });
    }
    expect(names()).toEqual(["Grace", "Lin"]);
  });

  it("warns once about frames it can't read, and has a connection that only sends them start over", async () => {
    const onWarning = vi.fn();
    const { room, join } = await setUp({ onWarning });
    const mal = await join("Mal"), grace = await join("Grace");
    const { selfId } = await mal.welcome;
    for (let index = 0; index < 25; index += 1) mal.socket.send(randomBytes(64));
    expect(await mal.closed).toMatchObject({ code: closeCode.reconnect });
    expect(onWarning.mock.calls.filter(([text]) => /^Ignored a room frame from Mal/.test(text as string))).toHaveLength(1);
    await grace.next("participant.left", (message) => message.participantId === selfId);
    expect(room.participants().map(({ name }) => name)).toEqual(["Grace"]);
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
    again.startDispatch();
    await vi.waitFor(() => expect(prompts.map((prompt) => prompt.text)).toEqual(["Then the tests"]));
  });

  it("holds a new room's prompts until startDispatch when asked to", async () => {
    const { room, calls } = await setUp({ holdDispatch: true });
    room.submitHostPrompt("Before the agent starts");
    expect(room.snapshot().queue.map((prompt) => prompt.text)).toEqual(["Before the agent starts"]);
    expect(calls.prompts).toEqual([]);
    room.startDispatch();
    expect(calls.prompts.map((prompt) => prompt.text)).toEqual(["Before the agent starts"]);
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

describe("RoomHost over the relay and a loopback listener", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  /** The way HostedRoom serves a VS Code host: the relay plus a gated loopback listener for the host's own UI. */
  async function setUp(restore?: RoomHostOptions["restore"]) {
    const relay = new RelayServer({ logger: () => undefined });
    const { port } = await relay.listen({ host: "127.0.0.1", port: 0 });
    const relayUrl = `ws://127.0.0.1:${port}`;
    const relayTransport = new RelayTransport(relayUrl);
    const { code } = await relayTransport.open();
    const pathSecret = randomBytes(32).toString("base64url");
    const loopback = new DirectTransport(code, { pathSecret, loopbackOnly: true });
    const composite = new CompositeTransport([{ origin: "relay", transport: relayTransport }, { origin: "loopback", transport: loopback }]);
    const key = sessionKey(secret, code);
    const room = new RoomHost({ roomId: code, hostName: "Ada", key, transport: composite, isOwnWindow: (conn) => composite.origin(conn) === "loopback", ...callbacks().options, ...(restore ? { restore } : {}) });
    const { port: loopbackPort } = await loopback.listen();
    cleanups.push(() => relay.close(), () => relayTransport.close(), () => loopback.close());
    const join = async (via: "relay" | "loopback", name: string, extra: HelloExtra = {}) => {
      const base = via === "relay" ? relayUrl : `ws://127.0.0.1:${loopbackPort}/host-ui/${pathSecret}`;
      const client = await Client.join(roomJoinUrl(base, code), key, name, undefined, undefined, extra);
      cleanups.push(() => client.socket.terminate());
      return client;
    };
    return { room, composite, join };
  }

  it("resyncs only the connections the filter picks: the relay's, not the loopback's", async () => {
    const { room, composite, join } = await setUp();
    const ui = await join("loopback", "Ada");
    const grace = await join("relay", "Grace");
    await Promise.all([ui.welcome, grace.welcome]);
    room.resync((conn) => composite.origin(conn) !== "loopback");
    expect(await grace.closed).toEqual({ code: closeCode.catchUp, reason: "The host reconnected; catching you up" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(ui.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("gives the host's window its role by the key its connection proved, whatever ID anyone claims", async () => {
    const { room, join } = await setUp();
    const own = newRejoinIdentity();
    const ui = await join("relay", "Ada", { rejoin: own });
    // The same name, and a different key.
    const other = await join("relay", "Ada");
    const [{ selfId }, { selfId: otherId }] = await Promise.all([ui.welcome, other.welcome]);
    room.grantOwnWindow(rejoinPublicKey(own));
    const capabilities = (id: string) => room.participants().find((participant) => participant.id === id)?.capabilities;
    expect(capabilities(selfId)).toContain("reviewer");
    expect(capabilities(otherId)).not.toContain("reviewer");
    // Everyone is told which one is the host's window, and the other stands out wherever a name is shown.
    expect(room.participants().filter((participant) => participant.hostWindow).map((participant) => participant.id)).toEqual([selfId]);
    expect(room.participants().map((participant) => room.labelOf(participant)).sort()).toEqual(["Ada", `Ada (${otherId.slice(0, 8)})`]);
    const grace = await join("relay", "Grace");
    expect((await grace.welcome).participants.find((participant) => participant.id === selfId)).toMatchObject({ hostWindow: true });
    // The window's own reconnect is known from the start.
    ui.socket.terminate();
    const again = await join("relay", "Ada", { rejoin: own });
    expect((await again.welcome).participants.find((participant) => participant.id === selfId)).toMatchObject({ hostWindow: true });
  });

  it("marks the host's window as it arrives, over the loopback listener or by a key named before it connects", async () => {
    const { room, join } = await setUp();
    const grace = await join("relay", "Ada");
    // From here on, newcomers start as viewers.
    room.setParticipantCapabilities((await grace.welcome).selfId, ["viewer"]);
    const joined = async (client: Promise<Client>) => {
      const { selfId } = await (await client).welcome;
      return { selfId, joined: await grace.next("participant.joined", (message) => message.participant.id === selfId) };
    };
    const roles = expect.arrayContaining(["viewer", "prompter", "reviewer"]);
    const loopback = await joined(join("loopback", "Ada"));
    expect(loopback.joined.participant).toMatchObject({ hostWindow: true, capabilities: roles });
    const own = newRejoinIdentity();
    room.grantOwnWindow(rejoinPublicKey(own));
    const relayed = await joined(join("relay", "Ada", { rejoin: own }));
    expect(relayed.joined.participant).toMatchObject({ hostWindow: true, capabilities: roles });
    expect(room.ownWindowIds()).toEqual([loopback.selfId, relayed.selfId]);
    const other = await joined(join("relay", "Ada", { rejoin: newRejoinIdentity() }));
    expect(other.joined.participant).not.toHaveProperty("hostWindow");
    expect(other.joined.participant.capabilities).toEqual(["viewer"]);
  });

  it("never lets an admitted participant hold 'host', on any origin, whatever capabilities it is given or restored with", async () => {
    const { room, join } = await setUp();
    const identity = newRejoinIdentity();
    const ui = await join("loopback", "Ada", { rejoin: identity });
    const grace = await join("relay", "Grace");
    const noHost = () => expect(room.participants().filter((participant) => participant.capabilities.includes("host"))).toEqual([]);
    for (const client of [ui, grace]) {
      const { selfId, participants } = await client.welcome;
      expect(participants.filter((participant) => participant.capabilities.includes("host")).map((participant) => participant.id)).not.toContain(selfId);
      room.setParticipantCapabilities(selfId, ["viewer", "prompter", "reviewer", "host"]);
      expect((await client.next("participant.capabilities", (message) => message.participantId === selfId)).capabilities).not.toContain("host");
    }
    noHost();

    // Saved state edited to remember 'host' still admits without it.
    const snapshot = room.snapshot();
    for (const [, remembered] of snapshot.returning) remembered.capabilities.push("host");
    const restored = await setUp(snapshot);
    const again = await restored.join("loopback", "Ada", { rejoin: identity });
    expect((await again.welcome).participants.find((participant) => participant.name === "Ada" && !participant.host)?.capabilities).toEqual(["viewer", "prompter", "reviewer"]);
    expect(restored.room.participants().filter((participant) => participant.capabilities.includes("host"))).toEqual([]);
  });
});

/** A RoomClient (the real client library) and everything it reported. */
function watchedClient(baseUrl: string, code: string, reviewerSecret?: string) {
  const seen = { statuses: [] as RoomClientStatus[], notices: [] as RoomClientNotice[], fatals: [] as string[], welcomes: 0 };
  const client = new RoomClient({
    invite: { baseUrl, code, secret, joinUrl: roomJoinUrl(baseUrl, code), ...(reviewerSecret ? { reviewerSecret } : {}) },
    hello: { name: "Grace" },
    onMessage: (message) => { if (message.type === "room.welcome") seen.welcomes += 1; },
    onStatus: (status) => { seen.statuses.push(status); },
    onNotice: (notice) => { seen.notices.push(notice); },
    onFatal: (message) => { seen.fatals.push(message); },
    reconnectDelayMs: 20,
  });
  client.start();
  return { client, seen };
}

function errorNotices(notices: RoomClientNotice[]): string[] {
  return notices.flatMap((notice) => notice.kind === "error" ? [notice.message] : []);
}

describe.each(["relay", "direct"] as const)("RoomHost kicks over a %s connection", (mode) => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  async function hostRoom(extra: Partial<RoomHostOptions> = {}) {
    const { options } = callbacks();
    if (mode === "direct") {
      const code = "K7MNP-4XQ2R";
      const key = sessionKey(secret, code);
      const transport = new DirectTransport(code);
      const room = new RoomHost({ roomId: code, hostName: "Ada", key, transport, ...options, ...extra });
      const { port } = await transport.listen({ host: "127.0.0.1", port: 0 });
      cleanups.push(() => transport.close());
      // A direct host closes with exactly the kick's code.
      return { baseUrl: `ws://127.0.0.1:${port}`, code, key, room, kicks: undefined, closeCodes: (code: number) => [code] };
    }
    const relay = new RelayServer({ logger: () => undefined });
    const { port } = await relay.listen({ host: "127.0.0.1", port: 0 });
    const baseUrl = `ws://127.0.0.1:${port}`;
    const transport = new RelayTransport(baseUrl);
    const { code } = await transport.open();
    const key = sessionKey(secret, code);
    const send = vi.spyOn((transport as unknown as { socket: WebSocket }).socket, "send");
    const room = new RoomHost({ roomId: code, hostName: "Ada", key, transport, ...options, ...extra });
    cleanups.push(() => relay.close(), () => transport.close());
    const kicks = () => send.mock.calls.flatMap(([data]) => typeof data === "string" ? [JSON.parse(data) as HostControl] : []).filter((control) => control.t === "kick");
    return { baseUrl, code, key, room, kicks, closeCodes: (code: number) => [code] };
  }

  async function join(baseUrl: string, code: string, key: Buffer, extra: HelloExtra = {}) {
    const client = await Client.join(roomJoinUrl(baseUrl, code), key, "Lin", undefined, undefined, extra);
    cleanups.push(() => client.socket.terminate());
    return client;
  }

  function watch(baseUrl: string, code: string, reviewerSecret?: string) {
    const watched = watchedClient(baseUrl, code, reviewerSecret);
    cleanups.push(() => watched.client.close());
    return watched.seen;
  }

  it("asks participants to catch up with 4021 after a resync, and a RoomClient reconnects silently", async () => {
    const { baseUrl, code, key, room, kicks, closeCodes } = await hostRoom();
    const seen = watch(baseUrl, code);
    await vi.waitFor(() => expect(seen.welcomes).toBe(1));
    const lin = await join(baseUrl, code, key, { history: {} });
    room.resync();
    const closed = await lin.closed;
    expect(closeCodes(closeCode.catchUp)).toContain(closed.code);
    expect(closed.reason).toBe("The host reconnected; catching you up");
    expect(lin.notices).toEqual([]);
    if (kicks) expect(kicks()).toContainEqual(expect.objectContaining({ fatal: false, code: closeCode.catchUp }));
    await vi.waitFor(() => expect(seen.welcomes).toBe(2));
    expect(seen.statuses.slice(-2)).toEqual(["reconnecting", "connected"]);
    expect(seen.notices).toEqual([]);
    expect(seen.fatals).toEqual([]);
  });

  it("asks reviewers to reconnect with 4022 when the invite is replaced, which a RoomClient shows once", async () => {
    const { baseUrl, code, key, room, kicks, closeCodes } = await hostRoom();
    const reviewerSecret = newReviewerSecret();
    room.setReviewerInvite({ secret: reviewerSecret, code });
    const seen = watch(baseUrl, code, reviewerSecret);
    await vi.waitFor(() => expect(room.participants().find((participant) => participant.name === "Grace")?.capabilities).toContain("reviewer"));
    const lin = await join(baseUrl, code, key, { rejoin: newRejoinIdentity(), reviewer: { secret: reviewerSecret, code } });
    await vi.waitFor(() => expect(room.participants().find((participant) => participant.name === "Lin")?.capabilities).toContain("reviewer"));
    room.setReviewerInvite({ secret: newReviewerSecret(), code });
    const closed = await lin.closed;
    expect(closeCodes(closeCode.reconnect)).toContain(closed.code);
    expect(closed.reason).toBe("The host replaced the reviewer invite");
    expect(lin.notices).toEqual([]);
    if (kicks) expect(kicks()).toContainEqual(expect.objectContaining({ fatal: false, code: closeCode.reconnect }));
    await vi.waitFor(() => expect(seen.welcomes).toBe(2));
    expect(errorNotices(seen.notices).filter((message) => message === "The host replaced the reviewer invite")).toHaveLength(1);
    expect(seen.fatals).toEqual([]);
  });

  it("ends the room with 4005, which a RoomClient reports as fatal", async () => {
    const { baseUrl, code, key, room, kicks, closeCodes } = await hostRoom();
    const seen = watch(baseUrl, code);
    await vi.waitFor(() => expect(seen.welcomes).toBe(1));
    const lin = await join(baseUrl, code, key);
    room.close();
    const closed = await lin.closed;
    expect(closeCodes(closeCode.ended)).toContain(closed.code);
    expect(closed.reason).toBe("The host ended the room");
    expect(lin.notices).toEqual([expect.objectContaining({ t: "error", message: "The host ended the room", fatal: true })]);
    if (kicks) expect(kicks()).toContainEqual({ t: "kick", conn: expect.any(Number), reason: "The host ended the room", code: closeCode.ended });
    else expect(lin.notices).toEqual([{ t: "error", message: "The host ended the room", fatal: true, code: closeCode.ended }]);
    await vi.waitFor(() => expect(seen.fatals).toEqual(["The host ended the room"]));
  });

  it.each(["rejoin", "history"] as const)("turns away a hello without %s: a sealed room.error, then an outdated close (4010)", async (missing) => {
    const warnings: string[] = [];
    const { baseUrl, code, key, room, kicks } = await hostRoom({ onWarning: (message) => { warnings.push(message); } });
    const identity = newRejoinIdentity();
    const lin = await join(baseUrl, code, key, { rejoin: identity });
    const { selfId } = await lin.welcome;
    // The same person's older client: it must not retire the live connection, nor be announced.
    const old = await Client.connect(roomJoinUrl(baseUrl, code), key, "Lin", undefined, undefined, missing === "rejoin" ? { rejoin: undefined } : { rejoin: identity, history: undefined });
    cleanups.push(() => old.socket.terminate());
    expect(await old.next("room.error")).toEqual({ type: "room.error", message: hostOutdatedMessage, fatal: true, code: closeCode.outdated });
    expect(await old.closed).toEqual({ code: closeCode.outdated, reason: hostOutdatedMessage });
    expect(old.notices).toEqual([expect.objectContaining({ t: "error", message: hostOutdatedMessage, fatal: true })]);
    if (kicks) expect(kicks()).toContainEqual({ t: "kick", conn: expect.any(Number), reason: hostOutdatedMessage, code: closeCode.outdated });
    expect(old.messages.filter((message) => message.type === "room.welcome")).toEqual([]);
    expect(room.participants().map((participant) => participant.id)).toEqual([selfId]);
    expect(lin.socket.readyState).toBe(WebSocket.OPEN);
    expect(lin.messages.filter((message) => message.type === "participant.joined" || message.type === "participant.left")).toEqual([]);
    expect(warnings).toEqual(["Turned away Lin: their MultiCode is too old for this room."]);
  });

  it("refuses a display name with control characters, which a RoomClient reports as fatal with the reason", async () => {
    const warnings: string[] = [];
    const { baseUrl, code, room, kicks } = await hostRoom({ onWarning: (message) => { warnings.push(message); } });
    const fatals: string[] = [];
    const client = new RoomClient({
      invite: { baseUrl, code, secret, joinUrl: roomJoinUrl(baseUrl, code) },
      hello: { name: "\u001b]0;PWNED\u0007Mallory" },
      onMessage: () => undefined,
      onFatal: (message) => { fatals.push(message); },
      reconnectDelayMs: 20,
    });
    cleanups.push(() => client.close());
    client.start();
    await vi.waitFor(() => expect(fatals).toEqual([new DisplayNameError().message]));
    if (kicks) expect(kicks()).toContainEqual({ t: "kick", conn: expect.any(Number), reason: new DisplayNameError().message, code: closeCode.kicked });
    expect(room.participants()).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("turns away a participant over the limit with a sealed room.error coded 4007", async () => {
    const { baseUrl, code, key } = await hostRoom({ maxParticipants: 1 });
    await join(baseUrl, code, key);
    const extra = await Client.connect(roomJoinUrl(baseUrl, code), key, "Mallory");
    cleanups.push(() => extra.socket.terminate());
    expect(await extra.next("room.error")).toEqual({ type: "room.error", message: "Room participant limit of 1 reached", fatal: true, code: closeCode.full });
    expect((await extra.closed).reason).toBe("Room participant limit reached");
  });
});

describe("DirectTransport close codes", () => {
  const code = "K7MNP-4XQ2R";
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  async function listen(maxConnections?: number) {
    const transport = new DirectTransport(code, maxConnections === undefined ? {} : { maxConnections });
    const conns: number[] = [];
    transport.attach({ open: (conn) => { conns.push(conn); }, data: () => undefined, close: () => undefined });
    const { port } = await transport.listen({ host: "127.0.0.1", port: 0 });
    cleanups.push(() => transport.close());
    const connect = async () => {
      const socket = new WebSocket(roomJoinUrl(`ws://127.0.0.1:${port}`, code));
      cleanups.push(() => socket.terminate());
      const controls: unknown[] = [];
      socket.on("message", (data, isBinary) => { if (!isBinary) controls.push(JSON.parse(data.toString())); });
      const closed = new Promise<{ code: number; reason: string }>((resolve) => socket.once("close", (closeCode, reason) => resolve({ code: closeCode, reason: reason.toString() })));
      await new Promise((resolve) => socket.once("open", resolve));
      return { socket, controls, closed };
    };
    return { transport, conns, connect };
  }

  it("refuses a participant over its connection limit with a coded control and 4007", async () => {
    const { transport, connect } = await listen(1);
    // One the host has admitted: a challenge, its answer, and the acceptance.
    const { socket } = await connect();
    const answered = new Promise<void>((resolve) => transport.attach({ open: () => undefined, data: () => resolve(), close: () => undefined }));
    socket.once("message", () => socket.send(new Uint8Array([2])));
    transport.send(1, new Uint8Array([1]));
    await answered;
    transport.send(1, new Uint8Array([3]));
    const extra = await connect();
    expect(await extra.closed).toEqual({ code: closeCode.full, reason: "Room participant limit of 1 reached" });
    expect(extra.controls).toEqual([{ t: "error", message: "Room participant limit of 1 reached", fatal: true, code: closeCode.full }]);
  });

  it("refuses text frames with 4006, closes a flood with 4008 and a slow reader with 4012", async () => {
    const { transport, conns, connect } = await listen();
    const text = await connect();
    text.socket.send("hello");
    expect(await text.closed).toEqual({ code: closeCode.binaryOnly, reason: "Room messages must be binary" });
    expect(text.controls).toEqual([{ t: "error", message: "Room messages must be binary", fatal: true, code: closeCode.binaryOnly }]);

    const flood = await connect();
    for (let index = 0; index < 400; index += 1) flood.socket.send(new Uint8Array([index % 256]));
    expect(await flood.closed).toEqual({ code: closeCode.rateLimited, reason: "Rate limit exceeded" });
    expect(flood.controls).toEqual([]);

    const slow = await connect();
    await vi.waitFor(() => expect(conns).toHaveLength(3));
    const { socket } = (transport as unknown as { connections: Map<number, { socket: WebSocket }> }).connections.get(conns[2] as number) as { socket: WebSocket };
    Object.defineProperty(socket, "bufferedAmount", { get: () => 9 * 1024 * 1024 });
    transport.send(conns[2] as number, new Uint8Array([1]));
    expect(await slow.closed).toEqual({ code: closeCode.tooSlow, reason: "Connection is too slow to keep up with the room" });
  });

  it("closes with 1012 on a pause and with a coded 4005 when the room ends", async () => {
    const paused = await listen();
    const restarting = await paused.connect();
    await paused.transport.pause();
    expect(await restarting.closed).toEqual({ code: 1012, reason: "The host is restarting" });
    expect(restarting.controls).toEqual([]);

    const ended = await listen();
    const leaving = await ended.connect();
    await ended.transport.close();
    expect(await leaving.closed).toEqual({ code: closeCode.ended, reason: "The host ended the room" });
    expect(leaving.controls).toEqual([{ t: "error", message: "The host ended the room", fatal: true, code: closeCode.ended }]);
  });
});

describe("RelayTransport resume", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  /** A relay that creates one room, then answers every resume with `answer`. */
  async function fakeRelay(answer: (socket: WebSocket) => void) {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise((resolve) => server.once("listening", resolve));
    let host: WebSocket | undefined;
    let resumes = 0;
    server.on("connection", (socket) => socket.once("message", (data) => {
      const message = JSON.parse(data.toString()) as HostControl;
      if (message.t === "create") { host = socket; socket.send(JSON.stringify({ t: "created", code: "K7MNP-4XQ2R", resumeToken: "token" })); return; }
      resumes += 1;
      answer(socket);
    }));
    cleanups.push(() => new Promise<void>((resolve) => { for (const client of server.clients) client.terminate(); server.close(() => resolve()); }));
    const address = server.address() as { port: number };
    return { url: `ws://127.0.0.1:${address.port}`, resumes: () => resumes, dropHost: () => host?.terminate() };
  }

  async function hostThrough(url: string) {
    const transport = new RelayTransport(url, () => undefined, 30_000);
    cleanups.push(() => transport.close());
    const lost = new Promise<Error>((resolve) => transport.onLost(resolve));
    await transport.open();
    return { transport, lost };
  }

  it("says nothing is lost when the host stops while resuming, and does not take the room back", async () => {
    let answerResume: (() => void) | undefined;
    const relay = await fakeRelay((socket) => { answerResume = () => socket.send(JSON.stringify({ t: "resumed", code: "K7MNP-4XQ2R", conns: [] })); });
    const transport = new RelayTransport(relay.url, () => undefined, 30_000);
    const states: string[] = [];
    let lostError: Error | undefined;
    transport.onLost((error) => { lostError = error; });
    transport.onConnectionChange((state) => states.push(state));
    await transport.open();
    relay.dropHost();
    await vi.waitFor(() => expect(relay.resumes()).toBe(1));
    const stopped = transport.pause();
    answerResume?.();
    await stopped;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(states).toEqual(["reconnecting"]);
    expect(lostError).toBeUndefined();
    expect(transport.connected).toBe(false);
  });

  it("stops waiting between resume attempts at once when the host stops, without reporting the room lost", async () => {
    const relay = await fakeRelay((socket) => socket.terminate());
    const transport = new RelayTransport(relay.url, () => undefined, 30_000);
    let lostError: Error | undefined;
    transport.onLost((error) => { lostError = error; });
    await transport.open();
    relay.dropHost();
    await vi.waitFor(() => expect(relay.resumes()).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await transport.pause();
    // Past the first retry's 1 s wait, after which a resume that ignored the stop would report the room lost.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(lostError).toBeUndefined();
    expect(relay.resumes()).toBe(1);
  });

  it("stops after one attempt when the relay has dropped the room", async () => {
    const relay = new RelayServer({ logger: () => undefined });
    const { port } = await relay.listen({ host: "127.0.0.1", port: 0 });
    const restarted = new RelayServer({ logger: () => undefined });
    const { port: restartedPort } = await restarted.listen({ host: "127.0.0.1", port: 0 });
    cleanups.push(() => relay.close(), () => restarted.close());
    const { transport, lost } = await hostThrough(`ws://127.0.0.1:${port}`);
    const connects = vi.spyOn(transport as unknown as { connectOnce: (code?: string) => Promise<WebSocket> }, "connectOnce");
    // The same relay address, now served by a relay that restarted and has no rooms.
    (transport as unknown as { relayUrl: string }).relayUrl = `ws://127.0.0.1:${restartedPort}`;
    (transport as unknown as { socket: WebSocket }).socket.terminate();
    const error = await lost;
    expect(error).toBeInstanceOf(RelayRefusal);
    expect(error.message).toBe("This room has closed or the resume credentials are invalid");
    expect(connects).toHaveBeenCalledTimes(1);
  });

  it("stops after one attempt on a legacy relay's uncoded refusal, by its frozen reason", async () => {
    const relay = await fakeRelay((socket) => {
      socket.send(JSON.stringify({ t: "error", message: "This room has closed or the resume credentials are invalid", fatal: true }));
      socket.close(1008, "This room has closed or the resume credentials are invalid");
    });
    const { lost } = await hostThrough(relay.url);
    relay.dropHost();
    const error = await lost;
    expect(error).toMatchObject({ message: "This room has closed or the resume credentials are invalid" });
    expect((error as RelayRefusal).code).toBeUndefined();
    expect(relay.resumes()).toBe(1);
  });

  it("stops after one attempt on a coded refusal or a coded close, whatever the reason says", async () => {
    for (const answer of [
      (socket: WebSocket) => { socket.send(JSON.stringify({ t: "error", message: "Gone", fatal: true, code: closeCode.notFound })); socket.close(closeCode.notFound, "Gone"); },
      (socket: WebSocket) => socket.close(closeCode.ended),
      (socket: WebSocket) => { socket.send(JSON.stringify({ t: "error", message: "Update this host", fatal: true, code: closeCode.outdated })); socket.close(closeCode.outdated, "Update this host"); },
    ]) {
      const relay = await fakeRelay(answer);
      const { lost } = await hostThrough(relay.url);
      relay.dropHost();
      const error = await lost;
      expect(error).toBeInstanceOf(RelayRefusal);
      expect([closeCode.notFound, closeCode.ended, closeCode.outdated]).toContain((error as RelayRefusal).code);
      expect(relay.resumes()).toBe(1);
    }
  });

  it("tells the host why a busy relay refuses the resume, and keeps trying until it succeeds", async () => {
    let answered = 0;
    const relay = await fakeRelay((socket) => {
      answered += 1;
      if (answered > 2) { socket.send(JSON.stringify({ t: "resumed", code: "K7MNP-4XQ2R", conns: [] })); return; }
      socket.send(JSON.stringify({ t: "error", message: "This network already has 5 open rooms", fatal: true, code: closeCode.busy }));
      socket.close(closeCode.busy, "This network already has 5 open rooms");
    });
    const statuses: string[] = [];
    const transport = new RelayTransport(relay.url, (status) => statuses.push(status), 30_000);
    cleanups.push(() => transport.close());
    await transport.open();
    relay.dropHost();
    await vi.waitFor(() => expect(statuses).toContain("Room resumed."), { timeout: 6_000 });
    expect(relay.resumes()).toBe(3);
    // Reported once, not on every attempt.
    expect(statuses.filter((status) => status.startsWith("This network already has 5 open rooms"))).toEqual([
      "This network already has 5 open rooms; still trying to resume the room…",
    ]);
  });

  it("keeps trying a restarted host's reopen while a busy relay refuses it, saying why once", async () => {
    let answered = 0;
    const relay = await fakeRelay((socket) => {
      answered += 1;
      if (answered > 2) { socket.send(JSON.stringify({ t: "resumed", code: "K7MNP-4XQ2R", conns: [] })); return; }
      socket.send(JSON.stringify({ t: "error", message: "This network already has 5 open rooms", fatal: true, code: closeCode.busy }));
      socket.close(closeCode.busy, "This network already has 5 open rooms");
    });
    const statuses: string[] = [];
    const restarted = new RelayTransport(relay.url, (status) => statuses.push(status), 30_000);
    cleanups.push(() => restarted.close());
    await expect(restarted.reopen("K7MNP-4XQ2R", "token")).resolves.toEqual({ code: "K7MNP-4XQ2R", reconnecting: 0, renewed: false });
    expect(relay.resumes()).toBe(3);
    expect(statuses).toEqual(["This network already has 5 open rooms; still trying to resume the room…"]);
  });

  it("gives up a restarted host's reopen on a busy relay once its resume window is over", async () => {
    const relay = await fakeRelay((socket) => {
      socket.send(JSON.stringify({ t: "error", message: "This network already has 5 open rooms", fatal: true, code: closeCode.busy }));
      socket.close(closeCode.busy, "This network already has 5 open rooms");
    });
    const restarted = new RelayTransport(relay.url, () => undefined, 2_500);
    cleanups.push(() => restarted.close());
    await expect(restarted.reopen("K7MNP-4XQ2R", "token")).rejects.toMatchObject({ code: closeCode.busy });
    expect(relay.resumes()).toBe(2);
  });

  it("stops a restarted host's busy reopen at once when the host stops, without waiting out the retry", async () => {
    const relay = await fakeRelay((socket) => {
      socket.send(JSON.stringify({ t: "error", message: "This network already has 5 open rooms", fatal: true, code: closeCode.busy }));
      socket.close(closeCode.busy, "This network already has 5 open rooms");
    });
    let refused: () => void = () => undefined;
    const busy = new Promise<void>((resolve) => { refused = resolve; });
    const restarted = new RelayTransport(relay.url, () => refused(), 30_000);
    const reopening = restarted.reopen("K7MNP-4XQ2R", "token");
    reopening.catch(() => undefined);
    await busy;
    const stoppedAt = Date.now();
    await restarted.close();
    await expect(reopening).rejects.toMatchObject({ code: closeCode.busy });
    // The first wait between tries is a second.
    expect(Date.now() - stoppedAt).toBeLessThan(500);
    expect(relay.resumes()).toBe(1);
  });

  it("closes a room the relay hands back after the host stopped, as the stop asked", async () => {
    let answer: (() => void) | undefined;
    const closes: number[] = [];
    const relay = await fakeRelay((socket) => {
      socket.once("close", (code) => closes.push(code));
      answer = () => socket.send(JSON.stringify({ t: "resumed", code: "K7MNP-4XQ2R", conns: [] }));
    });
    const restarted = new RelayTransport(relay.url, () => undefined, 30_000);
    const reopening = restarted.reopen("K7MNP-4XQ2R", "token");
    reopening.catch(() => undefined);
    await vi.waitFor(() => expect(answer).toBeDefined());
    await restarted.close();
    answer?.();
    await expect(reopening).rejects.toThrow("The host stopped before the room was resumed");
    await vi.waitFor(() => expect(closes).toEqual([1000]));
    expect(restarted.connected).toBe(false);
  });

  it("ends a paused room without resuming it, and counts a relay's 'room is gone' as ended", async () => {
    const sent: HostControl[] = [];
    const relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise((resolve) => relay.once("listening", resolve));
    relay.on("connection", (socket) => socket.once("message", (data) => {
      sent.push(JSON.parse(data.toString()) as HostControl);
      socket.send(JSON.stringify({ t: "error", message: "The host ended the room", fatal: true, code: closeCode.ended }));
      socket.close(closeCode.ended, "The host ended the room");
    }));
    cleanups.push(() => new Promise<void>((resolve) => relay.close(() => resolve())));
    await expect(new RelayTransport(`ws://127.0.0.1:${(relay.address() as { port: number }).port}`).endPausedRoom("K7MNP-4XQ2R", "token")).resolves.toBe(true);
    expect(sent).toEqual([{ t: "resume", code: "K7MNP-4XQ2R", resumeToken: "token", end: true }]);
  });

  it("keeps retrying when the relay closes without saying the room is gone", async () => {
    const relay = await fakeRelay((socket) => socket.close(1011, "Internal error"));
    await hostThrough(relay.url);
    relay.dropHost();
    await vi.waitFor(() => expect(relay.resumes()).toBeGreaterThanOrEqual(2), { timeout: 3_000 });
  });

  it("rejects a refused reopen with a RelayRefusal the host recognises as a closed room", async () => {
    const relay = new RelayServer({ logger: () => undefined });
    const { port } = await relay.listen({ host: "127.0.0.1", port: 0 });
    cleanups.push(() => relay.close());
    const first = new RelayTransport(`ws://127.0.0.1:${port}`);
    cleanups.push(() => first.close());
    const { code } = await first.open();
    const restarted = new RelayTransport(`ws://127.0.0.1:${port}`);
    cleanups.push(() => restarted.close());
    const error = await restarted.reopen(code, "not-the-token").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RelayRefusal);
    expect(isRoomGoneClose((error as RelayRefusal).code, (error as RelayRefusal).message)).toBe(true);
  });
});

describe("RoomHost queue limits on restore", () => {
  const quiet: RoomTransport = { attach: () => undefined, send: () => undefined, broadcast: () => undefined, kick: () => undefined };
  const prompt = (promptId: string, participantId: string, text = "Fix it"): QueuedPrompt => ({ promptId, participantId, participantName: participantId, text, submittedAt: new Date(0).toISOString() });

  it("holds a saved queue to the same limits as live submissions, keeping the host's prompts and the oldest", () => {
    const key = sessionKey(secret, "K7MNP-4XQ2R");
    const { options } = callbacks();
    const saved = new RoomHost({ roomId: "K7MNP-4XQ2R", hostName: "Ada", key, transport: quiet, ...options }).snapshot();
    saved.queue = [
      prompt("h1", "host"),
      ...Array.from({ length: 4 }, (_, index) => prompt(`g${index}`, "grace")),
      prompt("big", "lin", "x".repeat(5_000)),
      prompt("l1", "lin"),
      prompt("v1", "vic"),
    ];
    const warnings: string[] = [];
    const restored = new RoomHost({ roomId: "K7MNP-4XQ2R", hostName: "Ada", key, transport: quiet, ...options, restore: saved, queueLimits: { perParticipant: 2, prompts: 5, bytes: 4_000 }, onWarning: (message) => { warnings.push(message); } });
    expect(restored.snapshot().queue.map((queued) => queued.promptId)).toEqual(["h1", "g0", "g1", "l1", "v1"]);
    expect(warnings).toEqual(["Dropped 3 queued prompts from the saved room: the queue was over its limit."]);
  });
});
