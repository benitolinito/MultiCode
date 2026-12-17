import { isSensitiveWorkspacePath } from "@multicode/protocol";
import { gitRaw, inspectRepository, listForMessage } from "./git.js";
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
}

export async function inspectHosting(cwd: string): Promise<HostingReadiness> {
  const repository = await inspectRepository(cwd);
  const tracked = (await gitRaw(repository.root, ["ls-files", "-z"])).split("\0").filter(Boolean);
  return { repository, sensitivePaths: tracked.filter(isSensitiveWorkspacePath) };
}

/** Why a dirty checkout can't host, naming the files. */
export function uncommittedChangesMessage(repository: Pick<RepositoryInfo, "changedPaths">): string {
  const paths = repository.changedPaths;
  return `Commit or stash all tracked and untracked changes before starting a room${paths.length ? `. Uncommitted: ${listForMessage(paths)}` : ""}.`;
}

export const operationInProgressMessage = "Finish the current Git operation (a merge, rebase, cherry-pick or revert) before starting a room.";

/** The blockers a room can't start with, in the order the CLI checks them. Tracked sensitive files are separate: the host may agree to share them. */
export function hostingBlockers(repository: Pick<RepositoryInfo, "dirty" | "changedPaths" | "operationInProgress">): string[] {
  return [
    ...(repository.dirty ? [uncommittedChangesMessage(repository)] : []),
    ...(repository.operationInProgress ? [operationInProgressMessage] : []),
  ];
}

/** Tracked secrets-like files, listed. */
export function sensitiveFilesSummary(paths: readonly string[]): string {
  return `Tracked files that look like secrets go to everyone in the room: ${listForMessage(paths)}.`;
}
