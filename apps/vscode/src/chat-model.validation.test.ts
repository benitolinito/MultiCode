/**
 * Reducer safety: every message RoomClient lets through (the smallest
 * message of each type and agent-event type that checkRoomServerMessage
 * accepts, required fields only) can be handled, alerted on and shown by the
 * chat model without throwing, alone, in sequence and replayed from history.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { checkRoomServerMessage, type RoomServerMessage } from "@multicode/protocol";
import { describe, expect, it } from "vitest";
import { ChatModel } from "./chat-model.js";

// This package builds to CommonJS, where vitest provides __dirname.
const minimal = (JSON.parse(readFileSync(path.resolve(__dirname, "../../../packages/protocol/src/fixtures/minimal-server-messages.json"), "utf8")) as { messages: RoomServerMessage[] }).messages;
const label = (message: RoomServerMessage) => message.type === "agent.event" ? `agent.event ${message.event.type}` : message.type;

function feed(model: ChatModel, message: RoomServerMessage): void {
  model.alertFor(message);
  model.handle(message);
  model.snapshot();
}

describe("ChatModel with minimal guard-passing messages", () => {
  it("has a minimal message for every type, each passing the guard", () => {
    expect(minimal.length).toBeGreaterThan(40);
    for (const message of minimal) expect(checkRoomServerMessage(message).ok, label(message)).toBe(true);
  });

  it.each(minimal.map((message) => [label(message), message] as const))("handles %s alone and after a welcome", (_name, message) => {
    for (const mode of ["host", "join"] as const) {
      const fresh = new ChatModel();
      fresh.start(mode);
      expect(() => feed(fresh, message)).not.toThrow();
      const welcomed = new ChatModel();
      welcomed.start(mode);
      feed(welcomed, minimal[0] as RoomServerMessage);
      expect(() => feed(welcomed, message)).not.toThrow();
    }
  });

  it("handles all of them in sequence, live and replayed from history", () => {
    const live = new ChatModel();
    live.start("host");
    for (const message of minimal) expect(() => feed(live, message), label(message)).not.toThrow();
    for (const message of minimal) expect(() => feed(live, message), `again: ${label(message)}`).not.toThrow();

    const replayed = new ChatModel();
    replayed.start("join");
    feed(replayed, { ...(minimal[0] as Extract<RoomServerMessage, { type: "room.welcome" }>), history: true });
    const entries = minimal.filter((message) => message.type !== "room.welcome" && message.type !== "room.history").map((message, index) => ({ seq: index + 1, at: index, message }));
    expect(() => feed(replayed, { type: "room.history", epoch: "e", entries, done: true, truncated: true })).not.toThrow();
  });
});
