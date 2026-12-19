/**
 * Version skew, old host + new client (protocol-evolution:compat-matrix-tests).
 *
 * A fixture-replay "old host" parses this RoomClient's hello with each FROZEN
 * sessionHelloSchema that deployed hosts use, then answers with the welcome,
 * history and approval frames real hosts before 0.5 sent each participant
 * (compat-fixtures/wire). The client must be admitted, hand every frame to
 * `onMessage` with no `message.invalid` diagnostic, and answer the recorded
 * approval with the digest the recorded request implies.
 */
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import {
  decisionDigest,
  HostSession,
  legacyProtocolCapabilities,
  openFrame,
  parseInvite,
  sessionKey,
  type AgentEvent,
  type HostChannel,
  type RoomServerMessage,
} from "@multicode/protocol";
import { compareVersions, readWireFrames, wireCaptures } from "@multicode/protocol/testing/compat-fixtures";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { z } from "zod";
import { RoomClient } from "./index.js";
import { testRoomCode } from "./test-host.js";

/**
 * FROZEN copies of sessionHelloSchema as deployed hosts parse hellos: the
 * first pipe-v3 host (4550694), v0.4.18 (a7aacab), and this branch before
 * feature negotiation (631e0de). Never update them.
 */
const legacyCapability = z.enum(["agent-config-v1", "generic-tools-v1", "structured-input-v1", "workspace-mirror-v1"]);
const frozenHello4550694 = z.object({
  type: z.literal("session.hello"),
  challenge: z.string().min(16).max(64),
  sid: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  name: z.string().trim().min(1).max(64),
  requestedRole: z.enum(["viewer", "participant"]).optional(),
  protocolCapabilities: z.array(legacyCapability).max(16).optional(),
});
const frozenHelloV0418 = frozenHello4550694.extend({
  author: z.object({ name: z.string().trim().min(1).max(128), email: z.string().trim().email().max(256) }).optional().catch(undefined),
  rejoin: z.object({ key: z.string().regex(/^[A-Za-z0-9_-]{43}$/), proof: z.string().regex(/^[A-Za-z0-9_-]{86}$/) }).optional().catch(undefined),
  history: z.object({ epoch: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(), after: z.number().int().min(0).optional() }).optional().catch(undefined),
});
const frozenHelloHead = frozenHelloV0418.extend({
  reviewer: z.object({ proof: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).optional().catch(undefined),
});
const oldHosts = { "4550694": frozenHello4550694, "v0.4.18": frozenHelloV0418, "HEAD before 0.5": frozenHelloHead } as const;
/** What hosts of those schemas sent: every accepted capture whose host predates 0.5, as each participant received it. */
const oldHostCaptures = wireCaptures().filter((entry) => entry.mode === "process" && entry.expect === "accepted" && compareVersions(entry.hostVersion ?? entry.appVersion, "0.5.0") < 0);

/** What `who` was handed by a real old host, in order: room messages only, up to any fatal room error. */
function recorded(label: string, who: string): RoomServerMessage[] {
  const frames = readWireFrames(label);
  const messages: RoomServerMessage[] = [];
  for (const frame of frames) {
    if (frame.dir !== "h2c" || frame.who !== who || !frame.deliver || String(frame.plaintext.type).startsWith("session.")) continue;
    if (frame.plaintext.type === "room.error" && frame.plaintext.fatal) break;
    messages.push(frame.plaintext as unknown as RoomServerMessage);
  }
  return messages;
}

const approvals = (messages: RoomServerMessage[]) => messages.flatMap((message) => {
  const events: AgentEvent[] = message.type === "agent.event" ? [message.event]
    : message.type === "room.history" ? message.entries.flatMap((entry) => entry.message.type === "agent.event" ? [entry.message.event] : [])
    : [];
  return events.filter((event): event is Extract<AgentEvent, { type: "approval.requested" }> => event.type === "approval.requested");
});

let server: WebSocketServer;
let url = "";
/** The old host for the next connection. */
let current: { schema: z.ZodType; replay: RoomServerMessage[]; key: Buffer; raw: unknown[]; hellos: unknown[]; refused: string[]; received: unknown[] } | undefined;

beforeAll(async () => {
  server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  server.on("connection", (socket) => {
    const host = current;
    if (!host) { socket.close(1011, "No old host"); return; }
    const session = new HostSession(host.key);
    const { challenge, frame } = session.challenge();
    let channel: HostChannel | undefined;
    socket.send(frame);
    socket.on("message", (data) => {
      const bytes = new Uint8Array(data as Buffer);
      if (channel) { host.received.push(channel.open(bytes)); return; }
      // The old host parses the hello with its own schema, which strips what it doesn't know.
      const hello = openFrame(host.key, bytes).m;
      host.raw.push(hello);
      const parsed = host.schema.safeParse(hello);
      if (!parsed.success) { host.refused.push(parsed.error.message); socket.close(4003, "Invalid room handshake"); return; }
      host.hellos.push(parsed.data);
      channel = session.acceptHello(challenge, bytes).channel;
      socket.send(session.accepted(channel));
      for (const message of host.replay) socket.send(channel.seal(message));
    });
  });
});

afterAll(async () => {
  for (const socket of server.clients) socket.terminate();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe.each(Object.entries(oldHosts))("old host (%s hello schema) + this RoomClient", (_label, schema) => {
  it.each(oldHostCaptures.flatMap((entry) => ["Bob", "Grace", "Carol"].map((who) => [entry.label, who] as const)))("is admitted and handles every frame %s sent %s", async (label, who) => {
    const secret = randomBytes(32).toString("base64url");
    const replay = recorded(label, who);
    expect(replay.some((message) => message.type === "room.welcome")).toBe(true);
    current = { schema, replay, key: sessionKey(secret, testRoomCode), raw: [], hellos: [], refused: [], received: [] };
    const host = current;
    const handled: RoomServerMessage[] = [];
    const diagnostics: Array<[string, Record<string, unknown>]> = [];
    const fatal: string[] = [];
    const client = new RoomClient({
      invite: parseInvite(`${testRoomCode}.${secret}`, url),
      // What the extension sends: every legacy capability, an author and a version.
      hello: { name: who, requestedRole: "participant", protocolCapabilities: [...legacyProtocolCapabilities], author: { name: who, email: `${who.toLowerCase()}@example.com` } },
      clientVersion: "0.5.0",
      reconnectDelayMs: 60_000,
      onMessage: (message) => { handled.push(message); },
      onFatal: (message) => { fatal.push(message); },
      onDiagnostic: (event, details) => { diagnostics.push([event, details]); },
    });
    client.start();
    try {
      await vi.waitFor(() => expect(handled.length).toBe(replay.length), { timeout: 5_000 });
      expect(host.refused).toEqual([]);
      expect(fatal).toEqual([]);
      expect(client.admitted).toBe(true);
      expect(diagnostics.filter(([event]) => event === "message.invalid")).toEqual([]);
      expect(handled).toEqual(replay);
      // This client sent the new `client` field; the old schema accepted the hello and dropped it,
      // so the old host saw the hello it always did: no `client`, the frozen capabilities.
      expect(host.raw).toHaveLength(1);
      expect(host.raw[0]).toMatchObject({ client: { version: "0.5.0" } });
      expect(host.hellos).toHaveLength(1);
      expect(host.hellos[0]).not.toHaveProperty("client");
      expect(host.hellos[0]).toMatchObject({ name: who, requestedRole: "participant", protocolCapabilities: [...legacyProtocolCapabilities] });

      const requests = approvals(replay);
      if (who !== "Carol") expect(requests.length).toBeGreaterThan(0);
      for (const request of requests) {
        expect(client.send({ type: "approval.resolve", requestId: request.requestId, decision: "accept" })).toBe(true);
        await vi.waitFor(() => expect(host.received.at(-1)).toMatchObject({ type: "approval.resolve", requestId: request.requestId }));
        // The digest of the request as recorded: what a 0.5 host would check against.
        expect((host.received.at(-1) as { digest?: string }).digest).toBe(decisionDigest(request));
      }
    } finally {
      client.close();
    }
  });
});
