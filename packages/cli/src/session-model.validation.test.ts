/**
 * Reducer safety: every message RoomClient lets through (the smallest
 * message of each type and agent-event type that checkRoomServerMessage
 * accepts, required fields only) can be folded by the terminal session model
 * and printed by `join` without throwing, alone, in sequence and replayed
 * from history.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { checkRoomServerMessage, type RoomServerMessage } from "@multicode/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { printRoomMessage } from "./output.js";
import { applyUiEvent, initialSession, type SessionState } from "./session-model.js";

const minimal = (JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../../protocol/src/fixtures/minimal-server-messages.json"), "utf8")) as { messages: RoomServerMessage[] }).messages;
const label = (message: RoomServerMessage) => message.type === "agent.event" ? `agent.event ${message.event.type}` : message.type;
const fold = (state: SessionState, message: RoomServerMessage) => applyUiEvent(state, { kind: "room", message }, 0);

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe("session model and join output with minimal guard-passing messages", () => {
  it("has a minimal message for every type, each passing the guard", () => {
    expect(minimal.length).toBeGreaterThan(40);
    for (const message of minimal) expect(checkRoomServerMessage(message).ok, label(message)).toBe(true);
  });

  it.each(minimal.map((message) => [label(message), message] as const))("folds and prints %s alone and after a welcome", (_name, message) => {
    expect(() => fold(initialSession(), message)).not.toThrow();
    expect(() => fold(fold(initialSession(), minimal[0] as RoomServerMessage), message)).not.toThrow();
    expect(() => printRoomMessage(message)).not.toThrow();
  });

  it("folds and prints all of them in sequence, live and replayed from history", () => {
    let state = initialSession();
    for (const message of [...minimal, ...minimal]) {
      expect(() => { state = fold(state, message); }, label(message)).not.toThrow();
      expect(() => printRoomMessage(message), label(message)).not.toThrow();
    }
    const entries = minimal.filter((message) => message.type !== "room.welcome" && message.type !== "room.history").map((message, index) => ({ seq: index + 1, at: index, message }));
    const history: RoomServerMessage = { type: "room.history", epoch: "e", entries, done: true, truncated: true };
    const welcomed = fold(initialSession(), { ...(minimal[0] as Extract<RoomServerMessage, { type: "room.welcome" }>), history: true });
    expect(() => fold(welcomed, history)).not.toThrow();
    expect(() => printRoomMessage(history)).not.toThrow();
  });
});
