import { Socket } from "node:net";
import { z } from "zod";
import { imageMatchesType, maxPromptImages, promptImageBudgetBytes, promptImageMediaTypes, sessionStatusFdEnv, type AgentConfig, type PromptImage, type RoomParticipant, type RoomServerMessage, type SessionStatusEvent, type TransferOffer } from "@multicode/protocol";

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
  | { kind: "invite"; token: string; command: string; invite: string; relayUrl?: string; localOnly?: boolean }
  /**
   * A room handoff offered to this participant: `offered` until they answer or it ends (`cleared`); `hosting` once the
   * room is in place here, for the UI to start hosting it; `notice` a line to show.
   */
  | { kind: "transfer"; state: "offered"; offer: TransferOffer }
  | { kind: "transfer"; state: "cleared" | "hosting" }
  | { kind: "transfer"; state: "notice"; text: string };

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

/**
 * The UI sends each composer submission as one JSON string per line, so prompts keep their line breaks. A prompt with
 * images goes as `{ text, images }` instead.
 */
export function encodeUiInput(text: string, images?: readonly PromptImage[]): string {
  return `${JSON.stringify(images?.length ? { text, images } : text)}\n`;
}

const uiPromptSchema = z.object({
  text: z.string(),
  images: z.array(z.object({ mediaType: z.enum(promptImageMediaTypes), data: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/) })).min(1).max(maxPromptImages),
});

/**
 * One line from the UI: its text, and a prompt's images. Images that aren't what they say, or more than one prompt
 * takes, come back as `error` instead, so the prompt is never sent without them.
 */
export function decodeUiInput(line: string): { text: string; images?: PromptImage[]; error?: string } {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return { text: line }; }
  if (typeof value === "string") return { text: value };
  const prompt = uiPromptSchema.safeParse(value);
  if (!prompt.success) return { text: line };
  const { text, images } = prompt.data;
  if (images.reduce((total, image) => total + image.data.length, 0) > promptImageBudgetBytes || !images.every(imageMatchesType)) return { text, error: "The attached images couldn't be sent: one isn't an image, or together they are too large." };
  return { text, images };
}
