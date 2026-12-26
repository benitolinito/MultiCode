import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { newRejoinIdentity, type HandoffReceiveInput, type HandoffReceiveOutput, type RoomClientMessage, type TransferOffer } from "@multicode/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IncomingHandoff, type IncomingOutcome, type ReceiveProcess } from "./incoming-handoff.js";

const now = Date.UTC(2026, 11, 19, 12);
const offer = (overrides: Partial<TransferOffer> = {}): TransferOffer => ({
  transferId: "t".repeat(22),
  from: { name: "Ada" },
  hostDh: "h".repeat(43),
  expiresAt: now + 60_000,
  agent: { provider: "claude", model: "claude-sonnet", permissionMode: "ask", sandboxed: true },
  conversation: "transcript",
  workspace: { baseCommit: "a".repeat(40), changedFiles: 3, withheld: [".env"], held: [".vscode/settings.json"] },
  bytes: 2 * 1024 * 1024,
  ...overrides,
});
const identity = newRejoinIdentity();
const connection = { code: "ABCDE-FGHJK", secret: "s".repeat(43), name: "Grace", identity, relay: "wss://relay.example", signed: false };

/** A `multicode receive-handoff` child: what the window writes to it, and a way to answer as it would. */
function fakeChild() {
  const events = new EventEmitter();
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  const written: HandoffReceiveInput[] = [];
  let buffered = "";
  stdin.on("data", (data: Buffer) => {
    buffered += data.toString();
    for (let index = buffered.indexOf("\n"); index >= 0; index = buffered.indexOf("\n")) {
      written.push(JSON.parse(buffered.slice(0, index)) as HandoffReceiveInput);
      buffered = buffered.slice(index + 1);
    }
  });
  const child = { stdin, stdout, stderr, once: (event: string, listener: (...args: unknown[]) => void) => events.once(event, listener) } as ReceiveProcess;
  return {
    child, written, stderr,
    say: (line: HandoffReceiveOutput) => stdout.write(`${JSON.stringify(line)}\n`),
    exit: (code: number | null) => { stdout.end(); events.emit("close", code); },
  };
}

function incoming(options: { signed?: boolean; send?: (message: RoomClientMessage) => boolean; spawn?: (checkout: string, args: readonly string[]) => ReceiveProcess; now?: () => number } = {}) {
  const sent: RoomClientMessage[] = [];
  const events: Array<[string, unknown]> = [];
  const spawned: string[] = [];
  const child = fakeChild();
  const handoff = new IncomingHandoff({
    send: options.send ?? ((message) => { sent.push(message); return true; }),
    signed: () => options.signed ?? true,
    spawn: options.spawn ?? ((checkout) => { spawned.push(checkout); return child.child; }),
    log: (text) => events.push(["log", text]),
    onOffer: (value) => events.push(["offer", value.transferId]),
    onUnusable: (from, reason) => events.push(["unusable", `${from}: ${reason}`]),
    onWithdrawn: (_value, reason) => events.push(["withdrawn", reason]),
    onRefused: (_value, reason) => events.push(["refused", reason]),
    onProgress: (phase, received, total) => events.push(["progress", [phase, received, total]]),
    onCommitting: (_value, checkout) => events.push(["committing", checkout]),
    onEnd: (outcome: IncomingOutcome) => events.push(["end", outcome]),
    now: options.now ?? (() => now),
  });
  return { handoff, sent, events, spawned, child };
}

/** Lets stream data and line events run. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => { vi.useRealTimers(); });

describe("IncomingHandoff", () => {
  it("shows an offer, and declines it with one answer and no CLI", () => {
    const { handoff, sent, events, spawned } = incoming();
    handoff.receive({ type: "room.transfer.offer", offer: offer() });
    expect(handoff.offer?.transferId).toBe("t".repeat(22));
    // One at a time.
    handoff.receive({ type: "room.transfer.offer", offer: offer({ transferId: "u".repeat(22) }) });
    expect(sent).toEqual([{ type: "room.transfer.answer", transferId: "u".repeat(22), accept: false, reason: "Another handoff is already under way" }]);
    expect(handoff.decline()).toBe(true);
    expect(sent.at(-1)).toEqual({ type: "room.transfer.answer", transferId: "t".repeat(22), accept: false, reason: "They declined" });
    expect(handoff.offer).toBeUndefined();
    expect(events.map(([kind]) => kind)).toEqual(["offer", "end"]);
    expect(events[1]?.[1]).toMatchObject({ outcome: "declined" });
    expect(spawned).toEqual([]);
    expect(handoff.decline()).toBe(false);
  });

  it("shows an offer's own words as plain lines, and answers one it can't show for what it is", () => {
    const { handoff, sent, events } = incoming();
    handoff.receive({ type: "room.transfer.offer", offer: offer({ agent: { provider: "claude", model: "opus, in ask mode.\n\n\n", permissionMode: "auto-edit" } }) });
    expect(handoff.offer).toBeUndefined();
    expect(sent).toEqual([{ type: "room.transfer.answer", transferId: "t".repeat(22), accept: false, reason: expect.stringContaining("model") }]);
    expect(events).toEqual([["unusable", expect.stringMatching(/^Ada: .*model/)]]);
    handoff.receive({ type: "room.transfer.offer", offer: offer({ from: { name: `Ada\n\u202e${"!".repeat(100)}` } }) });
    expect(handoff.offer?.from.name).toBe(`Ada ${"!".repeat(59)}…`);
  });

  it("answers an offer already expired by this clock, and withdraws one that expires or that the host cancels", () => {
    vi.useFakeTimers({ now });
    const { handoff, sent, events } = incoming();
    handoff.receive({ type: "room.transfer.offer", offer: offer({ expiresAt: now }) });
    expect(sent).toEqual([expect.objectContaining({ type: "room.transfer.answer", accept: false, reason: expect.stringContaining("already expired") })]);
    expect(handoff.offer).toBeUndefined();
    handoff.receive({ type: "room.transfer.offer", offer: offer() });
    vi.advanceTimersByTime(60_000);
    expect(events.at(-1)).toEqual(["withdrawn", "The offer expired"]);
    handoff.receive({ type: "room.transfer.offer", offer: offer() });
    handoff.receive({ type: "room.transfer.cancelled", transferId: "t".repeat(22), reason: "Ada cancelled the handoff" });
    expect(events.at(-1)).toEqual(["withdrawn", "Ada cancelled the handoff"]);
    expect(handoff.offer).toBeUndefined();
  });

  it("receives the room through the CLI in the chosen checkout, carrying its messages both ways", async () => {
    const { handoff, sent, events, spawned, child } = incoming();
    handoff.receive({ type: "room.transfer.offer", offer: offer() });
    expect(handoff.accept("/work/app", connection)).toBe(true);
    expect(spawned).toEqual(["/work/app"]);
    expect(handoff.receiving).toBe(true);
    await flush();
    expect(child.written).toEqual([{ kind: "start", code: "ABCDE-FGHJK", secret: "s".repeat(43), name: "Grace", identity: identity.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"), relay: "wss://relay.example", offer: offer() }]);

    const answer: RoomClientMessage = { type: "room.transfer.answer", transferId: "t".repeat(22), accept: true, targetDh: "k".repeat(43), proof: "p".repeat(86) };
    child.say({ kind: "send", message: answer });
    // Only handoff messages are ever sent for the child.
    child.say({ kind: "send", message: { type: "agent.interrupt.request" } });
    await flush();
    expect(sent).toEqual([answer]);

    const chunk = { type: "room.transfer.chunk", transferId: "t".repeat(22), phase: "package", index: 0, count: 1, data: "AAAA" } as const;
    handoff.receive(chunk);
    handoff.receive({ ...chunk, transferId: "x".repeat(22) });
    await flush();
    expect(child.written.slice(1)).toEqual([{ kind: "message", message: chunk }]);

    child.say({ kind: "progress", phase: "package", received: 1, total: 1 });
    child.stderr.write("git says hi\n");
    child.say({ kind: "end", outcome: "hosting", branch: "multicode/handoff-abcdefghjk", conversation: "The agent carries on the same conversation." });
    await flush();
    expect(events).toContainEqual(["progress", ["package", 1, 1]]);
    expect(events).toContainEqual(["log", "git says hi\n"]);
    expect(events.at(-1)).toEqual(["end", { outcome: "hosting", offer: offer(), checkout: "/work/app", branch: "multicode/handoff-abcdefghjk", conversation: "The agent carries on the same conversation." }]);
    expect(handoff.receiving).toBe(false);
    expect(handoff.offer).toBeUndefined();
  });

  it("keeps the offer when the checkout can't take the room, so another folder can be tried", async () => {
    const { handoff, events, child } = incoming();
    handoff.receive({ type: "room.transfer.offer", offer: offer() });
    handoff.accept("/work/dirty", connection);
    child.say({ kind: "refused", reason: "The checkout has uncommitted changes" });
    await flush();
    expect(events.at(-1)).toEqual(["refused", "The checkout has uncommitted changes"]);
    expect(handoff.receiving).toBe(false);
    expect(handoff.offer?.transferId).toBe("t".repeat(22));
  });

  it("says what went wrong when the CLI can't run the handoff", async () => {
    const broken = incoming({ spawn: () => { throw new Error("Node.js is missing"); } });
    broken.handoff.receive({ type: "room.transfer.offer", offer: offer() });
    expect(broken.handoff.accept("/work/app", connection)).toBe(false);
    expect(broken.events.at(-1)).toEqual(["refused", "MultiCode could not start its CLI: Node.js is missing"]);

    // A CLI from before VS Code handoffs refuses the command and answers nothing: the offer still stands.
    const old = incoming();
    old.handoff.receive({ type: "room.transfer.offer", offer: offer() });
    old.handoff.accept("/work/app", connection);
    old.child.exit(1);
    await flush();
    expect(old.events.at(-1)).toEqual(["refused", expect.stringContaining("an older MultiCode CLI can't take this room over")]);
    expect(old.handoff.offer).toBeDefined();
    expect(old.sent).toEqual([]);

    // One that stops after answering leaves the host waiting, so the window tells it.
    const crashed = incoming();
    crashed.handoff.receive({ type: "room.transfer.offer", offer: offer() });
    crashed.handoff.accept("/work/app", connection);
    crashed.child.say({ kind: "send", message: { type: "room.transfer.answer", transferId: "t".repeat(22), accept: true, targetDh: "k".repeat(43), proof: "p".repeat(86) } });
    await flush();
    crashed.child.exit(null);
    await flush();
    expect(crashed.sent.at(-1)).toEqual({ type: "room.transfer.failed", transferId: "t".repeat(22), reason: "The new host's MultiCode stopped partway" });
    expect(crashed.events.at(-1)).toEqual(["end", expect.objectContaining({ outcome: "failed" })]);
  });

  it("marks an offer that nothing proves the host made", () => {
    for (const signed of [true, false]) {
      const { handoff } = incoming({ signed });
      handoff.receive({ type: "room.transfer.offer", offer: offer({ unproven: true }) });
      expect(handoff.offer?.unproven).toBe(signed ? undefined : true);
    }
  });

  it("asks for a CLI that can prove itself as the host when the room's invites name its host's key", () => {
    const ran: Array<readonly string[]> = [];
    for (const signed of [false, true]) {
      const { handoff } = incoming({ spawn: (_checkout, args) => { ran.push(args); return fakeChild().child; } });
      handoff.receive({ type: "room.transfer.offer", offer: offer() });
      expect(handoff.accept("/work/app", { ...connection, signed })).toBe(true);
    }
    expect(ran).toEqual([["receive-handoff"], ["receive-handoff", "--host-identity"]]);
  });

  it("answers the host when the CLI ends before answering, so it doesn't hold the room's prompts until the offer runs out", async () => {
    const { handoff, sent, events, child } = incoming();
    handoff.receive({ type: "room.transfer.offer", offer: offer() });
    handoff.accept("/work/app", connection);
    // As when the CLI can't read the connection's key.
    child.say({ kind: "end", outcome: "failed", reason: "The handoff's rejoin key is not an Ed25519 key" });
    await flush();
    expect(sent).toEqual([{ type: "room.transfer.answer", transferId: "t".repeat(22), accept: false, reason: "The handoff's rejoin key is not an Ed25519 key" }]);
    expect(events.at(-1)).toEqual(["end", { outcome: "failed", offer: offer(), reason: "The handoff's rejoin key is not an Ed25519 key" }]);
    expect(handoff.offer).toBeUndefined();
  });

  it("passes a host's cancel to the CLI while it runs, and ends with what it says", async () => {
    const { handoff, sent, events, child } = incoming();
    handoff.receive({ type: "room.transfer.offer", offer: offer() });
    handoff.accept("/work/app", connection);
    const cancelled = { type: "room.transfer.cancelled", transferId: "t".repeat(22), reason: "Ada cancelled the handoff" } as const;
    handoff.receive(cancelled);
    await flush();
    expect(child.written.at(-1)).toEqual({ kind: "message", message: cancelled });
    // Still receiving: the CLI says how it ended.
    expect(events.map(([kind]) => kind)).not.toContain("withdrawn");
    child.say({ kind: "end", outcome: "cancelled", reason: "Ada cancelled the handoff" });
    await flush();
    expect(events.at(-1)).toEqual(["end", { outcome: "cancelled", offer: offer(), reason: "Ada cancelled the handoff" }]);
    // A cancelled offer needs no answer.
    expect(sent).toEqual([]);
  });

  it("turns down a second offer while it receives one", async () => {
    const { handoff, sent, child } = incoming();
    handoff.receive({ type: "room.transfer.offer", offer: offer() });
    handoff.accept("/work/app", connection);
    handoff.receive({ type: "room.transfer.offer", offer: offer({ transferId: "u".repeat(22) }) });
    expect(sent).toEqual([{ type: "room.transfer.answer", transferId: "u".repeat(22), accept: false, reason: "Another handoff is already under way" }]);
    await flush();
    // Only the first offer reached the CLI.
    expect(child.written).toHaveLength(1);
    expect(handoff.receiving).toBe(true);
  });

  it("withdraws an offer that expired while the CLI checked a folder that then couldn't take it", async () => {
    vi.useFakeTimers({ now, toFake: ["setTimeout", "clearTimeout"] });
    let clock = now;
    const { handoff, events, child } = incoming({ now: () => clock });
    handoff.receive({ type: "room.transfer.offer", offer: offer() });
    handoff.accept("/work/dirty", connection);
    clock = now + 60_000;
    vi.advanceTimersByTime(60_000);
    // The expiry waits for the CLI, which may already be answering.
    expect(events.map(([kind]) => kind)).toEqual(["offer"]);
    child.say({ kind: "refused", reason: "This checkout has uncommitted changes" });
    await flush();
    // Another folder can't take an offer that is gone.
    expect(events.at(-1)).toEqual(["withdrawn", "The offer expired"]);
    expect(handoff.offer).toBeUndefined();
  });

  it("says where the room may be when the handoff fails after the room's state started arriving", async () => {
    const { handoff, sent, events, child } = incoming();
    handoff.receive({ type: "room.transfer.offer", offer: offer() });
    handoff.accept("/work/app", connection);
    child.say({ kind: "send", message: { type: "room.transfer.answer", transferId: "t".repeat(22), accept: true, targetDh: "k".repeat(43), proof: "p".repeat(86) } });
    child.say({ kind: "progress", phase: "package", received: 1, total: 1 });
    await flush();
    expect(events.map(([kind]) => kind)).not.toContain("committing");
    child.say({ kind: "progress", phase: "commit", received: 1, total: 2 });
    child.say({ kind: "progress", phase: "commit", received: 2, total: 2 });
    await flush();
    expect(events.filter(([kind]) => kind === "committing")).toEqual([["committing", "/work/app"]]);
    child.exit(null);
    await flush();
    expect(sent.at(-1)).toMatchObject({ type: "room.transfer.failed" });
    expect(events.at(-1)).toEqual(["end", expect.objectContaining({ outcome: "failed", mayBeIn: "/work/app" })]);

    // Before then, nothing of the room is there.
    const early = incoming();
    early.handoff.receive({ type: "room.transfer.offer", offer: offer() });
    early.handoff.accept("/work/app", connection);
    early.child.say({ kind: "send", message: { type: "room.transfer.answer", transferId: "t".repeat(22), accept: true, targetDh: "k".repeat(43), proof: "p".repeat(86) } });
    early.child.say({ kind: "end", outcome: "failed", reason: "disk full" });
    await flush();
    expect(early.events.at(-1)).toEqual(["end", { outcome: "failed", offer: offer(), reason: "disk full" }]);
  });

  it("tells the CLI when the window can't send, or leaves the room", async () => {
    let connected = true;
    const { handoff, child } = incoming({ send: () => connected });
    handoff.receive({ type: "room.transfer.offer", offer: offer() });
    handoff.accept("/work/app", connection);
    connected = false;
    child.say({ kind: "send", message: { type: "room.transfer.ready", transferId: "t".repeat(22) } });
    await flush();
    expect(child.written.at(-1)).toEqual({ kind: "fail", reason: "This window lost its room connection" });
    handoff.dispose();
    await flush();
    expect(child.written.at(-1)).toEqual({ kind: "fail", reason: "The window taking the room over left the room" });
    expect(handoff.receiving).toBe(false);
    expect(handoff.offer).toBeUndefined();
  });
});
