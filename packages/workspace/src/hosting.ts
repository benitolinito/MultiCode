import { isSensitiveWorkspacePath } from "@multicode/protocol";
import { hiddenChanges, gitRaw, inspectRepository, listForMessage } from "./git.js";
import type { RepositoryInfo } from "./types.js";

/**
 * What hosting needs of a checkout, read once for every place that checks it
 * (the CLI before a room, `multicode doctor`, VS Code before it starts the
 * CLI), so they agree on what blocks a room and say which files.
 */
export interface HostingReadiness {
  repository: RepositoryInfo;
  /** Tracked files every participant would receive that look like secrets (see `isSensitiveWorkspacePath`). */
  sensitivePaths: string[];
  /** Changed files that `git status` was told not to look at (see `hiddenChanges`). */
  hiddenPaths: string[];
}

export async function inspectHosting(cwd: string): Promise<HostingReadiness> {
  const repository = await inspectRepository(cwd);
  const [tracked, hiddenPaths] = await Promise.all([gitRaw(repository.root, ["ls-files", "-z"]), hiddenChanges(repository.root)]);
  return { repository, sensitivePaths: tracked.split("\0").filter(Boolean).filter(isSensitiveWorkspacePath), hiddenPaths };
}

/** Why a dirty checkout can't host, naming the files. */
export function uncommittedChangesMessage(repository: Pick<RepositoryInfo, "changedPaths">): string {
  const paths = repository.changedPaths;
  return `Commit or stash all tracked and untracked changes before starting a room${paths.length ? `. Uncommitted: ${listForMessage(paths)}` : ""}.`;
}

/** Why changes that git was told to ignore keep a room from starting: a room shares the files as they are. */
export function hiddenChangesMessage(paths: readonly string[], before = "starting a room"): string {
  return `Git was told to ignore your changes to ${listForMessage(paths)}, but everyone in the room would get them. Run git update-index --no-skip-worktree <file>, or --no-assume-unchanged if that is how it was hidden, then commit, stash or undo the changes before ${before}.`;
}

export const operationInProgressMessage = "Finish the current Git operation (a merge, rebase, cherry-pick or revert) before starting a room.";

/** The blockers a room can't start with, in the order the CLI checks them. Tracked sensitive files are separate: the host may agree to share them. */
export function hostingBlockers({ repository, hiddenPaths }: { repository: Pick<RepositoryInfo, "dirty" | "changedPaths" | "operationInProgress">; hiddenPaths: readonly string[] }): string[] {
  return [
    ...(repository.dirty ? [uncommittedChangesMessage(repository)] : []),
    ...(hiddenPaths.length ? [hiddenChangesMessage(hiddenPaths)] : []),
    ...(repository.operationInProgress ? [operationInProgressMessage] : []),
  ];
}

/** Tracked secrets-like files, listed. */
export function sensitiveFilesSummary(paths: readonly string[]): string {
  return `Tracked files that look like secrets go to everyone in the room: ${listForMessage(paths)}.`;
}
