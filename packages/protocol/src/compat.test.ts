/**
 * L1 of the golden wire fixtures (compat-fixtures/wire, see its README): the
 * sealed bytes real older clients and hosts sent still open, parse and pass
 * the handshake in this tree.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { approvalView } from "./approval-view.js";
import { decisionDigest, roomClientMessageSchema, type AgentEvent } from "./index.js";
import { checkRoomServerMessage } from "./server-messages.js";
import { HostSession, openFrame, reviewerChannelKey, sessionKey, verifiedRejoinKey, type ReviewerCredential } from "./session.js";

const fixtures = path.resolve(import.meta.dirname, "../../../compat-fixtures/wire");

interface Entry { label: string; sameAs?: string; expect?: "accepted" | "refused-outdated"; features?: string[] }
interface Frame { i: number; dir: "h2c" | "c2h"; conn: number; who?: string; sealed: string; ch: string; n: number; reviewerChannel?: true; deliver?: boolean; plaintext: Record<string, unknown> }

const manifest = JSON.parse(readFileSync(path.join(fixtures, "manifest.json"), "utf8")) as { floor: string; captures: Entry[] };
const captures = manifest.captures.filter((entry) => !entry.sameAs);
const lines = <T>(file: string): T[] => readFileSync(file, "utf8").split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as T);

function load(label: string) {
  const directory = path.join(fixtures, label);
  const room = JSON.parse(readFileSync(path.join(directory, "room.json"), "utf8")) as { code: string; secret: string; reviewerSecret?: string };
  const frames = lines<Frame>(path.join(directory, "frames.jsonl"));
  let digests: Array<{ digest: string; event: Parameters<typeof decisionDigest>[0] }> = [];
  try { digests = JSON.parse(readFileSync(path.join(directory, "digests.json"), "utf8")) as typeof digests; } catch { /* only with the digest feature */ }
  const key = sessionKey(room.secret, room.code);
  const credential: ReviewerCredential | undefined = room.reviewerSecret ? { secret: room.reviewerSecret, code: room.code } : undefined;
  return { room, frames, digests, key, credential };
}

/** Per connection: the challenge it was sent, and its reviewer channel's key once its hello proves the reviewer invite. */
function connections(frames: Frame[], credential: ReviewerCredential | undefined) {
  const byConn = new Map<number, { challenge?: string; reviewerKey?: Buffer; acceptedOnReviewer?: boolean }>();
  for (const frame of frames) {
    const state = byConn.get(frame.conn) ?? {};
    byConn.set(frame.conn, state);
    const message = frame.plaintext;
    if (frame.dir === "h2c" && message.type === "session.challenge") state.challenge = message.challenge as string;
    if (frame.dir === "h2c" && message.type === "session.accepted") state.acceptedOnReviewer = Boolean(frame.reviewerChannel);
    if (frame.dir === "c2h" && message.type === "session.hello" && message.reviewer && credential && state.challenge) {
      state.reviewerKey = reviewerChannelKey(credential, state.challenge, message.sid as string, (message.rejoin as { key: string }).key);
    }
  }
  return byConn;
}

describe.each(captures.filter((entry) => entry.expect === "accepted").map((entry) => [entry.label, entry] as const))("wire capture %s (L1)", (label, entry) => {
  const { frames, digests, key, credential } = load(label);
  const conns = connections(frames, credential);
  const keyFor = (frame: Frame) => frame.reviewerChannel ? conns.get(frame.conn)?.reviewerKey as Buffer : key;

  it("has frames from the host and from participants", () => {
    expect(frames.some((frame) => frame.dir === "h2c")).toBe(true);
    expect(frames.some((frame) => frame.dir === "c2h" && frame.plaintext.type === "session.hello")).toBe(true);
  });

  it("opens every host frame (reviewer-channel frames with reviewerChannelKey) to the recorded plaintext", () => {
    for (const frame of frames.filter((candidate) => candidate.dir === "h2c")) {
      const opened = openFrame(keyFor(frame), Buffer.from(frame.sealed, "base64"));
      expect(opened, `frame ${frame.i}`).toEqual({ ch: frame.ch, n: frame.n, m: frame.plaintext });
    }
  });

  it("challenges with session version 3", () => {
    const challenges = frames.filter((frame) => frame.plaintext.type === "session.challenge");
    expect(challenges.length).toBeGreaterThan(0);
    for (const frame of challenges) expect(frame.plaintext).toMatchObject({ version: 3 });
  });

  it("accepts every recorded hello, with the recorded reviewer status and a verified rejoin key", () => {
    const host = new HostSession(key);
    for (const frame of frames.filter((candidate) => candidate.dir === "c2h" && candidate.plaintext.type === "session.hello")) {
      const state = conns.get(frame.conn);
      const accepted = host.acceptHello(state?.challenge as string, Buffer.from(frame.sealed, "base64"), credential);
      expect(accepted.hello.name, `hello ${frame.i}`).toBe(frame.plaintext.name);
      expect(verifiedRejoinKey(accepted.hello), `hello ${frame.i}`).toBe((frame.plaintext.rejoin as { key: string }).key);
      const recorded = frame.plaintext.reviewer ? (state?.acceptedOnReviewer ? "verified" : "refused") : undefined;
      expect(accepted.reviewer, `hello ${frame.i}`).toBe(recorded);
    }
  });

  it("opens every participant message and parses it with roomClientMessageSchema", () => {
    const messages = frames.filter((frame) => frame.dir === "c2h" && frame.plaintext.type !== "session.hello");
    expect(messages.length).toBeGreaterThan(0);
    for (const frame of messages) {
      const opened = openFrame(keyFor(frame), Buffer.from(frame.sealed, "base64"));
      expect(opened.m, `frame ${frame.i}`).toEqual(frame.plaintext);
      const parsed = roomClientMessageSchema.safeParse(opened.m);
      expect(parsed.success, `frame ${frame.i}: ${JSON.stringify(parsed.error?.issues ?? [])}`).toBe(true);
    }
  });

  it.runIf(entry.features?.includes("digest"))("computes the same decisionDigest as the client did", () => {
    expect(digests.length).toBeGreaterThan(0);
    for (const { digest, event } of digests) expect(decisionDigest(event)).toBe(digest);
  });
});

describe("wire captures below the floor", () => {
  // protocol-evolution adds the floor check: then each refused-outdated capture's hello must get the outdated-client refusal.
  const refused = captures.filter((entry) => entry.expect === "refused-outdated");
  it.skipIf(refused.length > 0)("are none yet: every capture is still accepted", () => {
    expect(refused).toEqual([]);
  });
  for (const entry of refused) it.todo(`${entry.label} is refused as outdated`);
});

describe("approval with a typed request (approvals:typed-approval-request)", () => {
  type Requested = Extract<AgentEvent, { type: "approval.requested" }>;
  const { messages } = JSON.parse(readFileSync(path.join(import.meta.dirname, "fixtures/approval-with-request.json"), "utf8")) as {
    messages: Array<{ message: { type: "agent.event"; event: AgentEvent }; previous?: Record<string, unknown> }>;
  };

  it("passes the server-message guard, request and actorName included", () => {
    for (const { message } of messages) {
      const checked = checkRoomServerMessage(message);
      expect(checked, JSON.stringify(message.event)).toMatchObject({ ok: true });
      expect(checked.ok && checked.message).toEqual(message);
    }
  });

  it("still renders from details for a client that predates request", () => {
    const requests = messages.filter((entry) => entry.previous);
    expect(requests.length).toBeGreaterThan(0);
    for (const { message, previous } of requests) {
      // A client before request never reads it: the details-only reading is what it shows.
      const { request: _ignored, ...details } = message.event as Requested;
      const { requestId: _id, approvalKind: _kind, truncated: _truncated, isPlan: _plan, ...view } = approvalView(details, "Codex");
      expect(view, String(details.requestId)).toEqual(previous);
    }
  });

  it("renders the typed request for a client that knows it", () => {
    for (const { message } of messages.filter((entry) => entry.previous)) {
      const event = message.event as Requested;
      expect(approvalView(event, "Codex").title).toBe(event.request?.title);
      expect(approvalView(event, "Codex").arguments).toBe(event.request?.arguments);
    }
    expect(messages.some(({ message }) => (message.event as Requested).request?.arguments)).toBe(true);
  });
});
