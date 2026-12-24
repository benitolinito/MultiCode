import { StringDecoder } from "node:string_decoder";
import { spellOutHidden } from "@multicode/protocol";
import { isWorkspaceControlPath, protectedWorkspaceRule } from "@multicode/protocol/policy";

/**
 * Workspace Trust for MultiCode. The extension declares limited support for
 * untrusted workspaces (see `capabilities` in package.json): joining and
 * viewing a room work in Restricted Mode, so nobody needs to trust a shared
 * mirror, while hosting runs an agent on the folder and needs trust. These are
 * the pure parts; mirror-changes.ts and extension.ts show the messages.
 */

export const manageTrustAction = "Manage Workspace Trust";
export const reviewChangesAction = "Review Changes";
export const hostingNeedsTrustMessage = "Hosting runs an agent with this folder's code. Trust the folder first.";
export const mirrorTrustNotice = "You don't need to trust the shared workspace; MultiCode works in Restricted Mode.";

/** The files, among those a checkpoint changed, that can run code or change tools in a trusted folder (editor, container, agent, hook and CI settings). */
export interface ControlFileChanges {
  total: number;
  /** The first `maxReviewed` of them, for the review. */
  files: string[];
  /** Those a message names: one of each kind, so no number of one kind hides another, then the first of the rest. */
  named: string[];
}

const maxReviewed = 1_000;
/** At least one for each kind of control file in policy.ts. */
const maxNamed = 8;
/** Characters of one name; eight such names and the text before them fit the 1,000 a VS Code notification shows. */
const maxNameChars = 60;

/** Reads `git diff --name-only -z` output as it arrives, so a list of any length is read and only control files are kept. */
export class ControlFileReader {
  private total = 0;
  private readonly files: string[] = [];
  private readonly firstOfKind = new Map<string, string>();
  private readonly decoder = new StringDecoder("utf8");
  private partial = "";

  read(chunk: Buffer): void {
    const paths = (this.partial + this.decoder.write(chunk)).split("\0");
    this.partial = paths.pop() ?? "";
    for (const file of paths) {
      if (!file || !isWorkspaceControlPath(file)) continue;
      this.total += 1;
      if (this.files.length < maxReviewed) this.files.push(file);
      const kind = protectedWorkspaceRule(file)?.id ?? "";
      if (!this.firstOfKind.has(kind)) this.firstOfKind.set(kind, file);
    }
  }

  result(): ControlFileChanges {
    return { total: this.total, files: this.files, named: [...new Set([...this.firstOfKind.values(), ...this.files])].slice(0, maxNamed) };
  }
}

/** A file name others chose, as a message shows it: hidden characters spelled out, no quote of its own, and cut in the middle when long. */
function quoted(file: string): string {
  const characters = [...spellOutHidden(file).replace(/["\u201c\u201d\u201e\u201f]/g, "'")];
  const shown = characters.length > maxNameChars ? [...characters.slice(0, maxNameChars / 2), "\u2026", ...characters.slice(1 - maxNameChars / 2)] : characters;
  return `"${shown.join("")}"`;
}

/** What changed, after the advice, so that no name can push the advice out of the message. */
function fileList({ total, named }: ControlFileChanges): string {
  const more = total - named.length;
  return `${named.map(quoted).join(", ")}${more > 0 ? ` and ${more} more not shown` : ""}`;
}

/** The warning in a window that trusts the mirror. `changes` is undefined when they couldn't be listed, which is no sign that nothing changed. */
export function trustedMirrorWarning(changes: ControlFileChanges | undefined): string {
  return changes
    ? `The shared workspace, which this window trusts, has new or changed files that can run tasks, hooks or tools. Review the changes, or stop trusting this folder. Changed: ${fileList(changes)}.`
    : "MultiCode could not check which files changed in the shared workspace, which this window trusts. They may include settings, tasks or hooks that run here. Look through them, or stop trusting this folder.";
}

/** The status bar note in a window that has the mirror open in Restricted Mode. */
export function restrictedMirrorNote(sequence: number, changes: ControlFileChanges | undefined): string {
  const kept = "Restricted Mode keeps VS Code from running them in this window.";
  return changes
    ? `Version ${sequence} changed files that can run tasks, hooks or tools. ${kept} Changed: ${fileList(changes)}.`
    : `MultiCode could not check whether version ${sequence} changed files that can run tasks, hooks or tools. ${kept}`;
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
