import type { RoomServerMessage } from "@multicode/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomSaver } from "./room-saver.js";
import type { SavedRoom } from "./room-state.js";

/** A saver over a fake store whose saves stay pending until released. */
function harness() {
  let version = 0;
  const saves: { room: SavedRoom; resolve: () => void; reject: (error: Error) => void }[] = [];
  const touches: string[] = [];
  const warnings: string[] = [];
  const store = {
    save: (room: SavedRoom) => new Promise<void>((resolve, reject) => { saves.push({ room, resolve, reject }); }),
    touch: async (workspace: string, roomId: string) => { touches.push(`${workspace}:${roomId}`); },
  };
  const saver = new RoomSaver(store, () => ({ workspace: "/w", roomId: "R", version: ++version }) as unknown as SavedRoom, (message) => warnings.push(message));
  return { saver, saves, touches, warnings };
}

const agentEvent = (type: string) => ({ type: "agent.event", event: { type } }) as unknown as RoomServerMessage;
const message = (type: string) => ({ type }) as unknown as RoomServerMessage;

describe("RoomSaver", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ...["prompt.queued", "prompt.updated", "prompt.removed", "prompt.steered", "prompt.started"].map(message),
    ...["agent.config", "room.usage", "participant.capabilities", "workspace.checkpoint.available"].map(message),
    ...["turn.started", "turn.completed", "approval.requested", "input.requested", "agent.exited"].map(agentEvent),
    // What the host decides about someone away reaches nobody.
    undefined,
  ])("saves at once after %j", async (urgent) => {
    const { saver, saves } = harness();
    saver.enable();
    saver.saveSoon(urgent);
    await vi.advanceTimersByTimeAsync(0);
    expect(saves).toHaveLength(1);
  });

  it("debounces other changes to one save 5 s after the first", async () => {
    const { saver, saves } = harness();
    saver.enable();
    saver.saveSoon(agentEvent("text.delta"));
    await vi.advanceTimersByTimeAsync(3_000);
    saver.saveSoon(message("participant.joined"));
    saver.saveSoon(message("participant.left"));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(saves).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(saves).toHaveLength(1);
  });

  it("makes one save of urgent changes that come together, without waiting out an ordinary one", async () => {
    const { saver, saves } = harness();
    saver.enable();
    saver.saveSoon(message("participant.joined"));
    await vi.advanceTimersByTimeAsync(1_000);
    for (const type of ["prompt.queued", "prompt.started", "room.usage"]) saver.saveSoon(message(type));
    saver.saveSoon();
    await vi.advanceTimersByTimeAsync(0);
    expect(saves).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(saves).toHaveLength(1);
  });

  it("saves nothing on change before enable(), and nothing at all after close() but the last save it is asked for", async () => {
    const { saver, saves } = harness();
    saver.saveSoon(message("prompt.started"));
    saver.saveSoon();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(saves).toHaveLength(0);
    saver.enable();
    saver.saveSoon();
    void saver.close(true);
    saver.saveSoon(message("prompt.started"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(saves).toHaveLength(1);
    // A superseded host closes without a last save; nothing may write the state another host owns.
    void saver.saveNow();
    void saver.close(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(saves).toHaveLength(1);
  });

  it("saves before enable() when asked to save now", async () => {
    const { saver, saves } = harness();
    void saver.saveNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(saves).toHaveLength(1);
  });

  it("runs saves one at a time, and a failed save does not block the next", async () => {
    const { saver, saves, warnings } = harness();
    const first = saver.saveNow();
    await vi.advanceTimersByTimeAsync(0);
    const second = saver.saveNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(saves).toHaveLength(1);
    saves[0]?.reject(new Error("disk full"));
    await first;
    expect(warnings).toEqual(["Could not save the room for a restart: disk full"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(saves).toHaveLength(2);
    expect((saves[1]?.room as unknown as { version: number }).version).toBe(2);
    saves[1]?.resolve();
    await expect(second).resolves.toBeUndefined();
    const closed = saver.close();
    await expect(closed).resolves.toBeUndefined();
  });

  it("keeps one save waiting behind the running one however often it is asked, and saves the room as it is then", async () => {
    const { saver, saves } = harness();
    void saver.saveNow();
    await vi.advanceTimersByTimeAsync(0);
    for (let index = 0; index < 50; index += 1) void saver.saveNow();
    void saver.close(true);
    saves[0]?.resolve();
    await vi.advanceTimersByTimeAsync(0);
    saves[1]?.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(saves.map(({ room }) => (room as unknown as { version: number }).version)).toEqual([1, 2]);
  });

  it("marks the last saved room alive every minute while enabled", async () => {
    const { saver, saves, touches } = harness();
    saver.enable();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(touches).toEqual([]);
    void saver.saveNow();
    await vi.advanceTimersByTimeAsync(0);
    saves[0]?.resolve();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(touches).toEqual(["/w:R"]);
    void saver.close();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(touches).toEqual(["/w:R"]);
  });
});
