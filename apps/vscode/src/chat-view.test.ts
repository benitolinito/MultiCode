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

const renderers = vi.hoisted(() => ({ markdown: vi.fn<(source: string) => void>(), diff: vi.fn<(source: string) => void>() }));
vi.mock("./markdown.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./markdown.js")>();
  return { ...actual, renderChatMarkdown: (source: string) => { renderers.markdown(source); return actual.renderChatMarkdown(source); } };
});
vi.mock("./syntax-highlight.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./syntax-highlight.js")>();
  return { ...actual, renderWorkspaceDiff: (source: string, maxLines?: number) => { renderers.diff(source); return actual.renderWorkspaceDiff(source, maxLines); } };
});

import { MultiCodeChatView, approvalPatchSource, type ChatActions } from "./chat-view.js";

const actions: ChatActions = {
  back: () => undefined,
  resumeQueue: () => undefined,
  revokeGrants: () => undefined,
  host: () => undefined,
  join: () => undefined,
  stop: () => undefined,
  interrupt: () => undefined,
  undoTurn: () => undefined,
  rewindTurn: () => undefined,
  rewindToPrompt: () => undefined,
  revertFile: () => undefined,
  revertHunk: () => undefined,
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
  saveTranscript: () => undefined,
  openOutput: () => undefined,
  reviewChanges: () => undefined,
  openChangedFile: () => undefined,
  openWorkspaceFile: () => undefined, openPullRequest: () => undefined, setPromptLimit: () => undefined, setSpendLimit: () => undefined, allowNewcomers: () => undefined, handOff: () => undefined, cancelHandoff: () => undefined, acceptHandoff: () => undefined, declineHandoff: () => undefined,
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

  it("styles the page from its stylesheet alone, with no inline styles allowed", () => {
    const fakeView = { webview: { cspSource: "vscode-webview:", html: "", options: {} as unknown, asWebviewUri: (uri: unknown) => `vscode-webview:/${String(uri)}`, onDidReceiveMessage: () => ({ dispose: () => undefined }), postMessage: () => Promise.resolve(true) }, onDidDispose: () => ({ dispose: () => undefined }) };
    new MultiCodeChatView({} as never, actions).resolveWebviewView(fakeView as never);
    const html = fakeView.webview.html;
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)?.[1] ?? "";
    expect(csp.split("; ").find((directive) => directive.startsWith("style-src"))).toBe("style-src vscode-webview:");
    expect(html).toContain('<link rel="stylesheet" href="vscode-webview:/dist/webview/chat.css">');
    expect(html).not.toMatch(/<style|\sstyle=/);
    // The webview reads only the bundle's folder and the logo's.
    expect(fakeView.webview.options).toEqual({ enableScripts: true, localResourceRoots: ["dist/webview", "media"] });
  });

  it("writes the header's icons with the webview's own markup", async () => {
    const { iconMarkup } = await import("./webview/icons.js");
    const view = new MultiCodeChatView({} as never, actions);
    const html = (view as unknown as { html(webview: { cspSource: string; asWebviewUri(uri: unknown): string }): string }).html({ cspSource: "vscode-webview:", asWebviewUri: String });
    for (const name of ["back", "invite", "more", "search", "logs", "stop", "up", "down", "x", "mention", "slash", "gauge", "send"]) expect(html, name).toContain(iconMarkup(name));
    expect(iconMarkup("stop")).toContain('<rect x="4.5" y="4.5" width="7" height="7" rx="1.25"/>');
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

  it("ignores webview fields of the wrong type instead of failing on them", async () => {
    const calls: unknown[][] = [];
    const record = (name: string) => (...args: unknown[]) => { calls.push([name, ...args]); };
    const view = new MultiCodeChatView({} as never, {
      ...actions, join: record("join"), undoTurn: record("undoTurn"), rewindTurn: record("rewindTurn"), rewindToPrompt: record("rewindToPrompt"),
      revertFile: record("revertFile"), acceptFile: record("acceptFile"), openChangedFile: record("openChangedFile"), answer: record("answer"),
      submit: record("submit"), updateAgentSettings: record("updateAgentSettings"), updateQueuedPrompt: record("updateQueuedPrompt"),
      removeQueuedPrompt: record("removeQueuedPrompt"), steerQueuedPrompt: record("steerQueuedPrompt"),
    });
    const receive = (view as unknown as { receive(message: unknown): Promise<void> }).receive.bind(view);
    vscodeMock.showErrorMessage.mockClear();
    for (const message of [
      { type: "join", token: 42 }, { type: "undoTurn", turnId: 7 }, { type: "rewindTurn", turnId: { id: "t" } }, { type: "rewindToPrompt", promptId: ["p"] },
      { type: "revertFile", file: 1 }, { type: "acceptFile", file: true }, { type: "openChangedFile", file: {} }, { type: "openLink", href: 5 },
      { type: "input", requestId: 3, answers: null }, { type: "submit", text: 9 }, { type: "agentSettings", model: 1, effort: "high" },
      { type: "queueUpdate", promptId: 2, text: "x" }, { type: "queueRemove", promptId: 2 }, { type: "queueSteer", promptId: false },
    ]) await receive(message);
    expect(vscodeMock.showErrorMessage).not.toHaveBeenCalled();
    expect(calls).toEqual([["join", undefined]]);
  });

  it("still passes well-formed webview fields on, trimmed where they were before", async () => {
    const calls: unknown[][] = [];
    const record = (name: string) => (...args: unknown[]) => { calls.push([name, ...args]); };
    const view = new MultiCodeChatView({} as never, { ...actions, join: record("join"), undoTurn: record("undoTurn"), rewindToPrompt: record("rewindToPrompt"), submit: record("submit"), updateQueuedPrompt: record("updateQueuedPrompt") });
    const receive = (view as unknown as { receive(message: unknown): Promise<void> }).receive.bind(view);
    await receive({ type: "join", token: "  abc.def  " });
    await receive({ type: "join", token: "   " });
    await receive({ type: "undoTurn", turnId: "turn-1" });
    await receive({ type: "undoTurn", turnId: "" });
    await receive({ type: "rewindToPrompt", promptId: "p1" });
    await receive({ type: "submit", text: " fix it ", model: " gpt ", effort: "" });
    await receive({ type: "queueUpdate", promptId: "q1", text: " later ", effort: "high" });
    expect(calls).toEqual([["join", "abc.def"], ["join", undefined], ["undoTurn", "turn-1"], ["rewindToPrompt", "p1"], ["submit", "fix it", { model: "gpt" }], ["updateQueuedPrompt", "q1", "later", { effort: "high" }]]);
  });

  it("names files and queued prompts exactly, with the space at either end that tells them from others", async () => {
    const calls: unknown[][] = [];
    const record = (name: string) => (...args: unknown[]) => { calls.push([name, ...args]); };
    const view = new MultiCodeChatView({} as never, { ...actions, revertFile: record("revertFile"), revertHunk: record("revertHunk"), acceptFile: record("acceptFile"), openChangedFile: record("openChangedFile"), removeQueuedPrompt: record("removeQueuedPrompt"), steerQueuedPrompt: record("steerQueuedPrompt") });
    const receive = (view as unknown as { receive(message: unknown): Promise<void> }).receive.bind(view), hunk = "h".repeat(22);
    for (const type of ["revertFile", "acceptFile", "openChangedFile"]) await receive({ type, file: "app.ts " });
    await receive({ type: "revertHunk", file: " app.ts", hunk });
    for (const type of ["queueRemove", "queueSteer"]) await receive({ type, promptId: "p1 " });
    expect(calls).toEqual([["revertFile", "app.ts "], ["acceptFile", "app.ts ", {}], ["openChangedFile", "app.ts "], ["revertHunk", " app.ts", hunk], ["removeQueuedPrompt", "p1 "], ["steerQueuedPrompt", "p1 "]]);
  });

  it("shows the rest of the room when one item can't be rendered", async () => {
    const markdown = await import("./markdown.js");
    const broken = vi.spyOn(markdown, "renderChatMarkdown").mockImplementation(() => { throw new Error("no"); });
    const posted: Array<{ type: string; state?: { timeline: Array<{ text: string; markdownHtml?: string }> } }> = [];
    const view = new MultiCodeChatView({} as never, actions);
    Object.assign(view, { view: { webview: { postMessage: (message: never) => { posted.push(message); return Promise.resolve(true); } } } });
    try {
      view.handle({ type: "prompt.started", prompt: { promptId: "p1", participantId: "a", participantName: "Ada", text: "a <b>", submittedAt: "2026-01-01T00:00:00.000Z" } });
      (view as unknown as { publish(): void }).publish();
    } finally { broken.mockRestore(); }
    expect(posted.flatMap((message) => message.state?.timeline ?? [])).toContainEqual(expect.objectContaining({ text: "a <b>", markdownHtml: "<pre>a &lt;b&gt;</pre>" }));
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

  it("hands the room to the People panel's connections only when they look like ids, and shows a handoff to the side it concerns", async () => {
    const handOff = vi.fn();
    const posted: Array<{ type: string; state?: Record<string, unknown> }> = [];
    const view = new MultiCodeChatView({} as never, { ...actions, handOff });
    (view as unknown as { view: unknown }).view = { webview: { postMessage: (message: never) => { posted.push(JSON.parse(JSON.stringify(message))); return Promise.resolve(true); } } };
    const receive = (view as unknown as { receive(message: unknown): Promise<void> }).receive.bind(view);
    await receive({ type: "handOff", participantIds: ["grace", 7, " "] });
    await receive({ type: "handOff" });
    expect(handOff.mock.calls).toEqual([[["grace"]], []]);

    const latest = () => posted.filter((message) => message.type === "state").at(-1)?.state;
    view.start("host");
    view.setHandoff({ handoffTo: "Grace", handoffOffer: { from: "Ada" } });
    expect(latest()).toMatchObject({ handoffTo: "Grace" });
    expect(latest()).not.toHaveProperty("handoffOffer");
    view.start("join");
    expect(latest()).not.toHaveProperty("handoffTo");
    view.setHandoff({ handoffOffer: { from: "Ada" } });
    expect(latest()).toMatchObject({ handoffOffer: { from: "Ada" } });
    view.stopped();
    expect(latest()).not.toHaveProperty("handoffOffer");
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
    const show = () => (view as unknown as { publish(): void }).publish();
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
    show();
    const item = posted.at(-1)?.state?.timeline.find((entry) => entry.id === "approval:1");
    expect((item?.approval as { files: unknown }).files).toEqual([...files.slice(0, 6), { path: "blob.bin", change: "unknown" }]);
    const html = item?.diffHtml as string;
    expect(html.match(/class="diff-file-heading">([^<]*)</g)).toEqual(['class="diff-file-heading">q.ts<', 'class="diff-file-heading">added.ts<']);
    expect(html).toContain('<div class="diff-line diff-delete"><span class="diff-marker">−</span><span class="diff-gutter">1</span>');
    expect(html).toContain('<div class="diff-line diff-add"><span class="diff-marker">+</span><span class="diff-gutter"></span><span class="diff-gutter">1</span><code>hello</code>');
    expect(html).not.toContain("blob.bin");
    // Settled, the patch is no longer rendered.
    view.handle({ type: "agent.event", event: { type: "approval.resolved", requestId: 1, decision: "accept", actorName: "Ana" } });
    show();
    const settled = posted.at(-1)?.state?.timeline.find((entry) => entry.id === "approval:1");
    expect(settled).toMatchObject({ status: "approved", approval: { actorName: "Ana" } });
    expect(settled?.diffHtml).toBeUndefined();
  });

  it("renders and posts an unchanged timeline item once, however many messages publish after it, until the webview reloads", async () => {
    const posted: Array<{ type: string; state?: { timeline: Array<Record<string, unknown>> } }> = [];
    const view = new MultiCodeChatView({} as never, actions);
    (view as unknown as { view: unknown }).view = { webview: { postMessage: (message: never) => { posted.push(message); return Promise.resolve(true); } } };
    view.start("host");
    const show = () => (view as unknown as { publish(): void }).publish();
    const text = "```js\n" + "a ".repeat(29_995) + "\n```";
    view.handle({ type: "prompt.started", prompt: { promptId: "p1", participantId: "guest", participantName: "Grace", text, submittedAt: new Date().toISOString() } });
    view.handle({ type: "agent.event", event: { type: "turn.started", threadId: "t", turnId: "turn" } });
    const diff = "diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-old\n+new";
    view.handle({ type: "workspace.diff", diff: { revision: "turn", text: diff, truncated: false, createdAt: new Date(0).toISOString(), additions: 1, deletions: 1, files: [{ path: "a.ts", additions: 1, deletions: 1 }] } });
    show();
    renderers.markdown.mockClear();
    renderers.diff.mockClear();
    for (let delta = 0; delta < 20; delta += 1) {
      view.handle({ type: "agent.event", event: { type: "agent.message.delta", threadId: "t", turnId: "turn", itemId: "m", text: "ok " } });
      show();
    }
    // Only the growing reply renders again; the prompt and the diff come from the cache.
    expect(renderers.markdown.mock.calls.map(([source]) => source)).toEqual(Array.from({ length: 20 }, (_, index) => "ok ".repeat(index + 1)));
    expect(renderers.diff).not.toHaveBeenCalled();
    // Each delta posts only the reply's HTML; the webview keeps what it already holds for the rest.
    const deltas = posted.slice(-20);
    for (const message of deltas) {
      const timeline = message.state?.timeline ?? [];
      expect(timeline.filter((item) => item.markdownHtml !== undefined || item.diffHtml !== undefined).map((item) => item.kind)).toEqual(["assistant"]);
      expect(timeline.find((item) => item.id === "prompt:p1")).toMatchObject({ sameHtml: true, text });
      expect(timeline.find((item) => item.kind === "diff")).toMatchObject({ sameHtml: true });
    }
    const first = posted.find((message) => message.state?.timeline.some((item) => item.id === "prompt:p1"))?.state?.timeline ?? [];
    expect(first.find((item) => item.id === "prompt:p1")?.markdownHtml).toContain('<code class="language-js">a a a');

    // A webview that reloads gets every item's HTML again, from the cache.
    await (view as unknown as { receive(message: unknown): Promise<void> }).receive({ type: "ready" });
    expect(renderers.diff).not.toHaveBeenCalled();
    const timeline = posted.at(-1)?.state?.timeline ?? [];
    expect(timeline.some((item) => item.sameHtml)).toBe(false);
    expect(timeline.find((item) => item.id === "prompt:p1")?.markdownHtml).toContain('<code class="language-js">a a a');
    expect(timeline.find((item) => item.kind === "diff")?.diffHtml).toContain('class="diff-line diff-add"');
  });

  it("shows messages that come faster than they can be shown together, the last ones included", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const posted: Array<{ state?: { timeline: Array<{ kind: string; text: string }> } }> = [];
      const view = new MultiCodeChatView({} as never, actions);
      (view as unknown as { view: unknown }).view = { webview: { postMessage: (message: never) => { posted.push(message); return Promise.resolve(true); } } };
      const delta = () => view.handle({ type: "agent.event", event: { type: "agent.message.delta", threadId: "t", turnId: "turn", itemId: "m", text: "a" } });
      const shown = () => posted.at(-1)?.state?.timeline.find((item) => item.kind === "assistant")?.text.length;
      view.start("join");
      await vi.advanceTimersByTimeAsync(1_000);
      posted.length = 0;
      // The first is shown at once.
      delta();
      expect([posted.length, shown()]).toEqual([1, 1]);
      for (let index = 0; index < 5_000; index += 1) delta();
      expect(posted).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect([posted.length, shown()]).toEqual([2, 5_001]);
      // Nothing is posted once the view is gone.
      delta(); delta();
      view.dispose();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(posted).toHaveLength(3);
    } finally { vi.useRealTimers(); }
  });

  it("puts a rewound prompt back only once the room says the agent forgot its turn", () => {
    const posted: Array<{ type: string; text?: string }> = [];
    const view = new MultiCodeChatView({} as never, actions);
    (view as unknown as { view: unknown }).view = { webview: { postMessage: (message: never) => { posted.push(message); return Promise.resolve(true); } } };
    view.start("join");
    const fills = () => posted.filter((message) => message.type === "fillComposer").map((message) => message.text);
    const applied = (extra: object) => ({ type: "agent.event" as const, event: { type: "workspace.action.applied" as const, action: "undo-turn" as const, actorName: "Ada", turnId: "t1", turnIds: [], paths: [], skipped: [], ...extra } });

    // The agent kept its conversation: the files went back, the prompt does not come back.
    view.refillAfterRewind("t1", "Fix the parser");
    view.handle(applied({ conversationKept: "Claude Code could not resume the conversation at that turn" }));
    // Someone else's rewind of the same turn later is not this one.
    view.handle(applied({ conversation: { turnIds: ["t1", "t2"] } }));
    expect(fills()).toEqual([]);

    view.refillAfterRewind("t1", "Fix the parser");
    view.handle(applied({ turnId: "t0", conversationKept: "unrelated" }));
    view.handle(applied({ conversation: { turnIds: ["t1", "t2"] } }));
    view.handle(applied({ conversation: { turnIds: ["t1"] } }));
    expect(fills()).toEqual(["Fix the parser"]);
  });

  it("builds a unified diff from approval patches, adding a hunk where Codex sent bare content", () => {
    expect(approvalPatchSource([
      { path: "gone.ts", change: "patch", operation: "delete", diff: "a\nb\n" },
      { path: "empty.ts", change: "patch", operation: "add", diff: "" },
      { path: "x.ts", change: "create", content: "c" },
    ])).toBe("diff --git a/gone.ts b/gone.ts\n@@ -1,2 +0,0 @@\n-a\n-b");
    expect(approvalPatchSource(undefined)).toBe("");
    // A name can't end the header line and start another file's.
    expect(approvalPatchSource([{ path: 'a\ndiff --git a/ok b/ok', change: "patch", operation: "delete", diff: "x" }]).split("\n")[0]).toBe('diff --git "a/a\\012diff --git a/ok b/ok" "b/a\\012diff --git a/ok b/ok"');
    // A new file whose content looks like a hunk is still shown as added lines.
    expect(approvalPatchSource([{ path: "fix.patch", change: "patch", operation: "add", diff: "@@ -1 +1 @@\n-a" }])).toBe("diff --git a/fix.patch b/fix.patch\n@@ -0,0 +1,2 @@\n+@@ -1 +1 @@\n+-a");
  });

  it("ships a syntactically valid webview bundle", () => {
    // Built by `npm run build`, which `npm test` runs first.
    const bundle = readFileSync(path.resolve(__dirname, "../dist/webview/chat.js"), "utf8");
    expect(() => new Function(bundle)).not.toThrow();
  });
});
