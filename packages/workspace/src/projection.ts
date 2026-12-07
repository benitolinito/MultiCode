import { createHash } from "node:crypto";
import path from "node:path";
import { type WorkspaceProjectionIdentity, type WorkspaceProjectionRecord } from "./types.js";

export const maxCollaborativeTextBytes = 96 * 1024;

/**
 * Records the exact content most recently accepted or materialized by the room
 * authority. Filesystem watchers use this ledger to distinguish their own
 * projection writes from genuinely external edits.
 */
export class WorkspaceProjectionTracker {
  private readonly records = new Map<string, WorkspaceProjectionRecord>();

  record(filePath: string, contents: string, identity: WorkspaceProjectionIdentity = {}): WorkspaceProjectionRecord {
    const record: WorkspaceProjectionRecord = {
      path: filePath,
      contentHash: projectionContentHash(contents),
      ...identity,
    };
    this.records.set(filePath, record);
    return { ...record };
  }

  matches(filePath: string, contents: string, identity: Pick<WorkspaceProjectionIdentity, "fileId" | "documentEpoch"> = {}): boolean {
    const record = this.records.get(filePath);
    if (!record || record.contentHash !== projectionContentHash(contents)) return false;
    if (identity.fileId !== undefined && record.fileId !== identity.fileId) return false;
    if (identity.documentEpoch !== undefined && record.documentEpoch !== identity.documentEpoch) return false;
    return true;
  }

  move(sourcePath: string, destinationPath: string): void {
    const record = this.records.get(sourcePath);
    this.records.delete(sourcePath);
    if (record) this.records.set(destinationPath, { ...record, path: destinationPath });
  }

  forget(filePath: string): void { this.records.delete(filePath); }
  clear(): void { this.records.clear(); }
  get(filePath: string): WorkspaceProjectionRecord | undefined {
    const record = this.records.get(filePath);
    return record ? { ...record } : undefined;
  }
}

export function projectionContentHash(contents: string): string {
  return createHash("sha256").update(contents).digest("hex");
}
