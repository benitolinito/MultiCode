import { execFile } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { type ManagedRoomWorktree, type RepositoryInfo } from "./types.js";

export const execFileAsync = promisify(execFile);
export async function git(cwd: string, args: string[]): Promise<string> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const { stdout } = await execFileAsync("git", args, {
        cwd,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
      });
      return stdout.trim();
    } catch (error) {
      if (attempt >= 7 || !isGitLockContention(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(25 * (2 ** attempt), 1_000)));
    }
  }
}

export function isGitLockContention(error: unknown): boolean {
  const value = error as { message?: unknown; stderr?: unknown };
  const detail = [value?.message, value?.stderr].filter((part): part is string => typeof part === "string").join("\n");
  return /Unable to create [^\r\n]*\.lock[^\r\n]*File exists|Another git process seems to be running/i.test(detail);
}

export async function gitWithEnv(cwd: string, args: string[], environment: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: { ...process.env, ...environment },
    encoding: "utf8",
    maxBuffer: 40 * 1024 * 1024,
  });
  return stdout.trim();
}

export function sanitizeRoomId(roomId: string): string {
  const sanitized = roomId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);

  if (!sanitized) {
    throw new Error("Room ID must contain at least one letter or number");
  }

  return sanitized;
}

export async function inspectRepository(cwd: string): Promise<RepositoryInfo> {
  let root: string;
  try {
    root = await git(cwd, ["rev-parse", "--show-toplevel"]);
  } catch {
    throw new Error(`${cwd} is not inside a Git repository`);
  }

  const [head, branch, status, gitDir] = await Promise.all([
    git(root, ["rev-parse", "HEAD"]),
    git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => ""),
    git(root, ["status", "--porcelain=v1"]),
    git(root, ["rev-parse", "--git-dir"]),
  ]);

  const absoluteGitDir = path.resolve(root, gitDir);
  const markers = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"];
  const markerStates = await Promise.all(
    markers.map((marker) => access(path.join(absoluteGitDir, marker)).then(() => true, () => false)),
  );
  const operationInProgress = markerStates.some(Boolean);

  return {
    root,
    head,
    branch: branch || null,
    dirty: status.length > 0,
    operationInProgress,
  };
}

export async function inspectManagedRoomWorktree(cwd: string): Promise<ManagedRoomWorktree | null> {
  const repository = await inspectRepository(cwd);
  const sessionDirectory = path.dirname(repository.root);
  const markerPath = path.join(sessionDirectory, ".multicode-session.json");
  let marker: unknown;
  try {
    marker = JSON.parse(await readFile(markerPath, "utf8"));
  } catch {
    return null;
  }
  if (!marker || typeof marker !== "object") return null;
  const value = marker as Record<string, unknown>;
  if (![2, 3].includes(value.version as number) || typeof value.roomId !== "string" || typeof value.repositoryRoot !== "string") return null;
  const current = path.resolve(repository.root);
  const role = value.version === 2 && typeof value.sharedPath === "string" && path.resolve(value.sharedPath) === current
    ? "shared"
    : typeof value.agentPath === "string" && path.resolve(value.agentPath) === current
      ? "agent"
      : null;
  if (!role) return null;
  return { version: value.version as 2 | 3, role, roomId: value.roomId, repositoryRoot: value.repositoryRoot, sessionDirectory };
}

export async function applyPatch(cwd: string, patchText: string, check: boolean, reverse = false): Promise<void> {
  if (!patchText) return;
  await new Promise<void>((resolve, reject) => {
    const child = execFile("git", ["apply", ...(check ? ["--check"] : []), ...(reverse ? ["--reverse"] : []), "--whitespace=nowarn", "-"], { cwd }, (error, _stdout, stderr) => error ? reject(new Error(stderr || error.message)) : resolve());
    child.stdin?.end(patchText);
  });
}

export async function tree(cwd: string, commit: string): Promise<string> { return git(cwd, ["rev-parse", `${commit}^{tree}`]); }
export async function gitRaw(cwd: string, args: string[]): Promise<string> {
  return (await execFileAsync("git", args, { cwd, encoding: "utf8", maxBuffer: 20 * 1024 * 1024 })).stdout;
}
