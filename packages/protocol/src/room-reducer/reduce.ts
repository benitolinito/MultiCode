import type { AgentConfig } from "../agent-config.js";
import type { RoomParticipant, RoomServerMessage } from "../index.js";
import type { LocalRole, RoomFact, RoomReduction, RoomView } from "./types.js";

/** An empty view. A client that knows its role up front (the VS Code host UI) passes it; the CLI learns it from `hosting` or a welcome. */
export function createRoomView(init: { localRole?: LocalRole } = {}): RoomView {
  return {
    ...(init.localRole ? { localRole: init.localRole } : {}),
    participants: [],
    usage: [],
    promptLimit: null,
    queue: [],
    activePrompt: null,
    activeTurns: [],
    streams: [],
    tools: [],
    approvals: [],
    questions: [],
    expiredDecisionKeys: [],
    undoneTurnIds: [],
    acceptedFiles: [],
  };
}

/** The view of a room this process just opened. The host TUI never receives a welcome, so this is where it learns who it is. */
export function hostingView(view: RoomView, hosting: { self: RoomParticipant; roomCode: string; agentConfig?: AgentConfig }): RoomView {
  return {
    ...view,
    localRole: "host",
    selfId: hosting.self.id,
    roomCode: hosting.roomCode,
    participants: [hosting.self, ...view.participants.filter((participant) => participant.id !== hosting.self.id)],
    ...(hosting.agentConfig ? { agentConfig: hosting.agentConfig } : {}),
  };
}

/**
 * Apply one message from the host. Pure: it never reads the clock (`now` is
 * when the message arrived) and never mutates its inputs, and it returns the
 * same view object when nothing changed. Messages are cast, not validated, so
 * it is total: unknown types yield only `received`, and optional fields are
 * read with fallbacks.
 */
export function reduceRoom(view: RoomView, message: RoomServerMessage, now: number): RoomReduction {
  const facts: RoomFact[] = [];
  return { view: apply(view, message, now, false, facts), facts };
}

function apply(view: RoomView, message: RoomServerMessage, at: number, replayed: boolean, facts: RoomFact[]): RoomView {
  facts.push({ kind: "received", message, at, replayed });
  switch (message.type) {
    case "room.history": {
      let next = view;
      for (const entry of message.entries ?? []) next = apply(next, entry.message, entry.at, true, facts);
      return next;
    }
    case "room.welcome":
      // The VS Code host UI joins its own room through the relay; its welcome must not demote it.
      return view.localRole ? view : { ...view, localRole: "participant" };
    default:
      return view;
  }
}
