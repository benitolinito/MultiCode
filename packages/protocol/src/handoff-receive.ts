import { z } from "zod";
import { roomClientMessageSchema, type RoomClientMessage, type RoomServerMessage } from "./index.js";
import type { TransferOffer, TransferPhase } from "./transfer.js";

/**
 * `multicode receive-handoff`: taking a room over for a client that holds the room connection itself (the VS Code
 * extension), which can't run the handoff in its own process. The client shows the offer and asks the person; once
 * they accept, it starts the command in their checkout and carries the handoff both ways as one JSON object per line:
 * the host's `room.transfer.*` messages go to the command's stdin, and the messages the command answers with come back
 * on its stdout for the client to send on its own connection. The command checks the checkout, answers the offer,
 * receives the room and saves it there as paused, as `multicode join` does; the client then carries it on with
 * `multicode host --resume --resume-room-only`. Text on stderr is for people.
 *
 * The answer is signed with the rejoin key the host admitted the client's connection under, so the client hands the
 * command that key (`identity`, PKCS#8 DER, base64url) on its stdin, never on the command line or in the environment.
 */
export type HandoffReceiveInput =
  /**
   * The first line: the room, the new host's display name, the connection's rejoin key, and the offer they accepted.
   * `secret`: the room's secret from the client's invite, which the room must still have when it arrives.
   * `relay`: the relay the client is in the room through, where the room stays.
   */
  | { kind: "start"; code: string; secret?: string; name: string; identity: string; relay?: string; offer: TransferOffer }
  /** A `room.transfer.chunk` or `room.transfer.cancelled` from the host. */
  | { kind: "message"; message: Extract<RoomServerMessage, { type: "room.transfer.chunk" | "room.transfer.cancelled" }> }
  /** The client lost its room connection, or the person gave up: the command tells the host and ends. */
  | { kind: "fail"; reason: string };

export type HandoffReceiveOutput =
  /** A message for the host, on the client's connection: only ever a `room.transfer.*` one. */
  | { kind: "send"; message: RoomClientMessage }
  /** This checkout can't take the room (`reason`); the offer was not answered, so the person may pick another. */
  | { kind: "refused"; reason: string }
  | { kind: "progress"; phase: TransferPhase; received: number; total: number }
  /**
   * How it ended. `hosting`: the room is saved here, paused, on `branch`; `conversation` says what the agent carries
   * on with. The command exits after this line.
   */
  | { kind: "end"; outcome: "hosting"; branch: string; conversation: string }
  | { kind: "end"; outcome: "declined" | "cancelled" | "failed"; reason: string };

/** Built on first use: this module and index.ts import each other. */
let outputSchema: z.ZodType<HandoffReceiveOutput> | undefined;
function handoffReceiveOutputSchema(): z.ZodType<HandoffReceiveOutput> {
  return outputSchema ??= z.union([
    z.object({ kind: z.literal("send"), message: roomClientMessageSchema.refine((message) => message.type.startsWith("room.transfer."), "not a handoff message") }),
    z.object({ kind: z.literal("refused"), reason: z.string().max(2_000) }),
    z.object({ kind: z.literal("progress"), phase: z.enum(["package", "commit"]), received: z.number().int().nonnegative(), total: z.number().int().nonnegative() }),
    z.object({ kind: z.literal("end"), outcome: z.literal("hosting"), branch: z.string().max(300), conversation: z.string().max(2_000) }),
    z.object({ kind: z.literal("end"), outcome: z.enum(["declined", "cancelled", "failed"]), reason: z.string().max(2_000) }),
  ]) as z.ZodType<HandoffReceiveOutput>;
}

/** One stdout line of `multicode receive-handoff`, or undefined for anything else. */
export function parseHandoffReceiveOutput(line: string): HandoffReceiveOutput | undefined {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return undefined; }
  const parsed = handoffReceiveOutputSchema().safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
