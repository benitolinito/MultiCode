import { realpathSync } from "node:fs";
import path from "node:path";
import * as vscode from "vscode";
import { normalizePolicyPath, normalizePolicySegment } from "@multicode/protocol/policy";
import { gitDiffArgs, gitStream, type MirroredWorkspaceState } from "@multicode/workspace";
import { followLinksInside, linkOnDisk } from "./file-link.js";
import { errorText, notify } from "./notify.js";
import { workspaceHandoffId } from "./workspace-handoff.js";
import { samePath } from "./workspace-root.js";
import { bothChanges, type ControlFileChanges, controlFileKind, type ControlFileKind, ControlFileReader, manageTrustAction, restrictedMirrorNote, nulRecords, reviewChangesAction, trustedMirrorWarning } from "./workspace-trust.js";

/** Checkpoints applied to a mirror whose control files nobody has been told of yet: everything between the two commits. */
interface Unreported {
  from: string;
  to: string;
  /**
   * The control files each of them changed, also those a later one put back; null when one couldn't be checked. Versions
   * before 0.8.2 kept only the commits.
   */
  changes?: ControlFileChanges | null;
}

/** What a new mirror is compared with: git knows this empty tree without it being in the repository. */
const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/** With more links than this at or behind control paths, the change counts as one that couldn't be checked. */
const maxFollowed = 1_000;

/**
 * Tells the control files in a mirror whose working tree holds `commit`. Besides those policy.ts names, these are the
 * files that tools reach through a link at such a name (`.vscode` pointing to `cfg`), and those in a folder git takes
 * for a repository of its own, whose config names programs git runs.
 */
async function controlFilesOf(root: string, commit: string): Promise<ControlFileKind> {
  const links: string[] = [];
  /** By folder, which of the entries that make one a git directory it holds (see isGitDirectory in agent-adapters). */
  const gitEntries = new Map<string, Set<string>>();
  await gitStream(root, ["ls-tree", "-r", "-t", "-z", "--full-tree", commit], nulRecords((record) => {
    const file = record.slice(record.indexOf("\t") + 1), slash = file.lastIndexOf("/");
    if (record.startsWith("120000 ")) links.push(file);
    if (slash < 0 || file.length - slash > 12) return;
    const name = normalizePolicySegment(file.slice(slash + 1));
    if (!["head", "commondir", "objects", "refs"].includes(name)) return;
    const folder = file.slice(0, slash);
    gitEntries.set(folder, (gitEntries.get(folder) ?? new Set()).add(name));
  }));
  const spelled = (file: string) => normalizePolicyPath(file).join("/");
  const within = (folder: string, file: string) => !folder || file === folder || file.startsWith(`${folder}/`);
  const inOneOf = (folders: ReadonlySet<string>, file: string) => {
    if (folders.has("") || folders.has(file)) return true;
    for (let slash = file.indexOf("/"); slash >= 0; slash = file.indexOf("/", slash + 1)) if (folders.has(file.slice(0, slash))) return true;
    return false;
  };
  const gitFolders = new Set([...gitEntries].filter(([, names]) => names.has("head") && (names.has("commondir") || (names.has("objects") && names.has("refs")))).map(([folder]) => spelled(folder)));
  const targets = new Set<string>();
  /** The links by how they are spelled, once there is one to follow. */
  let spellings: Array<[string, string]> | undefined;
  const followed = new Set<string>();
  const follow = (link: string) => {
    if (followed.has(link)) return;
    if (followed.size === maxFollowed) throw new Error("Too many links to follow");
    followed.add(link);
    const real = followLinksInside(root, path.join(root, link), realpathSync.native, linkOnDisk);
    const target = real === undefined ? undefined : spelled(path.relative(root, real));
    // A checkout without symlinks leaves the link as a plain file, which no tool follows.
    if (target === undefined || target === spelled(link) || targets.has(target)) return;
    targets.add(target);
    spellings ??= links.map((other) => [spelled(other), other]);
    for (const [name, other] of spellings) if (within(target, name)) follow(other);
  };
  for (const link of links) if (controlFileKind(link) !== undefined) follow(link);
  const linked = new Set(targets.size ? links : []);
  return (file) => {
    const kind = controlFileKind(file);
    if (kind !== undefined || !(targets.size || gitFolders.size)) return kind;
    const name = spelled(file);
    // A link on the way from a control path to its files may have changed, and any may be one.
    if (linked.has(file) || inOneOf(targets, name)) return "link";
    return inOneOf(gitFolders, name) ? "git folder" : undefined;
  };
}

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
    const changes = before === commit ? undefined : await this.changes(root, before, commit);
    const kept = this.unreported(root);
    const restricted = this.openHere(root) && !vscode.workspace.isTrusted;
    // In Restricted Mode each version is noted as it comes, and trusting the folder later is a decision about all of it.
    if (changes !== undefined && (kept || !restricted)) {
      const earlier = !kept ? undefined : kept.changes !== undefined ? kept.changes : await this.changes(root, kept.from, kept.to);
      const all = earlier && changes ? bothChanges(earlier, changes) : earlier === null ? null : changes;
      // A new mirror is kept whatever is in it: until somebody trusts it, nothing that follows is news either.
      if (kept || !all || all.total || before === emptyTree) await this.keep(root, { from: kept?.from ?? before, to: commit, changes: all });
    }
    if (!restricted) { await this.report(root); return undefined; }
    return changes === null || changes?.total ? restrictedMirrorNote(sequence, changes) : undefined;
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
    await this.state.update(unreportedKey(root), range);
  }

  private openHere(root: string): boolean {
    return (vscode.workspace.workspaceFolders ?? []).some((folder) => samePath(folder.uri.fsPath, root));
  }

  private async report(root: string): Promise<void> {
    const range = this.unreported(root);
    if (!range || !vscode.workspace.isTrusted || !this.openHere(root)) return;
    // Taken first, so that another call meanwhile does not say it twice; the check below warns whatever happens in it.
    await this.keep(root, undefined);
    const changes = range.changes !== undefined ? range.changes : range.from === range.to ? undefined : await this.changes(root, range.from, range.to);
    if (changes === undefined) return;
    if (changes && !changes.total) return;
    this.diagnostic("workspace.control_files_changed", { files: changes?.total });
    void notify.warn(trustedMirrorWarning(changes), ...(changes ? [reviewChangesAction] : []), manageTrustAction).then((choice) => {
      if (choice === reviewChangesAction && changes) return this.review(root, range, changes);
      if (choice === manageTrustAction) return vscode.commands.executeCommand("workbench.trust.manage");
      return undefined;
    }).then(undefined, (error: unknown) => this.diagnostic("workspace.control_files_review_failed", { message: errorText(error) }));
  }

  /** The control files that differ between two commits, the later one checked out; null when they can't be listed. */
  private async changes(root: string, from: string, to: string): Promise<ControlFileChanges | null> {
    try {
      const reader = new ControlFileReader(await controlFilesOf(root, to));
      await gitStream(root, gitDiffArgs(["--name-only", "--no-renames", "-z", from, to]), (chunk) => reader.read(chunk));
      return reader.result();
    } catch (error) {
      this.diagnostic("workspace.control_files_check_failed", { message: errorText(error) });
      return null;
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
