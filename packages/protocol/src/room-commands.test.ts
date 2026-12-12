import { describe, expect, it } from "vitest";
import { canRun, roleRefusal, roomClientMessageSchema, roomCommands, type RoomCommandId, type RoomParticipant } from "./index.js";
import { createRoomView } from "./room-reducer/index.js";
import type { RoomView } from "./room-reducer/types.js";

const ids = Object.keys(roomCommands) as RoomCommandId[];
const member = (capabilities: RoomParticipant["capabilities"]): RoomView => ({
  ...createRoomView(), localRole: "participant", selfId: "p",
  participants: [{ id: "p", name: "Grace", joinedAt: "", host: false, synced: true, capabilities }],
});

describe("roomCommands", () => {
  it("names only room messages that exist, and none for host-only commands", () => {
    const types = roomClientMessageSchema.options.map((option) => option.shape.type.value);
    for (const id of ids) {
      const { role, message } = roomCommands[id] as { role: string; message?: string };
      if (role === "host") expect(message, id).toBeUndefined();
      if (message) expect(types, id).toContain(message);
    }
  });

  it("lets the host run everything and others what their roles allow", () => {
    const host = { ...createRoomView(), localRole: "host" as const };
    expect(ids.filter((id) => !canRun(host, id))).toEqual([]);
    const allowed = (view: RoomView) => ids.filter((id) => canRun(view, id));
    expect(allowed(member(["viewer"]))).toEqual(["usage", "participants"]);
    expect(allowed(member(["viewer", "prompter"]))).toEqual(["usage", "participants", "prompt", "stop", "compact", "queue-edit", "queue-remove", "steer", "settings"]);
    expect(allowed(member(["viewer", "reviewer"]))).toEqual(["usage", "participants", "approve", "answer", "undo", "revert", "accept"]);
    // A reviewer may undo, as RoomHost allows (workspace.action needs 'reviewer'); only the host changes modes or invites.
    expect(canRun(member(["viewer", "prompter", "reviewer"]), "undo")).toBe(true);
    expect(canRun(member(["viewer", "prompter", "reviewer"]), "invite")).toBe(false);
  });

  it("words a refusal as RoomHost does", () => {
    expect(roleRefusal("reviewer")).toBe("You need the reviewer role in this room to do that");
  });
});
