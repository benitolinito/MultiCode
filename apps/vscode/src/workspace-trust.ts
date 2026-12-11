import { isWorkspaceControlPath } from "@multicode/protocol/policy";

/**
 * Workspace Trust for MultiCode. The extension declares limited support for
 * untrusted workspaces (see `capabilities` in package.json): joining and
 * viewing a room work in Restricted Mode, so nobody needs to trust a shared
 * mirror, while hosting runs an agent on the folder and needs trust. These are
 * the pure parts; collaboration.ts and extension.ts show the messages.
 */

export const manageTrustAction = "Manage Workspace Trust";
export const reviewChangesAction = "Review Changes";
export const hostingNeedsTrustMessage = "Hosting runs an agent with this folder's code. Trust the folder first.";
export const mirrorTrustNotice = "You don't need to trust the shared workspace; MultiCode works in Restricted Mode.";

/** The paths, among those a checkpoint changed, that can run code or change tools in a trusted folder (editor, container, agent, hook and CI settings). */
export function controlFileChanges(paths: readonly string[]): string[] {
  return [...new Set(paths.filter((file) => file && isWorkspaceControlPath(file)))];
}

/** Paths from `git diff --name-only -z` output. */
export function nullSeparatedPaths(output: string): string[] {
  return output.split("\0").filter(Boolean);
}

export type MirrorChangeWarning =
  /** A trusted mirror: show a warning offering a review of the changes and the trust settings. */
  | { kind: "warning"; message: string; files: string[] }
  /** An untrusted mirror: VS Code does not run these files there, so a status-bar note is enough. */
  | { kind: "note"; note: string; files: string[] };

function fileList(files: readonly string[]): string {
  const shown = files.slice(0, 5).join(", ");
  return files.length > 5 ? `${shown} and ${files.length - 5} more` : shown;
}

/**
 * Decides what to tell a participant when a checkpoint changes control files
 * in their mirror. Each room checkpoint (room and sequence) is reported once,
 * so a checkpoint applied again after a reconnect does not warn twice.
 */
export class MirrorChangeWarnings {
  private readonly reported = new Set<string>();

  next(change: { roomId: string; sequence: number; changed: readonly string[]; trusted: boolean }): MirrorChangeWarning | undefined {
    const files = controlFileChanges(change.changed);
    if (!files.length) return undefined;
    const key = `${change.roomId}\0${change.sequence}`;
    if (this.reported.has(key)) return undefined;
    this.reported.add(key);
    const list = fileList(files);
    if (!change.trusted) {
      return { kind: "note", files, note: `Version ${change.sequence} changed ${list}. Restricted Mode keeps them from running.` };
    }
    return {
      kind: "warning",
      files,
      message: `The shared workspace changed ${list}. In a trusted folder these files can run tasks, hooks or tools. Review the changes, or stop trusting this folder.`,
    };
  }
}

/**
 * The gate in front of every way to host. Returns whether hosting may go on;
 * for an untrusted folder it shows a modal offering the trust settings and
 * returns false, so no host process starts.
 */
export async function ensureTrustedToHost(ui: {
  isTrusted: boolean;
  showWarningMessage(message: string, options: { modal: true }, ...items: string[]): PromiseLike<string | undefined>;
  executeCommand(command: string): PromiseLike<unknown>;
}): Promise<boolean> {
  if (ui.isTrusted) return true;
  if (await ui.showWarningMessage(hostingNeedsTrustMessage, { modal: true }, manageTrustAction) === manageTrustAction) {
    await ui.executeCommand("workbench.trust.manage");
  }
  return false;
}
