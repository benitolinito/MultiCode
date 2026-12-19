import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ShareDocument } from "./share-document.js";
import { defaultShareDirectory, escapeHtml, renderShareHtml, shareContentSecurityPolicy, writeShareFile } from "./share-html.js";

const at = Date.UTC(2026, 11, 19, 10, 30);
const base: ShareDocument = { version: 1, host: "Ada", agent: "Codex", createdAt: at + 60_000, startedAt: at, truncated: false, shortened: false, people: ["Ada"], rows: [] };
const render = (document: Partial<ShareDocument>) => renderShareHtml({ ...base, ...document }, { timeZone: "UTC" });
const hostile = `<script>alert(1)</script><img src=x onerror=alert(2)><a href="javascript:alert(3)">x</a>`;

describe("renderShareHtml", () => {
  it("has no scripts, no event handlers, and a policy that allows only its own stylesheet", () => {
    const html = render({
      host: `Ada"><script>alert(0)</script>`,
      people: [hostile],
      rows: [
        { at, kind: "prompt", by: hostile, host: true, text: hostile, images: 2 },
        { at, kind: "steer", by: "Bob", text: hostile },
        { at, kind: "reply", text: `${hostile}\n\n[click](javascript:alert(4)) ![img](https://example.com/x.png) <b>bold</b>` },
        { at, kind: "command", text: hostile, ok: true },
        { at, kind: "tool", text: hostile, ok: false },
        { at, kind: "plan", items: [{ text: hostile, status: "pending" }] },
        { at, kind: "decision", text: hostile, by: hostile },
        { at, kind: "question", text: hostile, answer: hostile, by: hostile },
        { at, kind: "interrupt", by: hostile },
        { at, kind: "event", text: hostile },
      ],
      diff: { files: [{ path: hostile, additions: 1, deletions: 0 }], additions: 1, deletions: 0, patch: `+${hostile}` },
    });
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<img/i);
    expect(html).not.toMatch(/<a href="javascript:/i);
    // Inside a tag, not in escaped text.
    expect(html).not.toMatch(/<[a-z][^>]*\son[a-z]+=/i);
    expect(html).not.toMatch(/<b>bold<\/b>/);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("2 images attached (not included)");

    const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)?.[1];
    expect(policy).toBe(shareContentSecurityPolicy);
    expect(policy).toMatch(/^default-src 'none'; /);
    expect(policy).not.toMatch(/script-src|unsafe/);
    // The one stylesheet is the one the policy allows.
    const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((match) => match[1] as string);
    expect(styles).toHaveLength(1);
    expect(policy).toContain(`'sha256-${createHash("sha256").update(styles[0] as string).digest("base64")}'`);
    expect(html).not.toMatch(/<[a-z][^>]*\s(?:style|src|srcset|action|formaction)=/i);
  });

  it("renders replies as Markdown, links without a referrer", () => {
    const html = render({ rows: [{ at, kind: "reply", text: "Fixed the **parser**. See [docs](https://example.com/docs).\n\n```ts\nconst a = 1 < 2;\n```" }] });
    expect(html).toContain("<strong>parser</strong>");
    expect(html).toContain(`<a href="https://example.com/docs" rel="noopener noreferrer nofollow">docs</a>`);
    expect(html).toContain("const a = 1 &lt; 2;");
  });

  it("shows prompts as typed text, not Markdown", () => {
    const html = render({ rows: [{ at, kind: "prompt", by: "Ada", text: "**not bold**\n# not a heading" }] });
    expect(html).toContain(`<p class="text">**not bold**\n# not a heading</p>`);
  });

  it("stamps each row and the header with its time", () => {
    const html = render({ rows: [{ at, kind: "event", text: "The turn was interrupted." }] });
    expect(html).toMatch(/<time datetime="2026-12-19T10:30:00\.000Z">10:30\sAM<\/time>/u);
    expect(html).toContain("December 19, 2026");
  });

  it("says when earlier activity or parts of entries are missing", () => {
    expect(render({})).not.toContain("Earlier activity is not included");
    expect(render({ truncated: true })).toContain("Earlier activity is not included: the room keeps only its most recent conversation.");
    expect(render({ shortened: true })).toContain("Some long entries were shortened.");
  });

  it("shows changed files, and the patch only when the document has one", () => {
    const files = render({ diff: { files: [{ path: "src/a.ts", additions: 3, deletions: 1 }], additions: 3, deletions: 1 } });
    expect(files).toContain("<code>src/a.ts</code>");
    expect(files).not.toContain(`class="patch"`);
    const patch = render({ diff: { files: [], additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-old\n+new" } });
    expect(patch).toContain(`<span class="del">-old</span>\n<span class="add">+new</span>`);
  });

  it("never calls itself anything but MultiCode", () => {
    expect(render({})).not.toMatch(/Claude Code/);
  });

  it("escapes every HTML-significant character", () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe("&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
  });
});

describe("writeShareFile", () => {
  let home: string;
  beforeEach(async () => { home = await mkdtemp(path.join(tmpdir(), "multicode-share-")); });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); });
  const mode = async (file: string) => (await stat(file)).mode & 0o777;

  it("writes a new owner-only file under ~/.multicode/shares by default, never over an earlier one", async () => {
    const now = new Date(2026, 11, 19, 10, 30, 5);
    const first = await writeShareFile("<p>one</p>", { code: "K7MNP-4XQ2R", now, home });
    const second = await writeShareFile("<p>two</p>", { code: "K7MNP-4XQ2R", now, home });
    expect(path.dirname(first)).toBe(defaultShareDirectory(home));
    expect(path.basename(first)).toBe("K7MNP-4XQ2R-20261219-103005.html");
    expect(path.basename(second)).toBe("K7MNP-4XQ2R-20261219-103005-2.html");
    expect(await readFile(first, "utf8")).toBe("<p>one</p>");
    if (process.platform !== "win32") {
      expect(await mode(first)).toBe(0o600);
      expect((await stat(defaultShareDirectory(home))).mode & 0o777).toBe(0o700);
    }
  });

  it("writes where it was asked, owner-only even over an existing file", async () => {
    const target = path.join(home, "room.html");
    await writeFile(target, "old", { mode: 0o644 });
    await expect(writeShareFile("<p>new</p>", { code: "K7MNP-4XQ2R", requested: target, home })).resolves.toBe(target);
    expect(await readFile(target, "utf8")).toBe("<p>new</p>");
    if (process.platform !== "win32") expect(await mode(target)).toBe(0o600);
  });

  it("refuses a relative path, another extension, or a folder that does not exist", async () => {
    await expect(writeShareFile("x", { code: "C", requested: "room.html", home })).rejects.toThrow(/absolute/);
    await expect(writeShareFile("x", { code: "C", requested: path.join(home, "room.txt"), home })).rejects.toThrow(/\.html/);
    await expect(writeShareFile("x", { code: "C", requested: path.join(home, "room.htm"), home })).rejects.toThrow(/\.html/);
    await expect(writeShareFile("x", { code: "C", requested: path.join(home, "missing", "room.html"), home })).rejects.toThrow(/does not exist/);
  });

  it("creates the shares folder for a bare name there", async () => {
    const target = path.join(defaultShareDirectory(home), "review.html");
    await expect(writeShareFile("<p>x</p>", { code: "C", requested: target, home })).resolves.toBe(target);
    expect(await readFile(target, "utf8")).toBe("<p>x</p>");
  });

  it.skipIf(process.platform === "win32")("never writes through a symlink at the target, and leaves its target alone", async () => {
    const victim = path.join(home, "zshrc");
    await writeFile(victim, "keep me", { mode: 0o644 });
    const target = path.join(home, "room.html");
    await symlink(victim, target);
    await expect(writeShareFile("<p>leak</p>", { code: "C", requested: target, home })).rejects.toThrow(/not a regular file/);
    expect(await readFile(victim, "utf8")).toBe("keep me");
    expect((await lstat(target)).isSymbolicLink()).toBe(true);
    expect((await stat(victim)).mode & 0o777).toBe(0o644);
    // No temporary file is left behind either.
    expect((await readdir(home)).sort()).toEqual(["room.html", "zshrc"]);
  });

  it.skipIf(process.platform === "win32")("refuses to replace a file that belongs to someone else", async () => {
    const target = path.join(home, "room.html");
    await writeFile(target, "planted", { mode: 0o666 });
    const someoneElse = (await stat(target)).uid + 1;
    await expect(writeShareFile("<p>leak</p>", { code: "C", requested: target, home, owner: someoneElse })).rejects.toThrow(/belongs to another user/);
    expect(await readFile(target, "utf8")).toBe("planted");
  });

  it.skipIf(process.platform === "win32")("refuses a directory at the target, and a shares folder that is a symlink", async () => {
    await mkdir(path.join(home, "room.html"));
    await expect(writeShareFile("x", { code: "C", requested: path.join(home, "room.html"), home })).rejects.toThrow(/not a regular file/);
    const elsewhere = await mkdtemp(path.join(tmpdir(), "multicode-elsewhere-"));
    try {
      await mkdir(path.join(home, ".multicode"));
      await symlink(elsewhere, defaultShareDirectory(home));
      await expect(writeShareFile("x", { code: "C", home })).rejects.toThrow(/not a folder/);
      expect(await readdir(elsewhere)).toEqual([]);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });
});
