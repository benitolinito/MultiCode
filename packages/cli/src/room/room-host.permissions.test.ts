/**
 * The room-command table (packages/protocol/src/room-commands.ts) against
 * RoomHost's enforcement, generated from the table: for every entry with a
 * room message, a participant without the entry's role is refused in the
 * host's words, and one holding only that role is not refused on permission.
 * A table entry whose role RoomHost does not enforce fails here.
 */
import { randomBytes } from "node:crypto";
import { ParticipantSession, newRejoinIdentity, roleRefusal, roomCommands, roomJoinUrl, sessionKey, type AgentConfig, type RoomClientMessage, type RoomCommandEntry, type RoomCommandId, type RoomParticipant, type RoomServerMessage } from "@multicode/protocol";
import { RelayServer } from "@multicode/relay";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { RoomHost } from "./room-host.js";
import { RelayTransport } from "./transports.js";

const agentConfig: AgentConfig = {
  provider: "claude",
  displayName: "Claude",
  capabilities: { modelSelection: true, effortSelection: true, steering: true, interruption: true, approvals: true, structuredQuestions: true },
  model: "m1",
  effort: "high",
  models: [{ id: "m1", model: "m1", displayName: "M1", description: "", isDefault: true, defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "high", description: "" }] }],
};

const digest = "a".repeat(43);
/** One message per room command; a command with a message but no sample here fails the test, so the table cannot outgrow it. */
const samples: { [Id in RoomCommandId]?: RoomClientMessage } = {
  prompt: { type: "prompt.submit", promptId: "p1", text: "Fix the tests" },
  stop: { type: "agent.interrupt.request" },
  compact: { type: "prompt.submit", promptId: "p2", text: "/compact" },
  "queue-edit": { type: "prompt.update", promptId: "missing", text: "Edited" },
  "queue-remove": { type: "prompt.remove", promptId: "missing" },
  steer: { type: "prompt.steer", promptId: "missing" },
  settings: { type: "agent.settings.update", model: "m1", effort: "high" },
  approve: { type: "approval.resolve", requestId: 7, decision: "accept", digest },
  answer: { type: "input.resolve", requestId: "q1", answers: null, digest },
  undo: { type: "workspace.action", action: { action: "undo-turn", turnId: "t1" } },
  revert: { type: "workspace.action", action: { action: "revert-file", path: "a.ts" } },
  accept: { type: "workspace.action", action: { action: "accept-file", path: "a.ts" } },
};
/** RoomHost always refuses this one the same way, so every error before it answered the message under test. */
const marker: RoomClientMessage = { type: "workspace.checkpoint.request", sequence: 9 };
const markerError = "Requested workspace checkpoint is no longer available";

const entries = (Object.entries(roomCommands) as Array<[RoomCommandId, RoomCommandEntry]>);
const enforced = entries.filter(([, entry]) => entry.message);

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

  /** The errors RoomHost answered `message` with. */
  async errorsFor(message: RoomClientMessage): Promise<string[]> {
    this.send(message);
    this.send(marker);
    const errors: string[] = [];
    for (;;) {
      const error = (await this.next("room.error")).message;
      if (error === markerError) return errors;
      errors.push(error);
    }
  }
}

describe("RoomHost enforces the room-command table", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  async function room() {
    const relay = new RelayServer({ logger: () => undefined });
    const relayUrl = `ws://127.0.0.1:${(await relay.listen({ host: "127.0.0.1", port: 0 })).port}`;
    const transport = new RelayTransport(relayUrl);
    const { code } = await transport.open();
    cleanups.push(() => relay.close(), () => transport.close());
    const key = sessionKey(randomBytes(32).toString("base64url"), code);
    const host = new RoomHost({
      roomId: code, hostName: "Ada", key, transport,
      onPrompt: () => new Promise<void>(() => undefined),
      onSteer: async () => undefined,
      onInterrupt: async () => undefined,
      onWorkspaceAction: async () => undefined,
      onApproval: async () => undefined,
      onInput: async () => undefined,
      onCheckpointRequest: () => undefined,
    });
    cleanups.push(() => host.close());
    host.publishAgentConfig(agentConfig);
    const join = async (name: string, capabilities: RoomParticipant["capabilities"]) => {
      const socket = new WebSocket(roomJoinUrl(relayUrl, code));
      const client = new Client(socket, key, name);
      cleanups.push(() => socket.terminate());
      await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
      const { selfId } = await client.next("room.welcome");
      host.setParticipantCapabilities(selfId, capabilities);
      await client.next("participant.capabilities", (message) => message.participantId === selfId && message.capabilities.length === capabilities.length);
      return client;
    };
    return { join };
  }

  it("has a room message for no host-only command, and a sample for every other", () => {
    for (const [id, entry] of entries) {
      if (entry.role === "host") expect(entry.message, id).toBeUndefined();
      if (entry.message) expect(samples[id]?.type, id).toBe(entry.message);
    }
    expect(enforced.length).toBeGreaterThan(0);
  });

  it.each(enforced)("%s: refuses a participant without the role and not one holding it", async (id, entry) => {
    const sample = samples[id];
    expect(sample, `no sample message for ${id}`).toBeDefined();
    const roles = ["viewer", "prompter", "reviewer"] as const;
    const { join } = await room();
    // Every role but the one needed, then that role alone (with viewer, which everyone has).
    const lacking = await join("Grace", roles.filter((role) => role !== entry.role));
    const holding = await join("Alan", entry.role === "viewer" ? ["viewer"] : ["viewer", entry.role as "prompter" | "reviewer"]);
    expect(await lacking.errorsFor(sample as RoomClientMessage)).toContain(roleRefusal(entry.role));
    expect(await holding.errorsFor(sample as RoomClientMessage)).not.toContain(roleRefusal(entry.role));
  });
});
