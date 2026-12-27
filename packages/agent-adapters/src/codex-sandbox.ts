import { randomBytes } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, realpath, rename } from "node:fs/promises";
import path from "node:path";
import { normalizePolicySegment } from "@multicode/protocol";
import type { CodexSandboxCause } from "./policy.js";

/**
 * How much of MultiCode's policy Codex enforces in this process. Host-local:
 * the room sees only `enforcement`, through the policy statement.
 */
export interface CodexSandboxStatus {
  /** `full` once the MultiCode profile is active on the thread and passed its self-test. */
  enforcement: "full" | "partial";
  cause?: CodexSandboxCause;
  /** Why enforcement is partial. */
  reason?: string;
  /** Gaps that do not make enforcement partial, such as a workspace scan that stopped early. */
  warnings: string[];
  /**
   * With full enforcement, the protected names (from nestedGlobbedNames) Codex's sandbox can't keep sandboxed
   * commands from creating in subfolders here: ones the workspace already has in subfolders (nestedUnguarded), or
   * all of them when the self-test could create one (on Linux). The policy statement names them. Absent when none.
   */
  nestedUnblocked?: string[];
}

export const sandboxReasons: Record<CodexSandboxCause, string> = {
  "not-configured": "MultiCode's permission profile is not configured for this Codex adapter",
  unsupported: "Codex does not offer MultiCode's permission profile, so its commands can read MultiCode's room secrets and the host's credentials",
  rejected: "Codex did not start with MultiCode's permission profile, so MultiCode restarted it with its older sandbox, whose commands can read MultiCode's room secrets. Codex's output in the host's agent log says why; a Codex too old for permission profiles needs an update",
  "command-line-too-long": "Codex could not be started with MultiCode's permission profile because the command line would be longer than Windows allows, so MultiCode started it with its older sandbox, whose commands can read MultiCode's room secrets",
  "thread-mismatch": "Codex did not apply MultiCode's permission profile to the conversation and runs with its older sandbox, so its commands can read MultiCode's room secrets",
  "self-test": "Codex can't keep commands from reading MultiCode's room secrets or changing protected files on this system",
  unverified: "MultiCode can't check Codex's sandbox on Windows, so Codex's commands may be able to read MultiCode's room secrets or change protected files",
};

/** Why a workspace walk can stop early: scanWorkspaceSensitivePaths' caps, or an error. */
const scanUnfinished = "MultiCode could not finish checking the workspace (too many files, too slow, or an error)";

export const scanTruncatedWarning = `${scanUnfinished}, so some credential-like files may not be protected from Codex's commands, and it won't look for protected names such as .git that Codex's commands move into subfolders. Check new folders before you open them or run git there`;

/** What a notice adds when MultiCode will rename new protected names it finds after commands (checkNestedArrivals). */
const quarantineClause = (watching: boolean) => watching ? "; MultiCode renames any new one it finds after each command, and the existing ones stay read-only" : "; the existing ones stay read-only";

export const profileCollapsedWarning = (folders: readonly string[]) =>
  `Some folders in the workspace hold protected names such as .git that Codex's sandbox can't take one by one (too many, or a name with characters it can't be given), so commands can't change anything in them without asking: ${shownPaths(folders)}`;

export const profileReadOnlyWarning = (files: readonly string[]) =>
  `The workspace has protected names such as .git in subfolders that Codex's sandbox can't take one by one (too many, or in folders whose names have characters it can't be given), so commands can't change anything in the workspace without asking. Remove or rename those you don't need, then start the room again: ${shownPaths(files)}`;

export const profileRefusedWarning =
  "Codex did not take the list of protected names and credential-like files MultiCode found in the workspace, so commands can't change anything in the workspace without asking, and may read credential-like files such as .env in it. Codex's output in the host's agent log says why";

export const profileCredentialsWidenedWarning = (count: number) =>
  `The workspace has ${count} credential-like files that need an entry each in Codex's sandbox profile, more than it can hold, so every name like them is hidden from Codex's commands, templates such as .env.example included`;

export const profileCredentialsLeftWarning = (count: number, left: number, later: boolean) =>
  `The workspace has ${count} credential-like files, more than Codex's sandbox can hide on this system, so its commands may read the ${left} newest${later ? " and any added later" : ""}. Remove those you don't need, or keep them outside the workspace, then start the room again`;

export const credentialLinksLeftWarning = (files: readonly string[]) =>
  `Codex's sandbox can't hide what some credential-like links in the workspace lead to, so its commands may read it: a folder that holds the workspace, something commands need or that is read-only for them, something other than a file or folder, or nothing yet (MultiCode stops Codex once a file is there). Check: ${shownPaths(files)}`;

export const credentialLinkFoldersWarning = (files: readonly string[]) =>
  `Some links in the workspace have credential-like names and lead to a folder, so Codex's commands can't read anything in that folder. Rename or remove a link that isn't for credentials, then start the room again: ${shownPaths(files)}`;

export const nestedUnguardedWarning = (names: readonly string[], watching: boolean) =>
  `The workspace already has ${names.join(", ")} in subfolders that Codex's sandbox can't tell apart from new ones on this system, so sandboxed commands can create new ones in other folders without asking${quarantineClause(watching)}`;

export const nestedUncheckedWarning = (detail: string, watching: boolean) =>
  `Codex's sandbox did not stop a command from creating a protected name such as .git in a subfolder on this system (${detail}), so sandboxed commands may create them without asking${quarantineClause(watching)}`;

/**
 * The self-test's credential check could not keep a command from reading a credential-like file that was there
 * as it started. The policy statement makes no promise about these files in a Codex room, so this is a warning.
 */
export const credentialReadWarning = (detail: string) =>
  `Codex's sandbox did not keep a command from reading a credential-like file such as .env or *.key in the workspace on this system (${detail}), so sandboxed commands may read them`;

/**
 * A sandboxed command could create a credential-like file. Codex's sandbox then checks these names only against the
 * files there as a command starts (on Linux, where bubblewrap can only hide paths that exist), not as it opens them.
 */
export const credentialSnapshotWarning = "On this system Codex's sandbox hides credential-like files such as .env or *.key only if they are in the workspace when a command starts, so a command still running can read one added meanwhile; later commands can't";

/**
 * A workspace path a command chose, as a notice shows it: control characters escaped, so the name can't move the
 * host's cursor, start a terminal escape sequence or add a line, and a long name cut short.
 */
export const noticePath = (file: string) => {
  const capped = file.length > 200 ? `${file.slice(0, 200)}…` : file;
  return capped.replace(/[\u0000-\u001f\u007f-\u009f]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
};

const shownPaths = (files: readonly string[]) => files.slice(0, 5).map(noticePath).join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");

// Neutral about who made them: the walk can't tell a command's copy from one the host made meanwhile, such as a `git clone` in a terminal.
export const nestedArrivedWarning = (files: readonly string[]) =>
  `New protected names such as .git, or folders git takes for a repository, appeared in the workspace during the room (Codex's sandbox can't always stop that, such as for a folder a command moves in), and MultiCode could not rename them. Check them before you open those folders or run git there: ${shownPaths(files)}`;

export const linkedRepositoryWarning = (links: readonly string[]) =>
  `New links to a git repository outside the workspace appeared during the room. MultiCode doesn't check what they lead to. Look before you open them in VS Code or run git there: ${shownPaths(links)}`;

/** Folders MultiCode can't list that appeared during the room: `heldBack` when a command may have made them so, and Codex was stopped for it. */
export const unreadableArrivedWarning = (folders: readonly string[], heldBack: boolean) =>
  `MultiCode can't look inside new folders in the workspace, so it can't tell whether they hold a protected name such as .git, or a repository${heldBack ? ". So that this can't be used to bring one in unseen, MultiCode stopped Codex's turn and switched the room to ask mode, where Codex asks the room before it runs a command or changes a file. Make them readable or remove them before you change the mode back" : ""}. Check them before you open them or run git there: ${shownPaths(folders)}`;

/** Host only: nothing but the warning about links to repositories depends on it. */
export const linksUncheckedWarning = "The workspace has more links than MultiCode has time to follow, so it may not say when a new one leads to a git repository outside the workspace";

export const unreadableFoldersWarning = (folders: readonly string[]) =>
  `MultiCode can't look inside some folders in the workspace, so credential-like files and protected names there may not be protected from Codex's commands: ${shownPaths(folders)}`;

export const nestedQuarantinedWarning = (moves: ReadonlyArray<readonly [from: string, to: string]>) =>
  `New protected names such as .git, or folders git takes for a repository, appeared in the workspace during the room (Codex's sandbox can't always stop that, such as for a folder a command moves in). MultiCode renamed them so that git and VS Code don't use them; check what one holds before you rename it back: ${shownPaths(moves.map(([from, to]) => `${from} (now ${path.basename(to)})`))}`;

/** For a Codex that lets a command rename a folder above a protected path (letsRenameHolders). */
export const renamableHoldersWarning = "This version of Codex can't keep a command from renaming a folder that holds a protected path or a hidden file, so a later command could change or read it there; when MultiCode finds such a folder renamed, it stops the turn and then Codex. Update Codex on the host to 0.178.0 or newer, which refuses the rename";

/**
 * On Linux, where Codex's sandbox can't keep a command from replacing a link, nor an older one from renaming a folder,
 * for protected paths that lead elsewhere than when the profile was made (CodexRoomProfile.moved and renamed).
 */
export const movedPathsWarning = (files: readonly string[]) =>
  `Protected paths in the workspace lead elsewhere than when Codex's sandbox was set up (a link was added, changed or removed, or a folder above them renamed or replaced), so MultiCode stops Codex as soon as no turn is running. To carry on, the host checks them and restarts the room: reloading the VS Code window keeps this room; from the terminal, the host ends it and hosts the conversation again in a new one. Check: ${shownPaths(files)}`;

/** Why a prompt didn't reach Codex then. */
export const movedPathsStopped = "MultiCode stopped Codex, because protected paths in the workspace lead elsewhere than when its sandbox was set up";

/** What MultiCode adds to a name it renames: random, so a command can't make the rename fail by taking the name first. */
const quarantineSuffix = () => `.multicode-quarantined-${randomBytes(4).toString("hex")}`;

const sameEntry = (left: BigIntStats | undefined, right: BigIntStats | undefined) => left !== undefined && right !== undefined && left.dev === right.dev && left.ino === right.ino;

/**
 * Renames `name` to `to` in `folder`, a real path in the workspace, and says whether it did. A command still running
 * can swap a folder on the way for a link to one outside the workspace at any moment, and nothing out there may be
 * renamed. On Linux the rename goes through the opened folder, wherever its path leads by then. Elsewhere Node can only
 * rename by path, so one that turns out to have been elsewhere is taken back; a command that swaps the folder just for
 * the rename and back again could still have a `.git` or `HEAD` it can name renamed.
 */
async function renameIn(folder: string, name: string, to: string): Promise<boolean> {
  if (process.platform === "linux") {
    const handle = await open(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(() => undefined);
    if (!handle) return false;
    try {
      const opened = `/proc/self/fd/${handle.fd}`;
      if (await realpath(opened) !== folder) return false;
      await rename(`${opened}/${name}`, `${opened}/${to}`);
      return true;
    } catch {
      return false;
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
  const from = path.join(folder, name), renamed = path.join(folder, to);
  const entry = (file: string) => lstat(file, { bigint: true }).catch(() => undefined);
  const before = await entry(from);
  if (!before || await realpath(folder).catch(() => undefined) !== folder) return false;
  try { await rename(from, renamed); } catch { return false; }
  if (sameEntry(before, await entry(renamed)) && await realpath(folder).catch(() => undefined) === folder) return true;
  await rename(renamed, from).catch(() => undefined);
  return false;
}

/**
 * Renames the `HEAD` of a folder git takes for a repository's own directory (isGitDirectory in workspace-scan.ts), the one
 * entry git can't do without, so that git, and VS Code through it, no longer take the folder for a repository and
 * what its config names never runs. Returns the workspace-relative renames (none when the HEAD is already gone), or
 * undefined when one failed or the folder is no longer where the walk saw it (renameIn).
 */
export async function quarantineHead(workspace: string, folder: string): Promise<Array<[from: string, to: string]> | undefined> {
  if (await realpath(folder).catch(() => undefined) !== folder) return undefined;
  // A case-insensitive volume opens `head` as `HEAD`; the walk reads names the same way.
  const heads = (await readdir(folder).catch(() => undefined))?.filter((entry) => normalizePolicySegment(entry) === "head");
  if (!heads) return undefined;
  const moves: Array<[from: string, to: string]> = [];
  for (const head of heads) {
    const to = `${head}${quarantineSuffix()}`;
    if (!await renameIn(folder, head, to)) return undefined;
    moves.push([path.relative(workspace, path.join(folder, head)), path.relative(workspace, path.join(folder, to))]);
  }
  return moves;
}

/**
 * Renames a protected name that arrived in a subfolder during the room (checkNestedArrivals), such as `sub/.git` to
 * `sub/.git.multicode-quarantined-1a2b3c4d`: git and VS Code look for the name itself, and VS Code opens a nested
 * repository it finds the next time the folder is opened, running that repository's config (core.fsmonitor and the
 * like) as the host user. Only names the launch walk did not find are passed here, so nothing that was there when the
 * room started is touched. Returns the new workspace-relative path, or undefined when the name could not be renamed.
 */
export async function quarantineArrival(workspace: string, file: string): Promise<string | undefined> {
  const target = path.join(workspace, file);
  const folder = path.dirname(target);
  if (await realpath(folder).catch(() => undefined) !== folder) return undefined;
  const renamed = `${target}${quarantineSuffix()}`;
  if (!await renameIn(folder, path.basename(target), path.basename(renamed))) return undefined;
  // Under its new name a `.git` folder is still a repository to git run inside it, as VS Code does in a folder it scans
  // deeper than its default, so its HEAD is renamed too. Should that fail, the next walk finds it as a repository.
  if ((await lstat(renamed).catch(() => undefined))?.isDirectory()) await quarantineHead(workspace, renamed);
  return path.relative(workspace, renamed);
}

export const nestedUncheckableWarning = (heldBack: boolean) =>
  `${scanUnfinished}, so it has stopped looking for protected names such as .git, and for repositories, that Codex's commands move into subfolders${heldBack ? ". So that this can't be used to bring one in unseen, MultiCode stopped Codex's turn and switched the room to ask mode, where Codex asks the room before it runs a command or changes a file" : ""}. Check new folders before you open them or run git there${heldBack ? ", and before you change the mode back" : ""}`;
