import { z } from "zod";
import { describe, expect, it } from "vitest";
import { parseSessionStatusEvent } from "./session-status.js";

describe("parseSessionStatusEvent", () => {
  it("parses an agent-version warning", () => {
    const event = { kind: "agent-version", provider: "codex", version: "0.1.0", status: "older", message: "Codex 0.1.0 is older than MultiCode supports (minimum 0.157.0)." };
    expect(parseSessionStatusEvent(JSON.stringify(event))).toEqual(event);
  });

  it("drops an agent-version event that is not a warning about an older binary", () => {
    expect(parseSessionStatusEvent(JSON.stringify({ kind: "agent-version", provider: "codex", version: "99.0.0", status: "newer", message: "newer" }))).toBeUndefined();
    expect(parseSessionStatusEvent(JSON.stringify({ kind: "agent-version", provider: "gemini", version: "1.0.0", status: "older", message: "old" }))).toBeUndefined();
  });

  it("parses whether newcomers start as viewers, which an older parent skips", () => {
    const line = JSON.stringify({ kind: "newcomers", viewing: true });
    expect(parseSessionStatusEvent(line)).toEqual({ kind: "newcomers", viewing: true });
    expect(parseWithPreviousSchema(line)).toBeUndefined();
  });

  it("still drops unknown kinds and non-JSON lines", () => {
    expect(parseSessionStatusEvent(JSON.stringify({ kind: "future", detail: 1 }))).toBeUndefined();
    expect(parseSessionStatusEvent("not json")).toBeUndefined();
  });
});

/** The schema as released before the loopback, relay and reviewer-invite kinds: what an older extension parses with. */
const previousSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("workspace"), path: z.string().min(1), sessionId: z.string().min(1) }),
  z.object({ kind: z.literal("invite"), token: z.string().min(1), relayUrl: z.string().min(1), reviewerToken: z.string().min(1).optional(), resumed: z.boolean().optional() }),
  z.object({ kind: z.literal("resume-failed"), reason: z.string() }),
  z.object({ kind: z.literal("joined"), roomCode: z.string().min(1) }),
  z.object({ kind: z.literal("agent-version"), provider: z.enum(["codex", "claude"]), version: z.string(), status: z.literal("older"), message: z.string() }),
]);
function parseWithPreviousSchema(line: string): unknown {
  try {
    const parsed = previousSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

describe("host UI status kinds", () => {
  const added = [
    { kind: "loopback", url: "ws://127.0.0.1:49152/host-ui/c2VjcmV0" },
    { kind: "relay", state: "reconnecting" },
    { kind: "reviewer-invite", reviewerToken: "K7MNP-4XQ2R.r.secret" },
    { kind: "error", message: "Commit or stash all tracked and untracked changes before starting a room. Uncommitted: notes.md." },
  ];

  it("parses the new kinds", () => {
    for (const event of added) expect(parseSessionStatusEvent(JSON.stringify(event))).toEqual(event);
    expect(parseSessionStatusEvent(JSON.stringify({ kind: "relay", state: "gone" }))).toBeUndefined();
    expect(parseSessionStatusEvent(JSON.stringify({ kind: "error", message: "" }))).toBeUndefined();
  });

  it("is ignored by the previous schema an older extension parses with, without throwing", () => {
    for (const event of added) expect(parseWithPreviousSchema(JSON.stringify(event))).toBeUndefined();
    const invite = { kind: "invite", token: "K7MNP-4XQ2R.s", relayUrl: "wss://relay" };
    expect(parseWithPreviousSchema(JSON.stringify(invite))).toEqual(invite);
  });
});

/** The schema as released in 0.7.x, before the handoff kind: what the extension it shipped with parses with. */
const released07Schema = z.discriminatedUnion("kind", [
  ...previousSchema.options,
  z.object({ kind: z.literal("loopback"), url: z.string().min(1) }),
  z.object({ kind: z.literal("relay"), state: z.enum(["connected", "reconnecting", "lost"]) }),
  z.object({ kind: z.literal("reviewer-invite"), reviewerToken: z.string().min(1) }),
  z.object({ kind: z.literal("error"), message: z.string().min(1) }),
]);

describe("handoff status kind", () => {
  const events = [
    { kind: "handoff", state: "offered", participant: { id: "p-bob", name: "Bob" }, transferId: "t-1" },
    { kind: "handoff", state: "carried-on", participant: { id: "p-bob", name: "Bob" }, transferId: "t-1", reason: "Bob declined: not now" },
    { kind: "handoff", state: "paused", participant: { id: "p-bob", name: "Bob" }, transferId: "t-1" },
    { kind: "handoff", state: "handed-off", participant: { id: "p-bob", name: "Bob" }, transferId: "t-1" },
  ];

  it("parses each state, and nothing else", () => {
    for (const event of events) expect(parseSessionStatusEvent(JSON.stringify(event))).toEqual(event);
    expect(parseSessionStatusEvent(JSON.stringify({ ...events[0], state: "accepted" }))).toBeUndefined();
    expect(parseSessionStatusEvent(JSON.stringify({ ...events[0], transferId: "" }))).toBeUndefined();
  });

  it("is skipped by the 0.7.x extension's schema, which still reads the events around it", () => {
    for (const event of events) expect(released07Schema.safeParse(event).success).toBe(false);
    expect(released07Schema.safeParse({ kind: "resume-failed", reason: "the room was handed to Bob" }).success).toBe(true);
  });
});
