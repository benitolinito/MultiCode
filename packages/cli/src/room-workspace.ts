import { createCipheriv, createHash, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { loadOrCreateRoomSecret } from "@multicode/session-core";
import { isSensitiveWorkspacePath, type CollaborationEvent, type WorkspaceDiff, type WorkspaceDiffFile } from "@multicode/protocol";
import { parseWorkspaceNumstat } from "./workspace-diff.js";
import { err } from "./output.js";
import { execFileAsync } from "./room-common.js";
import { type EncryptedContentPayload } from "./transport.js";

export async function untrackedFileSummary(cwd: string, file: string): Promise<WorkspaceDiffFile> {
  try {
    const contents = await readFile(safeRoomFile(cwd, file).target);
    if (contents.includes(0)) return { path: file, additions: 0, deletions: 0, binary: true };
    const text = new TextDecoder("utf-8", { fatal: true }).decode(contents);
    const additions = text ? text.split(/\r\n|\n|\r/).length - (/\r\n$|[\n\r]$/.test(text) ? 1 : 0) : 0;
    return { path: file, additions, deletions: 0 };
  } catch {
    return { path: file, additions: 0, deletions: 0, binary: true };
  }
}

export async function readWorkspaceDiff(cwd: string, revision: string): Promise<WorkspaceDiff> {
  const maxLength = 96_000;
  let combined: string;
  let files: WorkspaceDiffFile[] = [];
  try {
    const [status, diff, numstat, untracked] = await Promise.all([
      execFileAsync("git", ["--no-optional-locks", "status", "--short"], { cwd, encoding: "utf8", maxBuffer: 2 * 1024 * 1024 }),
      execFileAsync("git", ["--no-optional-locks", "diff", "--no-ext-diff", "--unified=3", "HEAD", "--"], {
        cwd,
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
      }),
      execFileAsync("git", ["--no-optional-locks", "diff", "--no-ext-diff", "--numstat", "-z", "HEAD", "--"], { cwd, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }),
      execFileAsync("git", ["--no-optional-locks", "ls-files", "--others", "--exclude-standard", "-z"], { cwd, encoding: "utf8", maxBuffer: 2 * 1024 * 1024 }),
    ]);
    combined = [`Status:\n${status.stdout.trim() || "(clean)"}`, diff.stdout.trim()].filter(Boolean).join("\n\n");
    files = parseWorkspaceNumstat(numstat.stdout).filter((file) => file.path.length <= 2_048).slice(0, 64);
    const trackedPaths = new Set(files.map((file) => file.path));
    const untrackedPaths = untracked.stdout.split("\0").filter((file) => file && file.length <= 2_048 && !trackedPaths.has(file)).slice(0, 64 - files.length);
    files.push(...await Promise.all(untrackedPaths.map((file) => untrackedFileSummary(cwd, file))));
  } catch (error) {
    combined = `Unable to read workspace diff: ${error instanceof Error ? error.message : String(error)}`;
  }
  const additions = files.reduce((total, file) => total + file.additions, 0);
  const deletions = files.reduce((total, file) => total + file.deletions, 0);
  return {
    revision,
    text: combined.slice(0, maxLength),
    truncated: combined.length > maxLength,
    createdAt: new Date().toISOString(),
    additions,
    deletions,
    files,
  };
}

export function safeRoomFile(root: string, file: string): { fileId: string; target: string } {
  if (!file || file.includes("\0") || file.includes("\\") || path.posix.isAbsolute(file)) throw new Error("Invalid collaborative file path");
  const normalized = path.posix.normalize(file);
  if (normalized !== file || normalized === "." || normalized.startsWith("../") || /^[A-Za-z]:/.test(normalized)) throw new Error("Collaborative file path escapes the room workspace");
  const target = path.resolve(root, ...normalized.split("/"));
  const canonicalRoot = path.resolve(root);
  if (!target.startsWith(`${canonicalRoot}${path.sep}`)) throw new Error("Workspace file path escapes the room workspace");
  return { fileId: normalized, target };
}

export class RoomAuthority {
  private workspaceTail: Promise<void> = Promise.resolve();

  private constructor(private readonly contentKey: Buffer) {}

  static async create(options: {
    roomId: string;
    contentSalt: string;
    secret: string;
    workspacePath: string;
    sessionDirectory: string;
  }): Promise<RoomAuthority> {
    const secret = await loadOrCreateRoomSecret(path.join(options.sessionDirectory, "room-secret"), options.secret);
    return new RoomAuthority(
      Buffer.from(hkdfSync("sha256", Buffer.from(secret, "base64url"), Buffer.from(options.contentSalt), Buffer.from("multicode/v2/content"), 32)),
    );
  }

  withWorkspaceLock<T>(operation: () => Promise<T>): Promise<T> {
    return this.enqueueWorkspace(operation);
  }

  async close(): Promise<void> { await this.workspaceTail; }

  previewEvent(turnId: string, revision: number, diff: WorkspaceDiff): CollaborationEvent {
    return this.encryptedEvent("agent.preview", "__preview__", new TextEncoder().encode(JSON.stringify({ turnId, revision, diff })));
  }

  proposalEvent(turnId: string, patchText: string): CollaborationEvent {
    const truncated = patchText.length > 96_000;
    return this.encryptedEvent("agent.proposal", "__proposal__", new TextEncoder().encode(JSON.stringify({ turnId, status: "pending", patchText: truncated ? patchText.slice(0, 96_000) : patchText, truncated })));
  }

  private encryptedEvent(kind: "agent.preview" | "agent.proposal", file: string, payload: Uint8Array): CollaborationEvent {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.contentKey, nonce);
    const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
    const encrypted: EncryptedContentPayload = {
      file,
      nonce: nonce.toString("base64url"),
      tag: cipher.getAuthTag().toString("base64url"),
      ciphertext: ciphertext.toString("base64url"),
    };
    return {
      id: randomUUID(),
      kind,
      payload: Buffer.from(JSON.stringify(encrypted)).toString("base64url"),
      actorId: "host",
      committedAt: new Date().toISOString(),
    };
  }

  private enqueueWorkspace<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.workspaceTail.then(operation);
    this.workspaceTail = result.then(() => undefined, () => undefined);
    return result;
  }
}


export class AgentPreviewWatcher {
  private watcher: FSWatcher | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private reconcileTimer: ReturnType<typeof setInterval> | undefined;
  private revision = 0;
  private turnId = "idle";

  constructor(private readonly workspacePath: string, private readonly publish: (turnId: string, revision: number, diff: WorkspaceDiff) => Promise<void> | void) {}

  start(): void {
    try {
      this.watcher = watch(this.workspacePath, { recursive: true }, (_event, filename) => {
        const file = filename?.toString().split(path.sep).join("/") ?? "";
        if (!file || /(^|\/)(\.git|node_modules|dist|build|\.cache|coverage)(\/|$)/.test(file) || isSensitiveWorkspacePath(file)) return;
        this.schedule();
      });
    } catch { /* Periodic reconciliation below is the portable watcher fallback. */ }
    this.reconcileTimer = setInterval(() => this.schedule(), 2_000);
    this.reconcileTimer.unref();
  }

  beginTurn(turnId: string): void { this.turnId = turnId; this.revision = 0; this.schedule(); }
  reconcileNow(): void { this.schedule(0); }
  close(): void { this.watcher?.close(); this.watcher = undefined; if (this.timer) clearTimeout(this.timer); if (this.reconcileTimer) clearInterval(this.reconcileTimer); }

  private schedule(delay = 200): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = undefined; void this.reconcile().catch((error: unknown) => console.error(err.warning(`Agent preview reconciliation failed: ${error instanceof Error ? error.message : String(error)}`))); }, delay);
  }

  private async reconcile(): Promise<void> {
    const candidateRevision = this.revision + 1;
    const first = await readWorkspaceDiff(this.workspacePath, `${this.turnId}:${candidateRevision}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = await readWorkspaceDiff(this.workspacePath, `${this.turnId}:${candidateRevision}`);
    if (createHash("sha256").update(first.text).digest("hex") !== createHash("sha256").update(second.text).digest("hex")) { this.schedule(); return; }
    this.revision = candidateRevision;
    await this.publish(this.turnId, candidateRevision, second);
  }
}

export class HostWorkspaceWatcher {
  private watcher: FSWatcher | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private reconcileTimer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly workspacePath: string, private readonly publish: () => Promise<void>) {}

  start(): void {
    try {
      this.watcher = watch(this.workspacePath, { recursive: true }, (_event, filename) => {
        const file = filename?.toString().split(path.sep).join("/") ?? "";
        if (!file || /(^|\/)(\.git|node_modules|dist|build|\.cache|coverage)(\/|$)/.test(file) || isSensitiveWorkspacePath(file)) return;
        this.schedule();
      });
    } catch { /* Periodic reconciliation below is the portable watcher fallback. */ }
    this.reconcileTimer = setInterval(() => this.schedule(0), 2_000);
    this.reconcileTimer.unref();
  }

  close(): void {
    this.watcher?.close();
    this.watcher = undefined;
    if (this.timer) clearTimeout(this.timer);
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
  }

  private schedule(delay = 1_000): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.publish().catch((error: unknown) => console.error(err.warning(`Workspace synchronization failed: ${error instanceof Error ? error.message : String(error)}`)));
    }, delay);
  }
}
