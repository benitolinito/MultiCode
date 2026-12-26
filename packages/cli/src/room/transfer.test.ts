import { handoffOfferText, newRejoinIdentity, rejoinPublicKey, transferChunkBytes, type RoomClientMessage, type RoomServerMessage, type TransferOffer } from "@multicode/protocol";
import { describe, expect, it } from "vitest";
import { ShownOffers, TransferReceiver, isTransferServerMessage, type ReceiveOutcome } from "./transfer-receiver.js";
import { TransferSender, type TransferClientMessage, type TransferTimeouts } from "./transfer-sender.js";

const code = "ABCDE-FGHJK";
const offer = {
  from: { name: "Ada" },
  agent: { provider: "claude" as const },
  conversation: "summary" as const,
  workspace: { baseCommit: "0".repeat(40), changedFiles: 2, withheld: [], held: [] },
};

/**
 * A host and a target joined by a fake room transport: each message goes the other way on a later tick, as over the
 * relay. `drop` loses messages of a type, `leave` disconnects the target.
 */
function pair(options: {
  packageBytes?: number;
  commitBytes?: number;
  identity?: ReturnType<typeof newRejoinIdentity>;
  timeouts?: Partial<TransferTimeouts>;
  stallMs?: number;
  applyPackage?: () => Promise<void>;
  applyCommit?: () => Promise<void>;
  /** The target's clock. */
  targetNow?: () => number;
  drop?: Set<string>;
} = {}) {
  const admitted = newRejoinIdentity();
  const identity = options.identity ?? admitted;
  const packagePlaintext = Buffer.alloc(options.packageBytes ?? transferChunkBytes * 40 + 5, 1);
  const commitPlaintext = Buffer.alloc(options.commitBytes ?? 300, 2);
  let connected = true;
  const received: { package?: Buffer; commit?: Buffer } = {};
  const toHost: RoomClientMessage[] = [];
  const toTarget: RoomServerMessage[] = [];
  /** Both directions in the order they were sent. */
  const log: Array<RoomClientMessage | RoomServerMessage> = [];
  let targetEnd: ReceiveOutcome | undefined;
  let offered: TransferOffer | undefined;
  let committed = false;
  const sender: TransferSender = new TransferSender({
    code,
    rejoinKey: rejoinPublicKey(admitted),
    offer,
    package: packagePlaintext,
    commit: async () => commitPlaintext,
    send: (message) => {
      if (!connected) return false;
      toTarget.push(message);
      log.push(message);
      setImmediate(() => { if (connected && isTransferServerMessage(message) && !options.drop?.has(message.type)) receiver.receive(message); });
      return true;
    },
    onCommitted: () => { committed = true; },
    timeouts: { offerMs: 1_000, stallMs: 1_000, applyMs: 1_000, takeoverMs: 1_000, ...options.timeouts },
  });
  const receiver: TransferReceiver = new TransferReceiver({
    code,
    identity,
    send: (message) => {
      if (!connected) return false;
      toHost.push(message);
      log.push(message);
      setImmediate(() => { if (!options.drop?.has(message.type)) sender.receive(message as TransferClientMessage); });
      return true;
    },
    onOffer: (value) => { offered = value; },
    applyPackage: async (_offer, plaintext) => { await options.applyPackage?.(); received.package = plaintext; },
    applyCommit: async (_offer, plaintext) => { await options.applyCommit?.(); received.commit = plaintext; },
    onEnd: (outcome) => { targetEnd = outcome; },
    stallMs: options.stallMs ?? 1_000,
    ...(options.targetNow ? { now: options.targetNow } : {}),
  });
  return {
    sender, receiver, received, toHost, toTarget, log, packagePlaintext, commitPlaintext,
    get offered() { return offered; },
    get targetEnd() { return targetEnd; },
    get committed() { return committed; },
    leave: () => { connected = false; sender.targetLeft(); },
  };
}

const settled = async (until: () => boolean, ms = 2_000) => {
  const deadline = Date.now() + ms;
  while (!until() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
};

describe("room handoff, sender and receiver", () => {
  it("hands over the package then the commit, with a bounded window, until the new host takes over", async () => {
    const run = pair();
    run.sender.start();
    await settled(() => Boolean(run.offered));
    expect(run.offered).toMatchObject({ transferId: run.sender.transferId, from: { name: "Ada" }, bytes: run.packagePlaintext.byteLength + 28 });
    expect(run.receiver.accept(run.offered!)).toBe(true);
    await settled(() => run.targetEnd !== undefined);
    expect(run.committed).toBe(true);
    expect(run.received.package?.equals(run.packagePlaintext)).toBe(true);
    expect(run.received.commit?.equals(run.commitPlaintext)).toBe(true);
    expect(run.targetEnd).toEqual({ outcome: "hosting" });
    // Never more than the window (12 chunks) ahead of the target's acknowledgements, and every chunk acknowledged.
    let sent = 0, acked = 0, ahead = 0;
    for (const message of run.log) {
      if (message.type === "room.transfer.chunk" && message.phase === "package") sent = message.index + 1;
      if (message.type === "room.transfer.progress" && message.phase === "package") acked = message.received;
      ahead = Math.max(ahead, sent - acked);
    }
    expect(ahead).toBe(12);
    expect(acked).toBe(sent);
    // Once the commit is out the host can't cancel; the relay's takeover ends it.
    expect(run.sender.cancel()).toBe(false);
    run.sender.takenOver();
    await expect(run.sender.done).resolves.toEqual({ outcome: "taken-over" });
  });

  it("refuses an answer signed by any key but the one the target was admitted with", async () => {
    const run = pair({ identity: newRejoinIdentity() });
    run.sender.start();
    await settled(() => Boolean(run.offered));
    run.receiver.accept(run.offered!);
    await expect(run.sender.done).resolves.toMatchObject({ outcome: "failed", reason: expect.stringMatching(/didn't come from the person the room admitted/) });
    await settled(() => run.targetEnd !== undefined);
    expect(run.targetEnd).toMatchObject({ outcome: "cancelled" });
    expect(run.toTarget.some((message) => message.type === "room.transfer.chunk")).toBe(false);
  });

  it("ends declined, saying why", async () => {
    const run = pair();
    run.sender.start();
    await settled(() => Boolean(run.offered));
    run.receiver.decline("Not now");
    await expect(run.sender.done).resolves.toEqual({ outcome: "declined", reason: "Not now" });
    expect(run.targetEnd).toEqual({ outcome: "declined", reason: "Not now" });
  });

  it("cancels partway through the package, and the target hears it", async () => {
    const run = pair({ applyPackage: () => new Promise((resolve) => setTimeout(resolve, 50)) });
    run.sender.start();
    await settled(() => Boolean(run.offered));
    run.receiver.accept(run.offered!);
    await settled(() => run.toTarget.some((message) => message.type === "room.transfer.chunk"));
    expect(run.sender.cancel("Changed my mind")).toBe(true);
    await expect(run.sender.done).resolves.toEqual({ outcome: "cancelled", reason: "Changed my mind" });
    await settled(() => run.targetEnd !== undefined);
    expect(run.targetEnd).toEqual({ outcome: "cancelled", reason: "Changed my mind" });
    expect(run.received.commit).toBeUndefined();
  });

  it("ends a failure or cancellation during the package's apply only once the apply settles, so nothing writes after the end", async () => {
    for (const how of ["fail", "cancel"] as const) {
      let finishApply!: () => void;
      let applying = false;
      const run = pair({ applyPackage: () => { applying = true; return new Promise<void>((resolve) => { finishApply = resolve; }); } });
      run.sender.start();
      await settled(() => Boolean(run.offered));
      run.receiver.accept(run.offered!);
      await settled(() => applying);
      if (how === "fail") {
        run.receiver.fail("The window closed");
        run.receiver.fail("Again");
      } else {
        expect(run.sender.cancel("Changed my mind")).toBe(true);
        await settled(() => run.toTarget.some((message) => message.type === "room.transfer.cancelled"));
        await new Promise((resolve) => setImmediate(resolve));
      }
      // The host is told at once; the target ends only after the apply.
      if (how === "fail") expect(run.toHost.filter((message) => message.type === "room.transfer.failed")).toHaveLength(1);
      expect(run.targetEnd).toBeUndefined();
      expect(run.receiver.active).toBe(true);
      finishApply();
      await settled(() => run.targetEnd !== undefined);
      expect(run.targetEnd).toEqual(how === "fail" ? { outcome: "failed", reason: "The window closed" } : { outcome: "cancelled", reason: "Changed my mind" });
      expect(run.toHost.some((message) => message.type === "room.transfer.ready")).toBe(false);
      expect(run.receiver.active).toBe(false);
    }
  });

  it("still ends a failure during an apply that never settles, after the stall time", async () => {
    let applying = false;
    const run = pair({ stallMs: 60, applyPackage: () => { applying = true; return new Promise(() => undefined); } });
    run.sender.start();
    await settled(() => Boolean(run.offered));
    run.receiver.accept(run.offered!);
    await settled(() => applying);
    run.receiver.fail("The window closed");
    expect(run.targetEnd).toBeUndefined();
    await settled(() => run.targetEnd !== undefined);
    expect(run.targetEnd).toEqual({ outcome: "failed", reason: "The window closed" });
  });

  it("times out an unanswered offer, and a transfer whose acknowledgements stop", async () => {
    const unanswered = pair({ timeouts: { offerMs: 30 } });
    unanswered.sender.start();
    await expect(unanswered.sender.done).resolves.toMatchObject({ outcome: "timed-out", reason: "they didn't answer the offer" });

    const stalled = pair({ timeouts: { stallMs: 40 }, drop: new Set(["room.transfer.progress"]) });
    stalled.sender.start();
    await settled(() => Boolean(stalled.offered));
    stalled.receiver.accept(stalled.offered!);
    await expect(stalled.sender.done).resolves.toMatchObject({ outcome: "timed-out", reason: "the transfer stalled" });
  });

  it("gives up on the target's side when chunks stop arriving", async () => {
    const run = pair({ stallMs: 40, drop: new Set(["room.transfer.chunk"]) });
    run.sender.start();
    await settled(() => Boolean(run.offered));
    run.receiver.accept(run.offered!);
    await settled(() => run.targetEnd !== undefined);
    expect(run.targetEnd).toMatchObject({ outcome: "failed" });
    await expect(run.sender.done).resolves.toMatchObject({ outcome: "failed" });
  });

  it("fails when the target can't put the package in place, or leaves before the commit", async () => {
    const refused = pair({ applyPackage: async () => { throw new Error("This checkout has uncommitted changes"); } });
    refused.sender.start();
    await settled(() => Boolean(refused.offered));
    refused.receiver.accept(refused.offered!);
    await expect(refused.sender.done).resolves.toEqual({ outcome: "failed", reason: "This checkout has uncommitted changes" });

    const gone = pair({ applyPackage: () => new Promise(() => undefined) });
    gone.sender.start();
    await settled(() => Boolean(gone.offered));
    gone.receiver.accept(gone.offered!);
    await settled(() => gone.toTarget.some((message) => message.type === "room.transfer.chunk"));
    gone.leave();
    await expect(gone.sender.done).resolves.toEqual({ outcome: "failed", reason: "they left the room" });
  });

  it("times out when the new host never takes over, after the commit", async () => {
    const run = pair({ timeouts: { takeoverMs: 30 } });
    run.sender.start();
    await settled(() => Boolean(run.offered));
    run.receiver.accept(run.offered!);
    await expect(run.sender.done).resolves.toMatchObject({ outcome: "timed-out", reason: "the new host didn't take the room over" });
    expect(run.committed).toBe(true);
  });

  it("can't be cancelled or failed by the target leaving once any of the commit is out, and the target finishes what it started", async () => {
    let release: () => void = () => undefined;
    const run = pair({ commitBytes: transferChunkBytes * 3, applyCommit: () => new Promise<void>((resolve) => { release = resolve; }), timeouts: { takeoverMs: 400 } });
    run.sender.start();
    await settled(() => Boolean(run.offered));
    run.receiver.accept(run.offered!);
    await settled(() => run.toTarget.some((message) => message.type === "room.transfer.chunk" && message.phase === "commit"));
    // From the first chunk of the commit, not its last acknowledgement: the target may already hold the credentials.
    expect(run.sender.committed).toBe(true);
    expect(run.committed).toBe(true);
    expect(run.sender.cancel()).toBe(false);
    await settled(() => run.toHost.some((message) => message.type === "room.transfer.progress" && message.phase === "commit"));
    // A cancellation arriving while the target puts the room in place doesn't make it report "cancelled" over a room it has.
    run.receiver.receive({ type: "room.transfer.cancelled", transferId: run.sender.transferId, reason: "Too late" });
    run.receiver.fail("too late as well");
    release();
    await settled(() => run.targetEnd !== undefined);
    expect(run.targetEnd).toEqual({ outcome: "hosting" });
    // Leaving is how the new host takes over, so it ends nothing; only the takeover's time limit does.
    run.leave();
    expect(run.sender.finished).toBe(false);
    await expect(run.sender.done).resolves.toMatchObject({ outcome: "timed-out" });
    expect(run.sender.committed).toBe(true);
    expect(run.toTarget.some((message) => message.type === "room.transfer.cancelled")).toBe(false);
  });

  it("answers an offer that already expired by the target's clock, saying why", async () => {
    const run = pair({ targetNow: () => Date.now() + 10 * 60_000 });
    run.sender.start();
    await expect(run.sender.done).resolves.toMatchObject({ outcome: "declined", reason: expect.stringMatching(/already expired by this machine's clock/) });
    expect(run.offered).toBeUndefined();
  });

  /** A target's receiver on its own, for what a host of another make sends. */
  function lone() {
    const sent: RoomClientMessage[] = [], unusable: string[] = [];
    let offered: TransferOffer | undefined;
    const receiver = new TransferReceiver({ code, identity: newRejoinIdentity(), send: (message) => { sent.push(message); return true; }, onOffer: (value) => { offered = value; }, onUnusable: (from, reason) => unusable.push(`${from}: ${reason}`), applyPackage: async () => undefined, applyCommit: async () => undefined, onEnd: () => undefined });
    const full = (id: string, overrides: Partial<TransferOffer> = {}): TransferOffer => ({ ...offer, transferId: id.repeat(22), hostDh: "h".repeat(43), expiresAt: Date.now() + 60_000, bytes: 10, ...overrides });
    return { receiver, sent, unusable, full, offered: () => offered as TransferOffer };
  }

  it("marks an offer in a room whose invite names no host key", () => {
    for (const signed of [true, false]) {
      let offered: TransferOffer | undefined;
      const receiver = new TransferReceiver({ code, signed, identity: newRejoinIdentity(), send: () => true, onOffer: (value) => { offered = value; }, applyPackage: async () => undefined, applyCommit: async () => undefined, onEnd: () => undefined });
      receiver.receive({ type: "room.transfer.offer", offer: { ...offer, transferId: "a".repeat(22), hostDh: "h".repeat(43), expiresAt: Date.now() + 60_000, bytes: 10 } });
      expect(offered?.unproven).toBe(signed ? undefined : true);
      receiver.decline();
    }
  });

  it("accepts only the offer it is given, not one that took its place", () => {
    const { receiver, sent, full, offered } = lone();
    receiver.receive({ type: "room.transfer.offer", offer: full("a") });
    const first = offered();
    receiver.receive({ type: "room.transfer.cancelled", transferId: first.transferId, reason: "Changed" });
    receiver.receive({ type: "room.transfer.offer", offer: full("b", { agent: { provider: "claude", permissionMode: "auto-edit" } }) });
    expect(receiver.accept(first)).toBe(false);
    expect(receiver.decline("This checkout can't take it", first)).toBe(false);
    expect(sent).toEqual([]);
    expect(receiver.accept(offered())).toBe(true);
    expect(sent).toEqual([expect.objectContaining({ transferId: "b".repeat(22), accept: true })]);
  });

  it("declines an offer it can't show or use as it is, saying why on both sides", () => {
    const { receiver, sent, unusable, full } = lone();
    receiver.receive({ type: "room.transfer.offer", offer: full("a", { from: { name: "Ada\nx" }, agent: { provider: "claude", permissionMode: "yolo" as never } }) });
    expect(receiver.pending).toBeUndefined();
    expect(sent).toEqual([expect.objectContaining({ transferId: "a".repeat(22), accept: false, reason: expect.stringContaining("Update MultiCode") })]);
    expect(unusable).toEqual([expect.stringContaining("Ada x: its agent runs in a mode this MultiCode doesn't know")]);
  });

  it("shows an offer again before it is taken when it replaced another the person hadn't answered", () => {
    const { full } = lone();
    const offers = new ShownOffers((value) => handoffOfferText(value, "terminal").join("\n"));
    const first = full("a"), second = full("b", { conversation: "transcript" }), same = full("c", { conversation: "transcript" });
    expect(offers.accept(first)).toBe("unseen");
    offers.shown(first);
    expect(offers.accept(first)).toBe("take");
    expect(offers.accept(second)).toBe("unseen");
    offers.shown(second);
    expect(offers.accept(second)).toBe("again");
    offers.shown(second);
    expect(offers.accept(second)).toBe("take");
    // The same words again are the same offer to the person; and once answered, the next stands on its own.
    offers.shown(same);
    expect(offers.accept(same)).toBe("take");
    offers.answered();
    offers.shown(first);
    expect(offers.accept(first)).toBe("take");
  });
});
