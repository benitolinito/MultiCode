import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
  Uri: {
    joinPath: (_base: unknown, ...segments: string[]) => segments.join("/"),
  },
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

  it("ships a syntactically valid webview bundle", () => {
    // Built by `npm run build`, which `npm test` runs first.
    const bundle = readFileSync(path.resolve(__dirname, "../dist/webview/chat.js"), "utf8");
    expect(() => new Function(bundle)).not.toThrow();
  });
});
