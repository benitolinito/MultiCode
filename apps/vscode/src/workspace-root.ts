import path from "node:path";

/** Windows paths compare without case: Uri.fsPath lowercases the drive letter, realpath does not. */
export function samePath(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
  const [a, b] = [path.resolve(left), path.resolve(right)];
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Participants should see only the managed room mirror, never a multi-root workspace. */
export function shouldOpenAsSoleWorkspaceRoot(currentRoots: readonly string[], targetRoot: string, platform: NodeJS.Platform = process.platform): boolean {
  return currentRoots.length !== 1 || !samePath(currentRoots[0] as string, targetRoot, platform);
}
