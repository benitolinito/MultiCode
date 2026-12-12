/**
 * Version skew for the 0.5 wire release, host side (protocol-evolution:
 * compat-matrix-tests).
 *
 * - New host + old clients: this RoomHost gets hellos shaped like v0.4.18's
 *   (rejoin and history, no `client`) and v0.4.16's (neither). The first is
 *   admitted; the second is turned away with a refusal every deployed client
 *   treats as final, whichever relay carries it. A v0.4.18 reviewer's
 *   digest-less answer is refused with an update message.
 * - Old relays + new client and host: a legacy relay double behaves like the
 *   v0.4.18 Worker (every kick fatal), the a52f921 Worker or the a52f921 Node
 *   relay (`fatal: false` honoured; Node's plain 1008 and 1001 closes). This
 *   RoomClient, RelayTransport and RoomHost run end to end through it: resync,
 *   reviewer-invite replacement, rate limit, room end and resume refusal.
 *   The client must decide exactly as the FROZEN HEAD client did on what the
 *   relay sent.
 *
 * The frozen client algorithms live with the relay conformance suite, which
 * checks new relays against them too.
 */
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import {
  decisionDigest,
  decodePipeData,
  encodePipeData,
  hostOutdatedMessage,
  kickControl,
  kickDisposition,
  legacyProtocolCapabilities,
  newReviewerSecret,
  openFrame,
  parseInvite,
  pipeOp,
  roomCodeFromBytes,
  sealFrame,
  sessionKey,
  type AgentEvent,
  type HostControl,
  type KickKind,
  type RoomServerMessage,
} from "@multicode/protocol";
import { RoomClient, type RoomClientStatus } from "@multicode/room-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { oldClients, type DropSequence } from "../../../relay/src/conformance.js";
import { RoomHost, type RoomHostOptions, type RoomTransport, type RoomTransportEvents } from "./room-host.js";
import { RelayRefusal, RelayTransport } from "./transports.js";

const fixtures = path.resolve(import.meta.dirname, "../../../../compat-fixtures/wire");
/** The approval request a real v0.4.18 host relayed, so the answers below have something real to answer. */
const recordedApproval = (() => {
  for (const line of readFileSync(path.join(fixtures, "0.4.18", "frames.jsonl"), "utf8").split("\n").filter((entry) => entry.trim())) {
    const { dir, plaintext } = JSON.parse(line) as { dir: string; plaintext: { type: string; event?: AgentEvent } };
    if (dir === "h2c" && plaintext.type === "agent.event" && plaintext.event?.type === "approval.requested") return plaintext.event;
  }
  throw new Error("The 0.4.18 capture has no approval request");
})();

function hostOptions(transport: RoomTransport, roomId: string, key: Buffer, extra: Partial<RoomHostOptions> = {}): RoomHostOptions {
  return {
    roomId,
    hostName: "Hana",
    key,
    transport,
    onPrompt: async () => undefined,
    onSteer: async () => undefined,
    onInterrupt: async () => undefined,
    onWorkspaceAction: async () => undefined,
    onApproval: async () => undefined,
    onInput: async () => undefined,
    onCheckpointRequest: () => undefined,
    ...extra,
  };
}

// ---- New host + old clients -------------------------------------------------

class MemoryTransport implements RoomTransport {
  events: RoomTransportEvents | undefined;
  readonly sent = new Map<number, Uint8Array[]>();
  readonly kicks: Array<{ conn: number; reason: string; kind: KickKind }> = [];
  attach(events: RoomTransportEvents): void { this.events = events; }
  send(conn: number, frame: Uint8Array): void { this.sent.set(conn, [...(this.sent.get(conn) ?? []), frame]); }
  broadcast(): void { /* only direct frames matter here */ }
  kick(conn: number, reason: string, kind: KickKind): void { this.kicks.push({ conn, reason, kind }); }
}

/**
 * An old participant: it seals its hello and messages exactly as the old
 * ParticipantSession did (the frame format is unchanged since pipe v3), with
 * the hello fields that version sent and nothing else.
 */
class OldParticipant {
  readonly sid = randomBytes(16).toString("base64url");
  private readonly identity = generateKeyPairSync("ed25519");
  private sent = 0;
  constructor(private readonly key: Buffer, private readonly version: "0.4.18" | "0.4.16") {}

  hello(challenge: string): Uint8Array {
    const base = { type: "session.hello", challenge, sid: this.sid, name: `Old ${this.version}`, requestedRole: "participant", protocolCapabilities: [...legacyProtocolCapabilities] };
    if (this.version === "0.4.16") return this.seal(base);
    const raw = this.identity.publicKey.export({ format: "der", type: "spki" }).subarray(12);
    const proof = sign(null, Buffer.from(`multicode/v3/rejoin\0${challenge}\0${this.sid}`, "utf8"), this.identity.privateKey);
    return this.seal({ ...base, author: { name: "Old Timer", email: "old@example.com" }, rejoin: { key: raw.toString("base64url"), proof: proof.toString("base64url") }, history: {} });
  }

  seal(message: unknown): Uint8Array {
    this.sent += 1;
    return sealFrame(this.key, { ch: `p:${this.sid}`, n: this.sent, m: message });
  }

  /** Messages the host sealed on this participant's own channel. */
  opened(frames: Uint8Array[] = []): Array<Record<string, unknown>> {
    return frames.map((frame) => openFrame(this.key, frame)).filter((frame) => frame.ch === `d:${this.sid}`).map((frame) => frame.m as Record<string, unknown>);
  }
}

/** What each relay generation puts on the participant's socket for a host's kick (FROZEN relays; this tree's per `kickDisposition`). */
const relayKick: Record<string, (kick: Extract<HostControl, { t: "kick" }>) => DropSequence> = {
  "v0.4.18 Worker": (kick) => ({ controls: [{ message: kick.reason, fatal: true }], close: { code: 4003, reason: kick.reason.slice(0, 120) } }),
  "HEAD Worker or Node": (kick) => kick.fatal === false ? { controls: [], close: { code: 4003, reason: kick.reason } } : { controls: [{ message: kick.reason, fatal: true }], close: { code: 4003, reason: kick.reason.slice(0, 120) } },
  "this tree's relays": (kick) => {
    const { code, fatal } = kickDisposition(kick);
    return fatal ? { controls: [{ message: kick.reason, fatal: true, code }], close: { code, reason: kick.reason } } : { controls: [], close: { code, reason: kick.reason } };
  },
};

describe("new host + old clients", () => {
  function room() {
    const transport = new MemoryTransport();
    const code = roomCodeFromBytes(randomBytes(10));
    const key = sessionKey(randomBytes(32).toString("base64url"), code);
    const approvals: unknown[] = [];
    const host = new RoomHost(hostOptions(transport, code, key, { reviewer: { secret: newReviewerSecret(), code }, onApproval: async (...args) => { approvals.push(args); } }));
    let conn = 0;
    const join = (version: "0.4.18" | "0.4.16") => {
      const peer = new OldParticipant(key, version);
      const id = ++conn;
      transport.events?.open(id);
      const challenge = (openFrame(key, transport.sent.get(id)![0]!).m as { challenge: string }).challenge;
      transport.events?.data(id, peer.hello(challenge));
      return { peer, conn: id, messages: () => peer.opened(transport.sent.get(id)) };
    };
    return { transport, host, join, approvals };
  }

  it("admits a v0.4.18 hello (rejoin and history, no client)", () => {
    const { transport, host, join } = room();
    const old = join("0.4.18");
    expect(transport.kicks).toEqual([]);
    const welcome = old.messages().find((message) => message.type === "room.welcome") as Extract<RoomServerMessage, { type: "room.welcome" }>;
    expect(welcome.participants.find((entry) => entry.id === welcome.selfId)?.capabilities).toEqual(["viewer", "prompter"]);
    host.close();
  });

  it("turns away a v0.4.16 hello (neither) with a refusal every old client treats as final, on every relay", () => {
    const { transport, host, join } = room();
    const old = join("0.4.16");
    expect(old.messages()).toContainEqual({ type: "room.error", message: hostOutdatedMessage, fatal: true, code: 4010 });
    expect(old.messages().some((message) => message.type === "room.welcome")).toBe(false);
    expect(transport.kicks).toEqual([{ conn: old.conn, reason: hostOutdatedMessage, kind: "outdated" }]);
    // What RelayTransport puts on the wire for that kick.
    const kick = kickControl(old.conn, hostOutdatedMessage, "outdated") as Extract<HostControl, { t: "kick" }>;
    for (const [relayName, relay] of Object.entries(relayKick)) {
      for (const [clientName, decide] of Object.entries(oldClients)) expect(decide(relay(kick)), `${clientName} via ${relayName}`).toBe("fatal");
    }
    host.close();
  });

  it("refuses a v0.4.18 reviewer's digest-less approval with an update message, and takes a digested one", async () => {
    const { transport, host, join, approvals } = room();
    const old = join("0.4.18");
    const selfId = (old.messages().find((message) => message.type === "room.welcome") as { selfId: string }).selfId;
    host.setParticipantCapabilities(selfId, ["viewer", "prompter", "reviewer"]);
    host.publishAgentEvent(recordedApproval);
    const before = old.messages().length;
    transport.events?.data(old.conn, old.peer.seal({ type: "approval.resolve", requestId: recordedApproval.requestId, decision: "accept" }));
    await new Promise((resolve) => setImmediate(resolve));
    expect(old.messages().slice(before)).toContainEqual(expect.objectContaining({ type: "room.error", message: "Update MultiCode to answer requests in this room." }));
    expect(approvals).toEqual([]);
    // What a 0.5 client sends for the same request.
    transport.events?.data(old.conn, old.peer.seal({ type: "approval.resolve", requestId: recordedApproval.requestId, decision: "accept", digest: decisionDigest(recordedApproval) }));
    await vi.waitFor(() => expect(approvals).toHaveLength(1));
    host.close();
  });
});

// ---- Old relays + new client and host --------------------------------------

type LegacyMode = "v0.4.18 Worker" | "HEAD Worker" | "HEAD Node";
const notFound = "Room not found. It may have ended; ask the host for a new invite.";

/**
 * A relay as deployed before the close-code table, from its FROZEN source:
 * apps/relay-worker at v0.4.18 and a52f921, packages/relay at a52f921. One
 * room at a time. Records what each participant connection was sent when it
 * was dropped.
 */
class LegacyRelay {
  url = "";
  private readonly server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  private room: { code: string; token: string; host?: WebSocket | undefined; participants: Map<number, WebSocket>; away?: ReturnType<typeof setTimeout> | undefined } | undefined;
  private nextConn = 0;
  readonly sequences = new Map<number, DropSequence>();
  latestConn = 0;

  constructor(readonly mode: LegacyMode, private readonly windowMs = 10_000) {}

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.once("listening", () => resolve()));
    this.url = `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    this.server.on("connection", (socket, request) => {
      const url = new URL(request.url ?? "/", this.url);
      if (url.pathname === "/v3/host") this.hostConnected(socket);
      else this.participantConnected(socket, decodeURIComponent(url.pathname.split("/").at(-1) ?? ""));
    });
    return this;
  }

  async stop(): Promise<void> {
    if (this.room?.away) clearTimeout(this.room.away);
    for (const socket of this.server.clients) socket.terminate();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private refuse(socket: WebSocket, message: string, code: number): void {
    socket.send(JSON.stringify({ t: "error", message, fatal: true }));
    socket.close(code, message.slice(0, 120));
  }

  /** Drop a participant (`fatal`: with an error control first) and tell the host now. */
  private drop(conn: number, reason: string, code: number, fatal: boolean, tellHost = true): void {
    const socket = this.room?.participants.get(conn);
    if (!socket) return;
    this.room?.participants.delete(conn);
    this.sequences.set(conn, { controls: fatal ? [{ message: reason, fatal: true }] : [], close: { code, reason: fatal ? reason.slice(0, 120) : reason } });
    if (fatal) this.refuse(socket, reason, code);
    else socket.close(code, reason);
    if (tellHost) this.room?.host?.send(JSON.stringify({ t: "close", conn }));
  }

  private hostConnected(socket: WebSocket): void {
    socket.on("message", (data, isBinary) => {
      const room = this.room;
      if (isBinary) {
        if (!room || room.host !== socket) return;
        const frame = decodePipeData(new Uint8Array(data as Buffer));
        const targets = frame.op === pipeOp.broadcast ? [...room.participants.values()] : [room.participants.get(frame.conn)];
        for (const target of targets) target?.send(frame.payload);
        return;
      }
      const message = JSON.parse(data.toString()) as HostControl;
      if (message.t === "create") {
        this.room = { code: roomCodeFromBytes(randomBytes(10)), token: randomBytes(32).toString("base64url"), host: socket, participants: new Map() };
        socket.send(JSON.stringify({ t: "created", code: this.room.code, resumeToken: this.room.token }));
      } else if (message.t === "resume") {
        if (!room || room.code !== message.code || room.token !== message.resumeToken) { this.refuse(socket, "This room has closed or the resume credentials are invalid", 4004); return; }
        if (room.away) clearTimeout(room.away);
        room.away = undefined;
        if (room.host && room.host !== socket) room.host.close(4000, "Host connection replaced");
        room.host = socket;
        socket.send(JSON.stringify({ t: "resumed", code: room.code, conns: [...room.participants.keys()] }));
        for (const participant of room.participants.values()) participant.send(JSON.stringify({ t: "host", status: "back" }));
      } else if (message.t === "kick" && room?.host === socket) {
        // The v0.4.18 Worker reads neither `fatal` nor `code`; the a52f921 relays read only `fatal`.
        this.drop(message.conn, message.reason.slice(0, 200) || "Removed by the host", 4003, this.mode === "v0.4.18 Worker" || message.fatal !== false);
      }
    });
    socket.on("close", (code) => {
      const room = this.room;
      if (!room || room.host !== socket) return;
      room.host = undefined;
      if (code === 1000) { this.closeRoom("The host ended the room", 4005); return; }
      for (const participant of room.participants.values()) participant.send(JSON.stringify({ t: "host", status: "away", waitMs: this.windowMs }));
      room.away = setTimeout(() => this.closeRoom("The host did not reconnect", this.mode === "HEAD Node" ? 1001 : 4005), this.windowMs);
    });
  }

  private participantConnected(socket: WebSocket, code: string): void {
    const room = this.room;
    if (!room || room.code !== code) { this.refuse(socket, notFound, 4004); return; }
    const conn = ++this.nextConn;
    this.latestConn = conn;
    room.participants.set(conn, socket);
    room.host?.send(JSON.stringify({ t: "open", conn }));
    socket.on("message", (data) => {
      if (this.room?.participants.get(conn) !== socket) return;
      if (this.room.host) this.room.host.send(encodePipeData(pipeOp.direct, conn, new Uint8Array(data as Buffer)));
      else socket.send(JSON.stringify({ t: "error", message: "The host is reconnecting; that message was not delivered." }));
    });
    socket.on("close", () => {
      if (this.room?.participants.get(conn) !== socket) return;
      this.room.participants.delete(conn);
      this.room.host?.send(JSON.stringify({ t: "close", conn }));
    });
  }

  private closeRoom(reason: string, code: number): void {
    const room = this.room;
    if (!room) return;
    for (const conn of [...room.participants.keys()]) this.drop(conn, reason, code, true, false);
    if (room.host?.readyState === WebSocket.OPEN) room.host.close(4005, reason.slice(0, 120));
    this.room = undefined;
  }

  /** The participant sent too much: the Workers refuse it fatally, the Node relay closes it plainly with 1008. */
  rateLimit(conn: number): void {
    if (this.mode === "HEAD Node") this.drop(conn, "Rate limit exceeded", 1008, false);
    else this.drop(conn, "Rate limit exceeded", 4008, true);
  }

  /** The host's connection dropped without a close (a network change, say). */
  dropHost(): void { this.room?.host?.terminate(); }

  /** The relay restarted and lost its rooms: every connection drops, and the room can't be resumed. */
  restart(): void {
    const room = this.room;
    this.room = undefined;
    if (room?.away) clearTimeout(room.away);
    for (const socket of room?.participants.values() ?? []) socket.terminate();
    room?.host?.terminate();
  }
}

describe.each(["v0.4.18 Worker", "HEAD Worker", "HEAD Node"] as const)("old relay (%s) + this RelayTransport, RoomHost and RoomClient", (mode) => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  async function hostedRoom() {
    const relay = await new LegacyRelay(mode).start();
    cleanups.push(() => relay.stop());
    const statuses: string[] = [];
    const transport = new RelayTransport(relay.url, (status) => statuses.push(status), 30_000);
    const lost: Error[] = [];
    transport.onLost((error) => lost.push(error));
    const { code } = await transport.open();
    const secret = randomBytes(32).toString("base64url");
    const reviewerSecret = newReviewerSecret();
    const host = new RoomHost(hostOptions(transport, code, sessionKey(secret, code), { reviewer: { secret: reviewerSecret, code } }));
    transport.onResumed(() => host.resync());
    cleanups.push(async () => { host.close(); await transport.close(); });
    return { relay, transport, host, code, secret, reviewerSecret, lost, statuses };
  }

  function join(invite: string, url: string) {
    const seen = { fatal: [] as string[], notices: [] as string[], statuses: [] as RoomClientStatus[], welcomes: [] as Array<Extract<RoomServerMessage, { type: "room.welcome" }>> };
    const client = new RoomClient({
      invite: parseInvite(invite, url),
      hello: { name: "Grace", requestedRole: "participant" },
      clientVersion: "0.5.0",
      reconnectDelayMs: 50,
      onMessage: (message) => { if (message.type === "room.welcome") seen.welcomes.push(message); },
      onStatus: (status) => seen.statuses.push(status),
      onNotice: (notice) => { if (notice.kind === "error") seen.notices.push(notice.message); },
      onFatal: (message) => { seen.fatal.push(message); },
    });
    cleanups.push(() => client.close());
    client.start();
    return { client, seen };
  }

  /**
   * Wait for the client to settle after its connection `conn` was dropped,
   * and check it did exactly what the FROZEN HEAD client does on the
   * sequence the relay sent: leave, reconnect showing the reason, or
   * reconnect silently.
   */
  async function expectAsToday(relay: LegacyRelay, conn: number, seen: ReturnType<typeof join>["seen"], welcomesBefore: number) {
    await vi.waitFor(() => expect(relay.sequences.has(conn)).toBe(true));
    const sequence = relay.sequences.get(conn)!;
    const expected = oldClients["HEAD client"](sequence);
    if (expected === "fatal") await vi.waitFor(() => expect(seen.fatal).toHaveLength(1));
    else await vi.waitFor(() => expect(seen.welcomes.length).toBeGreaterThan(welcomesBefore), { timeout: 5_000 });
    const observed = seen.fatal.length ? "fatal" : seen.notices.includes(sequence.close.reason) ? "notice" : "silent";
    expect(observed, JSON.stringify(sequence)).toBe(expected);
    return expected;
  }

  it("resyncs: a dropped host resumes and catches its participants up silently", async () => {
    const { relay, code, secret, statuses } = await hostedRoom();
    const { client, seen } = join(`${code}.${secret}`, relay.url);
    await vi.waitFor(() => expect(client.admitted).toBe(true));
    const conn = relay.latestConn;
    relay.dropHost();
    expect(await expectAsToday(relay, conn, seen, 1)).toBe("silent");
    await vi.waitFor(() => expect(statuses).toContain("Room resumed."));
    expect(seen.fatal).toEqual([]);
    expect(seen.notices).toEqual([]);
    await vi.waitFor(() => expect(client.admitted).toBe(true));
  });

  it("replaces the reviewer invite: the reviewer reconnects without the role, or leaves where the relay made every kick fatal", async () => {
    const { relay, host, code, secret, reviewerSecret } = await hostedRoom();
    const { client, seen } = join(`${code}.${secret}.${reviewerSecret}`, relay.url);
    await vi.waitFor(() => expect(client.admitted).toBe(true));
    const self = seen.welcomes[0]!.participants.find((entry) => entry.id === seen.welcomes[0]!.selfId);
    expect(self?.capabilities).toContain("reviewer");
    const conn = relay.latestConn;
    host.setReviewerInvite({ secret: newReviewerSecret(), code });
    const outcome = await expectAsToday(relay, conn, seen, 1);
    expect(outcome).toBe(mode === "v0.4.18 Worker" ? "fatal" : "notice");
    if (outcome === "notice") {
      const welcome = seen.welcomes.at(-1)!;
      expect(welcome.participants.find((entry) => entry.id === welcome.selfId)?.capabilities).not.toContain("reviewer");
    }
  });

  it("is rate-limited: fatal on the Workers as before, a reconnect on the Node relay", async () => {
    const { relay, code, secret } = await hostedRoom();
    const { client, seen } = join(`${code}.${secret}`, relay.url);
    await vi.waitFor(() => expect(client.admitted).toBe(true));
    const conn = relay.latestConn;
    relay.rateLimit(conn);
    expect(await expectAsToday(relay, conn, seen, 1)).toBe(mode === "HEAD Node" ? "notice" : "fatal");
  });

  it("ends the room for its participants", async () => {
    const { relay, transport, host, code, secret } = await hostedRoom();
    const { client, seen } = join(`${code}.${secret}`, relay.url);
    await vi.waitFor(() => expect(client.admitted).toBe(true));
    const conn = relay.latestConn;
    host.close();
    await transport.close();
    expect(await expectAsToday(relay, conn, seen, 1)).toBe("fatal");
    expect(seen.fatal).toEqual(["The host ended the room"]);
  });

  it("gives up resuming at once when the relay refuses the resume", async () => {
    const { relay, lost } = await hostedRoom();
    const started = Date.now();
    relay.restart();
    await vi.waitFor(() => expect(lost).toHaveLength(1), { timeout: 5_000 });
    // Well inside the 30 s resume window: the relay's refusal is final, so the host doesn't keep retrying.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(lost[0]).toBeInstanceOf(RelayRefusal);
    expect(lost[0]!.message).toBe("This room has closed or the resume credentials are invalid");
  });
});
