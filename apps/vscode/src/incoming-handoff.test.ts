import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { newRejoinIdentity, type HandoffReceiveInput, type HandoffReceiveOutput, type RoomClientMessage, type TransferOffer } from "@multicode/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IncomingHandoff, offerLines, type IncomingOutcome, type ReceiveProcess } from "./incoming-handoff.js";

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
const connection = { code: "ABCDE-FGHJK", name: "Grace", identity };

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

function incoming(options: { send?: (message: RoomClientMessage) => boolean; spawn?: (checkout: string) => ReceiveProcess } = {}) {
  const sent: RoomClientMessage[] = [];
  const events: Array<[string, unknown]> = [];
  const spawned: string[] = [];
  const child = fakeChild();
  const handoff = new IncomingHandoff({
    send: options.send ?? ((message) => { sent.push(message); return true; }),
    spawn: options.spawn ?? ((checkout) => { spawned.push(checkout); return child.child; }),
    log: (text) => events.push(["log", text]),
    onOffer: (value) => events.push(["offer", value.transferId]),
    onWithdrawn: (_value, reason) => events.push(["withdrawn", reason]),
    onRefused: (_value, reason) => events.push(["refused", reason]),
    onProgress: (phase, received, total) => events.push(["progress", [phase, received, total]]),
    onEnd: (outcome: IncomingOutcome) => events.push(["end", outcome]),
    now: () => now,
  });
  return { handoff, sent, events, spawned, child };
}

/** Lets stream data and line events run. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => { vi.useRealTimers(); });

describe("offerLines", () => {
  it("says who offers, what it costs, what moves and what stays", () => {
    expect(offerLines(offer())).toEqual([
      "Ada offers to hand you this room. You'd host it from your own clean checkout of the same repository, and its Claude agent would run on your account and bill to you.",
      "3 changed files arrive as uncommitted changes on a new branch from aaaaaaaaaaaa (2.0 MiB).",
      "The agent gets the full conversation, on claude-sonnet, in ask mode, inside Claude's sandbox.",
      "Kept as they are in your checkout (settings, hooks and CI never come from another machine): .vscode/settings.json",
      "Staying on Ada's machine: .env",
    ]);
    expect(offerLines(offer({ agent: { provider: "codex" }, conversation: "summary", workspace: { baseCommit: "b".repeat(40), changedFiles: 1, withheld: [], held: [] }, bytes: 10 }))[2]).toBe("The agent gets a summary of the conversation, in its default mode.");
  });
});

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
    expect(child.written).toEqual([{ kind: "start", code: "ABCDE-FGHJK", name: "Grace", identity: identity.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"), offer: offer() }]);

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
    expect(old.events.at(-1)).toEqual(["refused", expect.stringContaining("from before VS Code handoffs")]);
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
