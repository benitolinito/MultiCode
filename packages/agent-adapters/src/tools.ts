import path from "node:path";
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

/**
 * A path as the room sees it: relative to the workspace when it is lexically inside `cwd`, otherwise as given;
 * a relative path always uses `/` separators. The room and its clients (on any OS) compare and display these,
 * and build `diff --git a/<path>` headers from them, so a Windows host must send `src/a.ts`, not `src\a.ts`.
 * `paths` is the path module, injectable so tests exercise the Windows rules on any OS.
 */
export function roomPath(cwd: string | undefined, filePath: string, paths: typeof path.posix = path): string {
  const slashed = (relative: string) => paths.sep === "/" ? relative : relative.split(paths.sep).join("/");
  if (!paths.isAbsolute(filePath)) return slashed(filePath);
  if (!cwd) return filePath;
  const relative = paths.relative(cwd, filePath);
  if (!relative || relative === ".." || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative)) return filePath;
  return slashed(relative);
}
