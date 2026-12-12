import type { ApprovalOption } from "@multicode/protocol";

/**
 * Tool-step helpers shared by the Claude and Codex normalizers, so the same
 * tool reads the same in the room whichever agent ran it.
 */

/** How an MCP (or other namespaced) tool is named in the room: `server · tool`. */
export function mcpDisplayName(server: string, tool: string): string {
  return `${server} · ${tool}`;
}

/** A value as text for a step's output, capped so a large result cannot flood the transcript. */
export function safePreview(value: unknown, maximum = 2_000): string {
  const serialized = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (!serialized) return "";
  return serialized.length > maximum ? `${serialized.slice(0, maximum)}…` : serialized;
}

/** A value as one line of JSON for a step's summary, capped at `maximum` characters. */
export function compactPreview(value: unknown, maximum = 200): string {
  if (value === undefined || value === null) return "";
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  if (!serialized || serialized === "{}" || serialized === "[]") return "";
  return serialized.length > maximum ? `${serialized.slice(0, maximum - 1)}…` : serialized;
}

/** What a plan approval offers, whichever agent proposed the plan. A new array each time, as each event owns its options. */
export const planApprovalOptions = (): ApprovalOption[] => [
  { id: "accept", decision: "accept", label: "Approve plan" }, { id: "decline", decision: "decline", label: "Keep planning" }, { id: "cancel", decision: "cancel", label: "Stop turn" },
];
