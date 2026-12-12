import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const vscodeMock = vi.hoisted(() => ({ openExternal: vi.fn(), showErrorMessage: vi.fn() }));
vi.mock("vscode", () => ({
  Uri: {
    joinPath: (_base: unknown, ...segments: string[]) => segments.join("/"),
    parse: (value: string) => ({ value }),
  },
  env: { openExternal: vscodeMock.openExternal },
  window: { showErrorMessage: vscodeMock.showErrorMessage },
}));

import { MultiCodeChatView, approvalPatchSource, type ChatActions } from "./chat-view.js";

const actions: ChatActions = {
  back: () => undefined,
  host: () => undefined,
  join: () => undefined,
  stop: () => undefined,
  interrupt: () => undefined,
  undoTurn: () => undefined,
  revertFile: () => undefined,
  acceptFile: () => undefined,
  searchFiles: async () => [],
  submit: () => undefined,
  updateAgentSettings: () => undefined,
  updateQueuedPrompt: () => undefined,
  removeQueuedPrompt: () => undefined,
  steerQueuedPrompt: () => undefined,
  setAgentMode: () => undefined,
  setRole: () => undefined,
  approve: () => undefined,
  answer: () => undefined,
  copyInvite: () => undefined,
  openOutput: () => undefined,
  reviewChanges: () => undefined,
  openChangedFile: () => undefined,
  openWorkspaceFile: () => undefined, openPullRequest: () => undefined, setPromptLimit: () => undefined,
};

describe("MultiCodeChatView", () => {
  it("loads the bundled webview script under the page's nonce", () => {
    const view = new MultiCodeChatView({} as never, actions);
    const html = (view as unknown as {
      html(webview: { cspSource: string; asWebviewUri(uri: unknown): string }): string;
    }).html({
      cspSource: "vscode-webview:",
      asWebviewUri: (uri) => `vscode-webview:/${String(uri)}`,
    });
    const nonce = /script-src 'nonce-([^']+)'/.exec(html)?.[1];
    expect(nonce).toBeDefined();
    expect(html).toContain(`<script nonce="${nonce}" src="vscode-webview:/dist/webview/chat.js"></script>`);
    expect(html).toContain('data-logo="vscode-webview:/media/multicode-square.svg"');
  });

  it("opens scheme-less workspace links in the editor and web links externally", async () => {
    const opened: string[] = [];
    const view = new MultiCodeChatView({} as never, { ...actions, openWorkspaceFile: (reference) => { opened.push(reference); } });
    const receive = (view as unknown as { receive(message: unknown): Promise<void> }).receive.bind(view);
    await receive({ type: "openLink", href: "src/view.ts#L12C4" });
    await receive({ type: "openLink", href: "/repo/src/view.ts:8" });
    await receive({ type: "openLink", href: "package.json:12" });
    await receive({ type: "openLink", href: "https://example.com" });
    expect(opened).toEqual(["src/view.ts#L12C4", "/repo/src/view.ts:8", "package.json:12"]);
    expect(vscodeMock.openExternal).toHaveBeenCalledWith({ value: "https://example.com" });
  });

  it("forwards the acknowledgement for a request the user couldn't see all of, only on an accept", async () => {
    const approve = vi.fn();
    const view = new MultiCodeChatView({} as never, { ...actions, approve });
    const receive = (view as unknown as { receive(message: unknown): Promise<void> }).receive.bind(view);
    await receive({ type: "approval", requestId: 7, decision: "accept", acknowledgeTruncated: true });
    await receive({ type: "approval", requestId: 8, decision: "accept" });
    await receive({ type: "approval", requestId: 9, decision: "decline", acknowledgeTruncated: true });
    await receive({ type: "approval", requestId: 10, decision: "accept", acknowledgeTruncated: "yes" });
    await receive({ type: "approval", requestId: 11, decision: "accept", scope: "session" });
    await receive({ type: "approval", requestId: 12, decision: "accept", scope: "session", acknowledgeTruncated: true });
    await receive({ type: "approval", requestId: 13, decision: "decline", scope: "session" });
    await receive({ type: "approval", requestId: 14, decision: "accept", scope: "forever" });
    expect(approve.mock.calls).toEqual([[7, "accept", { acknowledgeTruncated: true }], [8, "accept"], [9, "decline"], [10, "accept"],
      [11, "accept", { scope: "session" }], [12, "accept", { acknowledgeTruncated: true, scope: "session" }], [13, "decline"], [14, "accept"]]);
  });

  it("reports a failed host action and resets the approval-mode picker", async () => {
    const posted: unknown[] = [];
    const view = new MultiCodeChatView({} as never, { ...actions, setAgentMode: () => Promise.reject(new Error("mode failed")) });
    (view as unknown as { view: unknown }).view = { webview: { postMessage: (message: unknown) => { posted.push(message); return Promise.resolve(true); } } };
    await (view as unknown as { receive(message: unknown): Promise<void> }).receive({ type: "agentMode", mode: "auto-edit" });
    expect(vscodeMock.showErrorMessage).toHaveBeenCalledWith("MultiCode: mode failed");
    expect(posted).toContainEqual({ type: "actionFailed", action: "agentMode" });
  });

  it("posts every file-change variant of a typed approval, with Codex patches rendered by the diff renderer", () => {
    const posted: Array<{ type: string; state?: { timeline: Array<Record<string, unknown>> } }> = [];
    const view = new MultiCodeChatView({} as never, actions);
    (view as unknown as { view: unknown }).view = { webview: { postMessage: (message: never) => { posted.push(JSON.parse(JSON.stringify(message))); return Promise.resolve(true); } } };
    view.start("host");
    const files = [
      { path: "new.ts", change: "create", content: "line 1\nline 2" },
      { path: "old.ts", change: "overwrite", content: "x" },
      { path: "a.ts", change: "edit", edits: [{ oldText: "a", newText: "b", replaceAll: true }] },
      { path: "n.ipynb", change: "notebook-cell", cellId: "c1", editMode: "insert", source: "print(1)" },
      { path: "p.ts", change: "patch", operation: "update", diff: "@@ -1 +1 @@\n-old\n+new", movePath: "q.ts" },
      { path: "added.ts", change: "patch", operation: "add", diff: "hello\n" },
      { path: "blob.bin", change: "binary-delta", bytes: 12 },
    ];
    view.handle({ type: "agent.event", event: { type: "approval.requested", requestId: 1, approvalKind: "item/fileChange/requestApproval", details: {}, request: { kind: "file-change", title: "Allow Codex to change files?", files: files as never } } });
    const item = posted.at(-1)?.state?.timeline.find((entry) => entry.id === "approval:1");
    expect((item?.approval as { files: unknown }).files).toEqual([...files.slice(0, 6), { path: "blob.bin", change: "unknown" }]);
    const html = item?.diffHtml as string;
    expect(html.match(/class="diff-file-heading">([^<]*)</g)).toEqual(['class="diff-file-heading">q.ts<', 'class="diff-file-heading">added.ts<']);
    expect(html).toContain('<div class="diff-line diff-delete"><span class="diff-marker">−</span><span class="diff-gutter">1</span>');
    expect(html).toContain('<div class="diff-line diff-add"><span class="diff-marker">+</span><span class="diff-gutter"></span><span class="diff-gutter">1</span><code>hello</code>');
    expect(html).not.toContain("blob.bin");
    // Settled, the patch is no longer rendered.
    view.handle({ type: "agent.event", event: { type: "approval.resolved", requestId: 1, decision: "accept", actorName: "Ana" } });
    const settled = posted.at(-1)?.state?.timeline.find((entry) => entry.id === "approval:1");
    expect(settled).toMatchObject({ status: "approved", approval: { actorName: "Ana" } });
    expect(settled?.diffHtml).toBeUndefined();
  });

  it("builds a unified diff from approval patches, adding a hunk where Codex sent bare content", () => {
    expect(approvalPatchSource([
      { path: "gone.ts", change: "patch", operation: "delete", diff: "a\nb\n" },
      { path: "empty.ts", change: "patch", operation: "add", diff: "" },
      { path: "x.ts", change: "create", content: "c" },
    ])).toBe("diff --git a/gone.ts b/gone.ts\n@@ -1,2 +0,0 @@\n-a\n-b");
    expect(approvalPatchSource(undefined)).toBe("");
    // A new file whose content looks like a hunk is still shown as added lines.
    expect(approvalPatchSource([{ path: "fix.patch", change: "patch", operation: "add", diff: "@@ -1 +1 @@\n-a" }])).toBe("diff --git a/fix.patch b/fix.patch\n@@ -0,0 +1,2 @@\n+@@ -1 +1 @@\n+-a");
  });

  it("ships a syntactically valid webview bundle", () => {
    // Built by `npm run build`, which `npm test` runs first.
    const bundle = readFileSync(path.resolve(__dirname, "../dist/webview/chat.js"), "utf8");
    expect(() => new Function(bundle)).not.toThrow();
  });
});
