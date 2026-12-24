import { randomBytes } from "node:crypto";
import { closeCode, decodePipeData, encodePipeData, maxCloseReasonBytes, maxPipeFrameBytes, maxSealedPayloadBytes, pipeOp, type ParticipantControl, type RelayControl } from "@multicode/protocol";
import { afterEach, expect, it } from "vitest";
import WebSocket from "ws";

/**
 * Behavior every MultiCode relay must have. The Node relay and the
 * Cloudflare Worker relay both run these tests, so they cannot drift apart.
 */

interface RelayUnderTestOptions {
  hostResumeWindowMs?: number;
  maxRoomsPerIp?: number;
  maxParticipantsPerRoom?: number;
}

/** Start (or reuse) a relay with these options and return its base URL, such as `ws://127.0.0.1:7337`. */
type StartRelay = (options: RelayUnderTestOptions) => Promise<{ base: string }>;

type Received = { text: unknown } | { binary: Uint8Array };

/** What a participant's socket got when it was dropped: the relay's error controls, then the close. */
export interface DropSequence { controls: Array<{ message: string; fatal?: boolean; code?: number }>; close: { code: number; reason: string } }
/** How a client ended the connection: left the room, reconnected showing the reason, or reconnected silently. */
type OldClientOutcome = "fatal" | "notice" | "silent";

const legacyFatalReason = /room not found|invalid room|room key|participant limit|room (?:has )?(?:ended|closed)|ended the room|did not reconnect|update multicode|expired/i;

/**
 * FROZEN copies of how deployed clients decide on a dropped connection. Never
 * edit them: they stand for clients in the field.
 * - 0.4.18: packages/room-client/src/index.ts at v0.4.18 (a7aacab). Every
 *   fatal control is final, and its routine regex lacks "The host restarted".
 * - HEAD: the same file at a52f921, what git-clone users ran before the
 *   close-code table: a fatal control with a routine reason is ignored.
 */
export const oldClients: Record<"0.4.18 client" | "HEAD client", (sequence: DropSequence) => OldClientOutcome> = {
  "0.4.18 client": (sequence) => {
    const routine = /^(The host reconnected|Replaced by a newer connection)/;
    if (sequence.controls.some((control) => control.fatal)) return "fatal";
    const reason = sequence.close.reason.slice(0, 200);
    if (reason && legacyFatalReason.test(reason)) return "fatal";
    return reason && !routine.test(reason) ? "notice" : "silent";
  },
  "HEAD client": (sequence) => {
    const routine = /^(The host reconnected|The host restarted|Replaced by a newer connection)/;
    if (sequence.controls.some((control) => control.fatal && !routine.test(control.message))) return "fatal";
    const reason = sequence.close.reason.slice(0, 200);
    if (reason && legacyFatalReason.test(reason)) return "fatal";
    return reason && !routine.test(reason) ? "notice" : "silent";
  },
};

/** Why a relay drops a participant, as the conformance cases provoke it. */
type DropScenario = { kick: { reason: string; fatal?: boolean } } | "binary" | "rateLimit" | "tooLarge" | "tooSlow" | "notFound" | "full" | "hostEnded" | "hostGone";

const legacyRefuse = (message: string, code: number): DropSequence => ({ controls: [{ message, fatal: true }], close: { code, reason: message.slice(0, 120) } });
const legacyPlain = (code: number, reason: string): DropSequence => ({ controls: [], close: { code, reason } });

/**
 * FROZEN: what each relay sent for a scenario at a52f921, before the
 * close-code table (apps/relay-worker/src/index.ts and
 * packages/relay/src/server.ts there). `reason` is the new relay's close
 * reason, for texts that depend on the relay's options.
 */
const headRelays: Record<"HEAD Worker" | "HEAD Node", (scenario: DropScenario, reason: string) => DropSequence | undefined> = {
  "HEAD Worker": (scenario, reason) => {
    if (typeof scenario === "object") return scenario.kick.fatal === false ? legacyPlain(4003, scenario.kick.reason) : legacyRefuse(scenario.kick.reason, 4003);
    return {
      binary: legacyRefuse("Room messages must be binary", 4006),
      rateLimit: legacyRefuse("Rate limit exceeded", 4008),
      tooLarge: legacyRefuse("Message is too large", 4009),
      tooSlow: undefined,
      notFound: legacyRefuse(reason, 4004),
      full: legacyRefuse(reason, 4004),
      hostEnded: legacyRefuse("The host ended the room", 4005),
      hostGone: legacyRefuse("The host did not reconnect", 4005),
    }[scenario];
  },
  "HEAD Node": (scenario, reason) => {
    if (typeof scenario === "object") return scenario.kick.fatal === false ? legacyPlain(4003, scenario.kick.reason) : legacyRefuse(scenario.kick.reason, 4003);
    return {
      binary: legacyPlain(1003, "Room messages must be binary"),
      rateLimit: legacyPlain(1008, "Rate limit exceeded"),
      tooLarge: legacyPlain(1009, "Message is too large"),
      tooSlow: legacyPlain(1013, "Connection is too slow to keep up with the room"),
      notFound: legacyRefuse(reason, 4004),
      full: legacyRefuse(reason, 4004),
      hostEnded: legacyRefuse("The host ended the room", 4005),
      hostGone: legacyRefuse("The host did not reconnect", 1001),
    }[scenario];
  },
};

/**
 * The only outcomes the close-code table changes for old clients. Worker:
 * being rate-limited or sending one oversized frame reconnects instead of
 * leaving the room. Node: a text frame (a broken client) is refused, as the
 * Worker always did.
 */
const newRelayChanges: Record<keyof typeof headRelays, Partial<Record<Exclude<DropScenario, object>, OldClientOutcome>>> = {
  "HEAD Worker": { rateLimit: "notice", tooLarge: "notice" },
  "HEAD Node": { binary: "fatal" },
};

export class Peer {
  private readonly received: Received[] = [];
  private readonly waiters: Array<() => void> = [];
  /** Every text message received, in order, including those already taken. */
  readonly log: unknown[] = [];
  closed: Promise<{ code: number; reason: string }>;

  constructor(readonly socket: WebSocket) {
    socket.on("message", (data, isBinary) => {
      const value: Received = isBinary ? { binary: new Uint8Array(data as Buffer) } : { text: JSON.parse(data.toString()) as unknown };
      if ("text" in value) this.log.push(value.text);
      this.received.push(value);
      for (const waiter of this.waiters.splice(0)) waiter();
    });
    this.closed = new Promise((resolve) => socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() })));
  }

  async next<T = unknown>(predicate: (value: Received) => boolean = () => true): Promise<T> {
    for (;;) {
      const index = this.received.findIndex(predicate);
      if (index >= 0) {
        const value = this.received.splice(index, 1)[0] as Received;
        return ("text" in value ? value.text : value.binary) as T;
      }
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  control<T extends RelayControl | ParticipantControl>(t: T["t"]): Promise<T> {
    return this.next<T>((value) => "text" in value && (value.text as { t?: string }).t === t);
  }

  binary(): Promise<Uint8Array> { return this.next<Uint8Array>((value) => "binary" in value); }
  /** Text messages received and not yet taken. */
  texts(): Array<{ t?: string }> { return this.received.flatMap((value) => "text" in value ? [value.text as { t?: string }] : []); }
  send(value: unknown): void { this.socket.send(JSON.stringify(value)); }
}

const bytes = (...values: number[]) => new Uint8Array(values);

/**
 * The frames that admit a participant, as every host and client exchange them: the host's challenge, its answer, and the
 * host's acceptance. A relay sends broadcasts, and lets large frames through, only once it has seen them.
 */
export async function admit(host: Peer, peer: Peer, conn: number): Promise<void> {
  const frame = (step: number) => new Uint8Array([0xad, step]);
  const passed = (step: number) => (value: Received) => "binary" in value && value.binary.at(-1) === step && value.binary.at(-2) === 0xad;
  host.socket.send(encodePipeData(pipeOp.direct, conn, frame(1)));
  await peer.next(passed(1));
  peer.socket.send(frame(2));
  await host.next(passed(2));
  host.socket.send(encodePipeData(pipeOp.direct, conn, frame(3)));
  await peer.next(passed(3));
}

export function relayConformance(start: StartRelay): void {
  const peers: Peer[] = [];
  const hosts = new WeakSet<Peer>();
  afterEach(async () => {
    // End rooms rather than pause them, so a relay shared between tests (the Worker suite's) gets its network slots back.
    await Promise.all(peers.splice(0).map(async (peer) => {
      if (hosts.has(peer) && peer.socket.readyState === WebSocket.OPEN) {
        peer.socket.close(1000, "Test finished");
        await Promise.race([peer.closed, new Promise((resolve) => setTimeout(resolve, 1_000))]);
      }
      peer.socket.terminate();
    }));
  });

  async function relay(options: RelayUnderTestOptions = {}) {
    const { base } = await start(options);
    // Hosts and participants accept frames no larger than the relay does, like the real clients.
    // closeTimeout: once a close frame has gone both ways, `ws` reports 'close' only when the server
    // ends TCP. Local workerd holds a closed hibernatable socket's connection open until its Durable
    // Object hibernates (about 10 s idle, never in a busy room), so each relay-initiated close would
    // otherwise cost 10-30 s. Code and reason still come from the relay's close frame. 1 s, not less:
    // closes the client starts (the host's 1000/4020) need the relay's echo within it, or `ws` reports
    // 1006 and the restart test's 4020 assertion fails. As no test waits out a close any more, the
    // Worker's rooms never hibernate here; apps/relay-worker/test/hibernation.test.ts covers that.
    /** `from`: the client address to report, in the header each relay under test takes it from. */
    const open = async (path: string, from?: string) => {
      const headers = from ? { "cf-connecting-ip": from } : undefined;
      const socket = new WebSocket(`${base}${path}`, { maxPayload: maxPipeFrameBytes, closeTimeout: 1_000, ...(headers ? { headers } : {}) } as WebSocket.ClientOptions);
      const peer = new Peer(socket);
      peers.push(peer);
      if (path.startsWith("/v3/host")) hosts.add(peer);
      await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
      return peer;
    };
    const host = async () => {
      const peer = await open("/v3/host");
      peer.send({ t: "create" });
      const created = await peer.control<Extract<RelayControl, { t: "created" }>>("created");
      return { host: peer, created };
    };
    const resume = (code: string) => open(`/v3/host?room=${code}`);
    /** Resume a room with its token and wait until the relay confirms it. */
    const resumeHost = async (created: Extract<RelayControl, { t: "created" }>) => {
      const peer = await resume(created.code);
      peer.send({ t: "resume", code: created.code, resumeToken: created.resumeToken });
      const resumed = await peer.control<Extract<RelayControl, { t: "resumed" }>>("resumed");
      return { host: peer, resumed };
    };
    /** Create a room once the network has a free slot (a room ended a moment ago may still hold one on the Worker). */
    const createWhenFree = async () => {
      let made: { host: Peer; created: Extract<RelayControl, { t: "created" }> } | undefined;
      await expect.poll(async () => {
        const peer = await open("/v3/host");
        peer.send({ t: "create" });
        const reply = await peer.next<{ t?: string } & Partial<Extract<RelayControl, { t: "created" }>>>((value) => "text" in value);
        if (reply.t === "created") made = { host: peer, created: reply as Extract<RelayControl, { t: "created" }> };
        return reply.t;
      }, { timeout: 3_000 }).toBe("created");
      return made as { host: Peer; created: Extract<RelayControl, { t: "created" }> };
    };
    /** End a room for good, so it frees its network slot for the next test sharing this relay. */
    const endRoom = async (host: Peer) => {
      host.socket.close(1000, "Host stopped room");
      await host.closed;
    };
    return { base, open, host, resume, resumeHost, createWhenFree, endRoom };
  }

  const openConn = async (host: Peer) => (await host.control<Extract<RelayControl, { t: "open" }>>("open")).conn;
  /** The next participant to have connected, admitted by the host; returns its connection number. */
  const admitNext = async (host: Peer, peer: Peer) => {
    const conn = await openConn(host);
    await admit(host, peer, conn);
    return conn;
  };
  const errors = (peer: Peer) => peer.texts().filter((message) => message.t === "error");

  /**
   * New relay + old clients: each frozen client decides on what this relay
   * sent exactly as it did on the same scenario at a52f921, except for the
   * changes `newRelayChanges` names.
   */
  async function expectOldClientsUnchanged(peer: Peer, scenario: DropScenario): Promise<void> {
    const close = await peer.closed;
    const controls = peer.log.filter((value): value is DropSequence["controls"][number] => (value as { t?: unknown }).t === "error");
    const observed: DropSequence = { controls, close };
    for (const [relayName, relay] of Object.entries(headRelays) as Array<[keyof typeof headRelays, (typeof headRelays)[keyof typeof headRelays]]>) {
      const before = relay(scenario, close.reason);
      if (!before) continue;
      const changed = typeof scenario === "string" ? newRelayChanges[relayName][scenario] : undefined;
      for (const [clientName, decide] of Object.entries(oldClients)) {
        expect(decide(observed), `${clientName}, ${relayName} → this relay: ${JSON.stringify(scenario)}`).toBe(changed ?? decide(before));
      }
    }
  }

  it("only serves the active host’s opaque viewer snapshot via GET and revokes it on host replacement", async () => {
    const { base, host: createHost, resumeHost } = await relay();
    const { host, created } = await createHost();
    expect(created.watch).toBe(1);
    const id = "a".repeat(22);
    const url = base.replace(/^ws/, "http") + "/v3/watch/" + created.code + "/" + id;
    const status = async () => (await fetch(url)).status;
    expect(await status()).toBe(404);
    const frame = { t: "watch", id, data: "Y".repeat(80), expires: Date.now() + 60_000 };
    host.send(frame);
    await expect.poll(status).toBe(200);
    const response = await fetch(url, { headers: { Origin: "https://multicode.party" } });
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("access-control-allow-origin")).toBe("https://multicode.party");
    expect(await response.text()).toBe(frame.data);
    expect((await fetch(url + "?after=" + frame.data.slice(0, 16))).status).toBe(204);
    expect((await fetch(url.slice(0, -1) + "b")).status).toBe(404);
    expect((await fetch(url, { method: "POST", body: JSON.stringify({ type: "prompt", text: "blocked" }) })).ok).toBe(false);
    host.send({ t: "watch", id, expires: 0 });
    await expect.poll(status).toBe(410);
    const freshId = "b".repeat(22);
    const freshStatus = async () => (await fetch(url.replace(id, freshId))).status;
    host.send({ ...frame, id: freshId });
    await expect.poll(freshStatus).toBe(200);
    expect(await status()).toBe(410);
    const { resumed } = await resumeHost(created);
    expect(resumed.conns).toEqual([]);
    expect(await freshStatus()).toBe(404);
  });

  // A viewer is a plain HTTP read of the host's one snapshot, not a room connection: the relay keeps nothing per viewer,
  // so one that stops reading leaves no backlog in the room, and viewers neither take participant places nor are kept
  // out by a full room.
  it("keeps browser viewers out of the room's participant places, even ones that stop reading", async () => {
    const { base, open, host: createHost } = await relay({ maxParticipantsPerRoom: 1 });
    const { host, created } = await createHost();
    const url = `${base.replace(/^ws/, "http")}/v3/watch/${created.code}/${"c".repeat(22)}`;
    host.send({ t: "watch", id: "c".repeat(22), data: "Z".repeat(60_000), expires: Date.now() + 60_000 });
    await expect.poll(async () => (await fetch(url)).status).toBe(200);
    // Viewers that take the headers and never read the body.
    for (let index = 0; index < 8; index += 1) {
      const abort = new AbortController();
      const response = await fetch(url, { signal: abort.signal });
      expect(response.status).toBe(200);
      abort.abort();
    }
    expect(host.texts()).toEqual([]);

    // The room's one place is still free, and a full room still serves its viewers.
    const alice = await open(`/v3/rooms/${created.code}`);
    const aliceConn = await admitNext(host, alice);
    const bob = await open(`/v3/rooms/${created.code}`);
    expect((await bob.closed).code).toBe(closeCode.full);
    const response = await fetch(url, { headers: { Origin: "https://multicode.party" } });
    expect(response.status).toBe(200);
    expect((await response.text()).length).toBe(60_000);
    host.socket.send(encodePipeData(pipeOp.direct, aliceConn, bytes(7)));
    expect(await alice.binary()).toEqual(bytes(7));
  });

  it("forwards opaque frames between a host and its participants", async () => {
    const { base, open, host: createHost } = await relay();
    expect(await (await fetch(`${base.replace(/^ws/, "http")}/health`)).json()).toMatchObject({ ok: true });
    const { host, created } = await createHost();
    expect(created.code).toMatch(/^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$/);

    const alice = await open(`/v3/rooms/${created.code.replace("-", "").toLowerCase()}`);
    const aliceConn = await admitNext(host, alice);
    const bob = await open(`/v3/rooms/${created.code}`);
    const bobConn = await admitNext(host, bob);
    expect(aliceConn).not.toBe(bobConn);

    alice.socket.send(bytes(1, 2, 3));
    expect(decodePipeData(await host.binary())).toEqual({ op: pipeOp.direct, conn: aliceConn, payload: bytes(1, 2, 3) });
    host.socket.send(encodePipeData(pipeOp.direct, bobConn, bytes(9)));
    expect(await bob.binary()).toEqual(bytes(9));
    host.socket.send(encodePipeData(pipeOp.broadcast, 0, bytes(7, 7)));
    expect(await alice.binary()).toEqual(bytes(7, 7));
    expect(await bob.binary()).toEqual(bytes(7, 7));

    host.send({ t: "kick", conn: bobConn, reason: "Invalid room key" });
    expect(await bob.control("error")).toEqual({ t: "error", message: "Invalid room key", fatal: true, code: closeCode.kicked });
    expect(await bob.closed).toEqual({ code: closeCode.kicked, reason: "Invalid room key" });
    await expectOldClientsUnchanged(bob, { kick: { reason: "Invalid room key" } });
    expect(await host.control<Extract<RelayControl, { t: "close" }>>("close")).toEqual({ t: "close", conn: bobConn });

    // Asked to reconnect: closed with the reason, but not told the room is over.
    const carol = await open(`/v3/rooms/${created.code}`);
    const carolConn = (await host.control<Extract<RelayControl, { t: "open" }>>("open")).conn;
    host.send({ t: "kick", conn: carolConn, reason: "The host reconnected; catching you up", fatal: false });
    expect(await carol.closed).toEqual({ code: closeCode.catchUp, reason: "The host reconnected; catching you up" });
    expect(carol.texts().filter((message) => message.t === "error")).toEqual([]);
    await expectOldClientsUnchanged(carol, { kick: { reason: "The host reconnected; catching you up", fatal: false } });
    expect(await host.control<Extract<RelayControl, { t: "close" }>>("close")).toEqual({ t: "close", conn: carolConn });

    alice.socket.send("not binary");
    expect(await alice.closed).toEqual({ code: closeCode.binaryOnly, reason: "Room messages must be binary" });
    expect(errors(alice)).toEqual([{ t: "error", message: "Room messages must be binary", fatal: true, code: closeCode.binaryOnly }]);
    await expectOldClientsUnchanged(alice, "binary");
    expect(await host.control<Extract<RelayControl, { t: "close" }>>("close")).toEqual({ t: "close", conn: aliceConn });
  });

  it("keeps participants through a host reconnect and closes the room when the host ends it", async () => {
    const { open, host: createHost, resume } = await relay();
    const { host, created } = await createHost();
    const alice = await open(`/v3/rooms/${created.code}`);
    const aliceConn = (await host.control<Extract<RelayControl, { t: "open" }>>("open")).conn;

    host.socket.terminate();
    // Participants are told how long the room will wait for its host.
    expect(await alice.control("host")).toMatchObject({ t: "host", status: "away", waitMs: expect.any(Number) });
    alice.socket.send(bytes(1));
    // Informational: no close follows, so it carries no code.
    expect(await alice.control("error")).toEqual({ t: "error", message: expect.stringMatching(/reconnecting/) });

    const impostor = await resume(created.code);
    impostor.send({ t: "resume", code: created.code, resumeToken: "x".repeat(43) });
    expect(await impostor.control("error")).toMatchObject({ fatal: true, code: closeCode.notFound });
    expect((await impostor.closed).code).toBe(closeCode.notFound);

    // A connection opened to resume one room cannot create a room under that code.
    const squatter = await resume("K7MNP-4XQ2R");
    squatter.send({ t: "create" });
    expect(await squatter.control("error")).toMatchObject({ message: "Could not create the room; try again", fatal: true, code: closeCode.busy });
    expect((await squatter.closed).code).toBe(closeCode.busy);

    const resumed = await resume(created.code);
    resumed.send({ t: "resume", code: created.code, resumeToken: created.resumeToken });
    expect(await resumed.control("resumed")).toEqual({ t: "resumed", watch: 1, code: created.code, conns: [aliceConn] });
    expect(await alice.control("host")).toEqual({ t: "host", status: "back" });
    alice.socket.send(bytes(5));
    expect(decodePipeData(await resumed.binary()).payload).toEqual(bytes(5));

    resumed.socket.close(1000, "Host stopped room");
    expect(await alice.control("error")).toEqual({ t: "error", message: "The host ended the room", fatal: true, code: closeCode.ended });
    expect(await alice.closed).toEqual({ code: closeCode.ended, reason: "The host ended the room" });
    await expectOldClientsUnchanged(alice, "hostEnded");
    const late = await open(`/v3/rooms/${created.code}`);
    expect(await late.control("error")).toMatchObject({ message: expect.stringMatching(/Room not found/), fatal: true, code: closeCode.notFound });
    expect((await late.closed).code).toBe(closeCode.notFound);
    await expectOldClientsUnchanged(late, "notFound");
  });

  it("closes a room whose host never comes back", async () => {
    const { open, host: createHost, resume } = await relay({ hostResumeWindowMs: 50 });
    const { host, created } = await createHost();
    const alice = await open(`/v3/rooms/${created.code}`);
    await host.control("open");
    host.socket.terminate();
    expect(await alice.control("error")).toEqual({ t: "error", message: "The host did not reconnect", fatal: true, code: closeCode.ended });
    expect(await alice.closed).toEqual({ code: closeCode.ended, reason: "The host did not reconnect" });
    await expectOldClientsUnchanged(alice, "hostGone");
    // Too late: even the right token cannot bring the room back.
    const late = await resume(created.code);
    late.send({ t: "resume", code: created.code, resumeToken: created.resumeToken });
    expect(await late.control("error")).toMatchObject({ message: expect.stringMatching(/closed or the resume credentials/), fatal: true, code: closeCode.notFound });
    expect((await late.closed).code).toBe(closeCode.notFound);
  });

  it("enforces network, participant, and rate limits", async () => {
    const { open, createWhenFree, endRoom } = await relay({ maxRoomsPerIp: 1, maxParticipantsPerRoom: 1 });
    const { host, created } = await createWhenFree();
    const second = await open("/v3/host");
    second.send({ t: "create" });
    expect(await second.control("error")).toMatchObject({ message: expect.stringMatching(/already has 1 open room/), fatal: true, code: closeCode.busy });
    expect((await second.closed).code).toBe(closeCode.busy);

    const alice = await open(`/v3/rooms/${created.code}`);
    await admitNext(host, alice);
    const bob = await open(`/v3/rooms/${created.code}`);
    expect(await bob.control("error")).toMatchObject({ message: expect.stringMatching(/participant limit of 1/), fatal: true, code: closeCode.full });
    expect((await bob.closed).code).toBe(closeCode.full);
    await expectOldClientsUnchanged(bob, "full");

    for (let index = 0; index < 400; index += 1) alice.socket.send(bytes(index % 256));
    // A plain close: the participant reconnects with a fresh allowance.
    expect(await alice.closed).toEqual({ code: closeCode.rateLimited, reason: "Rate limit exceeded" });
    expect(errors(alice)).toEqual([]);
    await expectOldClientsUnchanged(alice, "rateLimit");
    // Ending the room frees the network's room slot.
    await endRoom(host);
    // End the new room too, so the next test sharing this relay starts with a free slot.
    await endRoom((await createWhenFree()).host);
  });

  it("closes a host that floods it with text, as it does one that floods it with data", async () => {
    // The same options as the limits test, so the Worker suite reuses that relay instead of starting another.
    const { open, createWhenFree, resumeHost, endRoom } = await relay({ maxRoomsPerIp: 1, maxParticipantsPerRoom: 1 });
    const { host, created } = await createWhenFree();
    const alice = await open(`/v3/rooms/${created.code}`);
    await admitNext(host, alice);
    // Far more than a browser link's snapshots at their fastest (60 KB twice a second), even all at once after a stall.
    const text = JSON.stringify({ t: "watch", id: "e".repeat(22), data: "Y".repeat(60_000), expires: Date.now() + 60_000 });
    for (let index = 0; index < 60; index += 1) host.socket.send(text);
    host.send({ t: "ignored" });
    host.socket.send(encodePipeData(pipeOp.broadcast, 0, bytes(1)));
    expect(await alice.binary()).toEqual(bytes(1));
    for (let index = 0; index < 160; index += 1) host.socket.send(text);
    // A plain close: the host reconnects and the room goes on.
    expect(await host.closed).toEqual({ code: closeCode.rateLimited, reason: "Rate limit exceeded" });
    expect(await alice.control("host")).toMatchObject({ status: "away" });
    const { host: resumed } = await resumeHost(created);
    expect(await alice.control("host")).toMatchObject({ status: "back" });
    await endRoom(resumed);
  });

  it("sends broadcasts only to participants the host has admitted", async () => {
    const { open, host: createHost, resumeHost } = await relay();
    const { host, created } = await createHost();
    const stranger = await open(`/v3/rooms/${created.code}`);
    const strangerConn = await openConn(host);
    const alice = await open(`/v3/rooms/${created.code}`);
    const aliceConn = await admitNext(host, alice);
    // What a connection says before it is challenged is no answer.
    stranger.socket.send(bytes(1));
    await host.binary();
    host.socket.send(encodePipeData(pipeOp.direct, strangerConn, bytes(2)));
    host.socket.send(encodePipeData(pipeOp.broadcast, 0, bytes(3)));
    host.socket.send(encodePipeData(pipeOp.direct, strangerConn, bytes(4)));
    expect(await alice.binary()).toEqual(bytes(3));
    expect(await stranger.binary()).toEqual(bytes(2));
    expect(await stranger.binary()).toEqual(bytes(4));
    // A host that lost its connection goes on with the people it had admitted.
    host.socket.terminate();
    await alice.control("host");
    const { host: resumed } = await resumeHost(created);
    resumed.socket.send(encodePipeData(pipeOp.broadcast, 0, bytes(5)));
    resumed.socket.send(encodePipeData(pipeOp.direct, aliceConn, bytes(6)));
    expect(await alice.binary()).toEqual(bytes(5));
    expect(await alice.binary()).toEqual(bytes(6));
  });

  it("closes a participant that sends more than an answer before the host admits it", async () => {
    const { open, host: createHost } = await relay();
    const { host, created } = await createHost();
    const stranger = await open(`/v3/rooms/${created.code}`);
    const conn = await openConn(host);
    host.socket.send(encodePipeData(pipeOp.direct, conn, bytes(1)));
    await stranger.binary();
    stranger.socket.send(new Uint8Array(20 * 1024));
    expect((await host.binary()).byteLength).toBeGreaterThan(20 * 1024);
    stranger.socket.send(new Uint8Array(20 * 1024));
    expect(await stranger.closed).toEqual({ code: closeCode.rateLimited, reason: "Rate limit exceeded" });
    expect(await host.control("close")).toEqual({ t: "close", conn });
  });

  it("gives a place that nobody was admitted to when someone else needs it, from the network with the most of them", async () => {
    const { open, host: createHost } = await relay({ maxParticipantsPerRoom: 4 });
    const { host, created } = await createHost();
    const alice = await open(`/v3/rooms/${created.code}`, "203.0.113.20");
    const aliceConn = await admitNext(host, alice);
    // One network takes every other place and never answers the challenge.
    const strangers: Array<{ peer: Peer; conn: number }> = [];
    for (let index = 0; index < 3; index += 1) strangers.push({ peer: await open(`/v3/rooms/${created.code}`, "198.51.100.66"), conn: await openConn(host) });
    // It cannot take its own places back and forth, and the refusal is one a client retries.
    const again = await open(`/v3/rooms/${created.code}`, "198.51.100.66");
    expect((await again.closed).code).toBe(closeCode.busy);
    expect(errors(again)).toEqual([]);

    // Bob gets in at once, and so does Alice's colleague from her network.
    for (const [index, from] of ["203.0.113.30", "203.0.113.20"].entries()) {
      const peer = await open(`/v3/rooms/${created.code}`, from);
      expect(await host.control("close")).toEqual({ t: "close", conn: strangers[index]!.conn });
      expect((await strangers[index]!.peer.closed).code).toBe(closeCode.busy);
      await admitNext(host, peer);
    }
    expect(strangers[2]!.peer.socket.readyState).toBe(WebSocket.OPEN);
    const carol = await open(`/v3/rooms/${created.code}`, "203.0.113.40");
    await admitNext(host, carol);
    // Everyone in the room now is admitted, so nobody gives way.
    const late = await open(`/v3/rooms/${created.code}`, "203.0.113.50");
    expect((await late.closed).code).toBe(closeCode.full);
    host.socket.send(encodePipeData(pipeOp.direct, aliceConn, bytes(9)));
    expect(await alice.binary()).toEqual(bytes(9));
  });

  it("limits how often one network connects to a room, and nobody else for it", { timeout: 60_000 }, async () => {
    const { open, host: createHost } = await relay();
    const { host, created } = await createHost();
    let refusal: number | undefined;
    for (let index = 0; index < 90 && refusal === undefined; index += 1) {
      const peer = await open(`/v3/rooms/${created.code}`, "198.51.100.77");
      const opened = host.control<Extract<RelayControl, { t: "open" }>>("open");
      const outcome = await Promise.race([opened.then(({ conn }) => conn), peer.closed.then(({ code }) => ({ code }))]);
      if (typeof outcome === "number") { host.send({ t: "kick", conn: outcome, reason: "Invalid room key" }); await host.control("close"); }
      else refusal = outcome.code;
    }
    expect(refusal).toBe(closeCode.busy);
    const alice = await open(`/v3/rooms/${created.code}`, "203.0.113.77");
    host.socket.send(encodePipeData(pipeOp.broadcast, 0, bytes(1)));
    expect(await Promise.race([alice.closed, host.control("open"), new Promise((resolve) => setTimeout(() => resolve("open"), 500))])).not.toHaveProperty("code");
    expect(alice.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("gives a host that asks a new resume token, and drops the others once it says it saved it", async () => {
    const { open, host: createHost, resume } = await relay();
    const { host, created } = await createHost();
    const alice = await open(`/v3/rooms/${created.code}`);
    await openConn(host);
    const attempt = async (resumeToken: string, rotate = false) => {
      const peer = await resume(created.code);
      peer.send({ t: "resume", code: created.code, resumeToken, ...(rotate ? { rotate: true } : {}) });
      const reply = await peer.next<{ t: string; code?: number; resumeToken?: string }>((value) => "text" in value);
      return { peer, reply };
    };
    const refused = { reply: { t: "error", code: closeCode.notFound } };

    // Nothing a host that does not ask would notice.
    expect((await attempt(created.resumeToken)).reply).not.toHaveProperty("resumeToken");
    const first = await attempt(created.resumeToken, true);
    expect(first.reply).toMatchObject({ t: "resumed", resumeToken: expect.stringMatching(/^[\w-]{43}$/) });
    // It stopped before saving the new token, or never got it: the old one still works, and gets one of its own.
    const second = await attempt(created.resumeToken, true);
    expect(second.reply.t).toBe("resumed");
    expect(new Set([created.resumeToken, first.reply.resumeToken, second.reply.resumeToken]).size).toBe(3);
    second.peer.send({ t: "token-saved", resumeToken: "x".repeat(43) });
    expect((await attempt(created.resumeToken)).reply.t).toBe("resumed");

    // The confirmation, from whichever connection hosts the room by then, retires every other token.
    const confirming = await attempt(created.resumeToken);
    confirming.peer.send({ t: "token-saved", resumeToken: second.reply.resumeToken });
    confirming.peer.socket.send(bytes(pipeOp.direct));
    await confirming.peer.control("error");
    expect(await attempt(created.resumeToken)).toMatchObject(refused);
    expect(await attempt(first.reply.resumeToken as string, true)).toMatchObject(refused);
    expect(confirming.peer.socket.readyState).toBe(WebSocket.OPEN);
    const third = await attempt(second.reply.resumeToken as string, true);
    expect(third.reply.t).toBe("resumed");

    // Resuming with a new token shows it was saved as well as saying so does.
    const fourth = await attempt(third.reply.resumeToken as string);
    expect(fourth.reply.t).toBe("resumed");
    expect(await attempt(second.reply.resumeToken as string)).toMatchObject(refused);
    expect(alice.socket.readyState).toBe(WebSocket.OPEN);
    const ender = await resume(created.code);
    ender.send({ t: "resume", code: created.code, resumeToken: created.resumeToken, end: true });
    expect(await ender.control("error")).toMatchObject({ code: closeCode.notFound });
  });

  it("counts an IPv6 network's rooms together with its neighbours', more loosely", async () => {
    // The same options as the limits test, so the Worker suite reuses that relay instead of starting another.
    const { open, endRoom } = await relay({ maxRoomsPerIp: 1, maxParticipantsPerRoom: 1 });
    const create = async (from: string) => {
      const peer = await open("/v3/host", from);
      peer.send({ t: "create" });
      return { peer, reply: await peer.next<{ t?: string; message?: string }>((value) => "text" in value) };
    };
    const made: Peer[] = [];
    for (let index = 0; index < 4; index += 1) {
      const { peer, reply } = await create(`2001:db8:77:${index}::1`);
      expect(reply.t).toBe("created");
      made.push(peer);
    }
    expect((await create("2001:db8:77:0::2")).reply).toMatchObject({ t: "error", message: "This network already has 1 open rooms" });
    expect((await create("2001:db8:77:9::1")).reply).toMatchObject({ t: "error", message: "This network already has 4 open rooms" });
    const elsewhere = await create("2001:db8:78:9::1");
    expect(elsewhere.reply.t).toBe("created");
    // A room that ends frees its slot in both.
    await endRoom(made.pop() as Peer);
    await expect.poll(async () => (await create("2001:db8:77:9::1")).reply.t, { timeout: 3_000 }).toBe("created");
    for (const peer of [...made, elsewhere.peer]) await endRoom(peer);
  });

  it("ends a paused room at once when a resumed host ends it, freeing its slot", async () => {
    // The same options as the limits test, so the Worker suite reuses that relay instead of starting another.
    const { open, createWhenFree, resumeHost, endRoom } = await relay({ maxRoomsPerIp: 1, maxParticipantsPerRoom: 1 });
    const { host, created } = await createWhenFree();
    const alice = await open(`/v3/rooms/${created.code}`);
    await openConn(host);
    host.socket.close(4020, "The host is restarting");
    expect(await alice.control("host")).toMatchObject({ status: "away" });

    const { host: resumed } = await resumeHost(created);
    resumed.socket.close(1000, "Host stopped room");
    expect(await alice.control("error")).toMatchObject({ message: "The host ended the room", fatal: true });
    await expectOldClientsUnchanged(alice, "hostEnded");
    await resumed.closed;
    await endRoom((await createWhenFree()).host);
  });

  it("counts a resumed room against the network that resumed it", async () => {
    // The same options as the limits test, so the Worker suite reuses that relay instead of starting another.
    const { open, endRoom } = await relay({ maxRoomsPerIp: 1, maxParticipantsPerRoom: 1 });
    const create = async (from: string) => {
      const peer = await open("/v3/host", from);
      peer.send({ t: "create" });
      return { peer, reply: await peer.next<{ t?: string; code?: number } & Partial<Extract<RelayControl, { t: "created" }>>>((value) => "text" in value) };
    };
    const resumeFrom = async (created: Extract<RelayControl, { t: "created" }>, from: string) => {
      const peer = await open(`/v3/host?room=${created.code}`, from);
      peer.send({ t: "resume", code: created.code, resumeToken: created.resumeToken });
      return { peer, reply: await peer.next<{ t?: string; code?: number }>((value) => "text" in value) };
    };
    const first = await create("198.51.100.23");
    expect(first.reply.t).toBe("created");
    const moved = await resumeFrom(first.reply as Extract<RelayControl, { t: "created" }>, "192.0.2.50");
    expect(moved.reply.t).toBe("resumed");
    // The room left the creating network's quota with its host...
    const second = await create("198.51.100.23");
    expect(second.reply.t).toBe("created");
    // ...and counts against the resuming network, which is now full: no new room there, and no room moves in.
    expect(await create("192.0.2.50")).toMatchObject({ reply: { t: "error", code: closeCode.busy } });
    expect(await resumeFrom(second.reply as Extract<RelayControl, { t: "created" }>, "192.0.2.50")).toMatchObject({ reply: { t: "error", code: closeCode.busy } });
    // The refused resume left the room with its host.
    expect(second.peer.socket.readyState).toBe(WebSocket.OPEN);
    await endRoom(moved.peer);
    await endRoom(second.peer);
  });

  it("ends a paused room for a host on a full network, freeing the slot it held without taking one", async () => {
    // The same options as the limits test, so the Worker suite reuses that relay instead of starting another.
    const { open, endRoom } = await relay({ maxRoomsPerIp: 1, maxParticipantsPerRoom: 1 });
    const [home, office] = ["203.0.113.7", "203.0.113.8"];
    const create = async (from: string) => {
      const peer = await open("/v3/host", from);
      peer.send({ t: "create" });
      return { peer, reply: await peer.next<{ t?: string; code?: number } & Partial<Extract<RelayControl, { t: "created" }>>>((value) => "text" in value) };
    };
    const paused = await create(home);
    const created = paused.reply as Extract<RelayControl, { t: "created" }>;
    expect(created.t).toBe("created");
    const participant = await open(`/v3/rooms/${created.code}`);
    paused.peer.socket.close(closeCode.hostPaused, "The host is restarting");
    await paused.peer.closed;
    const officeRoom = await create(office);
    expect(officeRoom.reply.t).toBe("created");
    const ender = await open(`/v3/host?room=${created.code}`, office);
    ender.send({ t: "resume", code: created.code, resumeToken: created.resumeToken, end: true });
    expect(await ender.control("error")).toMatchObject({ code: closeCode.ended });
    expect(await participant.control("error")).toMatchObject({ code: closeCode.ended });
    // The office keeps its own room, and home has its slot back.
    expect(officeRoom.peer.socket.readyState).toBe(WebSocket.OPEN);
    const again = await create(home);
    expect(again.reply.t).toBe("created");
    await endRoom(officeRoom.peer);
    await endRoom(again.peer);
  });

  it("keeps a resumed room counted against its new network when a second resume from there drops", async () => {
    // The same options as the limits test, so the Worker suite reuses that relay instead of starting another.
    const { open } = await relay({ maxRoomsPerIp: 1, maxParticipantsPerRoom: 1 });
    // Two resumes race to move the room; the ordering varies, so try several rooms, each on networks of its own.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const [creator, resumer] = [`198.18.${attempt}.1`, `198.18.${attempt}.2`];
      const old = await open("/v3/host", creator);
      old.send({ t: "create" });
      const created = await old.control<Extract<RelayControl, { t: "created" }>>("created");
      const [dropped, kept] = [await open(`/v3/host?room=${created.code}`, resumer), await open(`/v3/host?room=${created.code}`, resumer)];
      const hello = { t: "resume", code: created.code, resumeToken: created.resumeToken };
      dropped.send(hello);
      kept.send(hello);
      dropped.socket.close(4020, "The host is restarting");
      expect(await kept.next((value) => "text" in value), `attempt ${attempt}`).toMatchObject({ t: "resumed" });
      // The resuming network holds the room, so with a limit of one it has no slot for another.
      const extra = await open("/v3/host", resumer);
      extra.send({ t: "create" });
      expect(await extra.next((value) => "text" in value), `attempt ${attempt}`).toMatchObject({ t: "error", code: closeCode.busy });
    }
  });

  it("refuses a resume that was still connecting when its room ended, and times out one that never says hello", async () => {
    const { open, host: createHost, resume, endRoom } = await relay();
    const { host, created } = await createHost();
    const late = await resume(created.code);
    const silent = await resume(created.code);
    await endRoom(host);
    // The host sees its close before the relay may have handled it, and until then the room would still take a resume.
    // Wait until the relay turns a participant away, so `late` asks only once the room has ended.
    await expect.poll(async () => {
      const probe = await open(`/v3/rooms/${created.code}`);
      const reply = await Promise.race([probe.control("error").then((error) => (error as { code?: number }).code), new Promise<string>((resolve) => setTimeout(() => resolve("open"), 100))]);
      probe.socket.close();
      return reply;
    }, { timeout: 3_000 }).toBe(closeCode.notFound);
    late.send({ t: "resume", code: created.code, resumeToken: created.resumeToken });
    expect(await late.control("error")).toMatchObject({ code: closeCode.notFound });
    expect(await silent.closed).toEqual({ code: closeCode.setupTimeout, reason: "Room setup timed out" });
    // Neither connection brought the room back.
    const participant = await open(`/v3/rooms/${created.code}`);
    expect(await participant.control("error")).toMatchObject({ code: closeCode.notFound });
  });

  it("pauses on the host's restart close code", async () => {
    const { open, host: createHost, resumeHost } = await relay();
    const { host, created } = await createHost();
    const alice = await open(`/v3/rooms/${created.code}`);
    const aliceConn = await openConn(host);

    host.socket.close(4020, "The host is restarting");
    const away = await alice.control<Extract<ParticipantControl, { t: "host" }>>("host");
    expect(away).toMatchObject({ t: "host", status: "away" });
    expect(away.waitMs).toBeGreaterThan(0);
    expect((await host.closed).code).toBe(4020);

    const { host: resumed, resumed: hello } = await resumeHost(created);
    expect(hello).toEqual({ t: "resumed", watch: 1, code: created.code, conns: [aliceConn] });
    expect(await alice.control("host")).toEqual({ t: "host", status: "back" });
    expect(errors(alice)).toEqual([]);
    expect(alice.socket.readyState).toBe(WebSocket.OPEN);
    alice.socket.send(bytes(3));
    expect(decodePipeData(await resumed.binary())).toEqual({ op: pipeOp.direct, conn: aliceConn, payload: bytes(3) });
  });

  it("hands participants who join while the host is away to the resumed host", async () => {
    const { open, host: createHost, resumeHost } = await relay();
    const { host, created } = await createHost();
    const alice = await open(`/v3/rooms/${created.code}`);
    const aliceConn = await openConn(host);
    host.socket.close(4020, "The host is restarting");
    const window = (await alice.control<Extract<ParticipantControl, { t: "host" }>>("host")).waitMs as number;

    const bob = await open(`/v3/rooms/${created.code}`);
    const bobAway = await bob.control<Extract<ParticipantControl, { t: "host" }>>("host");
    expect(bobAway).toMatchObject({ t: "host", status: "away" });
    expect(bobAway.waitMs).toBeGreaterThan(0);
    expect(bobAway.waitMs).toBeLessThanOrEqual(window);
    bob.socket.send(bytes(8));
    expect(await bob.control("error")).toEqual({ t: "error", message: "The host is reconnecting; that message was not delivered." });

    const { host: resumed, resumed: hello } = await resumeHost(created);
    expect(hello.conns).toHaveLength(2);
    expect(hello.conns).toContain(aliceConn);
    const bobConn = hello.conns.find((conn) => conn !== aliceConn) as number;
    expect(await bob.control("host")).toEqual({ t: "host", status: "back" });

    bob.socket.send(bytes(6));
    expect(decodePipeData(await resumed.binary())).toEqual({ op: pipeOp.direct, conn: bobConn, payload: bytes(6) });
    resumed.socket.send(encodePipeData(pipeOp.direct, bobConn, bytes(7)));
    expect(await bob.binary()).toEqual(bytes(7));
    resumed.socket.send(encodePipeData(pipeOp.direct, aliceConn, bytes(9)));
    expect(await alice.binary()).toEqual(bytes(9));
  });

  it("lets a resumed host retire inherited connections without ending them", async () => {
    const { open, host: createHost, resumeHost } = await relay();
    const { host, created } = await createHost();
    const alice = await open(`/v3/rooms/${created.code}`);
    const aliceConn = await openConn(host);
    host.socket.close(4020, "The host is restarting");
    await alice.control("host");
    const { host: resumed } = await resumeHost(created);
    await alice.control("host");

    resumed.send({ t: "kick", conn: aliceConn, reason: "The host reconnected; catching you up", fatal: false });
    expect(await alice.closed).toEqual({ code: closeCode.catchUp, reason: "The host reconnected; catching you up" });
    expect(errors(alice)).toEqual([]);
    await expectOldClientsUnchanged(alice, { kick: { reason: "The host reconnected; catching you up", fatal: false } });
    expect(await resumed.control("close")).toEqual({ t: "close", conn: aliceConn });
  });

  it("replaces a host connection that is still open", async () => {
    const { open, host: createHost, resumeHost } = await relay();
    const { host, created } = await createHost();
    const alice = await open(`/v3/rooms/${created.code}`);
    const aliceConn = await openConn(host);

    const { host: replacement, resumed } = await resumeHost(created);
    expect(resumed.conns).toEqual([aliceConn]);
    expect(await host.closed).toEqual({ code: closeCode.hostReplaced, reason: "Host connection replaced" });
    // The old connection's close came after the replacement, so the room never waits for its host.
    alice.socket.send(bytes(4));
    expect(decodePipeData(await replacement.binary())).toEqual({ op: pipeOp.direct, conn: aliceConn, payload: bytes(4) });
    replacement.socket.send(encodePipeData(pipeOp.direct, aliceConn, bytes(5)));
    expect(await alice.binary()).toEqual(bytes(5));
    expect(errors(alice)).toEqual([]);
    expect(alice.texts().filter((message) => message.t === "host" && (message as { status?: string }).status === "away")).toEqual([]);
  });

  it("survives repeated pauses with the same token", async () => {
    const { open, host: createHost, resumeHost } = await relay();
    const { host, created } = await createHost();
    const alice = await open(`/v3/rooms/${created.code}`);
    const aliceConn = await openConn(host);

    let current = host;
    for (let round = 0; round < 2; round += 1) {
      current.socket.close(4020, "The host is restarting");
      expect(await alice.control("host")).toMatchObject({ status: "away" });
      const { host: next, resumed } = await resumeHost(created);
      expect(resumed.conns).toEqual([aliceConn]);
      expect(await alice.control("host")).toEqual({ t: "host", status: "back" });
      current = next;
    }
    alice.socket.send(bytes(2));
    expect(decodePipeData(await current.binary())).toEqual({ op: pipeOp.direct, conn: aliceConn, payload: bytes(2) });
    expect(errors(alice)).toEqual([]);
  });

  it("closes kicked participants with the host's code when the allowlist has it", async () => {
    const { open, host: createHost } = await relay();
    const { host, created } = await createHost();
    const cases: Array<{ kick: { fatal?: boolean; code?: number }; code: number }> = [
      { kick: {}, code: closeCode.kicked },
      { kick: { fatal: false }, code: closeCode.catchUp },
      { kick: { fatal: false, code: closeCode.reconnect }, code: closeCode.reconnect },
      { kick: { code: closeCode.outdated }, code: closeCode.outdated },
      { kick: { code: closeCode.ended }, code: closeCode.ended },
      // Off the allowlist: the default for the kick's `fatal`.
      { kick: { code: 4999 }, code: closeCode.kicked },
      { kick: { fatal: false, code: closeCode.kicked }, code: closeCode.catchUp },
      { kick: { code: closeCode.catchUp }, code: closeCode.kicked },
    ];
    const targets: Array<{ target: Peer; conn: number }> = [];
    for (const _ of cases) {
      const target = await open(`/v3/rooms/${created.code}`);
      targets.push({ target, conn: await openConn(host) });
    }
    // Kick them all at once, so the closes overlap rather than each waiting out the client's close timeout.
    cases.forEach(({ kick }, index) => host.send({ t: "kick", conn: targets[index]!.conn, reason: "Kicked for the test", ...kick }));
    const closes = await Promise.all(targets.map(({ target }) => target.closed));
    cases.forEach(({ kick, code }, index) => {
      expect(closes[index], JSON.stringify(kick)).toEqual({ code, reason: "Kicked for the test" });
      // A fatal kick is announced with the same code; a reconnect kick is a plain close.
      expect(errors(targets[index]!.target), JSON.stringify(kick)).toEqual(kick.fatal === false ? [] : [{ t: "error", message: "Kicked for the test", fatal: true, code }]);
    });
    for (const [index, { kick }] of cases.entries()) await expectOldClientsUnchanged(targets[index]!.target, { kick: { reason: "Kicked for the test", ...(kick.fatal === false ? { fatal: false } : {}) } });
    const told: number[] = [];
    for (const _ of cases) told.push((await host.control<Extract<RelayControl, { t: "close" }>>("close")).conn);
    expect(told.sort((a, b) => a - b)).toEqual(targets.map(({ conn }) => conn).sort((a, b) => a - b));
  });

  it("truncates a long multibyte kick reason by bytes and keeps serving", async () => {
    const { open, host: createHost } = await relay();
    const { host, created } = await createHost();
    const reason = "é".repeat(119);
    for (const fatal of [true, false]) {
      const target = await open(`/v3/rooms/${created.code}`);
      const conn = await openConn(host);
      host.send({ t: "kick", conn, reason, fatal });
      const closed = await target.closed;
      expect(closed.code).toBe(fatal ? closeCode.kicked : closeCode.catchUp);
      expect(new TextEncoder().encode(closed.reason).byteLength).toBeLessThanOrEqual(maxCloseReasonBytes);
      expect(closed.reason.length).toBeGreaterThan(0);
      expect(reason.startsWith(closed.reason)).toBe(true);
      if (!fatal) expect(errors(target)).toEqual([]);
      expect(await host.control("close")).toEqual({ t: "close", conn });
    }
    // A kick without a reason gets the relay's own.
    const unexplained = await open(`/v3/rooms/${created.code}`);
    const unexplainedConn = await openConn(host);
    host.send({ t: "kick", conn: unexplainedConn, reason: "" });
    expect(await unexplained.closed).toEqual({ code: closeCode.kicked, reason: "Removed by the host" });
    expect(errors(unexplained)).toEqual([{ t: "error", message: "Removed by the host", fatal: true, code: closeCode.kicked }]);
    expect(await host.control("close")).toEqual({ t: "close", conn: unexplainedConn });
    // The relay is still up, and so is this room's host.
    expect(host.socket.readyState).toBe(WebSocket.OPEN);
    const { created: other } = await createHost();
    expect(other.code).not.toBe(created.code);
    const alice = await open(`/v3/rooms/${created.code}`);
    const aliceConn = await openConn(host);
    alice.socket.send(bytes(1));
    expect(decodePipeData(await host.binary())).toEqual({ op: pipeOp.direct, conn: aliceConn, payload: bytes(1) });
  });

  /**
   * Stop reading a participant's TCP socket for `until` milliseconds, or until
   * that promise settles, as a reader on a stalled link would. `ws` resumes its socket when its parser
   * drains, so re-pause until the stall is over.
   */
  function stall(peer: Peer, until: number | Promise<unknown>): Promise<void> {
    const raw = (peer.socket as unknown as { _socket: import("node:net").Socket })._socket;
    let stalled = true;
    const hold = () => { if (stalled) raw.pause(); };
    raw.on("resume", hold);
    raw.pause();
    const over = typeof until === "number" ? new Promise((resolve) => setTimeout(resolve, until)) : until;
    return over.then(() => {
      stalled = false;
      raw.off("resume", hold);
      raw.resume();
    });
  }

  /**
   * Once the relay has handled everything the host sent so far: an invalid frame's error comes back behind it. A reader
   * stalled until then has fallen behind by all of it, however slowly a busy machine passed it on; one stalled for a
   * fixed time could be reading again before the burst came, was then never closed, and the test waited forever.
   */
  async function handled(host: Peer): Promise<void> {
    host.socket.send(bytes(pipeOp.direct));
    expect(await host.control("error")).toMatchObject({ message: "Invalid data frame" });
  }

  /** A recognizable payload: its index up front, then bytes that depend on it. */
  function streamFrame(index: number, size: number): Uint8Array {
    const frame = new Uint8Array(size);
    for (let offset = 0; offset < size; offset += 1) frame[offset] = (index * 31 + offset) & 0xff;
    new DataView(frame.buffer).setUint32(0, index);
    return frame;
  }

  // The contract a windowed host relies on (see `relayReaderInFlightBudgetBytes`): a bounded
  // in-flight stream to a reader that stalls for a while is delivered in order, without a close.
  it("delivers a bounded stream to a reader that stalls", { timeout: 60_000 }, async () => {
    const { open, host: createHost } = await relay();
    const { host, created } = await createHost();
    const alice = await open(`/v3/rooms/${created.code}`);
    const aliceConn = await admitNext(host, alice);
    const count = 48;
    const size = 170 * 1024;
    const window = 12;
    const ackEvery = 4;

    const received: Uint8Array[] = [];
    let stalling: Promise<void> | undefined;
    let deliveredByStallEnd = 0;
    const done = new Promise<void>((resolve) => {
      alice.socket.on("message", (data, isBinary) => {
        if (!isBinary) return;
        received.push(new Uint8Array(data as Buffer));
        if (received.length % ackEvery === 0) {
          const ack = new Uint8Array(4);
          new DataView(ack.buffer).setUint32(0, received.length);
          alice.socket.send(ack);
        }
        if (received.length === 10) stalling = stall(alice, 5_000).then(() => { deliveredByStallEnd = received.length; });
        if (received.length === count) resolve();
      });
    });

    let acked = 0;
    for (let index = 0; index < count; index += 1) {
      while (index - acked >= window) {
        const ack = decodePipeData(await host.binary());
        expect(ack.conn).toBe(aliceConn);
        acked = new DataView(ack.payload.buffer, ack.payload.byteOffset, ack.payload.byteLength).getUint32(0);
      }
      host.socket.send(encodePipeData(pipeOp.direct, aliceConn, streamFrame(index, size)));
    }
    await done;
    await stalling;
    // The stall really held the stream back: the reader had not got everything by the time it ended.
    expect(deliveredByStallEnd).toBeLessThan(count);

    expect(received).toHaveLength(count);
    for (const [index, frame] of received.entries()) {
      expect(Buffer.from(frame).equals(Buffer.from(streamFrame(index, size))), `frame ${index}`).toBe(true);
    }
    expect(alice.socket.readyState).toBe(WebSocket.OPEN);
    expect(host.socket.readyState).toBe(WebSocket.OPEN);
    expect(errors(alice)).toEqual([]);
    expect(host.texts().filter((message) => message.t === "close" || message.t === "error")).toEqual([]);
  });

  // Each relay closes a connection more than 4 MiB behind (`closeCode.tooSlow`) rather than holding all that is sent
  // to it. Payloads are random: workerd compresses WebSocket messages (permessage-deflate) to `ws` clients, so a
  // filled buffer would cross the wire as a few bytes and never back the relay up.
  it("closes a reader that falls far behind an unwindowed burst, without ending the room for it", { timeout: 60_000 }, async () => {
    const { open, host: createHost } = await relay();
    const { host, created } = await createHost();
    const alice = await open(`/v3/rooms/${created.code}`);
    const aliceConn = await admitNext(host, alice);
    let release!: () => void;
    const stalling = stall(alice, new Promise<void>((resolve) => { release = resolve; }));
    // 24 MiB: well past anything loopback socket buffers absorb, and well under the host's 96 MiB burst allowance.
    const size = 170 * 1024;
    for (let sent = 0; sent < 24 * 1024 * 1024; sent += size) host.socket.send(encodePipeData(pipeOp.direct, aliceConn, randomBytes(size)));
    await handled(host);
    release();
    await stalling;

    const closed = await alice.closed;
    expect(closed).toEqual({ code: closeCode.tooSlow, reason: "Connection is too slow to keep up with the room" });
    await expectOldClientsUnchanged(alice, "tooSlow");
    expect(alice.texts().filter((message) => message.t === "error" && (message as { fatal?: boolean }).fatal === true)).toEqual([]);
    expect(await host.control("close")).toEqual({ t: "close", conn: aliceConn });
    expect(host.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("closes every reader that falls far behind a broadcast, and keeps the room for the others", { timeout: 60_000 }, async () => {
    const { open, host: createHost } = await relay();
    const { host, created } = await createHost();
    const readers: Array<{ reader: Peer; conn: number }> = [];
    for (let index = 0; index < 3; index += 1) {
      const reader = await open(`/v3/rooms/${created.code}`);
      readers.push({ reader, conn: await admitNext(host, reader) });
    }
    let release!: () => void;
    const over = new Promise<void>((resolve) => { release = resolve; });
    const stalling = Promise.all(readers.map(({ reader }) => stall(reader, over)));
    const size = 170 * 1024;
    for (let sent = 0; sent < 24 * 1024 * 1024; sent += size) host.socket.send(encodePipeData(pipeOp.broadcast, 0, randomBytes(size)));
    await handled(host);
    release();
    await stalling;

    for (const { reader } of readers) {
      expect(await reader.closed).toEqual({ code: closeCode.tooSlow, reason: "Connection is too slow to keep up with the room" });
      expect(errors(reader)).toEqual([]);
    }
    const told: number[] = [];
    for (const _ of readers) told.push((await host.control<Extract<RelayControl, { t: "close" }>>("close")).conn);
    expect(told.sort((a, b) => a - b)).toEqual(readers.map(({ conn }) => conn));
    // The room carries on: a participant who joins now gets the next broadcast.
    expect(host.socket.readyState).toBe(WebSocket.OPEN);
    const late = await open(`/v3/rooms/${created.code}`);
    await admitNext(host, late);
    host.socket.send(encodePipeData(pipeOp.broadcast, 0, bytes(3)));
    expect(await late.binary()).toEqual(bytes(3));
  });

  it("closes a host that falls far behind its participants, and keeps the room for it to resume", { timeout: 60_000 }, async () => {
    const { base, open, host: createHost, resumeHost } = await relay();
    const { host, created } = await createHost();
    // Its viewers' snapshot goes with the connection that published it, as when a host drops.
    const viewer = `${base.replace(/^ws/, "http")}/v3/watch/${created.code}/${"d".repeat(22)}`;
    const viewerStatus = async () => (await fetch(viewer)).status;
    host.send({ t: "watch", id: "d".repeat(22), data: "Y".repeat(80), expires: Date.now() + 60_000 });
    await expect.poll(viewerStatus).toBe(200);
    const participants: Array<{ participant: Peer; conn: number }> = [];
    for (let index = 0; index < 16; index += 1) {
      const participant = await open(`/v3/rooms/${created.code}`);
      participants.push({ participant, conn: await admitNext(host, participant) });
    }
    let release!: () => void;
    const stalling = stall(host, new Promise<void>((resolve) => { release = resolve; }));
    // Each participant sends its whole 2 MiB burst allowance, 32 MiB in all, so none is rate-limited.
    const size = 170 * 1024;
    for (const { participant } of participants) for (let index = 0; index < 12; index += 1) participant.socket.send(randomBytes(size));
    // A pong comes back behind all its participant sent, so the relay has read the whole burst before the host reads
    // again, as with `handled`. Not once they hear the host is away: a relay may say so only when the connection is gone.
    await Promise.all([new Promise((resolve) => setTimeout(resolve, 5_000)), ...participants.map(({ participant }) => new Promise((resolve) => {
      participant.socket.once("pong", resolve);
      participant.socket.ping();
    }))]);
    release();
    await stalling;

    expect(await host.closed).toEqual({ code: closeCode.tooSlow, reason: "Connection is too slow to keep up with the room" });
    for (const { participant } of participants) expect(await participant.control("host")).toMatchObject({ t: "host", status: "away" });
    await expect.poll(viewerStatus).toBe(404);
    // A close the host's client reconnects on: the room waits for it, with everyone still in it.
    const { host: resumed, resumed: confirmation } = await resumeHost(created);
    expect(await viewerStatus()).toBe(404);
    expect([...confirmation.conns].sort((a, b) => a - b)).toEqual(participants.map(({ conn }) => conn));
    for (const { participant } of participants) expect(await participant.control("host")).toEqual({ t: "host", status: "back" });
    const first = participants[0]!;
    first.participant.socket.send(bytes(6));
    expect(decodePipeData(await resumed.binary())).toEqual({ op: pipeOp.direct, conn: first.conn, payload: bytes(6) });
  });

  // A relay cannot always drop a closed connection's backlog at once (workerd sends the close behind it, and keeps it
  // for as long as the TCP connection lasts, even once the reader has answered the close), so a reader closed for
  // falling behind keeps its place in the room until its connection ends. Otherwise one could join, stall and be closed
  // over and over, leaving a backlog each time. A relay may refuse the next participant as full, or as busy (which
  // participants retry) when only closed connections take the places.
  for (const answers of [false, true]) {
    it(`keeps a reader closed for falling behind in the room's participant count until its connection ends${answers ? ", after it answers the close without reading" : ""}`, { timeout: 60_000 }, async () => {
      const { open, host: createHost } = await relay({ maxParticipantsPerRoom: 1 });
      const { host, created } = await createHost();
      // A join is told apart from a refusal by the host's `open`, not by a wait: `ws` reports a refusal's close only once
      // the relay ends TCP or `closeTimeout` (1 s) passes, so a 1 s timer took some busy refusals for joins under load,
      // and the test then waited forever for carol's `open`. Listen before connecting: the room tells the host while it
      // accepts the connection. The `open` stays queued on the host for `openConn`.
      const join = async (): Promise<{ peer: Peer; outcome: "joined" | number }> => {
        let onMessage: ((data: WebSocket.RawData, isBinary: boolean) => void) | undefined;
        const opened = new Promise<"joined">((resolve) => {
          onMessage = (data, isBinary) => { if (!isBinary && (JSON.parse(data.toString()) as { t?: string }).t === "open") resolve("joined"); };
          host.socket.on("message", onMessage);
        });
        try {
          const peer = await open(`/v3/rooms/${created.code}`);
          return { peer, outcome: await Promise.race([peer.closed.then((closed) => closed.code), opened]) };
        } finally {
          if (onMessage) host.socket.off("message", onMessage);
        }
      };
      const alice = await open(`/v3/rooms/${created.code}`);
      const aliceConn = await admitNext(host, alice);
      let release!: () => void;
      const stalling = stall(alice, new Promise<void>((resolve) => { release = resolve; }));
      const size = 170 * 1024;
      for (let sent = 0; sent < 24 * 1024 * 1024; sent += size) host.socket.send(encodePipeData(pipeOp.direct, aliceConn, randomBytes(size)));
      // Alice is closed by now.
      await handled(host);
      if (answers) {
        // A close frame written straight to the socket: alice still reads nothing, and her TCP connection stays open.
        (alice.socket as unknown as { _sender: { close(code: number, reason: string, mask: boolean, done: () => void): void } })._sender.close(4000, "bye", true, () => {});
      }

      const { outcome: refusal } = await join();
      expect([closeCode.full, closeCode.busy]).toContain(refusal);

      // Once alice's connection is gone, so is what the relay held for it, and her place is free again. A Worker is not
      // told when a connection that answered its close drops later, so that one reads its backlog instead.
      if (!answers) alice.socket.terminate();
      release();
      await stalling;
      expect(await host.control("close")).toEqual({ t: "close", conn: aliceConn });
      let carol: Peer | undefined;
      await expect.poll(async () => {
        const { peer, outcome } = await join();
        if (outcome === "joined") carol = peer;
        return outcome;
      }, { timeout: 20_000, interval: 500 }).toBe("joined");
      const carolConn = await openConn(host);
      host.socket.send(encodePipeData(pipeOp.direct, carolConn, bytes(5)));
      expect(await (carol as Peer).binary()).toEqual(bytes(5));
    });
  }

  it("refuses participant frames that would not fit in the host's frame once the pipe header is added", async () => {
    const { open, host: createHost } = await relay();
    const { host, created } = await createHost();
    const alice = await open(`/v3/rooms/${created.code}`);
    const aliceConn = await admitNext(host, alice);

    alice.socket.send(new Uint8Array(maxSealedPayloadBytes).fill(1));
    const largest = decodePipeData(await host.binary());
    expect(largest.conn).toBe(aliceConn);
    expect(largest.payload.byteLength).toBe(maxSealedPayloadBytes);

    alice.socket.send(new Uint8Array(maxSealedPayloadBytes + 1));
    expect(await alice.closed).toEqual({ code: closeCode.tooLarge, reason: "Message is too large" });
    expect(errors(alice)).toEqual([]);
    await expectOldClientsUnchanged(alice, "tooLarge");
    expect(await host.control<Extract<RelayControl, { t: "close" }>>("close")).toEqual({ t: "close", conn: aliceConn });
    // The host is still connected and still gets frames.
    const bob = await open(`/v3/rooms/${created.code}`);
    const bobConn = (await host.control<Extract<RelayControl, { t: "open" }>>("open")).conn;
    bob.socket.send(bytes(4));
    expect(decodePipeData(await host.binary())).toEqual({ op: pipeOp.direct, conn: bobConn, payload: bytes(4) });
  });

  it("refuses a JSON null from a host and keeps serving rooms", async () => {
    const { open, host: createHost } = await relay();
    const hello = await open("/v3/host");
    hello.socket.send("null");
    expect(await hello.control("error")).toEqual({ t: "error", message: "Expected a room create or resume request", fatal: true, code: closeCode.badSetup });
    expect((await hello.closed).code).toBe(closeCode.badSetup);

    const { host, created } = await createHost();
    host.socket.send("null");
    const alice = await open(`/v3/rooms/${created.code}`);
    const aliceConn = (await host.control<Extract<RelayControl, { t: "open" }>>("open")).conn;
    alice.socket.send(bytes(2));
    expect(decodePipeData(await host.binary())).toEqual({ op: pipeOp.direct, conn: aliceConn, payload: bytes(2) });
  });

  it("answers pings, so clients can notice a dead connection", async () => {
    const { host: createHost } = await relay();
    const { host } = await createHost();
    const pong = new Promise<Buffer>((resolve) => host.socket.once("pong", resolve));
    host.socket.ping(Buffer.from("are you there"));
    expect((await pong).toString()).toBe("are you there");
  });

  it("refuses browser upgrades, which carry an Origin header, so a web page cannot use its visitor's room quota", async () => {
    const { base, host: createHost } = await relay();
    const { host, created } = await createHost();
    for (const path of ["/v3/host", `/v3/host?room=${created.code}`, `/v3/rooms/${created.code}`]) {
      const socket = new WebSocket(`${base}${path}`, { origin: "https://example.com", maxPayload: maxPipeFrameBytes });
      const status = await new Promise<number | undefined>((resolve) => {
        socket.once("unexpected-response", (_request, response) => { resolve(response.statusCode); socket.terminate(); });
        socket.once("open", () => { resolve(undefined); socket.terminate(); });
        socket.once("error", () => resolve(undefined));
      });
      expect(status, path).toBe(403);
    }
    // Browser viewers read over plain HTTP; their route takes no upgrade from anyone.
    const watch = new WebSocket(`${base}/v3/watch/${created.code}/${"e".repeat(22)}`, { origin: "https://multicode.party", maxPayload: maxPipeFrameBytes });
    const watchStatus = await new Promise<number | undefined>((resolve) => {
      watch.once("unexpected-response", (_request, response) => { resolve(response.statusCode); watch.terminate(); });
      watch.once("open", () => { resolve(undefined); watch.terminate(); });
      watch.once("error", () => resolve(undefined));
    });
    expect([403, 404]).toContain(watchStatus);
    // The refused participant never reached the room.
    expect(host.texts()).toEqual([]);
  });

  it("tells clients from before the pipe protocol to update", async () => {
    const { open } = await relay();
    for (const path of ["/host", "/rooms/K7MNP-4XQ2R"]) {
      const legacy = await open(path);
      expect(await legacy.next()).toMatchObject({ type: "room.error", fatal: true, message: expect.stringMatching(/Update the MultiCode extension/) });
      expect(await legacy.closed).toEqual({ code: closeCode.outdated, reason: "Update MultiCode" });
    }
  });
}
