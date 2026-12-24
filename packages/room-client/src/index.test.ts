import { randomBytes } from "node:crypto";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { helloFloorRefusal, HostIdentity, hostFeatures, newHostIdentity, newReviewerInvite, parseInvite, roomContentKeys, sealFrame, sessionKey, type RoomServerMessage, type SessionHello } from "@multicode/protocol";
import { closeCode, hostOutdatedMessage } from "@multicode/protocol/pipe";
import { RoomClient, oversizedMessage, wrongSecretMessage, type RoomClientFatalInfo, type RoomClientNotice, type RoomClientStatus } from "./index.js";
import { startTestHost, testRoomCode, testWelcome } from "./test-host.js";

const secret = randomBytes(32).toString("base64url");

function client(url: string, inviteSecret = secret, options: { messageDelayMs?: number; clientVersion?: string; connectTimeoutMs?: number } = {}) {
  const messages: RoomServerMessage[] = [];
  const statuses: RoomClientStatus[] = [];
  const notices: RoomClientNotice[] = [];
  const fatal: string[] = [];
  const fatalInfo: (RoomClientFatalInfo | undefined)[] = [];
  const diagnostics: string[] = [];
  /** Every status, notice and fatal, in the order they happened. */
  const events: string[] = [];
  const room = new RoomClient({
    invite: parseInvite(`${testRoomCode}.${inviteSecret}`, url),
    hello: { name: "Grace" },
    ...(options.clientVersion ? { clientVersion: options.clientVersion } : {}),
    onMessage: async (message) => {
      messages.push(message);
      if (options.messageDelayMs && messages.length > 1) await new Promise((resolve) => setTimeout(resolve, options.messageDelayMs));
    },
    onStatus: (status) => { statuses.push(status); events.push(`status:${status}`); },
    onNotice: (notice) => { notices.push(notice); events.push(`notice:${notice.kind}`); },
    onFatal: (message, info) => { fatal.push(message); fatalInfo.push(info); events.push("fatal"); },
    onDiagnostic: (event) => diagnostics.push(event),
    reconnectDelayMs: 20,
    ...(options.connectTimeoutMs ? { connectTimeoutMs: options.connectTimeoutMs } : {}),
  });
  cleanups.push(() => room.close());
  return { room, messages, statuses, notices, fatal, fatalInfo, diagnostics, events };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("RoomClient", () => {
  it("is admitted through the encrypted handshake and seals what it sends", async () => {
    const host = await startTestHost(secret);
    cleanups.push(host.close);
    const { room, messages, statuses } = client(host.url);

    expect(room.send({ type: "agent.interrupt.request" })).toBe(false);
    room.start();
    await vi.waitFor(() => expect(messages.map((message) => message.type)).toEqual(["room.welcome"]));
    expect(statuses).toEqual(["connecting", "connected"]);
    expect(host.paths).toEqual([`/v3/rooms/${testRoomCode}`]);

    expect(room.send({ type: "prompt.submit", promptId: "p1", text: "fix the bug" })).toBe(true);
    await vi.waitFor(() => expect(host.received).toEqual([{ type: "prompt.submit", promptId: "p1", text: "fix the bug" }]));
  });

  it("gives up on a connection attempt nothing answers, and tries again", async () => {
    let attempts = 0;
    const silent = createServer((socket) => { attempts += 1; socket.on("error", () => undefined); });
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => silent.close());
    const { room, fatal } = client(`ws://127.0.0.1:${(silent.address() as AddressInfo).port}`, secret, { connectTimeoutMs: 50 });
    room.start();
    await vi.waitFor(() => expect(attempts).toBeGreaterThan(1), { timeout: 5_000 });
    expect(fatal).toEqual([]);
  });

  it("says once that nothing gets through, and again only after something did", async () => {
    // A port that was free a moment ago: connections to it are refused until a host listens there.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise((resolve) => probe.close(resolve));
    const { room, notices, statuses, messages } = client(`ws://127.0.0.1:${port}`);
    room.start();
    await vi.waitFor(() => expect(statuses.filter((status) => status === "reconnecting").length).toBeGreaterThan(4), { timeout: 5_000 });
    expect(notices).toEqual([{ kind: "unreachable" }]);

    const wire = createServer((socket) => { socket.on("error", () => undefined); socket.pipe(connect(Number(new URL(host.url).port), "127.0.0.1")).on("error", () => undefined).pipe(socket); sockets.push(socket); });
    const sockets: Socket[] = [];
    const host = await startTestHost(secret);
    cleanups.push(host.close, () => { for (const socket of sockets) socket.destroy(); wire.close(); });
    await new Promise<void>((resolve) => wire.listen(port, "127.0.0.1", resolve));
    await vi.waitFor(() => expect(messages.some((message) => message.type === "room.welcome")).toBe(true), { timeout: 5_000 });
    expect(notices).toEqual([{ kind: "unreachable" }]);

    wire.close();
    for (const socket of sockets) socket.destroy();
    await vi.waitFor(() => expect(notices).toEqual([{ kind: "unreachable" }, { kind: "unreachable" }]), { timeout: 5_000 });
  });

  it("says in its hello what the host's floor needs, its version and its features, and reads the host's back", async () => {
    const host = await startTestHost(secret, { ...testWelcome, host: { version: "0.5.0", features: ["some-host-feature"] } });
    cleanups.push(host.close);
    const { room, messages } = client(host.url, secret, { clientVersion: "0.5.0" });
    room.start();
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(host.hellos[0]).toMatchObject({ rejoin: expect.any(Object), history: {}, client: { version: "0.5.0", features: ["decision-digest-v1", "approval-view-v2"] } });
    expect(helloFloorRefusal(host.hellos[0] as SessionHello)).toBeUndefined();
    expect([...hostFeatures(messages[0] as Extract<RoomServerMessage, { type: "room.welcome" }>)]).toEqual(["some-host-feature"]);
  });

  it("joins with a v2 reviewer invite as a reviewer, and as a participant with a notice where the host can't verify it", async () => {
    const minted = newReviewerInvite();
    const refused = "The host didn't accept this reviewer invite (it was replaced, or the host runs an older MultiCode), so you joined without reviewer rights.";
    const v2Host = await startTestHost(secret, testWelcome, { code: testRoomCode, keys: [minted.key] });
    cleanups.push(v2Host.close);
    const reviewer = client(v2Host.url, `${secret}.${minted.segment}`);
    reviewer.room.start();
    await vi.waitFor(() => expect(reviewer.messages).toHaveLength(1));
    expect(v2Host.hellos[0]?.reviewer).toMatchObject({ v: 2, key: minted.key.id });
    expect(reviewer.notices).toEqual([]);
    // Its own frames travel on the reviewer channel, which the host opens.
    expect(reviewer.room.send({ type: "agent.interrupt.request" })).toBe(true);
    await vi.waitFor(() => expect(v2Host.received).toEqual([{ type: "agent.interrupt.request" }]));

    const olderHost = await startTestHost(secret);
    cleanups.push(olderHost.close);
    const participant = client(olderHost.url, `${secret}.${minted.segment}`);
    participant.room.start();
    await vi.waitFor(() => expect(participant.messages).toHaveLength(1));
    expect(olderHost.hellos[0]?.reviewer).toBeUndefined();
    expect(participant.notices).toEqual([{ kind: "error", message: refused }]);
  });

  it("refuses a message too large for the relay and keeps the connection", async () => {
    const host = await startTestHost(secret);
    cleanups.push(host.close);
    const { room, messages, notices } = client(host.url);
    room.start();
    await vi.waitFor(() => expect(messages).toHaveLength(1));

    expect(room.send({ type: "prompt.submit", promptId: "big", text: "x".repeat(300_000) })).toBe(false);
    expect(notices).toEqual([{ kind: "error", message: oversizedMessage }]);
    expect(room.send({ type: "prompt.submit", promptId: "p1", text: "fix the bug" })).toBe(true);
    await vi.waitFor(() => expect(host.received).toEqual([{ type: "prompt.submit", promptId: "p1", text: "fix the bug" }]));
    expect(host.paths).toHaveLength(1);
  });

  it("derives the same content keys as the host", () => {
    const { room } = client("ws://127.0.0.1:1");
    expect(room.contentKeys).toEqual(roomContentKeys(secret, testRoomCode));
  });

  it("joins only the host its invite names", async () => {
    const mine = newHostIdentity(), other = newHostIdentity();
    const impostors = [undefined, new HostIdentity(testRoomCode, other.secret, other.saved)];
    for (const identity of impostors) {
      const host = await startTestHost(mine.secret, testWelcome, undefined, identity);
      cleanups.push(host.close);
      const { room, fatal, messages, statuses } = client(host.url, mine.secret);
      room.start();
      await vi.waitFor(() => expect(fatal).toEqual([expect.stringContaining("couldn't prove that it is run by the host")]));
      expect(messages).toEqual([]);
      expect(statuses).toEqual(["connecting", "closed"]);
      expect(host.hellos).toEqual([]);
    }
  });

  it("drops a message another invitee slipped in, and stays with the host", async () => {
    const mine = newHostIdentity();
    const host = await startTestHost(mine.secret, testWelcome, undefined, new HostIdentity(testRoomCode, mine.secret, mine.saved));
    cleanups.push(host.close);
    const { room, fatal, messages, diagnostics } = client(host.url, mine.secret);
    room.start();
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    const forged = { type: "participant.left", participantId: "u1", name: "Forged" };
    host.sendBytes(sealFrame(sessionKey(mine.secret, testRoomCode), { ch: host.broadcastChannel, n: 1, m: forged }));
    host.sendToLatest({ type: "participant.left", participantId: "u1", name: "Real" });
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(messages[1]).toMatchObject({ name: "Real" });
    expect(diagnostics).toContain("session.not_the_host");
    expect(fatal).toEqual([]);
    expect(room.admitted).toBe(true);
  });

  it("reconnects with a fresh session after the connection drops", async () => {
    const host = await startTestHost(secret);
    cleanups.push(host.close);
    const { room, messages, statuses, notices } = client(host.url);
    room.start();
    await vi.waitFor(() => expect(messages).toHaveLength(1));

    host.sockets[0]?.close(1011, "Relay restarting");
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(host.paths).toHaveLength(2);
    expect(statuses).toEqual(["connecting", "connected", "reconnecting", "reconnecting", "connected"]);
    expect(notices).toEqual([{ kind: "error", message: "Relay restarting" }]);
    expect(room.send({ type: "agent.interrupt.request" })).toBe(true);
  });

  it("passes on the host's presence from relay notices", async () => {
    const host = await startTestHost(secret);
    cleanups.push(host.close);
    const { room, messages, notices } = client(host.url);
    room.start();
    await vi.waitFor(() => expect(messages).toHaveLength(1));

    host.sockets[0]?.send(JSON.stringify({ t: "host", status: "away" }));
    host.sockets[0]?.send(JSON.stringify({ t: "host", status: "back" }));
    host.sockets[0]?.send(JSON.stringify({ t: "error", message: "Slow down" }));
    host.sockets[0]?.send(JSON.stringify({ t: "error", message: "Slow down" }));
    await vi.waitFor(() => expect(notices).toEqual([{ kind: "host-away" }, { kind: "host-back" }, { kind: "error", message: "Slow down" }]));
  });

  it("stops reading while messages pile up behind a slow one, and handles every one of them after", async () => {
    const host = await startTestHost(secret);
    cleanups.push(host.close);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let handled = 0;
    const diagnostics: string[] = [];
    const room = new RoomClient({
      invite: parseInvite(`${testRoomCode}.${secret}`, host.url),
      hello: { name: "Grace" },
      onMessage: async (message) => { if (message.type === "room.welcome") await held; else handled += 1; },
      onDiagnostic: (event) => diagnostics.push(event),
    });
    cleanups.push(() => room.close());
    room.start();
    await vi.waitFor(() => expect(room.admitted).toBe(true));
    const total = 400;
    for (let index = 0; index < total; index += 1) host.sendToLatest({ type: "room.error", message: "x".repeat(180_000) });
    await vi.waitFor(() => expect(diagnostics).toContain("receive.paused"), { timeout: 10_000 });
    await settle();
    const received = (room as unknown as { socket: { _socket: Socket } }).socket._socket.bytesRead;
    expect(received).toBeLessThan(20 * 1024 * 1024);
    release();
    await vi.waitFor(() => expect(handled).toBe(total), { timeout: 20_000 });
    expect(host.paths).toHaveLength(1);
  }, 40_000);

  it("closes cleanly while it isn't reading", async () => {
    const host = await startTestHost(secret);
    cleanups.push(host.close);
    const diagnostics: string[] = [];
    const room = new RoomClient({
      invite: parseInvite(`${testRoomCode}.${secret}`, host.url),
      hello: { name: "Grace" },
      onMessage: () => new Promise<void>(() => undefined),
      onDiagnostic: (event) => diagnostics.push(event),
    });
    room.start();
    await vi.waitFor(() => expect(room.admitted).toBe(true));
    const closed = new Promise<number>((resolve) => host.sockets[0]?.once("close", resolve));
    for (let index = 0; index < 150; index += 1) host.sendToLatest({ type: "room.error", message: "x".repeat(180_000) });
    await vi.waitFor(() => expect(diagnostics).toContain("receive.paused"), { timeout: 10_000 });
    room.close();
    expect(await closed).toBe(1000);
  }, 40_000);

  it("stops for good when the room ends", async () => {
    const host = await startTestHost(secret);
    cleanups.push(host.close);
    const { room, messages, fatal, statuses } = client(host.url);
    room.start();
    await vi.waitFor(() => expect(messages).toHaveLength(1));

    host.sendToLatest({ type: "room.error", message: "The host ended the room", fatal: true });
    await vi.waitFor(() => expect(fatal).toEqual(["The host ended the room"]));
    expect(messages).toHaveLength(1);
    expect(statuses.at(-1)).toBe("closed");
    expect(room.closed).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(host.paths).toHaveLength(1);
  });

  it("treats a close reason that names an ended room as final", async () => {
    const host = await startTestHost(secret);
    cleanups.push(host.close);
    const { room, messages, fatal } = client(host.url);
    room.start();
    await vi.waitFor(() => expect(messages).toHaveLength(1));

    host.sockets[0]?.close(1000, "Room closed");
    await vi.waitFor(() => expect(fatal).toEqual(["Room closed"]));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(host.paths).toHaveLength(1);
  });

  it("stops with a clear error when the invite's secret is wrong", async () => {
    const host = await startTestHost(randomBytes(32).toString("base64url"));
    cleanups.push(host.close);
    const { room, fatal } = client(host.url);
    room.start();
    await vi.waitFor(() => expect(fatal).toEqual([wrongSecretMessage]));
    expect(host.paths).toHaveLength(1);
  });

  describe("host messages", () => {
    const agentStarted: RoomServerMessage = { type: "agent.event", seq: 2, event: { type: "agent.started", threadId: "t" } };

    it("drops a malformed message with one diagnostic and keeps the connection", async () => {
      const host = await startTestHost(secret);
      cleanups.push(host.close);
      const { room, messages, diagnostics, fatal } = client(host.url);
      room.start();
      await vi.waitFor(() => expect(messages).toHaveLength(1));

      host.sendToLatest({ type: "agent.event", seq: 1 });
      host.sendToLatest(agentStarted);
      await vi.waitFor(() => expect(messages).toHaveLength(2));
      expect(messages[1]).toEqual(agentStarted);
      expect(diagnostics.filter((event) => event === "message.invalid")).toHaveLength(1);
      expect(fatal).toEqual([]);
      expect(room.admitted).toBe(true);
      expect(host.paths).toHaveLength(1);
    });

    it("drops values that are not messages at all", async () => {
      const host = await startTestHost(secret);
      cleanups.push(host.close);
      const { room, messages, diagnostics } = client(host.url);
      room.start();
      await vi.waitFor(() => expect(messages).toHaveLength(1));

      for (const value of ["room.welcome", [1], { type: 5 }, { kind: "room.welcome" }]) host.sendToLatest(value as unknown as Record<string, unknown>);
      host.sendToLatest(agentStarted);
      await vi.waitFor(() => expect(messages).toHaveLength(2));
      expect(diagnostics.filter((event) => event === "message.invalid")).toHaveLength(4);
      expect(room.admitted).toBe(true);
    });

    it("drops an unknown message type but asks for history only after its seq on reconnect", async () => {
      const host = await startTestHost(secret, { ...testWelcome, epoch: "epoch-0001", history: false });
      cleanups.push(host.close);
      const { room, messages, diagnostics } = client(host.url);
      room.start();
      await vi.waitFor(() => expect(messages).toHaveLength(1));

      host.sendToLatest({ type: "room.future", seq: 7 });
      host.sendToLatest({ type: "prompt.removed", promptId: "q", seq: 1.5 });
      await vi.waitFor(() => expect(diagnostics.filter((event) => event === "message.invalid")).toHaveLength(2));
      host.closeLatest(1012, "");
      await vi.waitFor(() => expect(host.hellos).toHaveLength(2));
      expect(host.hellos[1]?.history).toEqual({ epoch: "epoch-0001", after: 7 });
      expect(messages.filter((message) => message.type !== "room.welcome")).toEqual([]);
      await vi.waitFor(() => expect(room.admitted).toBe(true));
    });

    it("survives a room.history whose entries is not an array, and filters bad entries out of one that is", async () => {
      const host = await startTestHost(secret);
      cleanups.push(host.close);
      const { room, messages, diagnostics } = client(host.url);
      room.start();
      await vi.waitFor(() => expect(messages).toHaveLength(1));

      host.sendToLatest({ type: "room.history", epoch: "epoch-0001", entries: "everything", done: true });
      const good = { seq: 3, at: 30, message: agentStarted };
      host.sendToLatest({ type: "room.history", epoch: "epoch-0001", entries: [{ seq: 2, at: 20, message: { type: "agent.event" } }, good, 5], done: true });
      await vi.waitFor(() => expect(messages).toHaveLength(2));
      expect(messages[1]).toEqual({ type: "room.history", epoch: "epoch-0001", entries: [good], done: true });
      expect(diagnostics.filter((event) => event === "message.invalid")).toHaveLength(2);
      expect(room.admitted).toBe(true);
    });
  });

  describe("relay controls and closes", () => {
    async function admitted(options?: { messageDelayMs?: number }) {
      const host = await startTestHost(secret);
      cleanups.push(host.close);
      const participant = client(host.url, secret, options);
      participant.room.start();
      await vi.waitFor(() => expect(participant.messages).toHaveLength(1));
      return { host, ...participant };
    }

    it("reconnects silently on a catch-up close (4021)", async () => {
      const { host, messages, statuses, notices, fatal } = await admitted();
      host.closeLatest(closeCode.catchUp, "Catching you up");
      await vi.waitFor(() => expect(messages).toHaveLength(2));
      expect(statuses).toEqual(["connecting", "connected", "reconnecting", "reconnecting", "connected"]);
      expect(notices).toEqual([]);
      expect(fatal).toEqual([]);
    });

    it("shows one notice and reconnects on a reconnect close (4022)", async () => {
      const { host, messages, notices, fatal } = await admitted();
      await host.sendText(JSON.stringify({ t: "error", message: "The host replaced the reviewer invite", fatal: false, code: closeCode.reconnect }));
      host.closeLatest(closeCode.reconnect, "The host replaced the reviewer invite");
      await vi.waitFor(() => expect(messages).toHaveLength(2));
      expect(notices).toEqual([{ kind: "error", message: "The host replaced the reviewer invite", code: closeCode.reconnect }]);
      expect(fatal).toEqual([]);
    });

    it("reports an outdated refusal (coded control plus 4010) once, as outdated", async () => {
      const { host, fatal, fatalInfo, statuses, notices } = await admitted();
      await host.sendText(JSON.stringify({ t: "error", message: hostOutdatedMessage, fatal: true, code: closeCode.outdated }));
      host.closeLatest(closeCode.outdated, hostOutdatedMessage);
      await vi.waitFor(() => expect(fatal).toEqual([hostOutdatedMessage]));
      await settle();
      expect(fatalInfo).toEqual([{ code: closeCode.outdated, outdated: true }]);
      expect(statuses).not.toContain("reconnecting");
      expect(notices).toEqual([]);
      expect(host.paths).toHaveLength(1);
    });

    it("legacy: an uncoded fatal catch-up control plus 4003 reconnects silently", async () => {
      const { host, messages, notices, fatal } = await admitted();
      await host.sendText(JSON.stringify({ t: "error", message: "The host reconnected; catching you up", fatal: true }));
      host.closeLatest(4003, "The host reconnected; catching you up");
      await vi.waitFor(() => expect(messages).toHaveLength(2));
      expect(notices).toEqual([]);
      expect(fatal).toEqual([]);
    });

    it("legacy: an uncoded fatal 'Rate limit exceeded' control plus 4008 stays fatal", async () => {
      const { host, fatal, fatalInfo } = await admitted();
      await host.sendText(JSON.stringify({ t: "error", message: "Rate limit exceeded", fatal: true }));
      host.closeLatest(4008, "Rate limit exceeded");
      await vi.waitFor(() => expect(fatal).toEqual(["Rate limit exceeded"]));
      await settle();
      expect(fatalInfo).toEqual([{ outdated: false }]);
      expect(host.paths).toHaveLength(1);
    });

    it("legacy: a 1001 'The host ended the room' close with no control is fatal", async () => {
      const { host, fatal } = await admitted();
      host.closeLatest(1001, "The host ended the room");
      await vi.waitFor(() => expect(fatal).toEqual(["The host ended the room"]));
      await settle();
      expect(host.paths).toHaveLength(1);
    });

    it("decides a close only after the frames and controls received before it", async () => {
      const { host, events, fatal, messages } = await admitted({ messageDelayMs: 100 });
      host.sendToLatest({ type: "room.welcome", roomId: "room-1", selfId: "self", participants: [], activePrompt: null, queue: [], latestDiff: null, latestCheckpoint: null, collabHistory: [] });
      await host.sendText(JSON.stringify({ t: "error", message: "The room has ended", fatal: true, code: closeCode.ended }));
      host.closeLatest(1006);
      await vi.waitFor(() => expect(fatal).toEqual(["The room has ended"]));
      await settle();
      expect(messages).toHaveLength(2);
      expect(events).toEqual(["status:connecting", "status:connected", "status:closed", "fatal"]);
      expect(host.paths).toHaveLength(1);
    });

    it("reports a sealed fatal room.error with code 4010 just before the close once, as outdated", async () => {
      const { host, fatal, fatalInfo, statuses } = await admitted();
      host.sendToLatest({ type: "room.error", message: hostOutdatedMessage, fatal: true, code: closeCode.outdated });
      host.closeLatest(closeCode.outdated, hostOutdatedMessage);
      await vi.waitFor(() => expect(fatal).toEqual([hostOutdatedMessage]));
      await settle();
      expect(fatalInfo).toEqual([{ code: closeCode.outdated, outdated: true }]);
      expect(statuses).not.toContain("reconnecting");
    });

    it("ignores malformed controls with a diagnostic", async () => {
      const { host, room, notices, fatal, diagnostics } = await admitted();
      for (const control of [{ t: "host", status: "x" }, { t: "error" }, [], { t: "error", message: "Bad", fatal: "yes" }, { t: "host", status: "away", waitMs: "soon" }]) await host.sendText(JSON.stringify(control));
      await host.sendText("not json");
      await vi.waitFor(() => expect(diagnostics.filter((event) => event === "relay.control_invalid")).toHaveLength(6));
      expect(notices).toEqual([]);
      expect(fatal).toEqual([]);
      expect(room.admitted).toBe(true);
    });
  });
});
