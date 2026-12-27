// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebviewTimelineItem } from "../webview-protocol.js";

const chatViewStyles = readFileSync(path.join(__dirname, "chat.css"), "utf8");
const posted: unknown[] = [];
let renderApproval: typeof import("./decisions.js").renderApproval;
let renderInput: typeof import("./decisions.js").renderInput;
let state: typeof import("./state.js").state;

beforeAll(async () => {
  // The webview's VS Code handle, before vscode-api.ts acquires it.
  (globalThis as { acquireVsCodeApi?: unknown }).acquireVsCodeApi = () => ({ postMessage: (message: unknown) => posted.push(message), getState: () => undefined, setState: () => undefined });
  // What the cards use of the page.
  document.body.innerHTML = '<main id="conversation"></main><div id="announcer"></div>';
  ({ renderApproval, renderInput } = await import("./decisions.js"));
  ({ state } = await import("./state.js"));
});

const item = (approval: Record<string, unknown>): WebviewTimelineItem => ({
  id: "approval:7", kind: "approval", text: "", timestamp: "2026-01-01T00:00:00Z", status: "pending",
  approval: { requestId: 7, approvalKind: "item/commandExecution/requestApproval", kind: "command", heading: "Run this command?", isPlan: false, truncated: false, command: "ls -la", cwd: "/w", ...approval },
} as WebviewTimelineItem);
const sessionOption = { id: "accept-session", decision: "accept", label: "Allow for this session", description: "This exact command in /w, until the session ends or the host revokes it" };
/** The webview's clock, for the moment a second click has to wait. */
let clock = 0;
beforeEach(() => { vi.spyOn(performance, "now").mockImplementation(() => clock); });
const later = () => { clock += 600; };
const buttons = (card: HTMLElement) => [...card.querySelectorAll("button")] as HTMLButtonElement[];

describe("renderApproval's session grant", () => {
  it("adds 'Allow for session' when the host offers it, with what it covers as the tooltip, and asks twice", () => {
    state.canApprove = true;
    posted.length = 0;
    const card = renderApproval(item({ sessionOption }), false);
    expect(buttons(card).map((button) => button.textContent)).toEqual(["Allow", "Allow for session…", "Deny", "Stop turn"]);
    const session = buttons(card)[1] as HTMLButtonElement;
    expect(session.title).toContain("This exact command in /w");
    session.click();
    expect(posted).toEqual([]);
    expect(session.textContent).toBe("Click again to allow for the session");
    later();
    session.click();
    expect(posted).toEqual([{ type: "approval", requestId: 7, decision: "accept", scope: "session" }]);
    expect(buttons(renderApproval(item({}), false)).map((button) => button.textContent)).toEqual(["Allow", "Deny", "Stop turn"]);
  });

  it("asks twice, and acknowledges, for a cut request", () => {
    state.canApprove = true;
    posted.length = 0;
    const session = buttons(renderApproval(item({ sessionOption, truncated: true, incomplete: true, cautions: ["Part of this request can't be shown."] }), false))[1] as HTMLButtonElement;
    expect(session.textContent).toBe("Allow for session without seeing all…");
    session.click();
    expect(posted).toEqual([]);
    later();
    session.click();
    expect(posted).toEqual([{ type: "approval", requestId: 7, decision: "accept", acknowledgeTruncated: true, scope: "session" }]);
  });
});

describe("renderApproval's arguments and hidden characters", () => {
  it("shows a tool's arguments as text, left to right, with a one-click Allow", () => {
    state.canApprove = true;
    posted.length = 0;
    const args = `{\n  "url": "https://docs.example.org/x?q=<b>bold</b>"\n}`;
    const card = renderApproval(item({ kind: "network", heading: "Allow Claude to use Web Fetch?", command: undefined, cwd: undefined, summary: "Web Fetch", arguments: args }), false);
    const block = card.querySelector("pre.decision-arguments") as HTMLPreElement;
    expect(block.textContent).toBe(args);
    expect(block.querySelector("b")).toBeNull();
    expect(block.dir).toBe("ltr");
    expect(buttons(card).map((button) => button.textContent)).toEqual(["Allow", "Deny", "Stop turn"]);
    expect(renderApproval({ ...item({ arguments: args }), status: "approved" }, false).querySelector("pre.decision-arguments")).toBeNull();
  });

  it("draws a command, cwd and file paths in logical order, so right-to-left letters can't swap their words", async () => {
    state.canApprove = true;
    expect(chatViewStyles).toMatch(/\.decision-logical \{ direction: ltr; unicode-bidi: bidi-override; \}/);
    const card = renderApproval(item({ command: "mv א ב", cwd: "/w/שלום", arguments: `{\n  "text": "שלום עולם"\n}`, files: [{ path: "א/ב", change: "create", content: "x" }] }), false);
    for (const selector of ["pre.decision-command:not(.decision-arguments)", ".decision-file-path"]) expect(card.querySelector(selector)?.classList.contains("decision-logical"), selector).toBe(true);
    // Arguments are mostly prose, one value a line: right-to-left text in them stays readable.
    const args = card.querySelector("pre.decision-arguments") as HTMLPreElement;
    expect(args.classList.contains("decision-logical")).toBe(false);
    expect(args.dir).toBe("ltr");
    expect([...card.querySelectorAll(".decision-meta.decision-logical")].map((meta) => meta.textContent)).toEqual(["/w/שלום", "Create: א/ב"]);
  });

  it("warns about hidden characters and asks twice before allowing", async () => {
    const { hiddenCharactersWarning } = await import("@multicode/protocol");
    state.canApprove = true;
    posted.length = 0;
    const card = renderApproval(item({ command: "echo ok <U+202E>&& ls", hiddenCharacters: true, cautions: [hiddenCharactersWarning], sessionOption }), false);
    expect((card.querySelector("pre.decision-command") as HTMLPreElement).dir).toBe("ltr");
    expect(card.querySelector(".decision-truncated")?.textContent).toContain("invisible, control or direction-changing characters");
    expect(buttons(card).map((button) => button.textContent)).toEqual(["Allow despite hidden characters…", "Allow for session despite hidden characters…", "Deny", "Stop turn"]);
    const allow = buttons(card)[0] as HTMLButtonElement;
    allow.click();
    expect(posted).toEqual([]);
    later();
    allow.click();
    expect(posted).toEqual([{ type: "approval", requestId: 7, decision: "accept", acknowledgeTruncated: true }]);
  });
});

describe("renderApproval's scrolling boxes", () => {
  /** happy-dom lays nothing out: a box that shows 100 pixels of `height`. */
  const sized = (box: Element | null | undefined, height: number) => {
    Object.defineProperties(box, { clientHeight: { value: 100, configurable: true }, scrollHeight: { value: height, configurable: true } });
    return box as HTMLElement;
  };
  const scroll = (box: HTMLElement, top: number) => { box.scrollTop = top; box.dispatchEvent(new Event("scroll")); };
  const request = (approval: Record<string, unknown>, extra: Partial<WebviewTimelineItem> = {}) => ({ ...item(approval), digest: "d1", ...extra });
  const plan = { kind: "plan", isPlan: true, heading: "Approve this plan?", command: undefined };
  const cases: Array<[string, () => WebviewTimelineItem, string]> = [
    ["command", () => request({ command: "echo\n".repeat(60) }, { id: "s1" }), "pre.decision-command"],
    ["tool's arguments", () => request({ command: undefined, arguments: "{}" }, { id: "s2" }), "pre.decision-arguments"],
    ["plan", () => request(plan, { id: "s3", planHtml: "<p>One</p>" }), ".markdown"],
    ["edit", () => request({ command: undefined, files: [{ path: "a.ts", change: "edit", edits: [{ oldText: "a", newText: "b" }] }] }, { id: "s4" }), ".decision-diff"],
    ["patch", () => request({ command: undefined, files: [{ path: "a.ts", change: "patch", operation: "update", diff: "x" }] }, { id: "s5", diffHtml: "<section></section>" }), ".decision-patches"],
  ];

  it.each(cases)("takes two clicks to allow a %s with lines below its box, and one once they were scrolled to", (_name, make, selector) => {
    state.canApprove = true;
    posted.length = 0;
    const card = renderApproval(make(), false), allow = buttons(card)[0] as HTMLButtonElement;
    const box = sized(card.querySelector(selector), 900);
    allow.click();
    expect(posted).toEqual([]);
    expect(allow.textContent).toBe("There is more below. Click again to allow");
    later();
    allow.click();
    expect(posted).toEqual([{ type: "approval", requestId: 7, decision: "accept", digest: "d1" }]);

    posted.length = 0;
    const next = renderApproval(make(), false), read = sized(next.querySelector(selector), 900);
    scroll(read, 400);
    (buttons(next)[0] as HTMLButtonElement).click();
    expect(posted).toEqual([]);
    scroll(read, 799);
    // Drawn again for the same request, which was read already; another request in its place was not.
    const again = renderApproval(make(), false);
    sized(again.querySelector(selector), 900);
    (buttons(again)[0] as HTMLButtonElement).click();
    expect(posted).toHaveLength(1);
    const changed = renderApproval({ ...make(), digest: "d2" }, false);
    sized(changed.querySelector(selector), 900);
    (buttons(changed)[0] as HTMLButtonElement).click();
    expect(posted).toHaveLength(1);
    expect(box.isConnected).toBe(false);
  });

  it("asks twice for what lies past a box's right edge", () => {
    state.canApprove = true;
    posted.length = 0;
    const card = renderApproval(request(plan, { id: "s6", planHtml: "<table></table>" }), false), allow = buttons(card)[0] as HTMLButtonElement;
    Object.defineProperties(card.querySelector(".markdown"), { clientWidth: { value: 100 }, scrollWidth: { value: 300 } });
    allow.click();
    expect(posted).toEqual([]);
    expect(allow.textContent).toBe("There is more to the right. Click again to allow");
  });

  it("scrolls a plan only as a whole, so a box inside it can't hold lines of its own back", () => {
    expect(chatViewStyles).toMatch(/\.decision \.markdown \{ max-height: 320px; overflow: auto; overflow-wrap: anywhere; \}/);
    expect(chatViewStyles).toMatch(/\.decision \.markdown :is\(pre, table\) \{ max-height: none; overflow: visible; \}/);
    expect(chatViewStyles).toMatch(/\.decision \.markdown :is\(pre, pre code\) \{ white-space: pre-wrap; \}/);
  });

  it("shows where a file moves to, wrapped and in the tooltip", () => {
    const card = renderApproval(request({ command: undefined, files: [{ path: "a/long/way/down.ts", change: "patch", operation: "update", diff: "", movePath: ".husky/pre-commit" }] }), false);
    const heading = card.querySelector(".decision-file-path") as HTMLElement;
    expect(heading.textContent).toBe("Edit: a/long/way/down.ts → .husky/pre-commit");
    expect(heading.title).toBe(heading.textContent);
    expect(chatViewStyles).toMatch(/\.decision\.pending \.decision-meta[^{]*\{ white-space: pre-wrap; overflow-wrap: anywhere; \}/);
  });
});

describe("renderApproval's second click", () => {
  const press = (button: HTMLElement, key: string, repeat: boolean) => {
    const event = new KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true });
    button.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it("is not the other half of a double click, nor a key held down", () => {
    state.canApprove = true;
    posted.length = 0;
    const allow = buttons(renderApproval(item({ incomplete: true }), false))[0] as HTMLButtonElement;
    const click = (detail: number) => allow.dispatchEvent(new MouseEvent("click", { detail, bubbles: true }));
    click(1);
    expect(document.querySelector("#announcer")?.textContent).toBe("Click again to allow");
    clock += 60;
    click(2);
    // A slower double click, on a system set to wait longer for its second half.
    clock += 700;
    click(2);
    expect(posted).toEqual([]);
    expect(allow.textContent).toBe("Click again to allow");
    expect(["Enter", " "].map((key) => press(allow, key, true))).toEqual([true, true]);
    expect(["Enter", " "].map((key) => press(allow, key, false))).toEqual([false, false]);
    click(1);
    expect(posted).toHaveLength(1);
  });

  it("may come from the keyboard or a screen reader, whose clicks have no count", () => {
    state.canApprove = true;
    posted.length = 0;
    const allow = buttons(renderApproval(item({ incomplete: true }), false))[0] as HTMLButtonElement;
    allow.click();
    allow.click();
    expect(posted).toEqual([]);
    later();
    allow.click();
    expect(posted).toHaveLength(1);
  });
});

describe("renderApproval's tall cards", () => {
  /** happy-dom lays nothing out: a conversation 500 pixels high, and a card whose first line and last line are at these heights in it. */
  const place = (card: HTMLElement, start: number, end: number) => {
    const at = (element: Element | null, top: number, bottom: number) => { (element as HTMLElement).getBoundingClientRect = () => ({ top, bottom }) as DOMRect; };
    at(document.querySelector("#conversation"), 0, 500);
    at(card.querySelector(".decision-head"), start, start + 20);
    at(card.querySelector(".decision-body"), start, end);
  };
  const files = Array.from({ length: 13 }, (_, index) => ({ path: `f${index}.ts`, change: "create", content: "x" }));
  const request = (id: string, digest = "d1") => ({ ...item({ kind: "file-change", heading: "Create 13 files?", command: undefined, files }), id, digest });
  const show = (id: string, digest?: string) => {
    const card = renderApproval(request(id, digest), false);
    document.querySelector("#conversation")?.replaceChildren(card);
    return { card, allow: buttons(card)[0] as HTMLButtonElement };
  };

  it("take two clicks until their first line was on screen, and one from then on", async () => {
    const { noteDecisionsInView } = await import("./decisions.js");
    state.canApprove = true;
    posted.length = 0;
    const { card, allow } = show("t1");
    place(card, -2_000, 400);
    noteDecisionsInView();
    allow.click();
    expect(posted).toEqual([]);
    expect(allow.textContent).toBe("There is more above. Click again to allow");
    // Scrolled up to the first line and back down, and drawn again since.
    place(card, 10, 2_410);
    noteDecisionsInView();
    const again = show("t1");
    place(again.card, -2_000, 400);
    again.allow.click();
    expect(posted).toHaveLength(1);
    // Another request in its place has not been read.
    const changed = show("t1", "d2");
    place(changed.card, -2_000, 400);
    changed.allow.click();
    expect(posted).toHaveLength(1);
  });

  it("take two clicks from the keyboard until their last line was on screen", () => {
    state.canApprove = true;
    posted.length = 0;
    const { card, allow } = show("t2");
    place(card, 10, 2_410);
    allow.click();
    expect(posted).toEqual([]);
    expect(allow.textContent).toBe("There is more below. Click again to allow");
  });

  it("take one click when they fit", () => {
    state.canApprove = true;
    posted.length = 0;
    const { card, allow } = show("t3");
    place(card, 10, 400);
    allow.click();
    expect(posted).toHaveLength(1);
  });
});

describe("renderApproval's long files", () => {
  const long = Array.from({ length: 60 }, (_, line) => `line ${line + 1}`).join("\n");
  const files = [{ path: "a.sh", change: "create", content: long }, { path: "b.sh", change: "overwrite", content: long }];
  const request = (extra: Partial<WebviewTimelineItem> = {}) => ({ ...item({ kind: "file-change", heading: "Create a.sh?", command: undefined, files }), digest: "d1", ...extra });
  const allow = (card: HTMLElement) => buttons(card).find((button) => button.dataset.key === "1") as HTMLButtonElement;
  const showAll = (card: HTMLElement) => (card.querySelector(".decision-show-all") as HTMLButtonElement).click();

  it("allows in one click once every line was shown, and asks twice until then", () => {
    state.canApprove = true;
    posted.length = 0;
    const card = renderApproval(request(), false);
    expect(card.textContent).not.toContain("line 60");
    expect(allow(card).textContent).toBe("Allow without seeing all…");
    allow(card).click();
    expect(posted).toEqual([]);
    showAll(card);
    expect(allow(card).textContent).toBe("Allow without seeing all…");
    showAll(card);
    expect(allow(card).textContent).toBe("Allow");
    expect(card.querySelectorAll('[data-key="1"]')).toHaveLength(1);
    // The card is drawn again when anything in it changes: what was opened stays open, for this request only.
    const again = renderApproval(request(), false);
    expect(again.querySelector(".decision-show-all")).toBeNull();
    expect(again.textContent).toContain("line 60");
    expect(allow(renderApproval(request({ digest: "d2" }), false)).textContent).toBe("Allow without seeing all…");
    allow(card).click();
    expect(posted).toEqual([{ type: "approval", requestId: 7, decision: "accept", digest: "d1" }]);
  });

  it("asks once for a file of forty lines", () => {
    state.canApprove = true;
    expect(allow(renderApproval(item({ kind: "file-change", command: undefined, files: [{ path: "a", change: "create", content: long.split("\n").slice(0, 40).join("\n") }] }), false)).textContent).toBe("Allow");
  });
});

describe("renderApproval's command that asks for more than running it", () => {
  it("keeps saying so once it was allowed", () => {
    const heading = "Allow Codex to reach x.dev?", asking = item({ kind: "network", heading, title: heading, command: "curl x.dev" });
    expect(renderApproval(asking, false).querySelector(".decision-title")?.textContent).toBe(heading);
    for (const status of ["approved", "declined"]) expect(renderApproval({ ...asking, status }, false).textContent, status).toContain(heading);
    expect(renderApproval({ ...item({}), status: "approved" }, false).textContent).not.toContain("Run this command?");
  });
});

describe("renderApproval's command run options", () => {
  it("warns about a command outside the sandbox, with the shared text, and says how it runs", async () => {
    state.canApprove = true;
    const { outsideSandboxWarning } = await import("@multicode/protocol");
    expect(chatViewStyles).toContain(".decision-danger {");
    const runNotes = ["Runs in the background: it keeps running while the agent carries on.", "Time limit: 10 min"];
    const card = renderApproval(item({ outsideSandbox: true, runNotes }), false);
    const warning = card.querySelector(".decision-danger");
    expect(warning?.textContent).toBe(outsideSandboxWarning);
    // Right under the command, before the working directory.
    expect(warning?.previousElementSibling?.matches("pre.decision-command")).toBe(true);
    expect([...card.querySelectorAll(".decision-reason")].map((note) => note.textContent)).toEqual(runNotes);
    // Allowing still takes one click: the warning is shown plainly.
    expect(buttons(card).map((button) => button.textContent)).toEqual(["Allow", "Deny", "Stop turn"]);
    expect(renderApproval(item({}), false).querySelector(".decision-danger")).toBeNull();
    expect(renderApproval({ ...item({ outsideSandbox: true, runNotes }), status: "approved" }, false).querySelector(".decision-danger")).toBeNull();
  });
});

describe("renderApproval's permission requests", () => {
  it("lists every permission on its own wrapped line, in logical order, instead of one cut summary", async () => {
    state.canApprove = true;
    expect(chatViewStyles).toMatch(/\.decision-permissions li \{ white-space: pre-wrap; overflow-wrap: anywhere; \}/);
    const permissions = ["Network access", "Write: /w/.git/hooks", "Read: /w/a very long folder name/".padEnd(300, "x"), "Write: /w/שלום/last"];
    const card = renderApproval(item({ approvalKind: "item/permissions/requestApproval", kind: "permissions", heading: "Allow Codex more access?", title: "Allow Codex more access?", command: undefined, permissions, summary: permissions.join("; ") }), false);
    const list = card.querySelector("ul.decision-permissions") as HTMLUListElement;
    expect([...list.querySelectorAll("li")].map((line) => line.textContent)).toEqual(permissions);
    expect(list.classList.contains("decision-logical")).toBe(true);
    // The joined summary is not drawn as well, in the one-line style that cuts it.
    expect([...card.querySelectorAll(".decision-meta")].map((meta) => meta.textContent)).toEqual(["/w"]);
    expect(buttons(card).map((button) => button.textContent)).toEqual(["Allow", "Deny", "Stop turn"]);
    // Still listed once settled, so the record shows what was allowed.
    expect(renderApproval({ ...item({ kind: "permissions", command: undefined, permissions, summary: permissions.join("; ") }), status: "approved" }, false).querySelectorAll("ul.decision-permissions li")).toHaveLength(4);
  });

  it("lists the extra access a command asks for under the command", () => {
    state.canApprove = true;
    const card = renderApproval(item({ command: "sh run.sh", permissions: ["Write: /w/.git/hooks"] }), false);
    expect(card.querySelector(".decision-command")?.textContent).toBe("sh run.sh");
    expect([...card.querySelectorAll("ul.decision-permissions li")].map((line) => line.textContent)).toEqual(["Write: /w/.git/hooks"]);
    expect(renderApproval(item({}), false).querySelector("ul.decision-permissions")).toBeNull();
  });

  it("keeps listing a command's extra access in the receipt once it is allowed", () => {
    const receipt = renderApproval({ ...item({ command: "sh run.sh", permissions: ["Write: /w/.git/hooks"], actorName: "Ana" }), status: "approved" }, false);
    expect(receipt.matches("details.receipt")).toBe(true);
    expect(receipt.querySelector(".decision-command")?.textContent).toBe("sh run.sh");
    expect([...receipt.querySelectorAll("ul.decision-permissions li")].map((line) => line.textContent)).toEqual(["Write: /w/.git/hooks"]);
    expect(renderApproval({ ...item({ command: "sh run.sh" }), status: "approved" }, false).querySelector("ul.decision-permissions")).toBeNull();
  });
});

describe("sending a decision once", () => {
  const question = (allowFreeform: boolean): WebviewTimelineItem => ({
    id: "input:q1", kind: "input", text: "", timestamp: "2026-01-01T00:00:00Z", status: "pending",
    input: { requestId: "q1", questions: [{ id: "where", header: "Storage", question: "Where should it live?", options: [{ label: "Env", description: "" }, { label: "File", description: "" }], multiSelect: false, allowFreeform }] },
  } as WebviewTimelineItem);

  it("sends one answer for a double click, on an approval and on a question", () => {
    state.canApprove = true;
    posted.length = 0;
    const card = renderApproval(item({}), false);
    document.body.append(card);
    const allow = buttons(card)[0] as HTMLButtonElement;
    allow.click();
    allow.click();
    expect(posted).toEqual([{ type: "approval", requestId: 7, decision: "accept" }]);
    // Every choice waits for the card to turn "Sending…" rather than offering a second answer.
    expect(buttons(card).filter((button) => button.closest(".decision-actions")).every((button) => button.disabled)).toBe(true);
    card.remove();

    posted.length = 0;
    const asked = renderInput(question(false));
    document.body.append(asked);
    const env = buttons(asked).find((button) => button.textContent === "Env") as HTMLButtonElement;
    env.click();
    env.click();
    expect(posted).toEqual([{ type: "input", requestId: "q1", answers: { where: "Env" } }]);
    asked.remove();
  });

  it("keeps the box for a different answer outside the choices, which go inert while reconnecting", () => {
    state.canApprove = true;
    const card = renderInput(question(true));
    const box = card.querySelector("textarea.freeform") as HTMLTextAreaElement;
    expect(box.closest(".decision-actions")).toBeNull();
    expect(box.closest(".decision-own")).not.toBeNull();
  });
});

describe("renderSignature", () => {
  it("tells apart texts that a short hash would not", async () => {
    const { renderSignature } = await import("./dom.js");
    // The same length and the same 32-bit FNV-1a hash.
    expect(renderSignature("Fix 66pf8")).not.toBe(renderSignature("Fix 6nrj6"));
  });
});
