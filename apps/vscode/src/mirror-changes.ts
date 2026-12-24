import path from "node:path";
import * as vscode from "vscode";
import { gitDiffArgs, gitStream, type MirroredWorkspaceState } from "@multicode/workspace";
import { errorText, notify } from "./notify.js";
import { workspaceHandoffId } from "./workspace-handoff.js";
import { samePath } from "./workspace-root.js";
import { type ControlFileChanges, ControlFileReader, manageTrustAction, restrictedMirrorNote, reviewChangesAction, trustedMirrorWarning } from "./workspace-trust.js";

/** Checkpoints applied to a mirror whose control files nobody has been told of yet: everything between the two commits. */
interface Unreported { from: string; to: string }

/** What a new mirror is compared with: git knows this empty tree without it being in the repository. */
const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/** One spelling of a folder on Windows, where Uri.fsPath lowercases the drive letter and realpath does not. */
const unreportedKey = (root: string) => `multicode.mirrorChanges.${workspaceHandoffId(process.platform === "win32" ? root.toLowerCase() : root)}`;

function inMemory(): Pick<vscode.Memento, "get" | "update"> {
  const values = new Map<string, unknown>();
  return { get: <T>(key: string) => values.get(key) as T | undefined, update: (key: string, value: unknown) => { values.set(key, value); return Promise.resolve(); } };
}

/**
 * Tells a participant when checkpoints change control files (.vscode/, .devcontainer/, .envrc and the rest of policy's
 * list) in a mirror they trust, where VS Code may run them.
 *
 * Only the window that has the mirror open knows whether it is trusted. A checkpoint is often applied by another: the
 * one the room was joined from, which then opens the mirror. So what it brought is kept in VS Code's storage until a
 * window that has the mirror open and trusted has said it, and it is never called harmless before that.
 */
export class MirrorChanges {
  constructor(
    /** VS Code's storage for every window; on its own (in tests) what this window applied is all there is. */
    private readonly state: Pick<vscode.Memento, "get" | "update"> = inMemory(),
    private readonly diagnostic: (event: string, details: Record<string, unknown>) => void = () => undefined,
  ) {}

  /**
   * After a checkpoint is applied. `transfer` is undefined when the mirror already held it, else what the mirror held
   * before; a mirror with no version that could be read is compared with nothing at all. Returns a status bar note for
   * a window in Restricted Mode.
   */
  async applied(workspace: MirroredWorkspaceState, transfer: { previous: string | undefined } | undefined): Promise<string | undefined> {
    const { root, commit, sequence } = workspace;
    const before = transfer ? transfer.previous ?? emptyTree : commit;
    const kept = this.unreported(root);
    const restricted = this.openHere(root) && !vscode.workspace.isTrusted;
    // In Restricted Mode each version is noted as it comes, and trusting the folder later is a decision about all of it.
    if (kept || !restricted) await this.keep(root, { from: kept?.from ?? before, to: commit });
    if (!restricted) { await this.report(root); return undefined; }
    if (before === commit) return undefined;
    const changes = await this.changes(root, before, commit);
    return !changes || changes.total ? restrictedMirrorNote(sequence, changes) : undefined;
  }

  /** Says what was kept for the mirror this window has open and trusts, if anything. Call when that may have become so. */
  async check(): Promise<void> {
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const root = folder.uri.fsPath, kept = this.unreported(root);
      if (!kept) continue;
      if (vscode.workspace.isTrusted) await this.report(root);
      // A new mirror that nobody trusts yet: VS Code asks about the folder before anything in it can run.
      else if (kept.from === emptyTree) await this.keep(root, undefined);
    }
  }

  private unreported(root: string): Unreported | undefined {
    return this.state.get<Unreported>(unreportedKey(root));
  }

  private async keep(root: string, range: Unreported | undefined): Promise<void> {
    await this.state.update(unreportedKey(root), range && range.from !== range.to ? range : undefined);
  }

  private openHere(root: string): boolean {
    return (vscode.workspace.workspaceFolders ?? []).some((folder) => samePath(folder.uri.fsPath, root));
  }

  private async report(root: string): Promise<void> {
    const range = this.unreported(root);
    if (!range || !vscode.workspace.isTrusted || !this.openHere(root)) return;
    // Taken first, so that another call meanwhile does not say it twice; the check below warns whatever happens in it.
    await this.keep(root, undefined);
    const changes = await this.changes(root, range.from, range.to);
    if (changes && !changes.total) return;
    this.diagnostic("workspace.control_files_changed", { files: changes?.total });
    void notify.warn(trustedMirrorWarning(changes), ...(changes ? [reviewChangesAction] : []), manageTrustAction).then((choice) => {
      if (choice === reviewChangesAction && changes) return this.review(root, range, changes);
      if (choice === manageTrustAction) return vscode.commands.executeCommand("workbench.trust.manage");
      return undefined;
    }).then(undefined, (error: unknown) => this.diagnostic("workspace.control_files_review_failed", { message: errorText(error) }));
  }

  /** The control files that differ between two commits; undefined when they can't be listed. */
  private async changes(root: string, from: string, to: string): Promise<ControlFileChanges | undefined> {
    const reader = new ControlFileReader();
    try {
      await gitStream(root, gitDiffArgs(["--name-only", "--no-renames", "-z", from, to]), (chunk) => reader.read(chunk));
      return reader.result();
    } catch (error) {
      this.diagnostic("workspace.control_files_check_failed", { message: errorText(error) });
      return undefined;
    }
  }

  /** Open the changed control files as one multi-diff, the previous checkpoint against the new one, through the Git extension's `git:` documents. */
  private review(root: string, { from, to }: Unreported, { files, total }: ControlFileChanges): Thenable<unknown> {
    const at = (file: string, ref: string) => {
      const uri = vscode.Uri.file(path.join(root, file));
      return uri.with({ scheme: "git", query: JSON.stringify({ path: uri.fsPath, ref }) });
    };
    const title = `MultiCode: changed workspace settings${total > files.length ? ` (the first ${files.length} of ${total})` : ""}`;
    return vscode.commands.executeCommand("vscode.changes", title, files.map((file) => [vscode.Uri.file(path.join(root, file)), at(file, from), at(file, to)]));
  }
}
