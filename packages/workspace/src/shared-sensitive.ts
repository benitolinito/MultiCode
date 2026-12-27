import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isSensitiveWorkspacePath, type EgressConsent } from "@multicode/protocol";
import { committedAttributesArgs, gitDiffArgs, gitRaw, inRealFolders, listingBuffer, onDisk, rawName } from "./git.js";

/** A larger file is no credential file worth sharing changes to, and is read whole here. */
const maxSharedBytes = 16 * 1024 * 1024;
/** How far a file's change time may lie before the clock's, which some file systems keep coarsely. */
const clockSlackMs = 1_000;
/** How long a program that saves by renaming a new file into place may take over writing that one. */
const saveMs = 60_000;

interface SharedFile {
  /** The file the host agreed to share, as the file system knows it. Unset while another one has its place. */
  identity?: string;
  /** When that file was made. */
  bornAt?: bigint;
  /** When that file, or nothing at all, was last seen here. */
  seenAt: number;
  /** The content everyone in the room already has. */
  shared?: string;
  /** Everything of it the room was sent since the base, as git objects: only that may show as the old side of a diff. */
  known: Set<string>;
  /** What is there was held back. A later version may hold the same, so this lasts until the agreed file or content is back, or the host agrees. */
  held?: boolean;
}

interface ReadFile { identity: string; changedAt: number; bornAt: bigint; content?: Buffer }

/**
 * The host's consent to share the sensitive files tracked at the room's base commit, tied to the files and not only to
 * their names. Moving a folder can put another file under a shared name, an ignored `.env` with real secrets say, without
 * touching or reading it. So what leaves is read here, from the file the host agreed to or one written in its place since.
 */
export class SharedSensitiveFiles implements EgressConsent {
  readonly sharedSensitive: ReadonlySet<string>;
  private readonly files: Map<string, SharedFile>;

  private constructor(private readonly root: string, base: ReadonlyMap<string, string>, latest: ReadonlyMap<string, string>, private readonly handedOver: boolean) {
    const seenAt = Date.now();
    this.files = new Map([...base].map(([file, object]) => {
      const shared = latest.get(file);
      return [file, { seenAt, known: new Set([object, ...(shared ? [shared] : [])]), ...(shared ? { shared } : {}) }];
    }));
    this.sharedSensitive = new Set(base.keys());
  }

  /**
   * `confirmed`: the host has just agreed to share the files as they are. Otherwise only a file that holds what `sharedIn`,
   * the room's latest checkpoint, has is taken for the one they agreed to. `handedOver`: another host agreed, for their
   * own files, so without `confirmed` nothing leaves that the room doesn't have.
   */
  static async start(root: string, baseCommit: string, options: { confirmed: boolean; sharedIn?: string; handedOver?: boolean }): Promise<SharedSensitiveFiles> {
    const sensitiveIn = async (commit: string) => new Map((await gitRaw(root, ["ls-tree", "-r", "-z", "--full-tree", commit], { maxBuffer: listingBuffer })).split("\0").flatMap((record) => {
      const tab = record.indexOf("\t"), file = record.slice(tab + 1);
      return tab > 0 && isSensitiveWorkspacePath(file) ? [[file, record.slice(0, tab).split(" ")[2] as string] as const] : [];
    }));
    const base = await sensitiveIn(baseCommit);
    const latest = options.sharedIn && base.size ? await sensitiveIn(options.sharedIn).catch(() => base) : base;
    const files = new SharedSensitiveFiles(root, base, latest, !options.confirmed && options.handedOver === true);
    for (const [file, state] of files.files) {
      if (!options.confirmed) { await files.contentOf(file, state); continue; }
      const read = await files.read(file);
      if (read) Object.assign(state, { identity: read.identity, bornAt: read.bornAt });
    }
    return files;
  }

  /** The content of each of `files` that may leave, stored as a git object: undefined when it has to stay here, null when there is no such file. */
  async contents(files: readonly string[]): Promise<Map<string, string | null | undefined>> {
    const found = new Map<string, string | null | undefined>();
    for (const file of files) {
      const state = this.files.get(file);
      found.set(file, state && await this.contentOf(file, state));
    }
    for (const [file, state] of this.files) {
      // Nobody asks about one that holds again what the room has.
      if (state.held && !found.has(file)) await this.contentOf(file, state);
      const at = Date.now();
      const entry = await lstat(onDisk(this.root, rawName(file)), { bigint: true }).catch(() => undefined);
      if (!entry || String(entry.ino) === state.identity) state.seenAt = at;
    }
    return found;
  }

  /**
   * The changes to `files` since HEAD, with only content that may leave; `withheld` names the files whose content may not:
   * what is there now, or what was committed, which the diff shows as well.
   */
  async diff(files: readonly string[]): Promise<{ text: string; withheld: Set<string> }> {
    const contents = await this.contents(files);
    if (!files.length) return { text: "", withheld: new Set() };
    const committed = new Map((await gitRaw(this.root, ["--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", "HEAD", "--", ...files])).split("\0").map((record) => [record.slice(record.indexOf("\t") + 1), record.slice(0, record.indexOf("\t")).split(" ")]));
    const withheld = new Set(files.filter((file) => {
      const object = committed.get(file)?.[2];
      return contents.get(file) === undefined || object !== undefined && !this.files.get(file)?.known.has(object);
    }));
    const shown = files.filter((file) => !withheld.has(file));
    if (!shown.length) return { text: "", withheld };
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-shared-"));
    try {
      const env = { GIT_INDEX_FILE: path.join(directory, "index") };
      const entries = shown.filter((file) => contents.get(file)).map((file) => `${committed.get(file)?.[0] ?? "100644"} ${contents.get(file)}\t${file}\0`).join("");
      if (entries) await gitRaw(this.root, ["update-index", "-z", "--index-info"], { env, input: entries });
      return { text: await gitRaw(this.root, ["--literal-pathspecs", ...gitDiffArgs(["--cached", "--unified=3", "HEAD", "--", ...shown])], { env }), withheld };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async contentOf(file: string, state: SharedFile): Promise<string | null | undefined> {
    const at = Date.now();
    const read = await this.read(file);
    if (!read) return read;
    if (!read.content) return undefined;
    // As git would store it: line endings and filters are the committed attributes' to change.
    const object = state.shared !== undefined && blobId(read.content, state.shared) === state.shared ? state.shared
      : (await gitRaw(this.root, [...committedAttributesArgs, "hash-object", "-w", "--stdin", `--path=${file}`], { input: read.content })).trim();
    // One written in its place is new as well: any command that touches a file moves its change time only. Windows gives a
    // file that takes another's name the time that one was made, and a file system may not say (0).
    const isNew = read.bornAt === 0n || read.bornAt === state.bornAt || Number(read.bornAt / 1_000_000n) >= state.seenAt - saveMs;
    const written = read.identity === state.identity || !state.held && isNew && read.changedAt >= state.seenAt - clockSlackMs;
    if (object !== state.shared && (this.handedOver || !written)) { state.held = true; return undefined; }
    Object.assign(state, { identity: read.identity, bornAt: read.bornAt, seenAt: at, shared: object, held: false });
    state.known.add(object);
    return object;
  }

  /** The file as it is now, all of it from one open file; null when there is none. Without `content` when it can't be shared: a link, a folder, too large, not ours to read. */
  private async read(file: string): Promise<ReadFile | null> {
    const target = onDisk(this.root, rawName(file));
    if (!await inRealFolders(this.root, rawName(file))) return null;
    const found = await lstat(target).catch(() => undefined);
    if (!found) return null;
    const handle = found.isFile() ? await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)).catch(() => undefined) : undefined;
    if (!handle) return { identity: "", changedAt: 0, bornAt: 0n };
    try {
      // By number alone: a file only moves within one disk, and Windows names the disk differently for an open file.
      const entry = await handle.stat({ bigint: true });
      const readable = entry.isFile() && entry.size <= maxSharedBytes;
      return { identity: String(entry.ino), changedAt: Number(entry.ctimeMs), bornAt: entry.birthtimeNs, ...(readable ? { content: await handle.readFile() } : {}) };
    } finally {
      await handle.close();
    }
  }
}

/** The id git gives `content` stored as it is, of the same kind as `like`. */
function blobId(content: Buffer, like: string): string {
  return createHash(like.length === 64 ? "sha256" : "sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}
