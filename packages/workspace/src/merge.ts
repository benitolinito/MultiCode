import { execFile } from "node:child_process";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { createWorkspaceCheckpoint } from "./checkpoints.js";
import { applyPatch, git, gitRaw, sanitizeRoomId, tree } from "./git.js";
import { maxCollaborativeTextBytes } from "./projection.js";

export interface AgentTurnSnapshot { commit: string; sequence: number }
export interface WorkspaceChange {
  operation: "create" | "update" | "delete" | "rename";
  path: string;
  sourcePath?: string;
  content?: string;
  /** False when a change should remain outside participant-facing agent previews. */
  collaborative?: boolean;
}
export interface PendingWorkspaceProposal { version: 1; sequence: number; roomId: string; baseCommit: string; agentCommit: string; humanCommit: string; patchPath: string; createdAt: string; status: "pending" }

export async function captureSnapshotCommit(options: { cwd: string; roomId: string; sequence: number; baseCommit: string; parentCommit: string }): Promise<string> {
  const checkpoint = await createWorkspaceCheckpoint({ ...options, force: true });
  if (!checkpoint) throw new Error("Unable to capture workspace state");
  return checkpoint.commit;
}

export async function verifyOwnedHostWorktrees(sharedPath: string, agentPath: string, roomId: string): Promise<void> {
  const shared = await realpath(sharedPath); const agent = await realpath(agentPath); const sessionDirectory = path.dirname(agent); const markerPath = path.join(sessionDirectory, ".multicode-session.json");
  if (path.basename(agent) !== "agent") throw new Error("Refusing destructive operation outside a MultiCode-owned agent worktree");
  const marker = JSON.parse(await readFile(markerPath, "utf8")) as Record<string, unknown>;
  const validNonce = typeof marker.creationNonce === "string" && marker.creationNonce.length >= 32;
  const validV2 = marker.version === 2
    && path.dirname(shared) === sessionDirectory
    && path.basename(shared) === "shared"
    && marker.sharedPath === shared;
  const validV3 = marker.version === 3
    && marker.workspacePath === shared
    && typeof marker.leasePath === "string";
  if (marker.roomId !== sanitizeRoomId(roomId) || marker.agentPath !== agent || !validNonce || (!validV2 && !validV3)) throw new Error("Refusing destructive operation because the host workspace marker is invalid");
  if (validV3) {
    const lease = JSON.parse(await readFile(marker.leasePath as string, "utf8")) as Record<string, unknown>;
    if (lease.version !== 3 || lease.roomId !== marker.roomId || lease.repositoryRoot !== shared || lease.nonce !== marker.creationNonce) {
      throw new Error("Refusing destructive operation because the direct checkout lease is invalid");
    }
  }
  const [sharedCommon, agentCommon] = await Promise.all([git(shared, ["rev-parse", "--git-common-dir"]), git(agent, ["rev-parse", "--git-common-dir"])]);
  if (await realpath(path.resolve(shared, sharedCommon)) !== await realpath(path.resolve(agent, agentCommon))) throw new Error("Host worktrees do not belong to the same repository");
}

export async function prepareAgentTurnWorkspace(options: { sharedPath: string; agentPath: string; roomId: string; sequence: number; baseCommit: string; parentCommit: string }): Promise<AgentTurnSnapshot> {
  await verifyOwnedHostWorktrees(options.sharedPath, options.agentPath, options.roomId);
  const commit = await captureSnapshotCommit({ cwd: options.sharedPath, roomId: `${options.roomId}-turn-base`, sequence: options.sequence, baseCommit: options.baseCommit, parentCommit: options.parentCommit });
  await git(options.agentPath, ["reset", "--hard", commit]);
  await git(options.agentPath, ["clean", "-fd"]);
  return { commit, sequence: options.sequence };
}

export async function readTreeCollaborativeText(cwd: string, treeId: string, filePath: string): Promise<{ content: string } | { collaborative: false }> {
  const contents = await new Promise<Buffer>((resolve, reject) => {
    execFile("git", ["show", `${treeId}:${filePath}`], { cwd, encoding: "buffer", maxBuffer: 20 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) { reject(new Error(Buffer.from(stderr).toString("utf8") || error.message)); return; }
      resolve(Buffer.from(stdout));
    });
  });
  if (contents.byteLength > maxCollaborativeTextBytes) return { collaborative: false };
  try { return { content: new TextDecoder("utf-8", { fatal: true }).decode(contents) }; }
  catch { return { collaborative: false }; }
}

export async function mergeAgentWorkspace(options: {
  sharedPath: string;
  agentPath: string;
  sessionDirectory: string;
  roomId: string;
  baseCommit: string;
  turn: AgentTurnSnapshot;
  withCommitLock: <T>(operation: () => Promise<T>) => Promise<T>;
  /** Journal the merged changes while the workspace lock is held. The Git patch is already visible in the shared checkout. */
  onCommitted?: (changes: WorkspaceChange[]) => Promise<void>;
}): Promise<{ status: "unchanged" | "merged" | "conflicted"; proposalPath?: string; changes?: WorkspaceChange[] }> {
  await verifyOwnedHostWorktrees(options.sharedPath, options.agentPath, options.roomId);
  const agentCommit = await captureSnapshotCommit({ cwd: options.agentPath, roomId: `${options.roomId}-agent-final`, sequence: options.turn.sequence, baseCommit: options.baseCommit, parentCommit: options.turn.commit });
  if (await tree(options.agentPath, agentCommit) === await tree(options.agentPath, options.turn.commit)) return { status: "unchanged" };
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const humanCommit = await captureSnapshotCommit({ cwd: options.sharedPath, roomId: `${options.roomId}-human-current`, sequence: options.turn.sequence + attempt, baseCommit: options.baseCommit, parentCommit: options.turn.commit });
    let mergedTree: string;
    try {
      mergedTree = (await git(options.sharedPath, ["merge-tree", "--write-tree", "--no-messages", `--merge-base=${options.turn.commit}`, humanCommit, agentCommit])).split("\n")[0] ?? "";
      if (!/^[a-f0-9]{40,64}$/.test(mergedTree)) throw new Error("Merge engine did not produce a tree");
    } catch {
      const proposal = await gitRaw(options.agentPath, ["diff", "--binary", options.turn.commit, agentCommit]);
      const proposalDirectory = path.join(options.sessionDirectory, "proposals"); await mkdir(proposalDirectory, { recursive: true });
      const proposalPath = path.join(proposalDirectory, `${options.turn.sequence}.patch`); await writeFile(proposalPath, proposal, "utf8");
      const metadata: PendingWorkspaceProposal = { version: 1, sequence: options.turn.sequence, roomId: options.roomId, baseCommit: options.turn.commit, agentCommit, humanCommit, patchPath: proposalPath, createdAt: new Date().toISOString(), status: "pending" };
      await writeFile(path.join(proposalDirectory, `${options.turn.sequence}.json`), JSON.stringify(metadata, null, 2), { mode: 0o600 });
      return { status: "conflicted", proposalPath };
    }
    const patchText = await gitRaw(options.sharedPath, ["diff", "--binary", humanCommit, mergedTree]);
    const nameStatus = await gitRaw(options.sharedPath, ["diff", "--name-status", "-M", "-z", humanCommit, mergedTree]);
    const fields = nameStatus.split("\0").filter(Boolean); const changes: WorkspaceChange[] = [];
    for (let index = 0; index < fields.length;) {
      const status = fields[index++] as string;
      if (status.startsWith("R")) {
        const sourcePath = fields[index++] as string; const destinationPath = fields[index++] as string;
        const text = await readTreeCollaborativeText(options.sharedPath, mergedTree, destinationPath);
        changes.push({ operation: "rename", sourcePath, path: destinationPath, ...text });
      }
      else {
        const filePath = fields[index++] as string; const operation = status === "A" ? "create" : status === "D" ? "delete" : "update";
        if (operation === "delete") changes.push({ operation, path: filePath });
        else changes.push({ operation, path: filePath, ...await readTreeCollaborativeText(options.sharedPath, mergedTree, filePath) });
      }
    }
    const applied = await options.withCommitLock(async () => {
      const verification = await captureSnapshotCommit({ cwd: options.sharedPath, roomId: `${options.roomId}-merge-verify`, sequence: options.turn.sequence + attempt, baseCommit: options.baseCommit, parentCommit: humanCommit });
      if (await tree(options.sharedPath, verification) !== await tree(options.sharedPath, humanCommit)) return false;
      await applyPatch(options.sharedPath, patchText, true);
      await applyPatch(options.sharedPath, patchText, false);
      try {
        if (options.onCommitted) await options.onCommitted(changes);
      } catch (error) {
        try { await applyPatch(options.sharedPath, patchText, false, true); }
        catch (rollbackError) { throw new AggregateError([error, rollbackError], "Workspace commit failed and its Git projection could not be rolled back"); }
        throw error;
      }
      return true;
    });
    if (applied) return { status: "merged", changes };
  }
  throw new Error("Human workspace kept changing during merge; retry the Codex proposal later");
}
