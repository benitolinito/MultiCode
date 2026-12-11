import { randomBytes } from "node:crypto";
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

describe("RoomHost with a request the agent withdrew", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  it("refuses a reviewer's answer to the withdrawn request without calling onApproval", async () => {
    const relay = new RelayServer({ logger: () => undefined });
    const { port } = await relay.listen({ host: "127.0.0.1", port: 0 });
    const relayUrl = `ws://127.0.0.1:${port}`;
    const transport = new RelayTransport(relayUrl);
    const { code } = await transport.open();
    cleanups.push(() => relay.close(), () => transport.close());
    const key = sessionKey(randomBytes(32).toString("base64url"), code);
    const approvals: unknown[] = [];
    const room = new RoomHost({
      roomId: code, hostName: "Ada", key, transport,
      onPrompt: async () => undefined,
      onSteer: async () => undefined,
      onInterrupt: async () => undefined,
      onWorkspaceAction: async () => undefined,
      onApproval: async (_participant, requestId, decision) => { approvals.push({ requestId, decision }); },
      onInput: async () => undefined,
      onCheckpointRequest: () => undefined,
    });

    const socket = new WebSocket(roomJoinUrl(relayUrl, code));
    const grace = new Client(socket, key, "Grace");
    cleanups.push(() => socket.terminate());
    await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
    const { selfId } = await grace.next("room.welcome");
    room.setParticipantCapabilities(selfId, ["viewer", "prompter", "reviewer"]);
    await grace.next("participant.capabilities");

    room.publishAgentEvent({ type: "turn.started", threadId: "t", turnId: "u" });
    room.publishAgentEvent({ type: "approval.requested", requestId: 7, approvalKind: "claude.tool.Bash", details: { command: "npm test" } });
    const shown = (await grace.next("agent.event", (message) => message.event.type === "approval.requested")).event as Extract<AgentEvent, { type: "approval.requested" }>;
    // Steered away: the turn goes on, but the request is gone.
    room.publishAgentEvent({ type: "approval.resolved", requestId: 7, decision: "cancel", withdrawn: true, reason: "Turn redirected by a collaborator" });
    expect((await grace.next("agent.event", (message) => message.event.type === "approval.resolved")).event).toMatchObject({ withdrawn: true, reason: "Turn redirected by a collaborator" });

    grace.send({ type: "approval.resolve", requestId: 7, decision: "accept", digest: decisionDigest(shown) });
    expect((await grace.next("room.error")).message).toMatch(/no longer open/);
    expect(approvals).toEqual([]);
  });
});
