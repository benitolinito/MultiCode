import { describe, expect, it } from "vitest";
import type { RoomParticipant, RoomServerMessage } from "../index.js";
import { createRoomView, hostingView, reduceRoom } from "./index.js";

const host: RoomParticipant = { id: "host", name: "Ada", joinedAt: "2026-01-01T00:00:00.000Z", host: true, synced: true, capabilities: ["viewer", "prompter", "reviewer", "host"] };

const welcome = (): RoomServerMessage => ({
  type: "room.welcome",
  roomId: "room_1",
  selfId: "p_1",
  participants: [host],
  activePrompt: null,
  queue: [],
  latestDiff: null,
  latestCheckpoint: null,
  collabHistory: [],
});

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

describe("reduceRoom scaffold", () => {
  it("passes an unknown message through as one received fact and keeps the same view", () => {
    const view = createRoomView();
    const message = { type: "room.future-thing", extra: 1 } as unknown as RoomServerMessage;
    const result = reduceRoom(view, message, 42);
    expect(result.view).toBe(view);
    expect(result.facts).toEqual([{ kind: "received", message, at: 42, replayed: false }]);
  });

  it("never mutates a deep-frozen view or message", () => {
    const view = deepFreeze(createRoomView());
    const history = deepFreeze<RoomServerMessage>({ type: "room.history", epoch: "e1", done: true, entries: [{ seq: 1, at: 1, message: welcome() }] });
    expect(() => reduceRoom(view, welcome(), 1)).not.toThrow();
    expect(() => reduceRoom(view, deepFreeze(welcome()), 1)).not.toThrow();
    expect(() => reduceRoom(view, history, 2)).not.toThrow();
  });

  it("emits received for the history, then for each entry at its own time, replayed", () => {
    const first: RoomServerMessage = { type: "prompt.removed", promptId: "p1" };
    const second: RoomServerMessage = { type: "agent.interrupt.requested", participantId: "p_2", name: "Grace" };
    const history: RoomServerMessage = { type: "room.history", epoch: "e1", done: true, entries: [{ seq: 1, at: 10, message: first }, { seq: 2, at: 20, message: second }] };
    const { facts } = reduceRoom(createRoomView(), history, 99);
    expect(facts).toEqual([
      { kind: "received", message: history, at: 99, replayed: false },
      { kind: "received", message: first, at: 10, replayed: true },
      { kind: "received", message: second, at: 20, replayed: true },
    ]);
  });

  it("tolerates a history message without entries, since messages are cast rather than validated", () => {
    const history = { type: "room.history", epoch: "e1", done: true } as unknown as RoomServerMessage;
    expect(reduceRoom(createRoomView(), history, 1).facts).toHaveLength(1);
  });

  it("builds a view that survives structuredClone", () => {
    const view = hostingView(createRoomView({ localRole: "host" }), { self: host, roomCode: "K7MNP-4XQ2R" });
    expect(structuredClone(view)).toEqual(view);
    expect(structuredClone(createRoomView())).toEqual(createRoomView());
  });

  it("does not let a welcome overwrite the host role, and makes an unknown role a participant", () => {
    const hostView = createRoomView({ localRole: "host" });
    const asHost = reduceRoom(hostView, welcome(), 1);
    expect(asHost.view).toBe(hostView);
    expect(asHost.view.localRole).toBe("host");
    expect(reduceRoom(createRoomView(), welcome(), 1).view.localRole).toBe("participant");
  });

  it("records the host's own identity from hosting, replacing a stale copy of itself", () => {
    const stale = { ...host, name: "Old" };
    const view = hostingView({ ...createRoomView(), participants: [stale] }, { self: host, roomCode: "K7MNP-4XQ2R" });
    expect(view).toMatchObject({ localRole: "host", selfId: "host", roomCode: "K7MNP-4XQ2R", participants: [host] });
    expect(view.agentConfig).toBeUndefined();
  });
});
