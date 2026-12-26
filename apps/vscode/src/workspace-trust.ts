import { StringDecoder } from "node:string_decoder";
import { spellOutHidden } from "@multicode/protocol";
import { foldPolicyCase, isWorkspaceControlPath, normalizePolicyPath, protectedWorkspaceRules } from "@multicode/protocol/policy";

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

/** The files, among those checkpoints changed, that can run code or change tools in a trusted folder (editor, container, agent, hook and CI settings). */
export interface ControlFileChanges {
  total: number;
  /** The first `maxReviewed` of them. One of each kind comes first, so that no number of one kind hides another. */
  files: string[];
}

/** Names the kind of control file a path is, such as `.vscode`; undefined for any other file. */
export type ControlFileKind = (file: string) => string | undefined;

const maxReviewed = 200;
/** At least one for each kind of control file: see controlFileKind, files behind links, and git folders. */
const maxNamed = 16;
/** Characters of one name; sixteen such names and the text before them fit the 1,000 a VS Code notification shows. */
const maxNameChars = 40;

const controlRules = protectedWorkspaceRules.filter((rule) => rule.names.every((name) => isWorkspaceControlPath(name)));
/** Each agent's and editor's folder is a kind of its own, as each is read by another program. */
const ownKinds = controlRules.filter((rule) => rule.id === "agent-settings" || rule.id === "editor-settings")
  .flatMap((rule) => rule.names).filter((name) => !name.includes("*")).map((name) => foldPolicyCase(name));

/** The kind of a file whose own path makes it a control file: the agent's or editor's folder it is in, or else its rule. */
export const controlFileKind: ControlFileKind = (file) => {
  const segments = normalizePolicyPath(file);
  return ownKinds.find((name) => segments.includes(name)) ?? controlRules.find((rule) => rule.matches(segments))?.id;
};

/** Files known to run something by themselves, the likeliest first. */
const runsByItself = ["tasks.json", "settings.json", "settings.local.json", "hooks.json", "mcp.json", "devcontainer.json", "launch.json", "config.toml"];
const rank = (file: string): number => {
  const known = runsByItself.indexOf(file.slice(file.lastIndexOf("/") + 1).toLowerCase());
  return known < 0 ? runsByItself.length : known;
};
/** Which of two files says more about a kind: one that runs something, then the one nearer the root, as editors read that one. */
const riskier = (a: string, b: string): number => rank(a) - rank(b) || a.split("/").length - b.split("/").length;

/** Splits NUL-terminated records, such as git's `-z` output, as they arrive. */
export function nulRecords(onRecord: (record: string) => void): (chunk: Buffer) => void {
  const decoder = new StringDecoder("utf8");
  let partial = "";
  return (chunk) => {
    const records = (partial + decoder.write(chunk)).split("\0");
    partial = records.pop() ?? "";
    for (const record of records) if (record) onRecord(record);
  };
}

/** Reads `git diff --name-only -z` output as it arrives, so a list of any length is read and only control files are kept. */
export class ControlFileReader {
  private total = 0;
  private readonly files: string[] = [];
  private readonly firstOfKind = new Map<string, string>();
  readonly read = nulRecords((file) => this.add(file));

  constructor(private readonly kindOf: ControlFileKind = controlFileKind) {}

  private add(file: string): void {
    const kind = this.kindOf(file);
    if (kind === undefined) return;
    this.total += 1;
    if (this.files.length < maxReviewed) this.files.push(file);
    const first = this.firstOfKind.get(kind);
    if (first === undefined || riskier(file, first) < 0) this.firstOfKind.set(kind, file);
  }

  result(): ControlFileChanges {
    return { total: this.total, files: [...new Set([...[...this.firstOfKind.values()].sort(riskier), ...this.files])].slice(0, maxReviewed) };
  }
}

/** What two checkpoints changed between them, again with the files that say most in front. */
export function bothChanges(earlier: ControlFileChanges, later: ControlFileChanges): ControlFileChanges {
  const named = [...earlier.files.slice(0, maxNamed), ...later.files.slice(0, maxNamed)].sort(riskier);
  const counted = new Set(earlier.files);
  return {
    total: earlier.total + later.total - later.files.filter((file) => counted.has(file)).length,
    files: [...new Set([...named, ...earlier.files, ...later.files])].slice(0, maxReviewed),
  };
}

/** A file name others chose, as a message shows it: hidden characters spelled out, no quote of its own, and cut in the middle when long. */
function quoted(file: string): string {
  const characters = [...spellOutHidden(file).replace(/["\u201c\u201d\u201e\u201f]/g, "'")];
  const shown = characters.length > maxNameChars ? [...characters.slice(0, maxNameChars / 2), "\u2026", ...characters.slice(1 - maxNameChars / 2)] : characters;
  return `"${shown.join("")}"`;
}

/** What changed, after the advice, so that no name can push the advice out of the message. */
function fileList({ total, files }: ControlFileChanges): string {
  const named = files.slice(0, maxNamed);
  const more = total - named.length;
  return `${named.map(quoted).join(", ")}${more > 0 ? ` and ${more} more not shown` : ""}`;
}

/** The warning in a window that trusts the mirror. `changes` is null when they couldn't be listed, which is no sign that nothing changed. */
export function trustedMirrorWarning(changes: ControlFileChanges | null): string {
  return changes
    ? `The shared workspace, which this window trusts, has new or changed files that can run tasks, hooks or tools. Review the changes, or stop trusting this folder. Changed: ${fileList(changes)}.`
    : "MultiCode could not check which files changed in the shared workspace, which this window trusts. They may include settings, tasks or hooks that run here. Look through them, or stop trusting this folder.";
}

/** The status bar note in a window that has the mirror open in Restricted Mode. */
export function restrictedMirrorNote(sequence: number, changes: ControlFileChanges | null): string {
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
