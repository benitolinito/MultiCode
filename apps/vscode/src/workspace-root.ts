import path from "node:path";

/** Windows paths compare without case: Uri.fsPath lowercases the drive letter, realpath does not. */
export function samePath(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
  const [a, b] = [path.resolve(left), path.resolve(right)];
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Whether `file` is `folder` or in it, by name. */
export function isWithin(folder: string, file: string): boolean {
  const relative = path.relative(folder, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** Participants should see only the managed room mirror, never a multi-root workspace. */
export function shouldOpenAsSoleWorkspaceRoot(currentRoots: readonly string[], targetRoot: string, platform: NodeJS.Platform = process.platform): boolean {
  return currentRoots.length !== 1 || !samePath(currentRoots[0] as string, targetRoot, platform);
}
