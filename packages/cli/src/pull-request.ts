import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { captureWorkspaceTree, egressTreeFilter, GitConfigChangedError, gitDiffArgs, gitRaw, git as workspaceGit, hardenedGitEnv, listForMessage } from "@multicode/workspace";
import { mayLeaveHost, type PullRequestPreview, type PullRequestResult } from "@multicode/protocol";
import { programPath } from "@multicode/protocol/windows-command";
import type { GitAuthor, PromptRecord } from "./room/room-host.js";
import { sanitizeTerminalText } from "./terminal-text.js";

interface PullRequestOptions {
  cwd: string;
  prompts: PromptRecord[];
  title?: string;
  creditMultiCode?: boolean;
  previewId?: string;
  /** Open as a draft (the default) so the host reviews it before asking for review. */
  draft?: boolean;
}

/**
 * Runs the GitHub CLI, passing MultiCode's git overrides to the git it runs. On Windows it is found on PATH only:
 * the repository is the working directory, and a gh.exe an agent wrote there must not run. gh runs a plain `git status`
 * to count uncommitted changes, which would run filters a submodule's own config names (see gitStatusArgs): with an index
 * that isn't there, git has no submodule to look into, and that count is only for a warning nobody sees.
 */
function gh(args: string[], cwd: string): Promise<string> {
  const noIndex = { GIT_INDEX_FILE: path.join(tmpdir(), `multicode-no-index-${randomBytes(8).toString("hex")}`), GIT_OPTIONAL_LOCKS: "0" };
  return new Promise((resolve, reject) => {
    execFile(programPath("gh"), args, { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: { ...process.env, ...hardenedGitEnv(), ...noIndex } }, (error, stdout, stderr) => {
      if (error) {
        // Never error.message: it holds the whole command line, the description made of everyone's prompts included.
        const { code, signal } = error as NodeJS.ErrnoException & { signal?: string | null };
        reject(Object.assign(new Error(stderr.trim() || stdout.trim() || `it stopped without saying why (${signal ?? (typeof code === "number" ? `exit code ${String(code)}` : String(code))})`), { code }));
        return;
      }
      resolve(stdout);
    });
  });
}

/** Git through the workspace helpers, with git's own message as the error. */
const git = (cwd: string, args: string[]) => workspaceGit(cwd, args).catch((error: unknown) => {
  if (error instanceof GitConfigChangedError) throw error;
  // The error's own message holds the command line, and a commit's message in it names people and quotes a prompt.
  const value = error as { stderr?: unknown; signal?: unknown; code?: unknown };
  throw new Error((typeof value.stderr === "string" && value.stderr.trim()) || `git ${args.find((arg) => /^[a-z][a-z-]*$/.test(arg)) ?? "command"} failed without saying why (${String(value.signal || value.code)}).`);
});
const gitOptional = (cwd: string, args: string[]) => git(cwd, args).catch(() => "");

function oneLine(text: string, max: number): string {
  const line = sanitizeTerminalText(text).replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * People's text without the references GitHub would act on in the host's name: a mention (which notifies), an issue or
 * pull request number (which "fixes #12" closes on merge) and a link to one. A zero-width space breaks each, so the text
 * reads the same. An email address and an ordinary link stay as they are.
 */
export function withoutReferences(text: string): string {
  return text
    .replace(/(?<![A-Za-z0-9])@(?=[A-Za-z0-9])/g, "@\u200b")
    .replace(/#(?=\d)/g, "#\u200b")
    .replace(/\b(GH-)(?=\d)/gi, "$1\u200b")
    .replace(/\b(https?:\/(?=\/)|www\.)(?=\/?[^\s/]+\/[^\s/]+\/[^\s/]+\/(?:issues|pull|discussions|commit)\/)/gi, "$1\u200b");
}

/** Escapes the characters that would make text into markdown (emphasis, strikethrough, code, links, HTML, `&#64;` for an @), and breaks its references. */
const markdownText = (text: string): string => ownMarkdownText(withoutReferences(text));
/** The same for what the host wrote, whose references are theirs to make. */
const ownMarkdownText = (text: string): string => text.replace(/[\\`*_~[\]<>]|&(?=#?[a-z0-9]+;)/gi, "\\$&");
/** Everyone who prompted or changed someone's prompt, by the names they chose, each on one line so none can start a paragraph (or trailers) of the commit message. */
const promptNames = (prompts: PromptRecord[]): string[] => [...new Set(prompts.flatMap((prompt) => [prompt, ...(prompt.editors ?? [])]).map(({ name }) => oneLine(name, 64)))];
/** "Ada", or "Ada, edited by Grace" for a prompt someone else changed while it waited. */
const promptCredit = (prompt: PromptRecord): string => [oneLine(prompt.name, 64), ...(prompt.editors?.length ? [`edited by ${prompt.editors.map(({ name }) => oneLine(name, 64)).join(" and ")}`] : [])].join(", ");

export function slugify(text: string): string {
  return text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "changes";
}

/** This machine's git identity in `cwd`, used to credit a participant as a co-author. */
export async function readGitAuthor(cwd: string): Promise<GitAuthor | undefined> {
  const [name, email] = await Promise.all([gitOptional(cwd, ["config", "user.name"]), gitOptional(cwd, ["config", "user.email"])]);
  return name && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) ? { name: name.slice(0, 128), email: email.slice(0, 256) } : undefined;
}

/** The pull request title: the one given or the room's first prompt; what the host wrote stays as it is. */
export function pullRequestTitle(prompts: PromptRecord[], title?: string): string {
  if (title?.trim()) return oneLine(title, 72);
  const first = oneLine(prompts[0]?.text.split("\n").find((line) => line.trim()) || "Shared workspace changes", 72);
  return prompts[0]?.byHost ? first : withoutReferences(first);
}

/** Co-authors are everyone who prompted (or changed a prompt) and shared a git identity, except the commit's own author. */
export function coAuthors(prompts: PromptRecord[], self?: GitAuthor): GitAuthor[] {
  const seen = new Set(self?.email ? [self.email.toLowerCase()] : []);
  const authors: GitAuthor[] = [];
  for (const { author } of prompts.flatMap((prompt) => [prompt, ...(prompt.editors ?? [])])) {
    if (!author || seen.has(author.email.toLowerCase())) continue;
    seen.add(author.email.toLowerCase());
    authors.push({ name: withoutReferences(oneLine(author.name, 128)).replace(/[<>]/g, ""), email: sanitizeTerminalText(author.email).replace(/[<>\s]/g, "") });
  }
  return authors;
}

/**
 * The pull request description: who took part, what they asked for, and the size of the change, and a line saying it
 * was made with MultiCode unless the host turned that off. The host sees the whole description in the preview first.
 */
export function pullRequestBody(prompts: PromptRecord[], stats: { files: number; additions: number; deletions: number }, creditMultiCode = true): string {
  const names = promptNames(prompts).map(markdownText);
  const people = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
  const lines = people ? [`Contributors: ${people}.`, ""] : [];
  if (prompts.length) {
    lines.push("## Prompts", "");
    const shown = prompts.slice(-50);
    if (shown.length < prompts.length) lines.push(`_${prompts.length - shown.length} earlier prompts not shown._`, "");
    shown.forEach((prompt, index) => lines.push(`${index + 1}. **${markdownText(promptCredit(prompt))}:** ${(prompt.byHost ? ownMarkdownText : markdownText)(oneLine(prompt.text, 500))}`));
    lines.push("");
  }
  lines.push("## Changes", "", `${stats.files} ${stats.files === 1 ? "file" : "files"} changed, +${stats.additions} −${stats.deletions}`);
  if (creditMultiCode) lines.push("", "Created with [MultiCode](https://multicode.party/).");
  return lines.join("\n");
}

/** A browser URL for opening a pull request by hand, for GitHub remotes. */
export function compareUrl(remoteUrl: string, base: string, branch: string): string | undefined {
  const match = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(remoteUrl.trim());
  if (!match) return undefined;
  return `https://github.com/${match[1]}/${match[2]}/compare/${encodeURIComponent(base)}...${encodeURIComponent(branch)}?expand=1`;
}

async function remoteAndBase(cwd: string): Promise<{ remote: string; base: string }> {
  const upstream = await gitOptional(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  const remotes = (await gitOptional(cwd, ["remote"])).split("\n").map((line) => line.trim()).filter(Boolean);
  // A branch can also track a local one, whose name may hold a slash too.
  const tracked = remotes.find((name) => upstream.startsWith(`${name}/`));
  if (tracked) return { remote: tracked, base: upstream.slice(tracked.length + 1) };
  const remote = remotes.includes("origin") ? "origin" : remotes[0];
  if (!remote) throw new Error("This repository has no remote to push the pull request branch to.");
  const remoteHead = await gitOptional(cwd, ["symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`]);
  const base = remoteHead.startsWith(`${remote}/`) ? remoteHead.slice(remote.length + 1) : await gitOptional(cwd, ["branch", "--show-current"]) || "main";
  return { remote, base };
}

/**
 * What the pull request holds besides its new commit: the commits on this branch that `base` does not have, made by
 * the host or by the agent during the room. `from` is the commit the two share. Without a copy of the remote branch to
 * compare with, those are the commits on none of the remote's branches this clone knows, and `from` is the one on the
 * remote they follow. Pushing sends every one of them, so when they can't be told the pull request is refused.
 */
async function earlierCommits(root: string, head: string, remote: string, base: string): Promise<{ from: string; subjects: string[]; sensitive: string[] }> {
  const remoteBranch = `refs/remotes/${remote}/${base}`;
  let from = await gitOptional(root, ["merge-base", head, remoteBranch]);
  let range = [head, "--not", remoteBranch];
  if (!from) {
    range = [head, "--not", `--remotes=${remote}`];
    const listed = (await git(root, ["rev-list", "--boundary", ...range])).split("\n").filter(Boolean);
    if (!listed.some((commit) => !commit.startsWith("-"))) return { from: head, subjects: [], sensitive: [] };
    const followed = listed.filter((commit) => commit.startsWith("-")).map((commit) => commit.slice(1));
    // One that another of them already holds says nothing more about what the remote has.
    const shared = followed.length ? (await git(root, ["merge-base", "--independent", ...followed])).split("\n").filter(Boolean) : [];
    if (shared.length !== 1) throw new Error(`MultiCode can't tell which of this branch's commits ${remote} already has. With the branch you propose to for <base>, run "git fetch ${remote} <base>:refs/remotes/${remote}/<base>" and "git remote set-head ${remote} <base>", then try again.`);
    from = shared[0] as string;
  }
  const subjects = (await git(root, ["log", "--format=%s", ...range])).split("\n").filter(Boolean);
  // Every file any of them touched, not only what is left at the end: a pull request publishes each commit.
  const files = (await gitRaw(root, ["-c", "log.showRoot=true", "log", "-c", "--no-renames", "--format=", "--name-only", "-z", ...range], { maxBuffer: 256 * 1024 * 1024 })).split("\0").filter(Boolean);
  return { from, subjects, sensitive: [...new Set(files)].filter((file) => !mayLeaveHost("pull-request", file, { sharedSensitive: new Set() })) };
}

/** Prepare the exact filtered tree and text without making a commit or contacting the remote. */
async function preparePullRequest(options: PullRequestOptions) {
  const root = await git(options.cwd, ["rev-parse", "--show-toplevel"]);
  const head = await git(root, ["rev-parse", "HEAD"]);
  const { remote, base } = await remoteAndBase(root);
  const { from, subjects, sensitive } = await earlierCommits(root, head, remote, base);
  // The same egress filter as room checkpoints, but a pull request never takes a sensitive file, consented or not.
  let withheld: string[] = [];
  const filter = egressTreeFilter({ point: "pull-request", consent: { sharedSensitive: new Set() }, reference: from, onWithheld: (files) => { withheld = files; } });
  const tree = await filter(root, await captureWorkspaceTree(root));
  // Commits already made go along as they are, unless one holds a sensitive file: then one commit takes their place.
  const parent = sensitive.length ? from : head;
  const committed = tree === await git(root, ["rev-parse", `${parent}^{tree}`]);
  const numstat = await git(root, gitDiffArgs(["--numstat", from, tree]));
  const stats = { files: 0, additions: 0, deletions: 0 };
  for (const line of numstat.split("\n").filter(Boolean)) {
    const [added, deleted] = line.split("\t");
    stats.files += 1;
    stats.additions += Number(added) || 0;
    stats.deletions += Number(deleted) || 0;
  }
  if (!stats.files) throw new Error("There are no changes to put in a pull request yet.");

  const title = pullRequestTitle(options.prompts, options.title);
  const body = pullRequestBody(options.prompts, stats, options.creditMultiCode);
  const selfEmail = await gitOptional(root, ["config", "user.email"]);
  const trailers = coAuthors(options.prompts, selfEmail ? { name: "", email: selfEmail } : undefined).map((author) => `Co-authored-by: ${author.name} <${author.email}>`);
  const message = [title, `Prompts by ${withoutReferences(promptNames(options.prompts).join(", ")) || "the host"}.`, ...(trailers.length ? [trailers.join("\n")] : [])];
  const count = subjects.length === 1 ? "1 commit" : `${subjects.length} commits`;
  const leftOut = listForMessage([...new Set([...sensitive, ...withheld])]);
  const note = sensitive.length
    ? `${count} on this branch become one here, because a pull request leaves out ${leftOut}. Your own branch keeps them.`
    : [...(leftOut ? [`Leaves out your changes to ${leftOut}, which can hold secrets.`] : []), ...(subjects.length ? [`Includes ${count} already on this branch:\n${[...subjects.slice(0, 10).map((subject) => `- ${oneLine(subject, 100)}`), ...(subjects.length > 10 ? [`- and ${subjects.length - 10} more`] : [])].join("\n")}`] : [])].join("\n") || undefined;
  const remoteUrl = await gitOptional(root, ["remote", "get-url", remote]);
  const commitMessage = committed ? "" : message.join("\n\n");
  const previewId = createHash("sha256").update(JSON.stringify([head, parent, tree, remote, remoteUrl, base, commitMessage, body])).digest("hex");
  return { root, parent, tree, committed, stats, message, remote, remoteUrl, preview: { title, body, commitMessage, base, previewId, ...(note ? { note } : {}) } };
}

export async function previewPullRequest(options: PullRequestOptions): Promise<PullRequestPreview> {
  return (await preparePullRequest(options)).preview;
}

/** Commit on a new branch, or put it at the commits already made when nothing is left to commit, leaving the host's checkout, index and current branch alone. */
export async function openPullRequest(options: PullRequestOptions): Promise<PullRequestResult> {
  const { root, parent, tree, committed, stats, message, remote, remoteUrl, preview } = await preparePullRequest(options);
  const { title, body, base } = preview;
  if (options.previewId !== undefined && options.previewId !== preview.previewId) {
    throw new Error("The pull request changed after preview. Review it again before publishing.");
  }
  const commit = committed ? parent : await git(root, ["commit-tree", tree, "-p", parent, ...message.flatMap((paragraph) => ["-m", paragraph])]).catch((error: Error) => {
    throw new Error(/user\.(email|name)|identity/i.test(error.message) ? "Set your git name and email (git config user.name / user.email) before opening a pull request." : error.message);
  });

  const branch = `multicode/${slugify(title)}-${randomBytes(3).toString("hex")}`;
  await git(root, ["push", "--quiet", "--recurse-submodules=no", remote, `${commit}:refs/heads/${branch}`]);
  const result: PullRequestResult = { branch, base, ...stats };
  const manual = compareUrl(remoteUrl, base, branch);

  try {
    const created = await gh(["pr", "create", "--head", branch, "--base", base, "--title", title, "--body", body, ...(options.draft === false ? [] : ["--draft"])], root);
    const url = created.trim().split("\n").reverse().find((line) => /^https?:\/\//.test(line.trim()));
    if (url) return { ...result, url: url.trim() };
    return { ...result, ...(manual ? { compareUrl: manual } : {}), note: "The GitHub CLI did not return a pull request URL." };
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return { ...result, ...(manual ? { compareUrl: manual } : {}), note: missing ? "Install the GitHub CLI (gh) to open pull requests automatically." : `The GitHub CLI could not open the pull request: ${(error as Error).message}` };
  }
}
