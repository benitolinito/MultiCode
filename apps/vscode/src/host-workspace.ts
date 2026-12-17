import { listForMessage, type RepositoryInfo } from "@multicode/workspace";

/** Why this checkout can't host yet, naming the uncommitted files; undefined when it can. */
export function hostingRepositoryWarning(repository: Pick<RepositoryInfo, "dirty" | "operationInProgress"> & Partial<Pick<RepositoryInfo, "changedPaths">>): string | undefined {
  if (repository.operationInProgress) {
    return "Finish the current Git operation (a merge, rebase, cherry-pick or revert) before hosting a MultiCode room.";
  }
  if (repository.dirty) {
    const paths = repository.changedPaths ?? [];
    return `MultiCode requires a clean Git working tree with no uncommitted changes. Commit or stash all tracked and untracked changes before hosting a room.${paths.length ? `\n\nUncommitted: ${listForMessage(paths)}.` : ""}`;
  }
  return undefined;
}

/** The question before hosting a checkout that tracks files that look like secrets: everyone who joins receives them. */
export function sensitiveFilesQuestion(paths: readonly string[]): { message: string; detail: string } {
  return {
    message: "Share files that look like secrets?",
    detail: `This repository tracks files that look like credentials: ${listForMessage(paths)}. Everyone who joins the room receives a copy of the repository, these files included. Share them only if every participant may have them.`,
  };
}
