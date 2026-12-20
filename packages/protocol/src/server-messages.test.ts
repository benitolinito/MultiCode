import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { wireCaptures, wireFrames } from "./testing/wire-fixtures.js";
import type { z } from "zod";
import { decisionDigest, type AgentEvent, type RoomServerMessage } from "./index.js";
import { agentEventGuards, checkHistoryEntries, checkRoomServerMessage, roomServerMessageGuards } from "./server-messages.js";

const root = path.resolve(import.meta.dirname, "../../..");
const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;
type Json = Record<string, unknown>;

/** Every agent-event type; `satisfies` fails to compile when one is added or removed. */
const agentEventTypes = Object.keys({
  "agent.started": 1, "turn.started": 1, "turn.completed": 1, "turn.usage": 1,
  "agent.message.delta": 1, "agent.message.completed": 1, "agent.reasoning.delta": 1, "agent.reasoning.completed": 1,
  "command.started": 1, "command.output": 1, "command.exited": 1, "tool.started": 1, "tool.output": 1, "tool.completed": 1,
  "context.usage": 1, "plan.updated": 1, "approval.requested": 1, "approval.resolved": 1,
  "input.requested": 1, "input.answered": 1, "input.cancelled": 1, "agent.status": 1, "agent.error": 1, "agent.exited": 1,
  "workspace.undoable": 1, "workspace.action.applied": 1,
} satisfies Record<AgentEvent["type"], 1>);
/** Added after 4550694, so its fixture cannot hold them. */
const laterMessageTypes = ["room.history", "room.usage", "room.transfer.offer", "room.transfer.chunk", "room.transfer.cancelled"];
const laterEventTypes = ["turn.usage", "context.usage", "plan.updated", "workspace.undoable", "agent.status"];

const typesOf = (messages: Json[]) => ({
  messages: [...new Set(messages.map((message) => message.type as string))].sort(),
  events: messages.flatMap((message) => message.type === "agent.event" ? [(message.event as Json).type as string] : []).sort(),
});

/**
 * The paths a guard requires (a `[]` segment means every element of an
 * array), read off the zod definitions. Agent events add their type's entry
 * in the refinement table.
 */
function requiredPaths(schema: z.ZodType, prefix: string[] = []): string[][] {
  const def = (schema as unknown as { def: { type: string; shape?: Record<string, z.ZodType>; innerType?: z.ZodType; element?: z.ZodType } }).def;
  if (def.type === "nullable") return requiredPaths(def.innerType as z.ZodType, prefix);
  if (def.type === "array") return requiredPaths(def.element as z.ZodType, [...prefix, "[]"]);
  if (def.type !== "object") return [];
  return Object.entries(def.shape ?? {}).flatMap(([key, value]) => {
    if ((value as unknown as { def: { type: string } }).def.type === "optional") return [];
    return [[...prefix, key], ...requiredPaths(value, [...prefix, key])];
  });
}

function hasPath(value: unknown, segments: string[]): boolean {
  if (!segments.length) return true;
  const [head, ...rest] = segments;
  if (head === "[]") return Array.isArray(value) && value.length > 0 && value.every((item) => hasPath(item, rest));
  if (value === null && rest.length) return true;
  return value !== null && typeof value === "object" && Object.hasOwn(value, head as string) && hasPath((value as Json)[head as string], rest);
}

/** Every key path present in a value, for removing one field at a time. */
function keyPaths(value: unknown, prefix: (string | number)[] = []): (string | number)[][] {
  if (Array.isArray(value)) return value.flatMap((item, index) => keyPaths(item, [...prefix, index]));
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => [[...prefix, key], ...keyPaths(child, [...prefix, key])]);
}

function without(value: unknown, segments: (string | number)[]): unknown {
  const copy = structuredClone(value);
  let target = copy as Json;
  for (const segment of segments.slice(0, -1)) target = target[segment as string] as Json;
  delete target[segments.at(-1) as string];
  return copy;
}

describe("host message guards", () => {
  describe("accept every message every recorded host sent", () => {
    it.each(wireCaptures().map((entry) => entry.label))("%s", (label) => {
      const frames = wireFrames<Json>(label);
      const messages = frames.filter((frame) => frame.dir === "h2c" && !String(frame.plaintext.type).startsWith("session."));
      expect(messages.length).toBeGreaterThan(0);
      for (const frame of messages) {
        expect(checkRoomServerMessage(frame.plaintext), `frame ${frame.i}`).toEqual({ ok: true, message: frame.plaintext });
        if (frame.plaintext.type === "room.history") {
          const entries = frame.plaintext.entries as unknown[];
          expect(checkHistoryEntries(entries), `frame ${frame.i}`).toEqual(entries);
        }
      }
    });
  });

  it("keeps every transcript entry of saved v1 room state", () => {
    const directory = path.join(root, "compat-fixtures/room-state/v1");
    for (const name of readdirSync(directory)) {
      const state = readJson<{ room?: { transcript?: { entries?: unknown[] } } }>(path.join(directory, name, "room-state.json"));
      const entries = state.room?.transcript?.entries ?? [];
      expect(checkHistoryEntries(entries), name).toEqual(entries);
    }
  });

  describe("require only what the first pipe-v3 host (4550694) sent", () => {
    // Hand-written from 4550694's type definitions: required fields only, no optional ones.
    const fixture = readJson<{ commit: string; messages: Json[] }>(path.join(import.meta.dirname, "fixtures/server-messages-4550694.json"));

    it("covers every message and event type that existed then", () => {
      const types = typesOf(fixture.messages);
      expect(types.messages).toEqual(Object.keys(roomServerMessageGuards).filter((type) => !laterMessageTypes.includes(type)).sort());
      expect(types.events).toEqual(agentEventTypes.filter((type) => !laterEventTypes.includes(type)).sort());
    });

    it.each(fixture.messages.map((message) => [message.type === "agent.event" ? `agent.event ${(message.event as Json).type as string}` : message.type as string, message] as const))("%s", (_name, message) => {
      const type = message.type as RoomServerMessage["type"];
      const paths = requiredPaths(roomServerMessageGuards[type]);
      if (type === "agent.event") {
        const guard = agentEventGuards[(message.event as Json).type as AgentEvent["type"]];
        paths.push(...(guard ? requiredPaths(guard, ["event"]) : []), ["event", "type"]);
      }
      for (const required of paths) expect(hasPath(message, required), required.join(".")).toBe(true);
      expect(checkRoomServerMessage(message)).toEqual({ ok: true, message });
    });
  });

  describe("the minimal messages the reducer safety tests use", () => {
    const minimal = readJson<{ messages: Json[] }>(path.join(import.meta.dirname, "fixtures/minimal-server-messages.json")).messages;

    it("cover every message type and every agent-event type", () => {
      const types = typesOf(minimal);
      expect(types.messages).toEqual(Object.keys(roomServerMessageGuards).sort());
      expect(types.events).toEqual([...agentEventTypes].sort());
    });

    it.each(minimal.map((message) => [message.type === "agent.event" ? `agent.event ${(message.event as Json).type as string}` : message.type as string, message] as const))("%s passes, and fails without any one of its fields", (_name, message) => {
      expect(checkRoomServerMessage(message).ok).toBe(true);
      for (const field of keyPaths(message)) {
        if (typeof field.at(-1) === "number") continue;
        expect(checkRoomServerMessage(without(message, field)).ok, field.join(".")).toBe(false);
      }
    });
  });

  it("hands on the very object it checked", () => {
    const message = { type: "prompt.removed", promptId: "q1", seq: 4, extra: { nested: true } };
    const result = checkRoomServerMessage(message);
    expect(result.ok && result.message).toBe(message);
    expect(message).toEqual({ type: "prompt.removed", promptId: "q1", seq: 4, extra: { nested: true } });
  });

  it("leaves an approval request with unknown fields, and its decisionDigest, as they were", () => {
    const event = { type: "approval.requested", requestId: 7, approvalKind: "command", details: { command: "ls", future: [1, { b: 2, a: 1 }] }, request: { kind: "command" }, zeta: "z" } as const;
    const before = decisionDigest(event as unknown as Parameters<typeof decisionDigest>[0]);
    const message = { type: "agent.event", seq: 9, event };
    const result = checkRoomServerMessage(message);
    if (!result.ok || result.message.type !== "agent.event" || result.message.event.type !== "approval.requested") throw new Error("expected an approval request");
    expect(result.message.event).toBe(event);
    expect(decisionDigest(result.message.event)).toBe(before);
  });

  it("takes a room.error that names the answer it refuses, and never drops one over a malformed name", () => {
    expect(checkRoomServerMessage({ type: "room.error", message: "x", decision: { kind: "approval", requestId: 7 } }).ok).toBe(true);
    expect(checkRoomServerMessage({ type: "room.error", message: "x", decision: { kind: "input", requestId: "q1" } }).ok).toBe(true);
    expect(checkRoomServerMessage({ type: "room.error", message: "x", decision: { kind: "vote", requestId: [] } }).ok).toBe(true);
    expect(checkRoomServerMessage({ type: "room.error", message: "x", decision: "approval-7" }).ok).toBe(true);
  });

  it("passes unknown agent-event types and refuses unknown message types", () => {
    expect(checkRoomServerMessage({ type: "agent.event", event: { type: "agent.future", anything: 1 } }).ok).toBe(true);
    expect(checkRoomServerMessage({ type: "room.future", seq: 3 })).toEqual({ ok: false, type: "room.future", issue: "type" });
    expect(checkRoomServerMessage({ type: "toString" })).toEqual({ ok: false, type: "toString", issue: "type" });
    expect(checkRoomServerMessage(null)).toEqual({ ok: false, issue: "type" });
    expect(checkRoomServerMessage({ type: 5 })).toEqual({ ok: false, issue: "type" });
  });

  it.each([
    ["agent.event without event", { type: "agent.event" }, "event"],
    ["room.history whose entries is not an array", { type: "room.history", epoch: "e", entries: "x", done: true }, "entries"],
    ["a participant without id", { type: "participant.joined", participant: { name: "Ada", capabilities: [], host: false } }, "participant.id"],
    ["approval.requested whose details is a string", { type: "agent.event", event: { type: "approval.requested", requestId: 1, details: "rm -rf" } }, "event.details"],
    ["input.requested whose questions is not an array", { type: "agent.event", event: { type: "input.requested", requestId: "r", questions: { id: "q" } } }, "event.questions"],
    ["a message delta whose text is a number", { type: "agent.event", event: { type: "agent.message.delta", text: 5 } }, "event.text"],
    ["a seq that is negative", { type: "prompt.removed", promptId: "q", seq: -1 }, "seq"],
    ["a seq that is not a safe integer", { type: "prompt.removed", promptId: "q", seq: 2 ** 60 }, "seq"],
    ["a room.error code that is not an integer", { type: "room.error", message: "x", code: 1.5 }, "code"],
  ])("refuses %s, naming only where", (_name, message, issue) => {
    expect(checkRoomServerMessage(message)).toEqual({ ok: false, type: message.type, issue });
  });

  it("keeps the good entries of a history chunk in order and by identity", () => {
    const first = { seq: 1, at: 10, message: { type: "prompt.removed", promptId: "a", seq: 1 } };
    const third = { seq: 3, at: 30, message: { type: "agent.event", seq: 3, event: { type: "agent.started", threadId: "t" } } };
    const entries: unknown[] = [
      first,
      { seq: 2, at: 20, message: { type: "agent.event", seq: 2 } },
      third,
      { seq: 4, at: Number.NaN, message: first.message },
      { seq: "5", at: 50, message: first.message },
      { seq: 6, at: 60, message: { type: "room.welcome", roomId: "r", selfId: "s", participants: [], activePrompt: null, queue: [], latestDiff: null, latestCheckpoint: null, collabHistory: [] } },
      { seq: 7, at: 70, message: { type: "room.history", epoch: "e", entries: [], done: true } },
      null,
      "x",
    ];
    const kept = checkHistoryEntries(entries);
    expect(kept).toHaveLength(2);
    expect(kept[0]).toBe(first);
    expect(kept[1]).toBe(third);
  });
});
