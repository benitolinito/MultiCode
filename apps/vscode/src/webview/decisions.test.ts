// @vitest-environment happy-dom
import { beforeAll, describe, expect, it } from "vitest";
import type { WebviewTimelineItem } from "../webview-protocol.js";

const posted: unknown[] = [];
let renderApproval: typeof import("./decisions.js").renderApproval;
let state: typeof import("./state.js").state;

beforeAll(async () => {
  // The webview's VS Code handle, before vscode-api.ts acquires it.
  (globalThis as { acquireVsCodeApi?: unknown }).acquireVsCodeApi = () => ({ postMessage: (message: unknown) => posted.push(message), getState: () => undefined, setState: () => undefined });
  ({ renderApproval } = await import("./decisions.js"));
  ({ state } = await import("./state.js"));
});

const item = (approval: Record<string, unknown>): WebviewTimelineItem => ({
  id: "approval:7", kind: "approval", text: "", timestamp: "2026-01-01T00:00:00Z", status: "pending",
  approval: { requestId: 7, approvalKind: "item/commandExecution/requestApproval", kind: "command", heading: "Run this command?", isPlan: false, truncated: false, command: "ls -la", cwd: "/w", ...approval },
} as WebviewTimelineItem);
const sessionOption = { id: "accept-session", decision: "accept", label: "Allow for this session", description: "This exact command in /w, until the session ends or the host revokes it" };
const buttons = (card: HTMLElement) => [...card.querySelectorAll("button")] as HTMLButtonElement[];

describe("renderApproval's session grant", () => {
  it("adds 'Allow for session' when the host offers it, with what it covers as the tooltip", () => {
    state.canApprove = true;
    posted.length = 0;
    const card = renderApproval(item({ sessionOption }), false);
    expect(buttons(card).map((button) => button.textContent)).toEqual(["Allow", "Allow for session", "Deny", "Stop turn"]);
    const session = buttons(card)[1] as HTMLButtonElement;
    expect(session.title).toContain("This exact command in /w");
    session.click();
    expect(posted).toEqual([{ type: "approval", requestId: 7, decision: "accept", scope: "session" }]);
    expect(buttons(renderApproval(item({}), false)).map((button) => button.textContent)).toEqual(["Allow", "Deny", "Stop turn"]);
  });

  it("asks twice, and acknowledges, for a cut request", () => {
    state.canApprove = true;
    posted.length = 0;
    const session = buttons(renderApproval(item({ sessionOption, truncated: true }), false))[1] as HTMLButtonElement;
    expect(session.textContent).toBe("Allow for session without seeing all…");
    session.click();
    expect(posted).toEqual([]);
    session.click();
    expect(posted).toEqual([{ type: "approval", requestId: 7, decision: "accept", acknowledgeTruncated: true, scope: "session" }]);
  });
});
