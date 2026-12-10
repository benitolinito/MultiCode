import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isSensitiveWorkspacePath } from "@multicode/protocol";
import type { GitAuthor, PromptRecord } from "./room/room-host.js";

export interface PullRequestOptions {
  cwd: string;
  prompts: PromptRecord[];
  title?: string;
  /** Open as a draft (the default) so the host reviews it before asking for review. */
  draft?: boolean;
}

export interface PullRequestResult {
  branch: string;
  base: string;
  files: number;
  additions: number;
  deletions: number;
  /** The pull request, when the GitHub CLI created it. */
  url?: string;
  /** Where to open one by hand when the GitHub CLI is missing or failed. */
  compareUrl?: string;
  /** Why the pull request was not created automatically. */
  note?: string;
}

interface RunResult { stdout: string; stderr: string }

function run(command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: { ...process.env, ...env } }, (error, stdout, stderr) => {
      if (error) {
        const detail = stderr.trim() || stdout.trim() || error.message;
        reject(Object.assign(new Error(detail), { code: (error as NodeJS.ErrnoException).code }));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

const git = async (cwd: string, args: string[], env?: NodeJS.ProcessEnv) => (await run("git", args, cwd, env)).stdout.trim();
/** Untrimmed output, for `-z` lists whose first path may begin with whitespace. */
const gitRaw = async (cwd: string, args: string[], env?: NodeJS.ProcessEnv) => (await run("git", args, cwd, env)).stdout;
const gitOptional = (cwd: string, args: string[]) => git(cwd, args).catch(() => "");

function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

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
  const chosen = title?.trim() || prompts[0]?.text.split("\n").find((line) => line.trim()) || "Changes from a MultiCode room";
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

/** The pull request description: who took part, what they asked for, and the size of the change. */
export function pullRequestBody(prompts: PromptRecord[], stats: { files: number; additions: number; deletions: number }): string {
  const names = [...new Set(prompts.map((prompt) => prompt.name))];
  const people = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
  const lines = [people ? `Made in a [MultiCode](https://benitolinito.github.io/MultiCode/) room with ${people}.` : "Made in a [MultiCode](https://benitolinito.github.io/MultiCode/) room.", ""];
  if (prompts.length) {
    lines.push("## Prompts", "");
    const shown = prompts.slice(-50);
    if (shown.length < prompts.length) lines.push(`_${prompts.length - shown.length} earlier prompts not shown._`, "");
    shown.forEach((prompt, index) => lines.push(`${index + 1}. **${prompt.name}:** ${oneLine(prompt.text, 500).replace(/([\\`*_[\]<>])/g, "\\$1")}`));
    lines.push("");
  }
  lines.push("## Changes", "", `${stats.files} ${stats.files === 1 ? "file" : "files"} changed, +${stats.additions} −${stats.deletions}`);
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

/**
 * Commits the room's changes onto a new branch and opens a pull request. The
 * commit is built in a temporary index, so the host's working tree, index, and
 * current branch are left exactly as they are while the room keeps running.
 * Sensitive files (such as .env) are never included.
 */
export async function openPullRequest(options: PullRequestOptions): Promise<PullRequestResult> {
  const root = await git(options.cwd, ["rev-parse", "--show-toplevel"]);
  const head = await git(root, ["rev-parse", "HEAD"]);
  const temporary = await mkdtemp(path.join(tmpdir(), "multicode-pr-"));
  const env = { GIT_INDEX_FILE: path.join(temporary, "index") };
  try {
    await git(root, ["read-tree", head], env);
    await git(root, ["add", "-A", "--", "."], env);
    const changed = (await gitRaw(root, ["diff", "--cached", "--name-only", "-z", head], env)).split("\0").filter(Boolean);
    const sensitive = changed.filter(isSensitiveWorkspacePath);
    if (sensitive.length) await git(root, ["reset", "-q", head, "--", ...sensitive], env);
    const numstat = await git(root, ["diff", "--cached", "--numstat", head], env);
    const stats = { files: 0, additions: 0, deletions: 0 };
    for (const line of numstat.split("\n").filter(Boolean)) {
      const [added, deleted] = line.split("\t");
      stats.files += 1;
      stats.additions += Number(added) || 0;
      stats.deletions += Number(deleted) || 0;
    }
    if (!stats.files) throw new Error("There are no changes to put in a pull request yet.");

    const tree = await git(root, ["write-tree"], env);
    const title = pullRequestTitle(options.prompts, options.title);
    const body = pullRequestBody(options.prompts, stats);
    const selfEmail = await gitOptional(root, ["config", "user.email"]);
    const trailers = coAuthors(options.prompts, selfEmail ? { name: "", email: selfEmail } : undefined).map((author) => `Co-authored-by: ${author.name} <${author.email}>`);
    const message = [title, `Prompts from a MultiCode room by ${[...new Set(options.prompts.map((prompt) => prompt.name))].join(", ") || "the host"}.`, ...(trailers.length ? [trailers.join("\n")] : [])];
    const commit = await git(root, ["commit-tree", tree, "-p", head, ...message.flatMap((paragraph) => ["-m", paragraph])]).catch((error: Error) => {
      throw new Error(/user\.(email|name)|identity/i.test(error.message) ? "Set your git name and email (git config user.name / user.email) before opening a pull request." : error.message);
    });

    const { remote, base } = await remoteAndBase(root);
    const branch = `multicode/${slugify(title)}-${randomBytes(3).toString("hex")}`;
    await git(root, ["push", "--quiet", remote, `${commit}:refs/heads/${branch}`]);
    const remoteUrl = await gitOptional(root, ["remote", "get-url", remote]);
    const result: PullRequestResult = { branch, base, ...stats };
    const manual = compareUrl(remoteUrl, base, branch);

    try {
      const created = await run("gh", ["pr", "create", "--head", branch, "--base", base, "--title", title, "--body", body, ...(options.draft === false ? [] : ["--draft"])], root);
      const url = created.stdout.trim().split("\n").reverse().find((line) => /^https?:\/\//.test(line.trim()));
      if (url) return { ...result, url: url.trim() };
      return { ...result, ...(manual ? { compareUrl: manual } : {}), note: "The GitHub CLI did not return a pull request URL." };
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      return { ...result, ...(manual ? { compareUrl: manual } : {}), note: missing ? "Install the GitHub CLI (gh) to open pull requests automatically." : `The GitHub CLI could not open the pull request: ${(error as Error).message}` };
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
