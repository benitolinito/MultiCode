import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { replaceFile } from "@multicode/session-core";
import MarkdownIt from "markdown-it";
import type { ShareDocument, ShareRow } from "./share-document.js";

/**
 * A share as one static HTML file: no scripts, no network, nothing loaded
 * from anywhere. Its policy allows only its own stylesheet, by hash, so even
 * markup that slipped through could not run or fetch. Every value is escaped;
 * replies are Markdown with raw HTML and images turned off.
 */
export function renderShareHtml(document: ShareDocument, options: { timeZone?: string } = {}): string {
  const time = new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit", ...(options.timeZone ? { timeZone: options.timeZone } : {}) });
  const day = new Intl.DateTimeFormat("en", { dateStyle: "long", ...(options.timeZone ? { timeZone: options.timeZone } : {}) });
  const markdown = new MarkdownIt({ html: false, linkify: true, typographer: false }).disable("image");
  // Only links to the web and to a mail address. In a file opened from disk, any other address is one on this computer or its network.
  markdown.validateLink = (url) => /^(?:https?:\/\/|mailto:)/i.test(url.trim());
  // Links leave without telling the site where they came from.
  const renderLink = markdown.renderer.rules.link_open ?? ((tokens, index, settings, _env, self) => self.renderToken(tokens, index, settings));
  markdown.renderer.rules.link_open = (tokens, index, settings, env, self) => {
    tokens[index]?.attrSet("rel", "noopener noreferrer nofollow");
    return renderLink(tokens, index, settings, env, self);
  };

  const stamp = (at: number) => `<time datetime="${escapeHtml(new Date(at).toISOString())}">${escapeHtml(time.format(at))}</time>`;
  const title = `${document.host}’s session`;
  const started = document.startedAt ?? document.createdAt;
  const notices = [
    document.truncated ? `<p class="notice" role="note">Earlier activity is not included: the room keeps only its most recent conversation.</p>` : "",
    document.shortened ? `<p class="notice" role="note">Some long entries were shortened.</p>` : "",
  ].join("");
  const rows = document.rows.length ? document.rows.map((row) => renderRow(row, document.agent, markdown, stamp)).join("\n") : `<p class="empty">Nothing was said in this room yet.</p>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${shareContentSecurityPolicy}">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex,nofollow,noarchive">
<meta name="generator" content="MultiCode">
<title>${escapeHtml(title)} · MultiCode</title>
<style>${shareStyle}</style>
</head>
<body>
<header>
<p class="brand">MultiCode · read-only transcript</p>
<h1>${escapeHtml(title)}</h1>
<p class="meta">${escapeHtml(document.agent)} · ${escapeHtml(day.format(started))}${document.people.length ? ` · ${document.people.map(escapeHtml).join(", ")}` : ""}</p>
</header>
<main>
${notices}${rows}
${document.diff ? renderDiff(document.diff) : ""}
</main>
<footer>
<p>Saved ${escapeHtml(day.format(document.createdAt))} at ${stamp(document.createdAt)}. The agent’s reasoning, command and tool output, and approval details are left out, and secrets that look like keys or tokens are redacted. Anyone with this file can read it.</p>
</footer>
</body>
</html>
`;
}

function renderRow(row: ShareRow, agent: string, markdown: InstanceType<typeof MarkdownIt>, stamp: (at: number) => string): string {
  const by = (name: string, tag = "") => `<div class="by"><b>${escapeHtml(name)}</b>${tag ? ` <span class="tag">${escapeHtml(tag)}</span>` : ""} ${stamp(row.at)}</div>`;
  const status = (ok: boolean | undefined) => ok === undefined ? "" : ok ? ` <span class="ok">✓</span>` : ` <span class="fail">✗ failed</span>`;
  switch (row.kind) {
    case "prompt":
    case "steer": {
      const images = row.images ? `<p class="muted">${row.images === 1 ? "1 image" : `${row.images} images`} attached (not included)</p>` : "";
      return `<article class="prompt${row.host ? " host" : ""}">${by(row.by, row.kind === "steer" ? "Steered" : row.host ? "Host" : "")}<p class="text">${escapeHtml(row.text)}</p>${images}</article>`;
    }
    case "reply":
      return `<article class="reply">${by(agent)}<div class="markdown">${markdown.render(row.text)}</div></article>`;
    case "command":
      return `<div class="activity">${stamp(row.at)} Ran <code>${escapeHtml(row.text)}</code>${status(row.ok)}</div>`;
    case "tool":
      return `<div class="activity">${stamp(row.at)} ${escapeHtml(row.text)}${status(row.ok)}</div>`;
    case "plan":
      return `<div class="activity plan">${stamp(row.at)} Plan<ul>${row.items.map((item) => `<li class="${escapeHtml(item.status)}">${item.status === "completed" ? "☑" : "☐"} ${escapeHtml(item.text)}</li>`).join("")}</ul></div>`;
    case "decision":
      return `<div class="activity decision">${stamp(row.at)} ${escapeHtml(row.text)}${row.by ? ` <span class="muted">(${escapeHtml(row.by)})</span>` : ""}</div>`;
    case "question":
      return `<div class="activity question">${stamp(row.at)} <span class="text">${escapeHtml(row.text)}</span>${row.answer !== undefined ? `<div class="answer">${row.by ? `<b>${escapeHtml(row.by)}:</b> ` : ""}<span class="text">${escapeHtml(row.answer)}</span></div>` : ""}</div>`;
    case "interrupt":
      return `<div class="activity">${stamp(row.at)} ${escapeHtml(row.by)} stopped the agent.</div>`;
    case "event":
      return `<div class="activity muted">${stamp(row.at)} ${escapeHtml(row.text)}</div>`;
  }
}

function renderDiff(diff: NonNullable<ShareDocument["diff"]>): string {
  const files = diff.files.length
    ? `<ul class="files">${diff.files.map((file) => `<li><code>${escapeHtml(file.path)}</code> ${file.binary ? `<span class="muted">binary</span>` : `<span class="add">+${file.additions}</span> <span class="del">−${file.deletions}</span>`}</li>`).join("")}</ul>`
    : `<p class="muted">No changed files.</p>`;
  return `<section class="diff"><h2>Code changes <span class="add">+${diff.additions}</span> <span class="del">−${diff.deletions}</span></h2>${files}${diff.patch !== undefined ? `<pre class="patch">${patchLines(diff.patch)}</pre>` : ""}${diff.truncated ? `<p class="muted">The diff was too large to show in full.</p>` : ""}</section>`;
}

/** A patch's lines, each file under its path instead of git's own header lines. */
function patchLines(patch: string): string {
  let inHunk = false;
  return patch.replace(/\n$/, "").split("\n").map((line) => {
    let kind = "";
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      kind = "path";
    } else if (line.startsWith("@@")) {
      inHunk = true;
      kind = "hunk";
    } else if (inHunk) {
      // A removed `-- note` reads `--- note`: only its place tells it from a header.
      kind = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "";
    } else if (/^(?:index |--- |\+\+\+ )/.test(line)) return "";
    // Git names a file twice; a rename, or a name it had to quote, stays as git wrote it.
    const text = kind === "path" ? line.slice("diff --git ".length).replace(/^a\/(.+) b\/\1$/, "$1") : line;
    return `<span${kind ? ` class="${kind}"` : ""}>${escapeHtml(text)}\n</span>`;
  }).join("");
}

/** Text as HTML text or an attribute value. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[char] as string);
}

const shareStyle = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1b1f24;--muted:#5f6b7a;--line:#d8dee4;--card:#f6f8fa;--accent:#2f6fde;--add:#1a7f37;--del:#cf222e;--add-bg:#dafbe1;--del-bg:#ffebe9}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#8b949e;--line:#30363d;--card:#161b22;--accent:#4182ff;--add:#3fb950;--del:#f85149;--add-bg:#12261e;--del-bg:#301b1e}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
header,main,footer{max-width:860px;margin:0 auto;padding:0 20px}
header{padding-top:32px;border-bottom:1px solid var(--line);padding-bottom:16px}
.brand{margin:0;color:var(--muted);font-size:13px;letter-spacing:.02em}
h1{margin:4px 0;font-size:24px}
h2{font-size:17px;margin:0 0 8px}
.meta,.muted,footer{color:var(--muted)}
footer{font-size:13px;border-top:1px solid var(--line);margin-top:32px;padding-bottom:32px}
.notice{border:1px solid var(--accent);background:var(--card);padding:8px 12px;border-radius:6px}
article{margin:18px 0;padding:12px 14px;border-radius:8px;border:1px solid var(--line)}
article.prompt{background:var(--card)}
.by{font-size:13px;margin-bottom:4px}
.tag{font-size:11px;border:1px solid var(--line);border-radius:10px;padding:0 6px;color:var(--muted)}
time{color:var(--muted);font-size:12px}
.text{white-space:pre-wrap;overflow-wrap:anywhere;margin:0}
.activity{margin:6px 0 6px 14px;font-size:13px;color:var(--fg)}
.activity ul{margin:4px 0;padding-left:18px;list-style:none}
.answer{margin:4px 0 0 18px}
.ok,.add{color:var(--add)}
.fail,.del{color:var(--del)}
.fail{white-space:nowrap}
code,pre{font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.markdown pre,pre.patch{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:10px;white-space:pre-wrap;overflow-wrap:anywhere}
.markdown blockquote{margin:12px 0;padding-left:12px;border-left:3px solid var(--line);color:var(--muted)}
pre.patch{padding:0;overflow:hidden}
.patch span{display:block;padding:0 10px}
.patch .path{padding:6px 10px;font-weight:600;border-bottom:1px solid var(--line)}
.patch span+.path{border-top:1px solid var(--line)}
.patch .hunk{color:var(--muted)}
.patch .add{color:inherit;background:var(--add-bg)}
.patch .del{color:inherit;background:var(--del-bg)}
.markdown :not(pre)>code,.activity code{background:var(--card);border-radius:4px;padding:1px 4px;overflow-wrap:anywhere}
.markdown p:first-child{margin-top:0}
.markdown p:last-child,article>.muted{margin-bottom:0}
.markdown a{color:var(--accent)}
.markdown table{display:block;overflow-x:auto;border-collapse:collapse}
.markdown table code{overflow-wrap:normal}
.markdown td,.markdown th{border:1px solid var(--line);padding:4px 8px}
.diff{margin-top:28px}
.files{padding-left:18px}
`;

/** Nothing may load or run; the one stylesheet is allowed by its hash. */
export const shareContentSecurityPolicy = `default-src 'none'; style-src 'sha256-${createHash("sha256").update(shareStyle).digest("base64")}'; img-src 'none'; base-uri 'none'; form-action 'none'`;

/** Where `multicode share` writes when no path is given, and where a bare file name goes: outside every checkout, so the file is never committed by accident. */
export function defaultShareDirectory(home = homedir()): string { return path.join(home, ".multicode", "shares"); }

interface WriteShareOptions {
  /** An absolute path ending in .html; without one, a new file under `defaultShareDirectory`. */
  requested?: string;
  code: string;
  now?: Date;
  home?: string;
  /** Whose files may be replaced: this process's user by default (none on Windows, which has no uid). */
  owner?: number | undefined;
}

/**
 * Writes a share readable by its owner only (mode 0600; Windows ignores it) and returns the path.
 *
 * An explicit path must be absolute, end in .html, and be in a folder that exists, or be a bare name in
 * `defaultShareDirectory`. The file is written to a new temporary file beside it, then renamed over it: nothing is
 * written through a symlink, or into a file someone else made. A target that exists must be a regular file (not a
 * link) owned by `owner`.
 */
export async function writeShareFile(html: string, options: WriteShareOptions): Promise<string> {
  const owner = "owner" in options ? options.owner : process.getuid?.();
  const shares = defaultShareDirectory(options.home);
  if (options.requested !== undefined) {
    const target = options.requested;
    if (!path.isAbsolute(target)) throw new Error("The transcript's path must be absolute.");
    if (!/\.html$/i.test(target)) throw new Error("The transcript's file name must end in .html.");
    const folder = path.dirname(target);
    if (folder === shares) await ownDirectory(shares, owner);
    const found = await stat(folder).catch(() => undefined);
    if (!found?.isDirectory()) throw new Error(`The folder ${folder} does not exist.`);
    const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
    if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error(`${target} is not a regular file; choose another name.`);
    if (existing && owner !== undefined && existing.uid !== owner) throw new Error(`${target} belongs to another user; choose another name.`);
    const temporary = path.join(folder, `.${path.basename(target)}.${randomBytes(6).toString("hex")}.tmp`);
    // O_EXCL: a fresh file, never one that is already there (or a link planted in its place).
    await writeFile(temporary, html, { mode: 0o600, flag: "wx" });
    try {
      await replaceFile(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    return target;
  }
  await ownDirectory(shares, owner);
  const now = options.now ?? new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const base = `${options.code.replace(/[^A-Za-z0-9-]/g, "") || "room"}-${stamp}`;
  for (let attempt = 0; ; attempt++) {
    const target = path.join(shares, `${base}${attempt ? `-${attempt + 1}` : ""}.html`);
    try {
      await writeFile(target, html, { mode: 0o600, flag: "wx" });
      return target;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 20) throw error;
    }
  }
}

/** Creates ~/.multicode/shares (0700) if needed, and refuses one that is a link or someone else's. */
async function ownDirectory(directory: string, owner: number | undefined): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const found = await lstat(directory);
  if (!found.isDirectory() || found.isSymbolicLink()) throw new Error(`${directory} is not a folder.`);
  if (owner !== undefined && found.uid !== owner) throw new Error(`${directory} belongs to another user.`);
  if (process.platform !== "win32") await chmod(directory, 0o700);
}
