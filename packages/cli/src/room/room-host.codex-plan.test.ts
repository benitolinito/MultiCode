import { randomBytes } from "node:crypto";
import { PassThrough, Writable } from "node:stream";
import { CodexAppServerAdapter, type CodexSpawn } from "@multicode/agent-adapters";
import { ParticipantSession, decisionDigest, newRejoinIdentity, roomJoinUrl, sessionKey, type AgentEvent, type RoomClientMessage, type RoomServerMessage } from "@multicode/protocol";
import { RelayServer } from "@multicode/relay";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { RoomHost } from "./room-host.js";
import { RelayTransport } from "./transports.js";

/** A participant speaking the real session protocol over a real socket. */
class Client {
  readonly messages: RoomServerMessage[] = [];
  private readonly session: ParticipantSession;

  constructor(readonly socket: WebSocket, key: Buffer, name: string) {
    this.session = new ParticipantSession(key, { name, rejoin: newRejoinIdentity(), history: {} });
    socket.on("message", (data, isBinary) => {
      if (!isBinary) return;
      const { reply, messages } = this.session.receive(new Uint8Array(data as Buffer));
      if (reply) socket.send(reply);
      this.messages.push(...messages);
    });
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

/**
 * A Codex app-server that plays a plan-mode room: a turn started in plan
 * collaboration mode writes a plan; any other turn writes a line. Every turn
 * reports its tokens as a running thread total, `tokens[n]` for the n-th turn.
 */
function planningCodex(tokens: number[]): { spawn: CodexSpawn; turnStarts: Array<Record<string, unknown>> } {
  const turnStarts: Array<Record<string, unknown>> = [];
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const send = (message: Record<string, unknown>) => { stdout.write(`${JSON.stringify(message)}\n`); };
  let total = 0;
  const runTurn = (turnId: string, planning: boolean) => {
    const used = tokens[turnStarts.length - 1] ?? 0;
    total += used;
    const params = { threadId: "thr", turnId };
    send({ method: "turn/started", params: { threadId: "thr", turn: { id: turnId } } });
    send(planning
      ? { method: "item/completed", params: { ...params, item: { type: "plan", id: `plan_${turnId}`, text: "1. Read the parser\n2. Fix it" } } }
      : { method: "item/completed", params: { ...params, item: { type: "agentMessage", id: `msg_${turnId}`, text: "Done" } } });
    send({ method: "thread/tokenUsage/updated", params: { ...params, tokenUsage: { total: { totalTokens: total }, last: { totalTokens: used } } } });
    send({ method: "turn/completed", params: { threadId: "thr", turn: { id: turnId, status: "completed" } } });
  };
  const answer = (message: { id?: number; method?: string; params?: Record<string, unknown> }) => {
    if (message.id === undefined || !message.method) return;
    const reply = (result: Record<string, unknown>) => send({ id: message.id, result });
    switch (message.method) {
      case "model/list": return reply({ data: [{ id: "gpt-test", model: "gpt-test", displayName: "GPT Test", description: "", isDefault: true, defaultReasoningEffort: "medium", supportedReasoningEfforts: [] }] });
      case "config/read": return reply({ config: { mcp_servers: {} } });
      case "thread/start": return reply({ thread: { id: "thr" }, model: "gpt-test" });
      case "collaborationMode/list": return reply({ data: [{ name: "Plan", mode: "plan" }, { name: "Default", mode: "default" }] });
      case "turn/start": {
        turnStarts.push(message.params ?? {});
        const turnId = `turn_${turnStarts.length}`;
        const planning = (message.params?.collaborationMode as { mode?: string } | undefined)?.mode === "plan";
        reply({ turn: { id: turnId } });
        setTimeout(() => runTurn(turnId, planning), 5);
        return;
      }
      default: return reply({});
    }
  };
  let buffered = "";
  const stdin = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      buffered += chunk.toString();
      for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (line.trim()) answer(JSON.parse(line) as Parameters<typeof answer>[0]);
      }
      callback();
    },
  });
  const exits: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  return {
    turnStarts,
    spawn: () => ({
      stdin, stdout, stderr,
      kill: (signal) => { setImmediate(() => { for (const exit of exits) exit(null, signal ?? "SIGTERM"); stdout.end(); stderr.end(); }); },
      onExit: (listener) => { exits.push(listener); },
      onError: () => undefined,
    }),
  };
}

describe("RoomHost with a Codex plan awaiting approval", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  it("keeps the room turn open until the plan is implemented, and charges the implementation to the prompt's author", async () => {
    const relay = new RelayServer({ logger: () => undefined });
    const { port } = await relay.listen({ host: "127.0.0.1", port: 0 });
    const relayUrl = `ws://127.0.0.1:${port}`;
    const transport = new RelayTransport(relayUrl);
    const { code } = await transport.open();
    cleanups.push(() => relay.close(), () => transport.close());
    const key = sessionKey(randomBytes(32).toString("base64url"), code);

    // Grace's planning turn costs 100 tokens and its implementation 300; Bob's own turn 50.
    const codex = planningCodex([100, 300, 50]);
    const adapter = new CodexAppServerAdapter({ spawnProcess: codex.spawn, permissionMode: "plan", onDiagnostic: () => undefined });
    cleanups.push(() => adapter.stop());
    const room = new RoomHost({
      roomId: code, hostName: "Ada", key, transport, holdDispatch: true,
      onPrompt: async (prompt) => { await adapter.sendPrompt({ promptId: prompt.promptId, text: prompt.text }); },
      onSteer: async (prompt) => { await adapter.steer({ promptId: prompt.promptId, text: prompt.text }); },
      onInterrupt: async () => adapter.interrupt(),
      onWorkspaceAction: async () => undefined,
      onApproval: async (participant, requestId, decision) => { await adapter.resolveApproval(requestId, decision, { actorName: participant.name }); },
      onInput: async (participant, requestId, answers) => adapter.resolveInput(requestId, answers, { actorName: participant.name }),
      onCheckpointRequest: () => undefined,
    });
    cleanups.push(() => room.close());
    await adapter.start({ cwd: process.cwd() });
    room.publishAgentConfig(adapter.configuration());
    void (async () => {
      for await (const event of adapter.events()) {
        room.publishAgentEvent(event);
        if (event.type === "approval.resolved") room.publishAgentConfig(adapter.configuration());
      }
    })();
    room.startDispatch();

    const join = async (name: string) => {
      const socket = new WebSocket(roomJoinUrl(relayUrl, code));
      const client = new Client(socket, key, name);
      cleanups.push(() => socket.terminate());
      await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
      return { client, selfId: (await client.next("room.welcome")).selfId };
    };
    const grace = await join("Grace");
    const bob = await join("Bob");
    room.setParticipantCapabilities(grace.selfId, ["viewer", "prompter", "reviewer"]);
    await grace.client.next("participant.capabilities");

    grace.client.send({ type: "prompt.submit", promptId: "g1", text: "Plan the parser fix" });
    const asked = (await grace.client.next("agent.event", (message) => message.event.type === "approval.requested")).event as Extract<AgentEvent, { type: "approval.requested" }>;
    expect(asked).toMatchObject({ requestId: "codex-plan:turn_1", approvalKind: "codex.plan", details: { toolName: "ExitPlanMode", input: { plan: "1. Read the parser\n2. Fix it" } }, request: { kind: "plan" } });

    // Bob's prompt waits: the room's turn has not ended, though Codex's has.
    bob.client.send({ type: "prompt.submit", promptId: "b1", text: "Then the docs" });
    await grace.client.next("prompt.queued", (message) => message.prompt.promptId === "b1");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(codex.turnStarts).toHaveLength(1);
    expect(grace.client.messages.some((message) => message.type === "agent.event" && message.event.type === "turn.completed")).toBe(false);

    grace.client.send({ type: "approval.resolve", requestId: asked.requestId, decision: "accept", digest: decisionDigest(asked) });
    expect((await grace.client.next("agent.event", (message) => message.event.type === "approval.resolved")).event).toMatchObject({ decision: "accept", actorName: "Grace" });
    expect((await grace.client.next("agent.config", (message) => message.config.permissionMode === "ask")).config.permissionMode).toBe("ask");
    const completed = await grace.client.next("agent.event", (message) => message.event.type === "turn.completed");
    expect(completed.event).toMatchObject({ turnId: "turn_1", status: "completed" });
    expect(codex.turnStarts[1]).toMatchObject({ input: [{ type: "text", text: "Implement the plan." }], approvalPolicy: "untrusted", collaborationMode: { mode: "default" } });

    // Only then does Bob's prompt run, in its own turn.
    await grace.client.next("agent.event", (message) => message.event.type === "turn.completed" && message.event.turnId === "turn_3");
    expect(codex.turnStarts).toHaveLength(3);
    await vi.waitFor(() => expect(room.usageReport().usage).toMatchObject([
      { name: "Grace", prompts: 1, tokens: 400 },
      { name: "Bob", prompts: 1, tokens: 50 },
    ]));
    // One room turn for Grace: the implementation's start was never shown.
    const started = grace.client.messages.filter((message) => message.type === "agent.event" && message.event.type === "turn.started");
    expect(started.map((message) => message.type === "agent.event" && "turnId" in message.event ? message.event.turnId : undefined)).not.toContain("turn_2");
  });
});
