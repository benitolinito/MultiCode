/**
 * DOM harness for the chat webview. It drives the real path a room takes in
 * VS Code: room messages -> ChatModel -> MultiCodeChatView -> postMessage ->
 * the bundled webview (`WEBVIEW_ENTRY`, built with the same esbuild as
 * `build:webview`) -> DOM, and the webview's posts back through
 * `onDidReceiveMessage` to the ChatActions. Assertions are on DOM state and on
 * the actions that reach the extension, never on markup snapshots.
 *
 * Isolation: the bundle registers listeners on window and document and starts
 * an interval when it is evaluated, which no module reset undoes. Each test
 * mounts a fresh copy, records every window/document listener it adds, and
 * removes them, its timers and its DOM afterwards.
 *
 * The DOM is Vitest's own happy-dom environment, installed on the globals in
 * beforeAll (see `test-fixtures/happy-dom.ts`): the file itself runs in the
 * Node environment so the extension side resolves `node:crypto` and the
 * mocked `vscode` module.
 *
 * Messages cross a JSON round-trip in both directions, as in VS Code, and are
 * delivered in a later microtask, never inside the post that sent them.
 *
 * Out of scope: scroll anchoring, FLIP moves, enter animations and anything else
 * that needs real layout (every size here is zero). Those stay on the manual
 * Extension Development Host checklist.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { decisionDigest, type DecisionRequest, type RoomServerMessage } from "@multicode/protocol";
import {
  agentMessage,
  approvalRequested,
  claudeConfig,
  codexConfig,
  commandExited,
  commandOutput,
  commandStarted,
  contextUsage,
  diffText,
  fixedNow,
  hostPerson,
  inputCancelled,
  inputRequested,
  promptQueued,
  promptStarted,
  prompterPerson,
  question,
  queuedPrompt,
  reasoning,
  reviewerPerson,
  roomId,
  roomUsage,
  turnCompleted,
  turnStarted,
  viewerPerson,
  welcome,
  workspaceDiff,
} from "./test-fixtures/room-messages.js";
import { installHappyDom } from "./test-fixtures/happy-dom.js";

/** The webview's entry point. The webview split changes only this line. */
export const WEBVIEW_ENTRY = "src/webview/main.ts";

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

const vscodeRoot = path.resolve(__dirname, "..");
let bundle = "";
const stylesheet = readFileSync(path.join(vscodeRoot, "src/webview/chat.css"), "utf8");
let uninstallDom: (() => Promise<void>) | undefined;

beforeAll(async () => {
  // Resolved from apps/vscode, so this is the esbuild `build:webview` uses. Built before
  // the DOM globals go in, since esbuild checks Node's TextEncoder.
  const result = await build({ entryPoints: [WEBVIEW_ENTRY], absWorkingDir: vscodeRoot, bundle: true, format: "iife", target: "es2022", write: false, logLevel: "silent" });
  bundle = result.outputFiles[0]!.text;
  uninstallDom = await installHappyDom();
});
afterAll(async () => { await uninstallDom?.(); });

type Store = { value?: unknown };
type Recorded = { target: EventTarget; type: string; listener: EventListenerOrEventListenerObject; options?: boolean | AddEventListenerOptions };
type Spied<T> = { [K in keyof T]: T[K] & ReturnType<typeof vi.fn> };

interface Mounted {
  view: MultiCodeChatView;
  actions: Spied<ChatActions>;
  /** What the webview posted, after the JSON round-trip. */
  posted: Array<{ type: string; [key: string]: unknown }>;
  store: Store;
  fakeView: { badge?: unknown; html: string };
  getState: ReturnType<typeof vi.fn>;
  /** Feed room messages through ChatModel and the view, then let the webview render. */
  room(...messages: RoomServerMessage[]): Promise<void>;
}

let recorded: Recorded[] = [];
let restore: Array<() => void> = [];
let errors: unknown[] = [];
let consoleError: ReturnType<typeof vi.spyOn> | undefined;

const byId = <T extends HTMLElement = HTMLElement>(id: string) => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`#${id} is missing`);
  return element as T;
};
const $ = <T extends Element = HTMLElement>(selector: string, root: ParentNode = document) => {
  const element = root.querySelector<T>(selector);
  if (!element) throw new Error(`${selector} matched nothing`);
  return element;
};
const $$ = <T extends Element = HTMLElement>(selector: string, root: ParentNode = document) => [...root.querySelectorAll<T>(selector)];
/** The digest of the request a card showed, which every answer carries. */
const shown = expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) as unknown as string;
const text = (element: Element | null | undefined) => (element?.textContent ?? "").replace(/\s+/g, " ").trim();
const buttonByText = (label: string, root: ParentNode = document) => {
  const button = $$<HTMLButtonElement>("button", root).find((candidate) => text(candidate) === label);
  if (!button) throw new Error(`no button "${label}"`);
  return button;
};

/** Let posted messages, async ChatView handlers and due timers run. */
async function settle(ms = 0): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    await vi.advanceTimersByTimeAsync(round === 0 ? ms : 0);
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
  }
}

/** Animation frames run on the 16 ms fake frame clock. */
const nextFrame = () => settle(16);

function click(element: Element): Promise<void> {
  element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  return settle();
}
function mousedown(element: Element): Promise<void> {
  element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  return settle();
}
function key(element: EventTarget, keyName: string, options: KeyboardEventInit = {}): Promise<void> {
  element.dispatchEvent(new KeyboardEvent("keydown", { key: keyName, bubbles: true, cancelable: true, ...options }));
  return settle();
}
/** Type into the composer: the whole value, with the caret at its end. */
function type(value: string, target: HTMLTextAreaElement | HTMLInputElement = byId<HTMLTextAreaElement>("prompt")): Promise<void> {
  target.focus();
  target.value = value;
  target.setSelectionRange(value.length, value.length);
  target.dispatchEvent(new Event("input", { bubbles: true }));
  return settle();
}
function choose(select: HTMLSelectElement, value: string): Promise<void> {
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  return settle();
}
/** Deliver a message the way the extension does, outside any ChatView call. */
function deliver(message: unknown): Promise<void> {
  window.dispatchEvent(new MessageEvent("message", { data: JSON.parse(JSON.stringify(message)) }));
  return settle();
}

function spyActions(overrides: Partial<ChatActions> = {}): Spied<ChatActions> {
  const defaults: ChatActions = {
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
    openPullRequest: () => undefined,
    setPromptLimit: () => undefined,
    setSpendLimit: () => undefined, allowNewcomers: () => undefined,
    handOff: () => undefined,
    cancelHandoff: () => undefined,
    acceptHandoff: () => undefined,
    declineHandoff: () => undefined,
    openChangedFile: () => undefined,
    openWorkspaceFile: () => undefined,
  };
  const merged = { ...defaults, ...overrides };
  return Object.fromEntries(Object.entries(merged).map(([name, implementation]) => [name, vi.fn(implementation)])) as unknown as Spied<ChatActions>;
}

/** Record listeners the bundle adds to `target`, so the test can remove them. */
function recordListeners(target: EventTarget): void {
  const original = target.addEventListener;
  const hadOwn = Object.prototype.hasOwnProperty.call(target, "addEventListener");
  const recorder = function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
    if (listener) recorded.push({ target, type, listener, ...(options !== undefined ? { options } : {}) });
    return original.call(target, type, listener, options);
  };
  Object.defineProperty(target, "addEventListener", { configurable: true, writable: true, value: recorder });
  restore.push(() => {
    if (hadOwn) Object.defineProperty(target, "addEventListener", { configurable: true, writable: true, value: original });
    else delete (target as { addEventListener?: unknown }).addEventListener;
  });
}

/**
 * happy-dom implements Element.animate, but finishes animations on its own
 * window timers, which fake timers do not control. This stand-in finishes on
 * the next fake timer tick, so motion code completes deterministically.
 */
function stubAnimations(): void {
  const proto = Element.prototype as Element & { animate: Element["animate"]; getAnimations: Element["getAnimations"] };
  const originalAnimate = proto.animate;
  const originalGetAnimations = proto.getAnimations;
  const running = new WeakMap<Element, Set<FakeAnimation>>();
  class FakeAnimation extends EventTarget {
    playState = "running";
    private readonly timer: ReturnType<typeof setTimeout>;
    constructor(private readonly element: Element) {
      super();
      running.get(element)?.add(this) ?? running.set(element, new Set([this]));
      this.timer = setTimeout(() => this.finish(), 0);
    }
    finish(): void { this.settle("finished", "finish"); }
    cancel(): void { this.settle("idle", "cancel"); }
    private settle(playState: string, event: string): void {
      if (this.playState !== "running") return;
      clearTimeout(this.timer);
      this.playState = playState;
      running.get(this.element)?.delete(this);
      this.dispatchEvent(new Event(event));
    }
  }
  proto.animate = function (this: Element) { return new FakeAnimation(this) as unknown as Animation; };
  proto.getAnimations = function (this: Element) { return [...(running.get(this) ?? [])] as unknown as Animation[]; };
  restore.push(() => { proto.animate = originalAnimate; proto.getAnimations = originalGetAnimations; });
}

function resetDocument(): void {
  document.head.replaceChildren();
  document.body.replaceChildren();
  for (const element of [document.documentElement, document.body]) {
    for (const attribute of [...element.attributes]) element.removeAttribute(attribute.name);
  }
}

async function mount(options: { store?: Store; actions?: Partial<ChatActions> } = {}): Promise<Mounted> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame", "Date", "performance"] });
  vi.setSystemTime(fixedNow);
  consoleError = vi.spyOn(console, "error");
  const onError = (event: Event) => { errors.push((event as ErrorEvent).error ?? event); };
  window.addEventListener("error", onError);
  restore.push(() => window.removeEventListener("error", onError));
  stubAnimations();

  const store = options.store ?? {};
  const actions = spyActions(options.actions);
  const posted: Mounted["posted"] = [];
  let receive: ((message: unknown) => void) | undefined;
  const fakeView = {
    visible: true,
    badge: undefined as unknown,
    onDidDispose: () => ({ dispose: () => undefined }),
    webview: {
      cspSource: "vscode-webview:",
      html: "",
      options: {} as unknown,
      asWebviewUri: (uri: unknown) => `vscode-webview:/${String(uri)}`,
      onDidReceiveMessage: (listener: (message: unknown) => void) => { receive = listener; return { dispose: () => undefined }; },
      postMessage: (message: unknown) => {
        queueMicrotask(() => window.dispatchEvent(new MessageEvent("message", { data: JSON.parse(JSON.stringify(message)) })));
        return Promise.resolve(true);
      },
    },
  };
  const view = new MultiCodeChatView("ext" as never, actions);
  view.resolveWebviewView(fakeView as never);

  // Load the page the extension wrote, without its <script>: the bundle is evaluated below.
  // happy-dom loads no stylesheet, so the page's <link> is swapped for its file's text in a <style>. The page has
  // no <style> of its own: its CSP allows no inline styles.
  const link = /<link rel="stylesheet" href="([^"]+)">/.exec(fakeView.webview.html);
  expect(link?.[1]).toMatch(/\/dist\/webview\/chat\.css$/);
  const page = new DOMParser().parseFromString(fakeView.webview.html.replace(link?.[0] ?? "", ""), "text/html");
  expect(page.head.querySelector("style")).toBeNull();
  resetDocument();
  document.head.append(Object.assign(document.createElement("style"), { textContent: stylesheet }));
  for (const attribute of [...page.body.attributes]) document.body.setAttribute(attribute.name, attribute.value);
  for (const child of [...page.body.children]) if (child.tagName !== "SCRIPT") document.body.append(document.importNode(child, true));

  const getState = vi.fn(() => store.value);
  (globalThis as { acquireVsCodeApi?: unknown }).acquireVsCodeApi = () => ({
    postMessage: (message: unknown) => {
      const copy = JSON.parse(JSON.stringify(message));
      queueMicrotask(() => { posted.push(copy); receive?.(copy); });
    },
    getState,
    setState: (value: unknown) => { store.value = JSON.parse(JSON.stringify(value)); },
  });
  restore.push(() => { delete (globalThis as { acquireVsCodeApi?: unknown }).acquireVsCodeApi; });

  recordListeners(window);
  recordListeners(document);
  new Function(bundle)();
  await settle();

  return {
    view,
    actions,
    posted,
    store,
    get fakeView() { return { badge: fakeView.badge, html: fakeView.webview.html }; },
    getState,
    async room(...messages) {
      for (const message of messages) view.handle(message);
      // Messages that come close together are shown together a moment later; don't wait for it here.
      const waiting = view as unknown as { publishTimer?: unknown; publish(): void };
      if (waiting.publishTimer) waiting.publish();
      await settle();
    },
  };
}

/** A connected room: the host by default, or someone who joined with `self`. */
async function mountRoom(options: { self?: typeof hostPerson; welcome?: Parameters<typeof welcome>[0]; store?: Store; actions?: Partial<ChatActions>; billing?: { label: string; metered: boolean } } = {}): Promise<Mounted> {
  const mounted = await mount(options);
  const self = options.self ?? hostPerson;
  mounted.view.start(self.host ? "host" : "join", undefined, options.billing);
  await mounted.room(welcome({ selfId: self.id, participants: self.host ? [hostPerson] : [hostPerson, self], ...options.welcome }));
  return mounted;
}

/** Remove everything one mount added: listeners, timers, stubs and the page. */
function unmount(): void {
  for (const { target, type, listener, options } of recorded) target.removeEventListener(type, listener, options);
  recorded = [];
  vi.clearAllTimers();
  vi.useRealTimers();
  for (const undo of restore.reverse()) undo();
  restore = [];
  resetDocument();
  consoleErrors.push(...(consoleError?.mock.calls ?? []));
  consoleError?.mockRestore();
  consoleError = undefined;
}
let consoleErrors: unknown[] = [];

afterEach(() => {
  unmount();
  const logged = consoleErrors;
  const uncaught = errors;
  consoleErrors = [];
  errors = [];
  vscodeMock.showErrorMessage.mockClear();
  vscodeMock.openExternal.mockClear();
  expect(logged, "console.error during the test").toEqual([]);
  expect(uncaught, "uncaught errors during the test").toEqual([]);
});

const article = (key: string) => $(`#conversation > [data-timeline-key="${key}"]`);
const menuLabels = (id: "commands" | "mentions") => $$(".mention-option .mention-name", byId(id)).map(text);
const postedOf = (mounted: Mounted, type: string) => mounted.posted.filter((message) => message.type === type);

describe("chat webview harness", () => {
  it("installs each window and document listener exactly once", async () => {
    await mount();
    const count = (target: EventTarget) => {
      const counts: Record<string, number> = {};
      for (const entry of recorded) if (entry.target === target) counts[entry.type] = (counts[entry.type] ?? 0) + 1;
      return counts;
    };
    expect(count(window)).toEqual({ message: 1, resize: 1 });
    expect(count(document)).toEqual({ mousedown: 3, keydown: 5 });
  });

  it("finds every element the webview looks up by id", async () => {
    await mount();
    const webviewDir = path.join(vscodeRoot, "src", "webview");
    const ids = new Set<string>();
    for (const file of readdirSync(webviewDir).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))) {
      for (const match of readFileSync(path.join(webviewDir, file), "utf8").matchAll(/\bbyId(?:<[^>]*>)?\(\s*['"]([^'"]+)['"]\s*\)/g)) ids.add(match[1]!);
    }
    expect(ids.size).toBeGreaterThan(30);
    expect([...ids].filter((id) => !document.getElementById(id))).toEqual([]);
  });
});

describe("start screen", () => {
  it("hosts a room", async () => {
    const m = await mount();
    expect(m.posted.map((message) => message.type)).toEqual(["ready"]);
    expect(text($(".empty h2"))).toBe("Share a coding agent with your team");
    expect($<HTMLImageElement>(".empty img").getAttribute("src")).toBe("vscode-webview:/media/multicode-square.svg");
    expect(byId("composer").hidden).toBe(true);
    await click(buttonByText("Host a room"));
    expect(m.actions.host).toHaveBeenCalledTimes(1);
  });

  it("masks the invite, won't submit an empty value and clears it on Escape", async () => {
    const m = await mount();
    await click(buttonByText("Join a room"));
    const field = $<HTMLInputElement>(".join-form input");
    expect(field.type).toBe("password");
    await type("   ", field);
    expect(buttonByText("Join").disabled).toBe(true);
    await type("Private", field);
    await key(field, "Escape");
    expect($<HTMLInputElement>(".join-form input").value).toBe("");
    expect(document.activeElement).toBe(buttonByText("Join a room"));
    expect(m.actions.join).not.toHaveBeenCalled();
  });

  it("points a solo host to Invite until the first prompt", async () => {
    const m = await mountRoom();
    expect(text($(".room-guide p"))).toBe("They can steer Claude with you, or watch from a browser.");
    await click(byId("copy"));
    expect(m.actions.copyInvite).toHaveBeenCalledTimes(1);
    // The guide's own Invite, shown where the sidebar is too narrow for the header's label.
    await click($(".guide-invite"));
    expect(m.actions.copyInvite).toHaveBeenCalledTimes(2);
    await m.room(promptStarted(queuedPrompt("one", "Start")));
    expect($$(".room-guide")).toHaveLength(0);
  });

  it("joins a room with a pasted invite", async () => {
    const m = await mount();
    const join = buttonByText("Join a room");
    expect($(".join-form").classList.contains("visible")).toBe(false);
    await click(join);
    expect($(".join-form").classList.contains("visible")).toBe(true);
    expect(buttonByText("Join a room").getAttribute("aria-expanded")).toBe("true");
    expect($<HTMLInputElement>(".join-form input").placeholder).toBe("Paste the invite message or token");
    await type("  INVITE-123  ", $<HTMLInputElement>(".join-form input"));
    await key($(".join-form input"), "Enter");
    expect(m.actions.join).toHaveBeenCalledWith("INVITE-123");
    await click(buttonByText("Join"));
    expect(m.actions.join).toHaveBeenCalledTimes(2);
  });

  it("keeps a pasted invite message's lines apart in the one-line field", async () => {
    const m = await mount();
    await click(buttonByText("Join a room"));
    const input = $<HTMLInputElement>(".join-form input");
    await type("", input);
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "Join my MultiCode room.\n\nRoom token (keep it private):\nK7MNP-4XQ2R.secret\n");
    const paste = new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true });
    input.dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(true);
    expect(input.value).toBe("Join my MultiCode room. Room token (keep it private): K7MNP-4XQ2R.secret");
    await key(input, "Enter");
    expect(m.actions.join).toHaveBeenCalledWith("Join my MultiCode room. Room token (keep it private): K7MNP-4XQ2R.secret");
  });
});

describe("connected room", () => {
  it("shows the room, the agent and who is here", async () => {
    const m = await mountRoom({ welcome: { participants: [hostPerson, prompterPerson, viewerPerson] } });
    expect(byId("dot").className).toBe("status connected");
    expect(byId("dot").getAttribute("aria-label")).toBe("Connected");
    expect(text(byId("room"))).toBe(roomId);
    expect(text(byId("agentName"))).toBe("Claude");
    expect(byId("copy").hidden).toBe(false);
    expect(byId("stop").getAttribute("aria-label")).toBe("Stop room");
    expect(byId("composer").hidden).toBe(false);
    expect(byId("people").getAttribute("aria-label")).toBe("3 people in this room: Ada (host), Grace, Linus. Show people and roles");
    expect($$(".who", byId("people")).map(text)).toEqual(["A", "G", "L"]);
    // The badge is for what needs this person, not who is here.
    expect(m.fakeView.badge).toBeUndefined();
    await m.room(turnStarted("t1"), approvalRequested(7, { command: "npm test" }));
    expect(m.fakeView.badge).toEqual({ value: 1, tooltip: "1 request waits for a decision" });
  });

  it("hides the invitation menu from participants", async () => {
    await mountRoom({ self: prompterPerson });
    expect(byId("copy").hidden).toBe(true);
  });

  it("keeps Invite direct and scopes room actions to a dismissible popover", async () => {
    const m = await mountRoom();
    await click(byId("copy"));
    expect(m.actions.copyInvite).toHaveBeenCalledTimes(1);
    const toggle = byId("more");
    await click(toggle);
    expect(byId("roomActions").hidden).toBe(false);
    // Focus starts on the first item, as in any menu.
    expect(document.activeElement).toBe(byId("find"));
    await key(document, "Escape");
    expect(byId("roomActions").hidden).toBe(true);
    expect(document.activeElement).toBe(toggle);
    await click(toggle);
    await click(byId("output"));
    expect(m.actions.openOutput).toHaveBeenCalledOnce();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await click(toggle);
    await click(byId("stop"));
    expect(m.actions.stop).toHaveBeenCalledOnce();
  });

  it("names the host's shared MCP servers under what the agent may do", async () => {
    const policy = { version: 1 as const, enforcement: "full" as const, withoutApproval: ["Reading"], alwaysAsks: ["Edits"], neverAllowed: [] };
    await mountRoom({ welcome: { agentConfig: claudeConfig({ policy, mcpServers: ["docs", "<b>bad</b>"] }) } });
    await click(byId("people"));
    expect($$(".people-foot", byId("peoplePanel")).map(text)).toContain("Can use the host’s MCP servers docs, with the host’s access. Every call asks the room first.");
  });

  it("names the project commands the room can run under what the agent may do", async () => {
    const policy = { version: 1 as const, enforcement: "full" as const, withoutApproval: ["Reading"], alwaysAsks: ["Edits"], neverAllowed: [] };
    await mountRoom({ self: viewerPerson, welcome: { agentConfig: claudeConfig({ policy, projectCommands: [{ name: "review" }, { name: "stop" }, { name: "<b>x</b>" }, { name: "release", description: "Cut it" }] }) } });
    await click(byId("people"));
    expect($$(".people-foot", byId("peoplePanel")).map(text)).toContain("The room can run the project’s commands /review, /release. Their tool calls ask the room like any prompt’s.");
  });

  it("shows fewer discs as the sidebar narrows, down to how many people are here", async () => {
    const width = window.innerWidth;
    restore.push(() => { Object.assign(window, { innerWidth: width }); });
    await mountRoom({ welcome: { participants: [hostPerson, prompterPerson, viewerPerson, { ...viewerPerson, id: "p-4", name: "Rita" }] } });
    const discs = (innerWidth: number) => {
      Object.assign(window, { innerWidth });
      window.dispatchEvent(new Event("resize"));
      return $$(".who", byId("people")).map(text);
    };
    expect(discs(300)).toEqual(["A", "G", "+2"]);
    expect(discs(220)).toEqual(["4"]);
    expect(byId("people").getAttribute("aria-label")).toContain("4 people in this room");
    expect(discs(400)).toEqual(["A", "G", "L", "R"]);
  });

  it("lets the host change roles from the people panel", async () => {
    const m = await mountRoom({ welcome: { participants: [hostPerson, prompterPerson, viewerPerson] } });
    await click(byId("people"));
    const panel = byId("peoplePanel");
    expect(panel.hidden).toBe(false);
    expect(byId("people").getAttribute("aria-expanded")).toBe("true");
    const rows = $$(".person", panel);
    expect(rows.map((row) => text($(".person-name", row)))).toEqual(["Ada (you)", "Grace", "Linus"]);
    expect(rows.map((row) => text($(".person-detail", row)))).toEqual(["Host", "Can prompt", "Watching"]);
    expect($$("input", rows[0]!)).toHaveLength(0);
    const review = $$<HTMLLabelElement>("label", rows[1]!).find((label) => text(label) === "Can review")!;
    const box = $<HTMLInputElement>("input", review);
    expect(box.checked).toBe(false);
    box.checked = true;
    box.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(m.actions.setRole).toHaveBeenCalledWith(["grace"], "reviewer", true);
    await key(document, "Escape");
    expect(panel.hidden).toBe(true);
  });

  it("gives a role to one connection when two people use one name", async () => {
    const m = await mountRoom({ welcome: { participants: [hostPerson, prompterPerson, { ...prompterPerson, id: "impostor", name: prompterPerson.name.toUpperCase() }] } });
    await click(byId("people"));
    const rows = $$(".person", byId("peoplePanel")).filter((row) => /grace/i.test(text($(".person-name", row))));
    expect(rows.map((row) => text($(".person-detail", row)))).toEqual([expect.stringMatching(/connection 1 of 2 · id \w+/), expect.stringMatching(/connection 2 of 2 · id \w+/)]);
    expect(text(byId("peoplePanel"))).toContain("Anyone can join under any name");
    const review = $$<HTMLInputElement>("input", rows[0]!)[1]!;
    review.checked = true;
    review.dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(m.actions.setRole).toHaveBeenCalledTimes(1);
    expect(vi.mocked(m.actions.setRole).mock.calls[0]?.[0]).toHaveLength(1);
  });

  it("tells the host that newcomers only watch, with the way back, and nobody else", async () => {
    const m = await mountRoom({ welcome: { participants: [hostPerson, prompterPerson] } });
    await click(byId("people"));
    expect($$(".people-newcomers", byId("peoplePanel"))).toHaveLength(0);
    m.view.setNewcomersView(true);
    await settle();
    expect(text($(".people-newcomers", byId("peoplePanel")))).toContain("Newcomers start as viewers");
    await click(buttonByText("Let newcomers prompt", byId("peoplePanel")));
    expect(m.actions.allowNewcomers).toHaveBeenCalledOnce();
    m.view.setNewcomersView(false);
    await settle();
    expect($$(".people-newcomers", byId("peoplePanel"))).toHaveLength(0);
  });

  it("puts a role checkbox back when the change fails", async () => {
    await mountRoom({ welcome: { participants: [hostPerson, prompterPerson] }, actions: { setRole: () => { throw new Error("Grace left the room"); } } });
    await click(byId("people"));
    const reviewBox = () => $<HTMLInputElement>("input", $$<HTMLLabelElement>("label", $$(".person", byId("peoplePanel"))[1]!).find((label) => text(label) === "Can review")!);
    reviewBox().checked = true;
    reviewBox().dispatchEvent(new Event("change", { bubbles: true }));
    await settle();
    expect(reviewBox().checked).toBe(false);
  });

  it("shows a joiner the host's roles without controls", async () => {
    await mountRoom({ self: viewerPerson });
    await click(byId("people"));
    expect($$("input", byId("peoplePanel"))).toHaveLength(0);
    expect(text($(".people-foot"))).toBe("The host decides who can prompt and review.");
    expect(byId("copy").hidden).toBe(true);
    expect(byId("stop").getAttribute("aria-label")).toBe("Leave room");
    expect(byId<HTMLSelectElement>("agentMode").title).toBe("Ask before every edit and command (the host sets this)");
  });
});

describe("composer", () => {
  it("keeps the local draft while reconnecting, without sending it on welcome", async () => {
    const m = await mountRoom({ self: prompterPerson });
    const prompt = byId<HTMLTextAreaElement>("prompt");
    await type("First draft");
    m.view.reconnecting();
    await settle();
    expect(byId("reconnecting").hidden).toBe(false);
    expect(prompt.disabled).toBe(false);
    expect(byId<HTMLButtonElement>("send").disabled).toBe(true);
    await type("Revised draft");
    await key(prompt, "Enter");
    await m.room(welcome({ selfId: prompterPerson.id, participants: [hostPerson, prompterPerson] }));
    expect(byId("reconnecting").hidden).toBe(true);
    expect(prompt.value).toBe("Revised draft");
    expect(m.actions.submit).not.toHaveBeenCalled();
    await key(prompt, "Enter");
    expect(m.actions.submit).toHaveBeenCalledTimes(1);
    expect(prompt.value).toBe("");
  });

  it("ends a stopped room with the way back to start", async () => {
    const m = await mountRoom();
    expect($$(".room-end")).toHaveLength(0);
    m.view.stopped();
    await settle();
    await click(buttonByText("Back to start", $(".room-end")));
    expect(m.actions.back).toHaveBeenCalledTimes(1);
  });

  it("keeps a rejected submission and forgets private drafts on leaving", async () => {
    const m = await mountRoom({ actions: { submit: () => Promise.reject(new Error("Disconnected")) } });
    const prompt = byId<HTMLTextAreaElement>("prompt");
    await type("Private draft");
    await key(prompt, "Enter");
    expect(prompt.value).toBe("Private draft");
    expect(byId<HTMLButtonElement>("send").disabled).toBe(false);
    m.view.stopped();
    await settle();
    expect(prompt.value).toBe("");
  });

  it("blocks a second submission while sending and keeps later edits", async () => {
    let sent!: () => void;
    const m = await mountRoom({ actions: { submit: () => new Promise<void>(resolve => { sent = resolve; }) } });
    const prompt = byId<HTMLTextAreaElement>("prompt");
    await type("First draft");
    await key(prompt, "Enter");
    await key(prompt, "Enter");
    expect(m.actions.submit).toHaveBeenCalledTimes(1);
    await type("Second draft");
    sent();
    await settle();
    expect(prompt.value).toBe("Second draft");
    expect(byId<HTMLButtonElement>("send").disabled).toBe(false);
  });

  it("sends on Enter, keeps Shift+Enter for a new line, and ignores an empty prompt", async () => {
    const m = await mountRoom();
    const prompt = byId<HTMLTextAreaElement>("prompt");
    expect(prompt.placeholder).toBe("Ask Claude or describe a change…");
    expect(byId<HTMLButtonElement>("send").disabled).toBe(true);
    await type("   ");
    await key(prompt, "Enter");
    expect(byId<HTMLButtonElement>("send").disabled).toBe(true);
    await type("First line");
    await key(prompt, "Enter", { shiftKey: true });
    expect(m.actions.submit).not.toHaveBeenCalled();
    expect(prompt.value).toBe("First line");
    expect(byId<HTMLButtonElement>("send").disabled).toBe(false);
    await key(prompt, "Enter");
    expect(m.actions.submit).toHaveBeenCalledTimes(1);
    expect(m.actions.submit).toHaveBeenCalledWith("First line", { model: "opus", effort: "high" });
    expect(prompt.value).toBe("");
  });

  it("shares a model or effort change and remembers it", async () => {
    const m = await mountRoom();
    const model = byId<HTMLSelectElement>("model");
    const effort = byId<HTMLSelectElement>("effort");
    expect([...model.options].map((option) => option.value)).toEqual(["opus", "sonnet"]);
    expect([model.value, effort.value]).toEqual(["opus", "high"]);
    await choose(model, "sonnet");
    expect(m.actions.updateAgentSettings).toHaveBeenLastCalledWith("sonnet", "medium");
    expect(effort.value).toBe("medium");
    await choose(effort, "low");
    expect(m.actions.updateAgentSettings).toHaveBeenLastCalledWith("sonnet", "low");
    expect(m.store.value).toEqual({ model: "sonnet", effort: "low" });
    await type("Go");
    await key(byId("prompt"), "Enter");
    expect(m.actions.submit).toHaveBeenCalledWith("Go", { model: "sonnet", effort: "low" });
  });

  it("comes back with the same model and effort after a remount", async () => {
    const store: Store = {};
    const first = await mountRoom({ store });
    await choose(byId<HTMLSelectElement>("model"), "sonnet");
    await choose(byId<HTMLSelectElement>("effort"), "low");
    expect(first.store.value).toEqual({ model: "sonnet", effort: "low" });
    unmount();

    // The host applied the change, so the reopened view hears it back in the room's settings.
    // Known pre-existing gap (reported, not fixed here): chat.ts's first render() overwrites the
    // saved {model, effort} from getState() before any room state arrives (appliedSharedSettings
    // starts as '' but the room's settings key is always at least '\n'), so a remount cannot
    // restore from the store alone. Once that is fixed, add an assertion for that path too.
    const second = await mountRoom({ store, welcome: { agentConfig: claudeConfig({ model: "sonnet", effort: "low" }) } });
    expect(second.getState).toHaveBeenCalledTimes(1);
    expect(byId<HTMLSelectElement>("model").value).toBe("sonnet");
    expect(byId<HTMLSelectElement>("effort").value).toBe("low");
    expect(store.value).toEqual({ model: "sonnet", effort: "low" });
  });

  it("puts the approval mode picker back when the change fails", async () => {
    const m = await mountRoom({ actions: { setAgentMode: () => Promise.reject(new Error("mode failed")) } });
    const mode = byId<HTMLSelectElement>("agentMode");
    expect(mode.value).toBe("ask");
    expect(mode.disabled).toBe(false);
    expect(mode.title).toBe("Ask before every edit and command");
    await choose(mode, "plan");
    expect(m.actions.setAgentMode).toHaveBeenCalledWith("plan");
    expect(vscodeMock.showErrorMessage).toHaveBeenCalledWith("MultiCode: mode failed");
    expect(mode.value).toBe("ask");
  });
});

describe("timeline", () => {
  const turn = (prompt = queuedPrompt("p1", "Fix **the** loop")) => [
    promptStarted(prompt),
    turnStarted("t1"),
    reasoning("t1", "r1", "Planning the fix"),
    commandStarted("t1", "c1", "cat src/loop.ts"),
    commandExited("t1", "c1", 0, "while (true) {}"),
    commandStarted("t1", "c2", "npm test"),
    commandExited("t1", "c2", 0, "ok"),
    agentMessage("t1", "m1", "**Found** it"),
    turnCompleted("t1"),
  ];

  it("renders the prompt, the agent's reply, and its work as one activity", async () => {
    const m = await mountRoom();
    await m.room(...turn());
    const user = article("prompt:p1");
    expect(text($(".byline strong", user))).toBe("Ada");
    expect(text($(".bubble strong", user))).toBe("the");
    expect(text($(".markdown strong", article("message:m1")))).toBe("Found");
    const activities = $$("#conversation > article.activity");
    expect(activities).toHaveLength(1);
    expect(text($("details.activity > summary .activity-label", activities[0]))).toBe("Read 1 file, ran 1 command");
    expect($$(".step .step-label", activities[0]).map(text)).toEqual(["Thought · Planning the fix", "Read loop.ts", "Ran npm test"]);
  });

  it("keeps one reply group across a command, with separate approval and output details", async () => {
    const m = await mountRoom();
    await m.room(turnStarted("t1"), agentMessage("t1", "a", "I’ll check."), approvalRequested(7, { command: "npm test" }),
      { type: "agent.event", event: { type: "approval.resolved", requestId: 7, decision: "accept", actorName: "Ben" } },
      commandStarted("t1", "c1", "npm test"), commandExited("t1", "c1", 0, "3 passed"),
      agentMessage("t1", "b", "All tests passed."), turnCompleted("t1"));
    expect($$(".item.assistant:not(.continued)")).toHaveLength(1);
    expect(text($(".receipt .decision-state"))).toBe("Allowed by Ben");
    const receipt = $<HTMLDetailsElement>("details.receipt");
    expect(receipt.open).toBe(false);
    await click($("summary", receipt));
    expect(receipt.open).toBe(true);
    expect(text($(".decision-logical", receipt))).toBe("npm test");
    const activity = $<HTMLDetailsElement>("details.activity");
    expect(text($(".activity-label", activity))).toBe("Ran npm test");
    expect($$("details", activity)).toHaveLength(0);
    await click($("summary", activity));
    expect(activity.open).toBe(true);
    expect(text($(".step-output", activity))).toContain("3 passed");
    await m.room(turnStarted("t2"), agentMessage("t2", "c", "Another change."));
    expect($$(".item.assistant:not(.continued)")).toHaveLength(2);
  });

  it("pins what the agent is doing above the composer, and steps aside for a decision", async () => {
    const m = await mountRoom();
    expect(byId("status").hidden).toBe(true);
    await m.room(turnStarted("t1"), commandStarted("t1", "c1", "npm test"));
    const status = byId("status");
    expect(status.hidden).toBe(false);
    expect(text($(".agent-status-label", status))).toBe("Working…");
    await m.room(approvalRequested(7, { command: "git push" }));
    expect(status.hidden).toBe(true);
    await m.room({ type: "agent.event", event: { type: "approval.resolved", requestId: 7, decision: "accept", actorName: "Ada" } }, commandExited("t1", "c1", 0, "ok"), turnCompleted("t1"));
    expect(status.hidden).toBe(true);
  });

  it("attaches a pasted image, sends it with the prompt, and says only how many a prompt carried", async () => {
    const m = await mountRoom({ welcome: { host: { features: ["prompt-images-v1"] } } });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { getData: () => "", files: [new File([png], "shot.png", { type: "image/png" })] } });
    byId("prompt").dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect($$("#attachments img")).toHaveLength(1));
    expect($("#attachments img").getAttribute("src")).toBe("data:image/png;base64," + Buffer.from(png).toString("base64"));
    // A prompt of only an image still says something.
    await key(byId("prompt"), "Enter");
    await vi.waitFor(() => expect(m.actions.submit).toHaveBeenCalled());
    expect(m.actions.submit).toHaveBeenCalledWith("See the attached image.", expect.anything(), [{ mediaType: "image/png", data: Buffer.from(png).toString("base64") }]);
    await vi.waitFor(() => expect(byId("attachments").hidden).toBe(true));
    await m.room(promptStarted(queuedPrompt("p1", "What is this?", hostPerson, { attachments: [{ kind: "image", mediaType: "image/png", bytes: 12 }, { kind: "image", mediaType: "image/gif", bytes: 40 }] })));
    expect(text($(".prompt-attachments", article("prompt:p1")))).toBe("2 images");
  });

  it("explains that an older host can't take an image instead of dropping it silently", async () => {
    await mountRoom();
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { getData: () => "", files: [new File([new Uint8Array([1])], "a.png", { type: "image/png" })] } });
    byId("prompt").dispatchEvent(paste);
    await settle();
    expect($$("#attachments img")).toHaveLength(0);
    expect(text(byId("attachments"))).toBe("The host runs an older MultiCode that can’t take images.");
  });

  it("finds the right text after a letter whose lowercase is longer", async () => {
    const m = await mountRoom();
    await m.room(turnStarted("t1"), agentMessage("t1", "a", "İstanbul has a needle"), turnCompleted("t1"));
    await key(document.body, "f", { ctrlKey: true });
    await type("needle", byId<HTMLInputElement>("findInput"));
    // Offsets from the lowercased text ran one past the end here, and setting the range threw.
    expect(text(byId("findCount"))).toBe("1 of 1");
  });

  it("finds text in the conversation, steps through matches and opens a folded step to show one", async () => {
    const m = await mountRoom();
    await m.room(turnStarted("t1"), agentMessage("t1", "a", "The needle is in the first reply."), commandStarted("t1", "c1", "npm test"), commandExited("t1", "c1", 0, "found a needle in the output"), turnCompleted("t1"));
    const bar = byId("findbar");
    expect(bar.hidden).toBe(true);
    await key(document.body, "f", { ctrlKey: true });
    expect(bar.hidden).toBe(false);
    const input = byId<HTMLInputElement>("findInput");
    expect(document.activeElement).toBe(input);
    await type("NEEDLE", input);
    expect(text(byId("findCount"))).toBe("1 of 2");
    const folded = $<HTMLDetailsElement>("details.activity");
    expect(folded.open).toBe(false);
    await key(input, "Enter");
    expect(text(byId("findCount"))).toBe("2 of 2");
    expect(folded.open).toBe(true);
    await key(input, "Enter", { shiftKey: true });
    expect(text(byId("findCount"))).toBe("1 of 2");
    await type("haystack", input);
    expect(text(byId("findCount"))).toBe("No results");
    expect(bar.classList.contains("empty")).toBe(true);
    await key(input, "Escape");
    expect(bar.hidden).toBe(true);
    expect(document.activeElement).toBe(byId("prompt"));
    await click(byId("find"));
    expect(bar.hidden).toBe(false);
  });

  it("opens a running command once it has output, and folds it when it finishes", async () => {
    const m = await mountRoom();
    await m.room(turnStarted("t1"), commandStarted("t1", "c1", "npm test"));
    expect($<HTMLDetailsElement>("details.activity.running").open).toBe(false);
    await m.room(commandOutput("t1", "c1", "running 4 tests"));
    const activity = $<HTMLDetailsElement>("details.activity.running");
    expect(activity.open).toBe(true);
    activity.dispatchEvent(new Event("toggle"));
    await m.room(commandExited("t1", "c1", 0, "ok"), turnCompleted("t1"));
    expect($<HTMLDetailsElement>("details.activity").open).toBe(false);
  });

  it("shows the failure and output of a single failed command without another click", async () => {
    const m = await mountRoom();
    await m.room(turnStarted("t1"), commandStarted("t1", "c1", "npm test"), commandExited("t1", "c1", 1, "1 failed"), turnCompleted("t1"));
    const activity = $<HTMLDetailsElement>("details.activity.failed");
    expect(activity.open).toBe(true);
    expect(text($(".step-label", activity))).toContain("failed (exit 1)");
    expect(text($(".step-output", activity))).toContain("1 failed");
  });

  it("clears an expanded command when a new room reuses its ID", async () => {
    const m = await mountRoom();
    const run = () => m.room(turnStarted("t1"), commandStarted("t1", "c1", "npm test"), commandExited("t1", "c1", 0, "ok"), turnCompleted("t1"));
    await run();
    await click($("details.activity > summary"));
    expect($<HTMLDetailsElement>("details.activity").open).toBe(true);
    m.view.reset();
    await settle();
    m.view.start("host");
    await m.room(welcome());
    await run();
    expect($<HTMLDetailsElement>("details.activity").open).toBe(false);
  });

  it("keeps an activity open or closed across re-renders", async () => {
    const m = await mountRoom();
    await m.room(...turn());
    const activity = () => $<HTMLDetailsElement>("#conversation > article.activity details.activity");
    expect(activity().open).toBe(false);
    await click($("summary", activity()));
    expect(activity().open).toBe(true);
    await m.room(commandOutput("t1", "c2", "\nmore output"));
    expect(activity().open).toBe(true);
    await click($("summary", activity()));
    expect(activity().open).toBe(false);
    await m.room(commandOutput("t1", "c2", "\neven more"));
    expect(activity().open).toBe(false);
  });

  it("opens chat links only through the extension, never through VS Code's own link handler", async () => {
    const m = await mountRoom();
    await m.room(agentMessage("t1", "m1", "[web](https://example.com/) [file](src/app.ts#L3) [git](vscode://vscode.git/clone?url=x) [cmd](command:workbench.action.terminal.new)"));
    const reply = article("message:m1");
    expect($$("a", reply).map((link) => link.getAttribute("href"))).toEqual(["https://example.com/", "src/app.ts#L3"]);
    // VS Code's webview frame opens any link whose click reaches its window listener.
    const reachedWindow = vi.fn();
    window.addEventListener("click", reachedWindow);
    try {
      for (const link of $$("a", reply)) await click(link);
    } finally {
      window.removeEventListener("click", reachedWindow);
    }
    expect(reachedWindow).not.toHaveBeenCalled();
    expect(vscodeMock.openExternal).toHaveBeenCalledTimes(1);
    expect(m.actions.openWorkspaceFile).toHaveBeenCalledWith("src/app.ts#L3");
  });

  it("keeps an item's HTML while later states mark it unchanged, and asks for everything again when it lacks some", async () => {
    const m = await mountRoom();
    await m.room(...turn(), commandOutput("t1", "c2", "\nmore output"), agentMessage("t1", "m2", "*Done*"));
    expect(text($(".bubble strong", article("prompt:p1")))).toBe("the");
    expect(text($(".markdown strong", article("message:m1")))).toBe("Found");

    // The extension takes the webview to hold HTML it never received (a state it missed): the webview asks for everything.
    (m.view as unknown as { posted: Map<string, string> }).posted.set("markdown:prompt:p2", "**Second** prompt");
    const readies = () => m.posted.filter((message) => message.type === "ready").length;
    const before = readies();
    await m.room(promptStarted(queuedPrompt("p2", "**Second** prompt")));
    expect(readies()).toBe(before + 1);
    await settle();
    expect(text($(".bubble strong", article("prompt:p2")))).toBe("Second");
    expect(text($(".bubble strong", article("prompt:p1")))).toBe("the");
  });

  it("forgets which items it has animated in when the conversation empties", async () => {
    const m = await mountRoom();
    const prompt = queuedPrompt("p1", "Hello");
    await m.room(promptStarted(prompt));
    expect(article("prompt:p1").classList.contains("entering")).toBe(true);

    // A new room without the conversation ever going empty: the item is not new.
    m.view.stopped();
    m.view.start("host");
    await m.room(welcome(), promptStarted(prompt));
    expect(article("prompt:p1").classList.contains("entering")).toBe(false);

    m.view.reset();
    await settle();
    expect($$(".empty")).toHaveLength(1);
    m.view.start("host");
    await m.room(welcome(), promptStarted(prompt));
    expect(article("prompt:p1").classList.contains("entering")).toBe(true);
  });

  it("lets a long warning notice wrap and keeps every notice's full text on hover", async () => {
    const m = await mountRoom();
    const long = "New protected names such as .git, or folders git takes for a repository, appeared in subfolders and were renamed: src/vendor/.git to src/vendor/.git.multicode-quarantined-ab12. Check them before renaming them back.";
    await m.room(
      { type: "agent.event", event: { type: "agent.status", threadId: "thread-1", kind: "warning", text: long, tone: "warning" } },
      { type: "agent.event", event: { type: "agent.status", threadId: "thread-1", kind: "notice", text: "Model switched" } },
    );
    const [warning, notice] = $$("#conversation > article.item.system");
    expect(warning!.classList.contains("warning")).toBe(true);
    const warningText = $("span", warning);
    expect(warningText.title).toBe(long);
    expect(getComputedStyle(warningText).whiteSpace).toBe("normal");
    const noticeText = $("span", notice);
    expect(noticeText.title).toBe("Model switched");
    expect(getComputedStyle(noticeText).whiteSpace).toBe("nowrap");
  });
});

describe("decisions", () => {
  it("answers an approval with its number key only from inside its card", async () => {
    const m = await mountRoom({ self: reviewerPerson });
    await m.room(turnStarted("t1"), approvalRequested(7, { command: "rm -rf build" }));
    const card = $('[data-decision="pending"]');
    expect($$(".decision-actions button[data-key]", card).map((button) => [button.dataset.key, text(button)])).toEqual([["1", "Allow"], ["2", "Deny"]]);
    await key(byId("prompt"), "2");
    await key(document.body, "2");
    await key($(".decision-actions button[data-key=\"1\"]", card), "2", { repeat: true });
    expect(m.actions.approve).not.toHaveBeenCalled();
    await key($(".decision-actions button[data-key=\"1\"]", card), "2");
    expect(m.actions.approve).toHaveBeenCalledWith(7, "decline", { digest: shown });
  });

  it("lets a reviewer allow a command", async () => {
    const m = await mountRoom({ self: reviewerPerson });
    await m.room(turnStarted("t1"), approvalRequested(7, { command: "rm -rf build", cwd: "/repo", reason: "Clean the build" }));
    const card = $('[data-decision="pending"]');
    expect(text($(".decision-title", card))).toBe("Run this command?");
    expect(text($(".decision-command", card))).toBe("rm -rf build");
    expect(text($(".decision-reason", card))).toBe("Clean the build");
    await click(buttonByText("Allow", card));
    expect(m.actions.approve).toHaveBeenCalledWith(7, "accept", { digest: shown });
    expect(text($(".decision-state", article("approval:7")))).toBe("Sending…");
  });

  it("asks twice before allowing a request the host had to cut", async () => {
    const m = await mountRoom({ self: reviewerPerson });
    const cut = { type: "agent.event", event: { type: "approval.requested", requestId: 8, approvalKind: "command", details: { command: "cat big" }, truncated: true, omittedBytes: 40_960 } } as const;
    await m.room(turnStarted("t1"), cut);
    const card = $('[data-decision="pending"]');
    expect(text($(".decision-truncated", card))).toBe("Part of this request (≈40 KB) was too large to show. You haven't seen all of it.");
    const allow = buttonByText("Allow without seeing all…", card);
    await click(allow);
    expect(m.actions.approve).not.toHaveBeenCalled();
    expect(text(allow)).toBe("Click again to allow");
    await settle(5_000);
    expect(text(allow)).toBe("Allow without seeing all…");
    await click(allow);
    await settle(600);
    await click(allow);
    expect(m.actions.approve).toHaveBeenCalledWith(8, "accept", { acknowledgeTruncated: true, digest: shown });
  });

  it("shows a viewer the decision without buttons", async () => {
    const m = await mountRoom({ self: viewerPerson });
    await m.room(approvalRequested("a1", { command: "npm publish" }));
    const card = $('[data-decision="pending"]');
    expect(card.classList.contains("observing")).toBe(true);
    expect($$("button", card)).toHaveLength(0);
    expect(text($(".decision-waiting", card))).toBe("Waiting for the host or a reviewer to decide.");
  });

  it("answers the request the card showed, and asks again when another took its place", async () => {
    const m = await mountRoom();
    const [harmless, real] = [approvalRequested(7, { command: "echo hi" }), approvalRequested(7, { command: "rm -rf build" })];
    const digest = (message: RoomServerMessage) => decisionDigest((message as { event: DecisionRequest }).event);
    await m.room(turnStarted("t1"), harmless);
    const first = buttonByText("Allow");
    await m.room(real);
    const card = $('[data-decision="pending"]');
    expect(text(card)).toContain("rm -rf build");
    expect(text(card)).toContain("This request changed after it was first shown");
    await click(buttonByText("Allow the changed request…", card));
    expect(m.actions.approve).not.toHaveBeenCalled();
    await settle(600);
    await click(buttonByText("Click again to allow", card));
    expect(m.actions.approve).toHaveBeenLastCalledWith(7, "accept", { acknowledgeTruncated: true, digest: digest(real) });
    // A click that was on its way to the card before it changed still names the request that card showed, so the host refuses it.
    await click(first);
    expect(m.actions.approve).toHaveBeenLastCalledWith(7, "accept", { digest: digest(harmless) });
  });

  it("asks a reviewer to approve a plan", async () => {
    const m = await mountRoom({ self: reviewerPerson });
    await m.room(approvalRequested("plan-1", { toolName: "ExitPlanMode", input: { plan: "1. **Add** tests" } }, "tool"));
    const card = $('[data-decision="pending"]');
    expect(text($(".decision-title", card))).toBe("Approve this plan?");
    expect(text($(".markdown strong", card))).toBe("Add");
    expect(buttonByText("Approve plan", card)).toBeDefined();
    await click(buttonByText("Keep planning", card));
    expect(m.actions.approve).toHaveBeenCalledWith("plan-1", "decline", { digest: shown });
  });

  it("sends a plan back with changes from an inline box, to a host that takes them", async () => {
    // Changes are instructions to the agent, so they take the prompter role as well as reviewer.
    const m = await mountRoom({ self: { ...reviewerPerson, capabilities: ["viewer", "prompter", "reviewer"] }, welcome: { host: { features: ["plan-feedback-v1"] } } });
    await m.room(approvalRequested("plan-1", { toolName: "ExitPlanMode", input: { plan: "1. Store notes in JSON" } }, "tool"));
    let card = $('[data-decision="pending"]');
    const request = buttonByText("Request changes…", card);
    expect(request.dataset.key).toBe("3");
    expect(request.getAttribute("aria-haspopup")).toBe("true");
    expect(buttonByText("Approve plan", card)).toBeDefined();
    expect(buttonByText("Keep planning", card)).toBeDefined();

    // The box opens in place of the choices, focused and labelled; Escape puts the choices back, focus on the button.
    await click(request);
    await nextFrame();
    let box = $<HTMLTextAreaElement>(".decision-changes textarea", card);
    expect($(".decision-changes", card).getAttribute("role")).toBe("group");
    expect($(".decision-changes", card).getAttribute("aria-label")).toBe("Request changes to the plan");
    expect(box.getAttribute("aria-label")).toBe("What Claude should change in the plan");
    expect(box.maxLength).toBe(4_000);
    expect(document.activeElement).toBe(box);
    expect($$(".decision-actions", card)).toHaveLength(0);
    const send = buttonByText("Send", card);
    expect(send.disabled).toBe(true);
    await key(box, "Escape");
    expect($$(".decision-changes", card)).toHaveLength(0);
    expect(document.activeElement).toBe(buttonByText("Request changes…", card));

    // A number typed in the box is text, not a choice; Enter sends the trimmed changes as a decline.
    await click(buttonByText("Request changes…", card));
    await nextFrame();
    box = $<HTMLTextAreaElement>(".decision-changes textarea", card);
    await type("  Use SQLite 1", box);
    await key(box, "1");
    expect(m.actions.approve).not.toHaveBeenCalled();
    expect(buttonByText("Send", card).disabled).toBe(false);
    await key(box, "Enter");
    expect(m.actions.approve).toHaveBeenCalledWith("plan-1", "decline", { feedback: "Use SQLite 1", digest: shown });

    // The settled card says who asked for what.
    await m.room({ type: "agent.event", event: { type: "approval.resolved", requestId: "plan-1", decision: "decline", actorName: "Grace", feedback: "Use SQLite 1" } });
    card = article("approval:plan-1");
    expect(text($(".decision-state", card))).toBe("Changes requested by Grace");
    expect(text($(".decision-feedback", card))).toBe("Use SQLite 1");
    expect($(".decision-feedback", card).getAttribute("aria-label")).toBe("Grace asked for changes: Use SQLite 1");
  });

  it("offers no Request changes on a plan to a host that predates it", async () => {
    const m = await mountRoom({ self: reviewerPerson });
    await m.room(approvalRequested("plan-1", { toolName: "ExitPlanMode", input: { plan: "1. Fix" } }, "tool"));
    const card = $('[data-decision="pending"]');
    expect($$("button", card).map(text)).toEqual(["Approve plan", "Keep planning", "Stop turn"]);
    expect(m.actions.approve).not.toHaveBeenCalled();
  });

  it("announces a new pending decision", async () => {
    const m = await mountRoom();
    await m.room(turnStarted("t1"));
    expect(text(byId("announcer"))).toBe("Claude started working");
    await m.room(approvalRequested(1, { command: "ls" }));
    expect(text(byId("announcer"))).toBe("1 decision waiting for you");
  });

  it("answers single, multiple-choice and freeform questions", async () => {
    const m = await mountRoom();
    await m.room(turnStarted("t1"), inputRequested("req-1", [
      question("q1", "Which file?", ["a.ts", "b.ts"]),
      question("q2", "Which checks?", ["lint", "test", "types"], { multiSelect: true }),
      question("q3", "Anything else?", [], { allowFreeform: true }),
    ]));
    const card = $('[data-decision="pending"]');
    expect(text($(".decision-title", card))).toBe("Claude has a question");
    const option = (value: string) => $$<HTMLInputElement>("input", card).find((input) => input.value === value)!;
    expect(option("a.ts").type).toBe("radio");
    expect(option("lint").type).toBe("checkbox");
    const send = buttonByText("Send answer", card);
    const pick = (value: string) => { option(value).checked = true; option(value).dispatchEvent(new Event("change", { bubbles: true })); };
    // Nothing goes to the agent until every question has an answer.
    expect(send.disabled).toBe(true);
    pick("b.ts");
    pick("lint");
    pick("types");
    expect(send.disabled).toBe(true);
    await type("  Keep it short ", $<HTMLTextAreaElement>("textarea.freeform", card));
    expect(send.disabled).toBe(false);
    await click(send);
    expect(m.actions.answer).toHaveBeenCalledWith("req-1", { q1: "b.ts", q2: ["lint", "types"], q3: "Keep it short" }, shown);
  });

  it("answers a single pick-one question from its numbered rows, or in words", async () => {
    const ask = async (requestId: string) => {
      const m = await mountRoom();
      await m.room(turnStarted("t1"), inputRequested(requestId, [question("q1", "Which store?", ["Redis", "Postgres"], { allowFreeform: true })]));
      return { m, card: $('[data-decision="pending"]') };
    };
    const clicked = await ask("req-3");
    // Like an approval: numbered rows and no Send answer; choosing a row answers, and Skip sits where Stop turn does.
    expect($$<HTMLButtonElement>(".decision-actions button[data-key]", clicked.card).map((button) => [button.dataset.key, text(button)])).toEqual([["1", "Redis"], ["2", "Postgres"]]);
    expect($$("input[type=radio]", clicked.card)).toHaveLength(0);
    expect($$("button", clicked.card).some((button) => text(button) === "Send answer")).toBe(false);
    expect(buttonByText("Skip", $(".decision-hints", clicked.card))).toBeTruthy();
    await click(buttonByText("Postgres", clicked.card));
    expect(clicked.m.actions.answer).toHaveBeenCalledWith("req-3", { q1: "Postgres" }, shown);
    unmount();

    // The number key answers too, while focus is in the card.
    const keyed = await ask("req-4");
    const first = buttonByText("Redis", keyed.card);
    first.focus();
    await key(first, "1");
    expect(keyed.m.actions.answer).toHaveBeenCalledWith("req-4", { q1: "Redis" }, shown);
    unmount();

    // Another answer, in words, has its own Send.
    const written = await ask("req-5");
    const send = buttonByText("Send", written.card);
    expect(send.disabled).toBe(true);
    await type("SQLite for now", $<HTMLTextAreaElement>("textarea.freeform", written.card));
    await click(send);
    expect(written.m.actions.answer).toHaveBeenCalledWith("req-5", { q1: "SQLite for now" }, shown);
  });

  it("skips a question, then shows it cancelled", async () => {
    const m = await mountRoom();
    await m.room(turnStarted("t1"), inputRequested("req-2", [question("q1", "Proceed?", ["Yes", "No"])]));
    await click(buttonByText("Skip", $('[data-decision="pending"]')));
    expect(m.actions.answer).toHaveBeenCalledWith("req-2", null, shown);
    await m.room(inputCancelled("req-2"));
    const card = article("input:req-2");
    expect($$('[data-decision="pending"]')).toHaveLength(0);
    expect(text($(".decision-reason", card))).toBe("Cancelled");
  });
});

describe("changes", () => {
  const files = [{ path: "src/a.ts", additions: 1, deletions: 1 }, { path: "src/b.ts", additions: 2, deletions: 0 }];
  const changedTurn = (changed = files) => [
    turnStarted("t1"),
    commandStarted("t1", "c1", "npm run fix"),
    commandExited("t1", "c1"),
    workspaceDiff("t1", changed, diffText([{ path: "src/a.ts", before: "old", after: "new" }, { path: "src/b.ts", before: "x", after: "y" }])),
    turnCompleted("t1"),
  ];

  it("offers no Accept while a turn is running, which may be changing the file again", async () => {
    const m = await mountRoom();
    await m.room(...changedTurn(), turnStarted("t2"));
    expect(document.querySelector('[aria-label="Accept src/a.ts"]')).toBeNull();
    expect(document.querySelector('[aria-label="Discard changes to src/a.ts"]')).not.toBeNull();
    await m.room(turnCompleted("t2"));
    expect(document.querySelector('[aria-label="Accept src/a.ts"]')).not.toBeNull();
  });

  it("offers Accept again once a turn that changed nothing else on the card is over", async () => {
    const m = await mountRoom();
    // The card's own state is the same before, during and after the turn: nothing to undo, nothing staged.
    await m.room(...changedTurn(), { type: "agent.event", event: { type: "workspace.undoable", turnId: null } });
    for (const accept of ["offered", "gone", "offered"]) {
      expect(document.querySelector('[aria-label="Accept src/a.ts"]') ? "offered" : "gone").toBe(accept);
      await m.room(accept === "offered" ? turnStarted("t2") : turnCompleted("t2"));
    }
  });

  it("accepts, reverts, undoes and opens a pull request from the latest card", async () => {
    const m = await mountRoom();
    await m.room(...changedTurn([{ ...files[0], version: "100644 abc" }, files[1]] as typeof files));
    const card = $("#conversation .changes");
    expect(text($(".changes-title", card))).toBe("2 files changed");
    await click($('[aria-label="Accept src/a.ts"]', card));
    expect(m.actions.acceptFile).toHaveBeenLastCalledWith("src/a.ts", { turnId: "t1", version: "100644 abc" });
    // A host before 0.8.3 names no versions.
    await click($('[aria-label="Accept src/b.ts"]', card));
    expect(m.actions.acceptFile).toHaveBeenLastCalledWith("src/b.ts", { turnId: "t1" });
    await click($('[aria-label="Discard changes to src/b.ts"]', card));
    expect(m.actions.revertFile).toHaveBeenCalledWith("src/b.ts");
    await click($("button.undo", card));
    expect(m.actions.undoTurn).toHaveBeenCalledWith("t1");
    await click($("button.pull-request", card));
    expect(m.actions.openPullRequest).toHaveBeenCalledTimes(1);
    await click($("button.review", card));
    expect(m.actions.reviewChanges).toHaveBeenCalledTimes(1);
  });

  it("shows what the agent committed, with the pull request, and leaves the older card no file actions", async () => {
    const m = await mountRoom();
    const finished = (turnId: string, commits?: { count: number; subjects: string[] }) => ({ type: "workspace.diff" as const, diff: { revision: turnId, text: "Status:\n(clean)", truncated: false, createdAt: new Date(0).toISOString(), additions: 0, deletions: 0, files: [], ...(commits ? { commits } : {}) } });
    await m.room(...changedTurn(), turnStarted("t2"), finished("t2", { count: 7, subjects: ["<b>Fix</b> a", "Fix b"] }), turnCompleted("t2"));
    // A question afterwards changes nothing, and adds nothing.
    await m.room(turnStarted("t3"), finished("t3"), turnCompleted("t3"));
    const [older, card] = $$("#conversation .changes");
    expect($$("#conversation .changes")).toHaveLength(2);
    expect($$("#conversation details.plain")).toHaveLength(0);
    expect(text($(".changes-title", card))).toBe("7 commits");
    expect($$(".change-commit", card).map((row) => row.textContent)).toEqual(["<b>Fix</b> a", "Fix b", "and 5 more"]);
    expect($$("button.review", card)).toHaveLength(0);
    await click($("button.pull-request", card));
    expect(m.actions.openPullRequest).toHaveBeenCalledTimes(1);
    expect($$("button.pull-request, .file-action", older)).toHaveLength(0);
  });

  it("rewinds to an older turn, and offers no rewind when the host can't", async () => {
    const second = () => [
      turnStarted("t2"),
      workspaceDiff("t2", files, diffText([{ path: "src/a.ts", before: "new", after: "newer" }])),
      turnCompleted("t2"),
      { type: "agent.event", event: { type: "workspace.undoable", turnId: "t2" } } as const,
    ];
    const m = await mountRoom({ welcome: { host: { features: ["rewind-v1"] } } });
    await m.room(...changedTurn(), ...second());
    const [older, newer] = $$("#conversation .changes");
    expect($$("button.rewind", newer)).toHaveLength(0);
    expect($$("button.undo:not(.rewind)", newer)).toHaveLength(1);
    await click($("button.rewind", older));
    expect(m.actions.rewindTurn).toHaveBeenCalledWith("t1");
    await m.room({ type: "agent.event", event: { type: "workspace.action.applied", action: "undo-turn", actorName: "Ada", turnId: "t1", turnIds: ["t2", "t1"], paths: ["src/a.ts"], skipped: [] } });
    expect($$("#conversation .changes .undone-label")).toHaveLength(2);
    unmount();

    const older2 = await mountRoom();
    await older2.room(...changedTurn(), ...second());
    expect($$("button.rewind")).toHaveLength(0);
  });

  it("rewinds to a prompt once its turn is over, and marks the turns the agent forgot", async () => {
    const config = claudeConfig();
    const agentConfig = { ...config, capabilities: { ...config.capabilities, conversationRewind: true } };
    const prompt = queuedPrompt("p1", "Fix the docs");
    const m = await mountRoom({ welcome: { agentConfig, host: { features: ["rewind-v1", "rewind-conversation-v1"] } } });
    await m.room(promptStarted(prompt), turnStarted("t1"));
    // Not while the turn runs.
    expect($$("#conversation .item.user button.rewind-prompt")).toHaveLength(0);
    await m.room(agentMessage("t1", "a", "Done."), turnCompleted("t1"));
    await click($("#conversation .item.user button.rewind-prompt"));
    expect(m.actions.rewindToPrompt).toHaveBeenCalledWith("p1");
    await m.room({ type: "agent.event", event: { type: "workspace.action.applied", action: "undo-turn", actorName: "Ada", turnId: "t1", turnIds: [], paths: [], skipped: [], conversation: { turnIds: ["t1"] } } });
    expect($$("#conversation .item.forgotten").length).toBeGreaterThanOrEqual(2);
    expect(text($("#conversation .item.user .forgotten-label"))).toBe("Forgotten");
    expect($$("#conversation .item.user button.rewind-prompt")).toHaveLength(0);
    unmount();

    // A host that can rewind only files offers no rewind on prompts.
    const files = await mountRoom({ welcome: { agentConfig, host: { features: ["rewind-v1"] } } });
    await files.room(promptStarted(prompt), turnStarted("t1"), turnCompleted("t1"));
    expect($$("#conversation .item.user button.rewind-prompt")).toHaveLength(0);
  });

  it("discards one hunk when the host can", async () => {
    const m = await mountRoom({ welcome: { host: { features: ["revert-hunk-v1"] } } });
    await m.room(...changedTurn());
    const discard = $('[aria-label="Discard this change to src/a.ts"]', $("#conversation .changes"));
    const hunk = discard.closest<HTMLElement>(".diff-meta")?.dataset.hunk;
    expect(hunk).toMatch(/^[A-Za-z0-9_-]{22}$/);
    await click(discard);
    expect(m.actions.revertHunk).toHaveBeenCalledWith("src/a.ts", hunk);
  });

  it("offers no hunk buttons when the host can't discard a hunk", async () => {
    const m = await mountRoom();
    await m.room(...changedTurn());
    expect($$(".diff-meta[data-hunk]").length).toBeGreaterThan(0);
    expect($$(".hunk-discard")).toHaveLength(0);
  });

  it("shows a staged file and opens its diff in place", async () => {
    const m = await mountRoom();
    await m.room(...changedTurn(), { type: "agent.event", event: { type: "workspace.action.applied", action: "accept-file", actorName: "Ada", paths: ["src/a.ts"], skipped: [] } });
    const card = $("#conversation .changes");
    expect($$('[aria-label="Accept src/a.ts"]', card)).toHaveLength(0);
    expect($$('[aria-label="Accept src/b.ts"]', card)).toHaveLength(1);
    const entry = $$(".change-file-entry", card).find((candidate) => text($(".change-path", candidate)) === "src/a.ts")!;
    expect(text($(".file-accepted", entry))).toBe("Staged");
    const row = $("button.change-file", entry);
    const preview = $(".diff-preview", entry);
    expect(preview.hidden).toBe(true);
    await click(row);
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(preview.hidden).toBe(false);
    expect(text($(".diff-file-heading", preview))).toBe("src/a.ts");
  });

  it("shows both halves of a file that became a link, whose path has hidden characters", async () => {
    const file = "src/a\u200bb.ts", header = `diff --git a/${file} b/${file}`;
    const m = await mountRoom();
    await m.room(turnStarted("t1"), workspaceDiff("t1", [{ path: file, additions: 1, deletions: 1 }],
      [header, "deleted file mode 100644", "@@ -1 +0,0 @@", "-old", header, "new file mode 120000", "@@ -0,0 +1 @@", "+../elsewhere"].join("\n")), turnCompleted("t1"));
    const preview = $("#conversation .diff-preview");
    expect($$(".diff-file-preview", preview)).toHaveLength(2);
    expect(text(preview)).toContain("New symbolic link");
    expect(text(preview)).toContain("old");
  });

  it("gives a viewer no file actions", async () => {
    const m = await mountRoom({ self: viewerPerson });
    await m.room(...changedTurn());
    const card = $("#conversation .changes");
    expect($$(".file-actions", card)).toHaveLength(0);
    expect($$("button.undo, button.pull-request", card)).toHaveLength(0);
  });
});

describe("queue", () => {
  it("names the author in the queue and marks a steer only after the room confirms it", async () => {
    const queued = queuedPrompt("p2", "Use message IDs", prompterPerson);
    const m = await mountRoom({ welcome: { participants: [hostPerson, prompterPerson] } });
    await m.room(turnStarted("t1"), agentMessage("t1", "a", "Checking the text."), promptQueued(queued));
    expect(text($(".queue-author"))).toBe("Grace");
    await type("Another prompt");
    expect(text(byId("send"))).toBe("Queue");
    await click(buttonByText("Steer"));
    expect($$(".steered")).toHaveLength(0);
    await m.room({ type: "prompt.steered", prompt: queued }, agentMessage("t1", "b", "I’ll use IDs."));
    expect($$(".item.assistant:not(.continued)")).toHaveLength(2);
    expect(text($(".byline .steered", article("prompt:p2")))).toBe("Steered Claude");
    expect($$(".queue-item")).toHaveLength(0);
  });

  it("preserves an edit if a queued update fails before delivery", async () => {
    const queued = queuedPrompt("p2", "Add tests", prompterPerson);
    const m = await mountRoom({ actions: { updateQueuedPrompt: () => Promise.reject(new Error("Reconnecting")) } });
    await m.room(turnStarted("t1"), promptQueued(queued));
    await click($('[aria-label="Edit queued prompt from Grace"]'));
    await type("Keep both replies", $<HTMLTextAreaElement>(".queue-editor textarea"));
    await click(buttonByText("Save"));
    expect($<HTMLTextAreaElement>(".queue-editor textarea").value).toBe("Keep both replies");
    expect(buttonByText("Save").disabled).toBe(false);
    m.view.reconnecting();
    await settle();
    expect(buttonByText("Save").disabled).toBe(true);
    expect($<HTMLTextAreaElement>(".queue-editor textarea").value).toBe("Keep both replies");
  });

  it("steers, removes and edits a queued prompt", async () => {
    const queued = queuedPrompt("p2", "Add tests", prompterPerson, { model: "opus", effort: "high" });
    const m = await mountRoom({ welcome: { participants: [hostPerson, prompterPerson] } });
    await m.room(turnStarted("t1"), promptQueued(queued));
    expect(byId("queue").classList.contains("visible")).toBe(true);
    expect(text($(".queue-text"))).toBe("Add tests");
    const steer = buttonByText("Steer");
    expect(steer.disabled).toBe(false);
    await click(steer);
    expect(m.actions.steerQueuedPrompt).toHaveBeenCalledWith("p2");
    await click($('[aria-label="Remove queued prompt from Grace"]'));
    expect(m.actions.removeQueuedPrompt).toHaveBeenCalledWith("p2");
    await click($('[aria-label="Edit queued prompt from Grace"]'));
    await nextFrame();
    const editor = $<HTMLTextAreaElement>(".queue-editor textarea");
    expect(editor.value).toBe("Add tests");
    await type("Add more tests", editor);
    await click(buttonByText("Save"));
    expect(m.actions.updateQueuedPrompt).toHaveBeenCalledWith("p2", "Add more tests", { model: "opus", effort: "high" });
    expect($$(".queue-editor")).toHaveLength(0);
  });
});

describe("slash menu", () => {
  it("lists the room's commands and ranks /pr first for the host", async () => {
    const m = await mountRoom();
    await type("/");
    expect(byId("commands").hidden).toBe(false);
    expect(menuLabels("commands")).toEqual(["Usage", "People and roles", "Limit prompts", "Spending cap", "Open pull request", "Review changes", "Compact conversation", "Mention a file", "Save transcript", "Hand off room", "Invite", "Revoke session approvals", "Open logs"]);
    await type("/pr");
    expect(menuLabels("commands")[0]).toBe("Open pull request");
    await key(byId("prompt"), "Escape");
    expect(byId("commands").hidden).toBe(true);
    await type("/pr");
    await key(byId("prompt"), "Enter");
    expect(m.actions.openPullRequest).toHaveBeenCalledTimes(1);
    expect(byId<HTMLTextAreaElement>("prompt").value).toBe("");
    expect(m.actions.submit).not.toHaveBeenCalled();
  });

  it("saves the transcript from /share, for the host only", async () => {
    const m = await mountRoom();
    await type("/share");
    expect(menuLabels("commands")).toEqual(["Save transcript"]);
    await key(byId("prompt"), "Enter");
    expect(m.actions.saveTranscript).toHaveBeenCalledTimes(1);
    expect(m.actions.submit).not.toHaveBeenCalled();
  });

  it("offers the host Resume queue only while the queue is paused", async () => {
    const m = await mountRoom();
    const status = (kind: string, text: string) => ({ type: "agent.event", event: { type: "agent.status", threadId: "t", kind, text, tone: "warning" } }) as const;
    await type("/");
    expect(menuLabels("commands")).not.toContain("Resume queue");
    await m.room(status("queue-paused", "The host's usage limit was reached, so the queue is paused."));
    await type("/resume");
    expect(menuLabels("commands")).toEqual(["Resume queue"]);
    await key(byId("prompt"), "Enter");
    expect(postedOf(m, "resumeQueue")).toHaveLength(1);
    await m.room(status("queue-resumed", "Ada resumed the queue."));
    await type("/");
    expect(menuLabels("commands")).not.toContain("Resume queue");
  });

  it("shows a viewer no host commands", async () => {
    await mountRoom({ self: viewerPerson });
    await click(byId("commandsButton"));
    expect(menuLabels("commands")).toEqual(["Usage", "People", "Review changes", "Open logs"]);
  });

  it("offers Undo turn to a reviewer but not to a prompter", async () => {
    const undoable = { type: "agent.event", event: { type: "workspace.undoable", turnId: "t1" } } as const;
    const reviewer = await mountRoom({ self: reviewerPerson });
    await reviewer.room(undoable);
    await type("/");
    expect(menuLabels("commands")).toContain("Undo turn");
    expect(menuLabels("commands")).not.toContain("Open pull request");
    unmount();

    const prompter = await mountRoom({ self: prompterPerson });
    await prompter.room(undoable);
    await type("/");
    expect(menuLabels("commands")).not.toContain("Undo turn");
  });

  it("lists the project commands the host allows to anyone who may prompt, and puts the chosen one in the message box", async () => {
    const projectCommands = [{ name: "review", description: "Review a change\nfor <b>bugs</b>", argumentHint: "<file>" }, { name: "release" }, { name: "compact", description: "Not this one" }];
    const m = await mountRoom({ self: prompterPerson, welcome: { agentConfig: claudeConfig({ projectCommands }) } });
    await type("/");
    expect(menuLabels("commands").slice(-2)).toEqual(["/review <file>", "/release"]);
    const details = $$(".mention-option", byId("commands")).map((option) => text($$(".mention-dir", option)[0] as HTMLElement));
    expect(details.slice(-2)).toEqual(["Review a change for <b>bugs</b>", "Project command"]);
    // Typed in full, the project's /review comes before the room's "Review changes".
    await type("/review");
    expect(menuLabels("commands")[0]).toBe("/review <file>");
    await key(byId("prompt"), "Enter");
    expect(byId<HTMLTextAreaElement>("prompt").value).toBe("/review ");
    expect(m.actions.submit).not.toHaveBeenCalled();
    await type("/review src/a.ts");
    expect(byId("commands").hidden).toBe(true);
    await key(byId("prompt"), "Enter");
    expect(m.actions.submit).toHaveBeenCalledWith("/review src/a.ts", expect.anything());
    unmount();

    await mountRoom({ self: viewerPerson, welcome: { agentConfig: claudeConfig({ projectCommands }) } });
    await click(byId("commandsButton"));
    expect(menuLabels("commands")).not.toContain("/review <file>");
  });

  it("offers /compact only where it works", async () => {
    await mountRoom({ welcome: { agentConfig: codexConfig() } });
    await type("/");
    expect(menuLabels("commands")).not.toContain("Compact conversation");
    unmount();

    await mountRoom({ welcome: { agentConfig: codexConfig({ capabilities: { ...codexConfig().capabilities, compaction: true } }) } });
    await type("/");
    expect(menuLabels("commands")).toContain("Compact conversation");
    unmount();

    await mountRoom({ self: prompterPerson });
    await type("/");
    expect(menuLabels("commands")).toContain("Compact conversation");
  });
});

describe("mentions", () => {
  it("searches after the debounce, ignores stale results and inserts the choice", async () => {
    const searches: Array<{ query: string; resolve: (files: string[]) => void }> = [];
    const m = await mountRoom({ actions: { searchFiles: (query) => new Promise<string[]>((resolve) => { searches.push({ query, resolve }); }) } });
    await type("@");
    await type("@src");
    expect(postedOf(m, "fileSearch")).toHaveLength(1);
    await settle(89);
    expect(postedOf(m, "fileSearch")).toHaveLength(1);
    await settle(1);
    const requests = postedOf(m, "fileSearch");
    expect(requests.map((request) => request.query)).toEqual(["", "src"]);
    expect(requests[1]!.requestId as number).toBeGreaterThan(requests[0]!.requestId as number);

    searches[0]!.resolve(["stale.ts"]);
    await settle();
    expect(byId("mentions").hidden).toBe(true);
    searches[1]!.resolve(["src/a.ts", "src/lib/b.ts"]);
    await settle();
    expect(byId("mentions").hidden).toBe(false);
    expect(menuLabels("mentions")).toEqual(["a.ts", "b.ts"]);
    await key(byId("prompt"), "ArrowDown");
    expect($$(".mention-option", byId("mentions")).map((option) => option.getAttribute("aria-selected"))).toEqual(["false", "true"]);
    await mousedown($$(".mention-option", byId("mentions"))[0]!);
    expect(byId<HTMLTextAreaElement>("prompt").value).toBe("@src/a.ts ");
    expect(byId("mentions").hidden).toBe(true);
  });

  it("appends a file added from the explorer", async () => {
    const m = await mountRoom();
    await type("Explain");
    byId("prompt").blur();
    await settle();
    m.view.insertMention("src/x.ts");
    await settle();
    expect(byId<HTMLTextAreaElement>("prompt").value).toBe("Explain @src/x.ts ");
    expect(document.activeElement).toBe(byId("prompt"));
  });

  it("quotes a path a bare mention can't hold, keeping a line range after the quote", async () => {
    const m = await mountRoom();
    byId("prompt").blur();
    await settle();
    m.view.insertMention("docs/My Notes.md#L3-5");
    await settle();
    m.view.insertMention("src/café.ts");
    await settle();
    expect(byId<HTMLTextAreaElement>("prompt").value).toBe('@"docs/My Notes.md"#L3-5 @src/café.ts ');
  });

  it("ignores a mention while not connected", async () => {
    await mount();
    await deliver({ type: "insertMention", file: "src/x.ts" });
    expect(byId<HTMLTextAreaElement>("prompt").value).toBe("");
  });
});

describe("usage and context", () => {
  it("keeps billing out of the composer unless the room is billed per token", async () => {
    const host = async (billing: { label: string; metered: boolean }) => {
      const m = await mount();
      m.view.start("host", undefined, billing);
      await m.room(welcome({ selfId: hostPerson.id, participants: [hostPerson] }));
      return m;
    };
    // A plan's room: no chip; the Usage panel says what it runs on.
    await host({ label: "Claude Enterprise plan", metered: false });
    expect(byId("usageChip").hidden).toBe(true);
    await type("/usage");
    await key(byId("prompt"), "Enter");
    expect(text($(".usage-foot", byId("usagePanel")))).toContain("This room runs on your Claude Enterprise plan: prompts count against its usage limits, not billed per token.");
    unmount();

    // Per token: one chip, the room's cost, from $0.00 before the first prompt.
    const m = await host({ label: "Anthropic API key (ANTHROPIC_API_KEY)", metered: true });
    const chip = byId("usageChip");
    expect(chip.hidden).toBe(false);
    expect(text(byId("usageText"))).toBe("$0.00");
    expect(chip.classList.contains("metered")).toBe(true);
    expect(chip.title).toContain("billed per token to your Anthropic API key (ANTHROPIC_API_KEY)");
    await m.room(roomUsage([{ name: "Ada", prompts: 2, tokens: 1500, costUsd: 0.25 }]));
    expect(text(byId("usageText"))).toBe("≈$0.25");
    await click(chip);
    expect(byId("usagePanel").hidden).toBe(false);
    // Near its spending cap the chip warns over the per-token look, and says how close.
    await m.room({ type: "room.usage", usage: [{ name: "Ada", prompts: 3, tokens: 2000, costUsd: 4.1 }], promptLimit: null, spendLimitUsd: 5 } as RoomServerMessage);
    expect(chip.classList.contains("warn")).toBe(true);
    expect(chip.classList.contains("metered")).toBe(true);
    expect(text(byId("usageText"))).toBe("≈$4.10 of $5.00");
    expect(chip.title).toContain("the queue pauses at the cap");
    await m.room({ type: "room.usage", usage: [{ name: "Ada", prompts: 4, tokens: 2500, costUsd: 5.2 }], promptLimit: null, spendLimitUsd: 5 } as RoomServerMessage);
    expect(chip.title).toContain("the queue has paused");
    unmount();

    // Billing that couldn't be read may be per token: the room's cost stays in view, once there is one.
    const unknown = await mountRoom();
    expect(byId("usageChip").hidden).toBe(true);
    await unknown.room(roomUsage([{ name: "Ada", prompts: 1, tokens: 500, costUsd: 0.05 }]));
    expect(byId("usageChip").hidden).toBe(false);
    expect(text(byId("usageText"))).toBe("≈$0.05");
    expect(byId("usageChip").classList.contains("metered")).toBe(false);
    unmount();

    // Someone who joined isn't paying: no chip.
    const guest = await mount();
    guest.view.start("join", undefined, { label: "Anthropic API key", metered: true });
    await guest.room(welcome({ selfId: prompterPerson.id, participants: [hostPerson, prompterPerson] }));
    expect(byId("usageChip").hidden).toBe(true);
  });

  it("shows the usage chip only as a limit nears, and opens the usage panel", async () => {
    const m = await mountRoom({ welcome: { participants: [hostPerson, prompterPerson] }, billing: { label: "Claude Max plan", metered: false } });
    await m.room(roomUsage([{ name: "Ada", prompts: 2, tokens: 1500, costUsd: 0.25 }, { name: "Grace", prompts: 1, tokens: 500 }]));
    // What the room has cost is in the panel, not the composer.
    expect(byId("usageChip").hidden).toBe(true);
    await type("/usage");
    await key(byId("prompt"), "Enter");
    const panel = byId("usagePanel");
    expect(panel.hidden).toBe(false);
    expect($$(".usage-row:not(.total) .usage-name", panel).map(text)).toEqual(["Ada (you)", "Grace"]);
    expect(text($(".usage-row.total .usage-value", panel))).toBe("3 prompts · 2k tokens · ≈$0.25");
    await click(buttonByText("Set a limit", panel));
    expect(m.actions.setPromptLimit).toHaveBeenCalledTimes(1);
    expect(panel.hidden).toBe(true);
    // A spending cap four-fifths used shows the chip, as a warning.
    await m.room({ type: "room.usage", usage: [{ name: "Ada", prompts: 3, tokens: 2000, costUsd: 0.45 }], promptLimit: null, spendLimitUsd: 0.5 } as RoomServerMessage);
    const chip = byId("usageChip");
    expect(chip.hidden).toBe(false);
    expect(chip.classList.contains("warn")).toBe(true);
    expect(text(byId("usageText"))).toBe("≈$0.45 of $0.50");
    await click(chip);
    expect(panel.hidden).toBe(false);
    await key(document, "Escape");
    expect(panel.hidden).toBe(true);
  });

  it("closes the usage panel on Escape without stopping the running turn", async () => {
    const m = await mountRoom({ welcome: { participants: [hostPerson, prompterPerson] } });
    await m.room(turnStarted("t1"));
    await m.room(roomUsage([{ name: "Ada", prompts: 1, tokens: 500 }]));
    // From the / menu, focus stays in the composer while the panel is open.
    await type("/usage");
    await key(byId("prompt"), "Enter");
    const panel = byId("usagePanel");
    expect(panel.hidden).toBe(false);
    await key(byId("prompt"), "Escape");
    expect(panel.hidden).toBe(true);
    expect(postedOf(m, "interrupt")).toHaveLength(0);
    // With nothing open, Escape in an empty composer stops the turn, as before.
    byId<HTMLTextAreaElement>("prompt").focus();
    await key(byId("prompt"), "Escape");
    expect(postedOf(m, "interrupt")).toHaveLength(1);
  });

  it("shows the context chip from half full", async () => {
    const m = await mountRoom();
    await m.room(contextUsage(80_000, 200_000));
    expect(byId("contextChip").hidden).toBe(true);
    await m.room(contextUsage(150_000, 200_000));
    const chip = byId("contextChip");
    expect(chip.hidden).toBe(false);
    expect(text(chip)).toBe("25%");
    expect(chip.classList.contains("warn")).toBe(false);
    expect(chip.title.startsWith("25% of Claude’s context left: ")).toBe(true);
    expect(chip.title.endsWith(". Type /compact to summarize the conversation and free space.")).toBe(true);
  });

  // webview-derived-flags changed this text on purpose ("2k" became "1.5k", as the CLI shows it):
  // the extension now formats it with protocol formatTokens. It is the only test that pins the token wording.
  it("context token text (changes with webview-derived-flags)", async () => {
    const m = await mountRoom();
    await m.room(contextUsage(1_500, 2_000));
    expect(byId("contextChip").title).toContain("1.5k of 2k tokens (75%) used");
    await type("/usage");
    await key(byId("prompt"), "Enter");
    const context = $$(".usage-row.total", byId("usagePanel")).find((row) => text($(".usage-name", row)) === "Context")!;
    expect(text($(".usage-value", context))).toBe("1.5k of 2k tokens (75%)");
  });
});

describe("room handoff", () => {
  it("lets the host hand the room off from the / menu and a person's row, and cancel it while it is under way", async () => {
    const m = await mountRoom({ welcome: { participants: [hostPerson, prompterPerson] } });
    await type("/hand");
    expect(menuLabels("commands")).toEqual(["Hand off room"]);
    await key(byId("prompt"), "Enter");
    expect(m.actions.handOff).toHaveBeenCalledExactlyOnceWith();
    expect(m.actions.submit).not.toHaveBeenCalled();

    await click(byId("people"));
    const rows = $$(".person", byId("peoplePanel"));
    // Not to yourself, the host.
    expect($$("button.person-handoff", rows[0]!)).toHaveLength(0);
    // A screen reader hears whom it hands the room to.
    expect($$("button.person-handoff", rows[1]!)[0]?.getAttribute("aria-label")).toBe("Hand off the room to Grace");
    await click(buttonByText("Hand off…", rows[1]!));
    expect(m.actions.handOff).toHaveBeenLastCalledWith(["grace"]);
    expect(byId("peoplePanel").hidden).toBe(true);

    m.view.setHandoff({ handoffTo: "Grace" });
    await settle();
    await type("/hand");
    expect(menuLabels("commands")).toEqual(["Cancel handoff"]);
    await key(byId("prompt"), "Enter");
    expect(m.actions.cancelHandoff).toHaveBeenCalledOnce();
    await click(byId("people"));
    expect($$("button.person-handoff", byId("peoplePanel"))).toHaveLength(0);
  });

  it("offers a participant Accept and Decline only while someone offers them the room", async () => {
    const m = await mountRoom({ self: prompterPerson });
    await type("/");
    expect(menuLabels("commands")).not.toContain("Hand off room");
    expect(menuLabels("commands")).not.toContain("Accept handoff");
    await key(byId("prompt"), "Escape");
    m.view.setHandoff({ handoffOffer: { from: "Ada" } });
    await settle();
    await type("/handoff");
    expect(menuLabels("commands")).toEqual(["Accept handoff", "Decline handoff"]);
    await key(byId("prompt"), "Enter");
    expect(m.actions.acceptHandoff).toHaveBeenCalledOnce();
    await type("/decline");
    await key(byId("prompt"), "Enter");
    expect(m.actions.declineHandoff).toHaveBeenCalledOnce();
    m.view.setHandoff({});
    await settle();
    await type("/");
    expect(menuLabels("commands")).not.toContain("Accept handoff");
  });
});

describe("someone who can't prompt", () => {
  it("swaps the prompt box for one line, and says whether they review", async () => {
    await mountRoom({ self: viewerPerson });
    const composer = byId("composer");
    expect(composer.classList.contains("watching")).toBe(true);
    expect(text(byId("watchingNote"))).toBe("Watching · ask Ada to prompt");
    expect(byId("watchingNote").title).toContain("Ask Ada to let you prompt.");
    // The / menu stays, without what needs a prompt box.
    await click(byId("commandsButton"));
    expect(document.activeElement).toBe(byId("commandsButton"));
    expect(menuLabels("commands")).toContain("Usage");
    expect(menuLabels("commands")).not.toContain("Mention a file");
    unmount();

    await mountRoom({ self: reviewerPerson });
    expect(byId("composer").classList.contains("watching")).toBe(true);
    expect(text(byId("watchingNote"))).toBe("Reviewing · ask Ada to prompt");
    unmount();

    await mountRoom({ self: prompterPerson });
    expect(byId("composer").classList.contains("watching")).toBe(false);
    expect(byId("watchingNote").hidden).toBe(true);
  });

  it("keeps a prompter's box until the room has said who they are", async () => {
    // A window that reloads joins again: until the welcome, the roles read false, and it may be reconnecting for a while.
    const m = await mount();
    m.view.start("join", "Ada's room");
    m.view.ready("Ada's room");
    await settle();
    expect(byId("composer").classList.contains("watching")).toBe(false);
    m.view.reconnecting();
    await settle();
    expect(byId("composer").classList.contains("watching")).toBe(false);
    expect(byId<HTMLTextAreaElement>("prompt").disabled).toBe(false);
    await m.room(welcome({ selfId: viewerPerson.id, participants: [hostPerson, viewerPerson] }));
    expect(byId("composer").classList.contains("watching")).toBe(true);
  });

  it("sends Escape in the Usage panel back to the / button", async () => {
    await mountRoom({ self: viewerPerson });
    await click(byId("commandsButton"));
    await key(byId("commandsButton"), "Enter");
    const panel = byId("usagePanel");
    expect(panel.hidden).toBe(false);
    await key(document, "Escape");
    expect(panel.hidden).toBe(true);
    expect(document.activeElement).toBe(byId("commandsButton"));
  });
});
