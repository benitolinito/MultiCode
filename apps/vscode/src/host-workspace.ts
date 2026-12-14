import type { RepositoryInfo } from "@multicode/workspace";

export function hostingRepositoryWarning(repository: Pick<RepositoryInfo, "dirty" | "operationInProgress">): string | undefined {
  if (repository.operationInProgress) {
    return "Finish the current Git operation before hosting a MultiCode room.";
  }
  if (repository.dirty) {
    return "MultiCode requires a clean Git working tree with no uncommitted changes. Commit or stash all tracked and untracked changes before hosting a room.";
  }
  return undefined;
}
