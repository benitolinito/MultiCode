import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { type GitConfigCheck, gitRawUnguarded } from "./git.js";

/**
 * Local git config keys that make git run a program, change where it
 * connects, or change what it reads while MultiCode works on the checkout.
 */
const riskyKeyPatterns: readonly RegExp[] = [
  /^core\.(fsmonitor|hookspath|sshcommand|pager|editor|askpass|gitproxy|attributesfile|worktree)$/,
  /^filter\./,
  /^diff\..+\.(textconv|command)$/,
  /^merge\..+\.driver$/,
  /^credential/,
  /^include(if)?\./,
  /^url\./,
  /^remote\..+\.(url|pushurl|uploadpack|receivepack|proxy)$/,
  /^http\./,
  /^gpg\./,
  /^commit\.gpgsign$/,
  /^protocol\./,
  /^lfs\./,
];

export function isRiskyGitConfigKey(key: string): boolean {
  const lower = key.toLowerCase();
  return riskyKeyPatterns.some((pattern) => pattern.test(lower));
}

interface ConfigEntry { origin: string; key: string; value: string }

interface ConfigRead { entries: ConfigEntry[]; fingerprint: string; watched: string[] }

const entryText = (entry: ConfigEntry) => `${entry.origin}\0${entry.key}\0${entry.value}`;

/** The risky local and worktree entries, and the local config files to watch. */
async function readRiskyConfig(root: string): Promise<ConfigRead> {
  const [listing, paths] = await Promise.all([
    gitRawUnguarded(root, ["config", "--list", "--show-origin", "--show-scope", "--includes", "-z"]),
    gitRawUnguarded(root, ["rev-parse", "--git-path", "config", "--git-path", "config.worktree"]),
  ]);
  const fields = listing.split("\0");
  const entries: ConfigEntry[] = [];
  const files = new Set<string>();
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const scope = fields[index] as string;
    const origin = fields[index + 1] as string;
    const record = fields[index + 2] as string;
    if (scope !== "local" && scope !== "worktree") continue;
    // Every local file is watched, so an include that gains a risky key later is noticed.
    if (origin.startsWith("file:")) files.add(origin.slice("file:".length));
    const newline = record.indexOf("\n");
    const key = (newline < 0 ? record : record.slice(0, newline)).toLowerCase();
    if (!isRiskyGitConfigKey(key)) continue;
    const value = newline < 0 ? "" : record.slice(newline + 1);
    entries.push({ origin, key, value });
    // An included file that is still empty has no entries of its own to show its origin.
    if (/^include(if\..*)?\.path$/.test(key) && origin.startsWith("file:") && value) {
      const included = value.startsWith("~/") ? path.join(homedir(), value.slice(2)) : path.resolve(root, path.dirname(origin.slice("file:".length)), value);
      files.add(path.relative(root, included));
    }
  }
  // Origins and --git-path results are relative to the worktree root.
  const watched = [...new Set([...paths.split("\n").filter(Boolean), ...files].map((file) => path.resolve(root, file)))].sort();
  const fingerprint = createHash("sha256").update(entries.map(entryText).sort().join("\n")).digest("hex");
  return { entries, fingerprint, watched };
}

async function stamp(files: readonly string[]): Promise<string> {
  const stamps = await Promise.all(files.map((file) => stat(file).then((info) => `${info.ino}:${info.size}:${info.mtimeMs}`, () => "missing")));
  return stamps.join("|");
}

/**
 * The local-config tripwire. A snapshot taken when the room starts is the
 * baseline; while the repository's risky local config differs from it,
 * check() reports the changed keys and the git helpers refuse to run there.
 * Reverting the change resumes; restarting the room re-baselines, which is how
 * a change is accepted. This is a narrow extra layer: editors and shell
 * prompts run git with the user's config too, so write-protecting .git is the
 * real defence.
 */
export class RepositoryConfigGuard implements GitConfigCheck {
  private watched: string[];
  private lastStamp: string | undefined;
  private lastResult: { ok: true } | { ok: false; changed: string[] } = { ok: true };
  private pending: Promise<{ ok: true } | { ok: false; changed: string[] }> | undefined;

  private constructor(private readonly root: string, private readonly baseline: ConfigRead, initialStamp: string) {
    this.watched = baseline.watched;
    this.lastStamp = initialStamp;
  }

  static async snapshot(root: string): Promise<RepositoryConfigGuard> {
    const baseline = await readRiskyConfig(root);
    return new RepositoryConfigGuard(root, baseline, await stamp(baseline.watched));
  }

  /**
   * The risky keys the repository's local config set when the room started, for a one-time note to the host. Not
   * `core.worktree`: git writes it itself in every submodule, so only a change to it says anything.
   */
  riskyKeys(): string[] { return [...new Set(this.baseline.entries.map((entry) => entry.key))].filter((key) => key !== "core.worktree").sort(); }

  check(): Promise<{ ok: true } | { ok: false; changed: string[] }> {
    this.pending ??= this.recheck().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async recheck(): Promise<{ ok: true } | { ok: false; changed: string[] }> {
    const current = await stamp(this.watched);
    if (current === this.lastStamp) return this.lastResult;
    const read = await readRiskyConfig(this.root);
    // The stamp taken before the read, so a write during it is noticed next time.
    this.lastStamp = read.watched.join("\0") === this.watched.join("\0") ? current : await stamp(read.watched);
    this.watched = read.watched;
    if (read.fingerprint === this.baseline.fingerprint) {
      this.lastResult = { ok: true };
    } else {
      const before = new Set(this.baseline.entries.map(entryText));
      const after = new Set(read.entries.map(entryText));
      const changed = [
        ...this.baseline.entries.filter((entry) => !after.has(entryText(entry))),
        ...read.entries.filter((entry) => !before.has(entryText(entry))),
      ].map((entry) => entry.key);
      this.lastResult = { ok: false, changed: [...new Set(changed)].sort() };
    }
    return this.lastResult;
  }
}
