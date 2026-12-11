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

import { MultiCodeChatView, type ChatActions } from "./chat-view.js";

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
    expect(approve.mock.calls).toEqual([[7, "accept", { acknowledgeTruncated: true }], [8, "accept"], [9, "decline"], [10, "accept"]]);
  });

  it("reports a failed host action and resets the approval-mode picker", async () => {
    const posted: unknown[] = [];
    const view = new MultiCodeChatView({} as never, { ...actions, setAgentMode: () => Promise.reject(new Error("mode failed")) });
    (view as unknown as { view: unknown }).view = { webview: { postMessage: (message: unknown) => { posted.push(message); return Promise.resolve(true); } } };
    await (view as unknown as { receive(message: unknown): Promise<void> }).receive({ type: "agentMode", mode: "auto-edit" });
    expect(vscodeMock.showErrorMessage).toHaveBeenCalledWith("MultiCode: mode failed");
    expect(posted).toContainEqual({ type: "actionFailed", action: "agentMode" });
  });

  it("ships a syntactically valid webview bundle", () => {
    // Built by `npm run build`, which `npm test` runs first.
    const bundle = readFileSync(path.resolve(__dirname, "../dist/webview/chat.js"), "utf8");
    expect(() => new Function(bundle)).not.toThrow();
  });
});
