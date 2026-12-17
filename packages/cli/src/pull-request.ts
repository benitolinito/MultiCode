import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { captureWorkspaceTree, egressTreeFilter, GitConfigChangedError, gitDiffArgs, git as workspaceGit, hardenedGitEnv } from "@multicode/workspace";
import type { PullRequestPreview, PullRequestResult } from "@multicode/protocol";
import { programPath } from "@multicode/protocol/windows-command";
import type { GitAuthor, PromptRecord } from "./room/room-host.js";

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
 * the repository is the working directory, and a gh.exe an agent wrote there must not run.
 */
function gh(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(programPath("gh"), args, { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: { ...process.env, ...hardenedGitEnv() } }, (error, stdout, stderr) => {
      if (error) {
        const detail = stderr.trim() || stdout.trim() || error.message;
        reject(Object.assign(new Error(detail), { code: (error as NodeJS.ErrnoException).code }));
        return;
      }
      resolve(stdout);
    });
  });
}

/** Git through the workspace helpers, with git's own message as the error. */
const git = (cwd: string, args: string[]) => workspaceGit(cwd, args).catch((error: unknown) => {
  if (error instanceof GitConfigChangedError) throw error;
  const value = error as { stderr?: unknown; message?: unknown };
  throw new Error((typeof value.stderr === "string" && value.stderr.trim()) || String(value.message));
});
const gitOptional = (cwd: string, args: string[]) => git(cwd, args).catch(() => "");

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** Escapes the characters that would make text into markdown (emphasis, strikethrough, code, links, HTML). */
const markdownText = (text: string): string => text.replace(/([\\`*_~[\]<>])/g, "\\$1");
/** Everyone who prompted, by the names they chose, each on one line so none can start a paragraph (or trailers) of the commit message. */
const promptNames = (prompts: PromptRecord[]): string[] => [...new Set(prompts.map((prompt) => oneLine(prompt.name, 64)))];

export function slugify(text: string): string {
  return text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "changes";
}

/** This machine's git identity in `cwd`, used to credit a participant as a co-author. */
export async function readGitAuthor(cwd: string): Promise<GitAuthor | undefined> {
  const [name, email] = await Promise.all([gitOptional(cwd, ["config", "user.name"]), gitOptional(cwd, ["config", "user.email"])]);
  return name && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) ? { name: name.slice(0, 128), email: email.slice(0, 256) } : undefined;
}

/** The pull request title: the one given, or the room's first prompt. */
export function pullRequestTitle(prompts: PromptRecord[], title?: string): string {
  const chosen = title?.trim() || prompts[0]?.text.split("\n").find((line) => line.trim()) || "Shared workspace changes";
  return oneLine(chosen, 72);
}

/** Co-authors are everyone who prompted and shared a git identity, except the commit's own author. */
export function coAuthors(prompts: PromptRecord[], self?: GitAuthor): GitAuthor[] {
  const seen = new Set(self?.email ? [self.email.toLowerCase()] : []);
  const authors: GitAuthor[] = [];
  for (const prompt of prompts) {
    const author = prompt.author;
    if (!author || seen.has(author.email.toLowerCase())) continue;
    seen.add(author.email.toLowerCase());
    authors.push({ name: author.name.replace(/[<>\n]/g, ""), email: author.email.replace(/[<>\s]/g, "") });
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
    shown.forEach((prompt, index) => lines.push(`${index + 1}. **${markdownText(oneLine(prompt.name, 64))}:** ${markdownText(oneLine(prompt.text, 500))}`));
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
  const slash = upstream.indexOf("/");
  if (slash > 0) return { remote: upstream.slice(0, slash), base: upstream.slice(slash + 1) };
  const remotes = (await gitOptional(cwd, ["remote"])).split("\n").map((line) => line.trim()).filter(Boolean);
  const remote = remotes.includes("origin") ? "origin" : remotes[0];
  if (!remote) throw new Error("This repository has no remote to push the pull request branch to.");
  const remoteHead = await gitOptional(cwd, ["symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`]);
  const base = remoteHead.startsWith(`${remote}/`) ? remoteHead.slice(remote.length + 1) : await gitOptional(cwd, ["branch", "--show-current"]) || "main";
  return { remote, base };
}

/** Prepare the exact filtered tree and text without making a commit or contacting the remote. */
async function preparePullRequest(options: PullRequestOptions) {
  const root = await git(options.cwd, ["rev-parse", "--show-toplevel"]);
  const head = await git(root, ["rev-parse", "HEAD"]);
  // The same egress filter as room checkpoints, but a pull request never takes a sensitive file, consented or not.
  const filter = egressTreeFilter({ point: "pull-request", consent: { sharedSensitive: new Set() }, reference: head });
  const tree = await filter(root, await captureWorkspaceTree(root));
  const numstat = await git(root, gitDiffArgs(["--numstat", head, tree]));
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
  const message = [title, `Prompts by ${promptNames(options.prompts).join(", ") || "the host"}.`, ...(trailers.length ? [trailers.join("\n")] : [])];
  const { remote, base } = await remoteAndBase(root);
  const remoteUrl = await gitOptional(root, ["remote", "get-url", remote]);
  const commitMessage = message.join("\n\n");
  const previewId = createHash("sha256").update(JSON.stringify([head, tree, remote, remoteUrl, base, commitMessage, body])).digest("hex");
  return { root, head, tree, stats, message, remote, remoteUrl, preview: { title, body, commitMessage, base, previewId } };
}

export async function previewPullRequest(options: PullRequestOptions): Promise<PullRequestPreview> {
  return (await preparePullRequest(options)).preview;
}

/** Commit on a new branch, leaving the host's checkout, index and current branch alone. */
export async function openPullRequest(options: PullRequestOptions): Promise<PullRequestResult> {
  const { root, head, tree, stats, message, remote, remoteUrl, preview } = await preparePullRequest(options);
  const { title, body, base } = preview;
  if (options.previewId !== undefined && options.previewId !== preview.previewId) {
    throw new Error("The pull request changed after preview. Review it again before publishing.");
  }
  const commit = await git(root, ["commit-tree", tree, "-p", head, ...message.flatMap((paragraph) => ["-m", paragraph])]).catch((error: Error) => {
    throw new Error(/user\.(email|name)|identity/i.test(error.message) ? "Set your git name and email (git config user.name / user.email) before opening a pull request." : error.message);
  });

  const branch = `multicode/${slugify(title)}-${randomBytes(3).toString("hex")}`;
  await git(root, ["push", "--quiet", remote, `${commit}:refs/heads/${branch}`]);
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
