import { Socket } from "node:net";
import { sessionStatusFdEnv, type AgentConfig, type RoomParticipant, type RoomServerMessage, type SessionStatusEvent } from "@multicode/protocol";

/**
 * The interactive terminal UI runs each room in a child process. The child
 * reports what happens in the room as JSON lines on an extra file descriptor
 * (named by this variable), so the UI can draw prompts, tools, and approvals
 * instead of scraping text. Ordinary text output still goes to stdout/stderr.
 */
export const uiEventsFdEnv = "MULTICODE_UI_EVENTS_FD";

/**
 * The room connection as this process sees it: the host's relay connection
 * (`lost`: the room could not be resumed), or a participant's own connection
 * and the host's (`reconnecting` while the host is away).
 */
export type ConnectionState = "connected" | "reconnecting" | "lost";

export type UiEvent =
  | { kind: "room"; message: RoomServerMessage }
  | { kind: "connection"; state: ConnectionState }
  | { kind: "hosting"; self: RoomParticipant; roomCode: string; agentConfig?: AgentConfig }
  /** `command` holds no secret; `invite` (the token, or a direct room's URL) is pasted when it asks. */
  | { kind: "invite"; token: string; command: string; invite: string; relayUrl?: string; localOnly?: boolean };

/** Room messages that only matter to the workspace sync machinery, never to the transcript. */
const unrendered = new Set<RoomServerMessage["type"]>([
  "workspace.checkpoint.start",
  "workspace.checkpoint.chunk",
  "workspace.checkpoint.complete",
  "collab.event",
  "participant.syncing",
]);

/** A write-only socket on the descriptor an environment variable names, or null when there is none. */
function descriptorChannel(variable: string): () => Socket | null {
  let channel: Socket | null | undefined;
  return () => {
    if (channel !== undefined) return channel;
    const fd = Number(process.env[variable]);
    if (!Number.isInteger(fd) || fd <= 2) return (channel = null);
    try {
      channel = new Socket({ fd, readable: false, writable: true });
      channel.on("error", () => { channel = null; });
      channel.unref();
    } catch {
      channel = null;
    }
    return channel;
  };
}

const eventChannel = descriptorChannel(uiEventsFdEnv);
const statusChannel = descriptorChannel(sessionStatusFdEnv);

/**
 * Report the room's state to the program that started this process (see
 * `sessionStatusFdEnv`). Unlike UI events this changes nothing about what is
 * printed, so the extension's output channel keeps the full text log.
 */
export function emitSessionStatus(event: SessionStatusEvent): void {
  statusChannel()?.write(`${JSON.stringify(event)}\n`);
}

/** True in a room started by the interactive UI: room activity is reported as events, not printed. */
export function uiEventsEnabled(): boolean {
  return eventChannel() !== null;
}

export function emitUiEvent(event: UiEvent): void {
  const target = eventChannel();
  if (!target) return;
  if (event.kind === "room" && unrendered.has(event.message.type)) return;
  target.write(`${JSON.stringify(event)}\n`);
}

/** The UI sends each composer submission as one JSON string per line, so prompts keep their line breaks. */
export function encodeUiInput(text: string): string {
  return `${JSON.stringify(text)}\n`;
}

export function decodeUiInput(line: string): string {
  try {
    const value = JSON.parse(line) as unknown;
    return typeof value === "string" ? value : line;
  } catch {
    return line;
  }
}
