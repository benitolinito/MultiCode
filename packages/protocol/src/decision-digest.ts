import { createHash } from "node:crypto";
import { z } from "zod";
import { decisionKey, type DecisionKey, type DecisionRequest } from "./approval-view.js";
import type { RoomServerMessage } from "./index.js";

/** JSON with object keys sorted, so the same value always gives the same text. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().filter((key) => (value as Record<string, unknown>)[key] !== undefined).map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * A fingerprint of an approval or question exactly as it was shown. An answer
 * carries it, and the host refuses the answer when it does not match what the
 * agent asked, so a forged or stale request (one shown with a harmless
 * description, or left over from before a host restart) can't be approved in
 * place of the real one.
 *
 * It must come from the request the person was looking at. A UI takes it when
 * it draws the request, keeps it with what it drew, and sends it back with the
 * answer; looking it up by request ID when the answer is sent would name
 * whatever holds that ID by then.
 */
export function decisionDigest(event: DecisionRequest): string {
  return createHash("sha256").update(canonicalJson(event), "utf8").digest("base64url");
}

export const decisionDigestSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** The digest of each approval and question a room message asks, live or replayed, oldest first. */
export function requestDigests(message: RoomServerMessage): Array<[DecisionKey, string]> {
  const events = message.type === "agent.event" ? [message.event]
    : message.type === "room.history" ? message.entries.flatMap((entry) => entry.message.type === "agent.event" ? [entry.message.event] : [])
    : [];
  return events.flatMap((event) => event.type === "approval.requested" || event.type === "input.requested" ? [[decisionKey(event), decisionDigest(event)]] : []);
}
