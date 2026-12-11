import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { RoomClientMessage, WorkspaceCheckpointDescriptor } from "@multicode/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  createPortableWorkspaceCheckpoint,
  createWorkspaceCheckpoint,
  encryptWorkspaceCheckpointBundle,
  MirrorReceiver,
  type MirroredWorkspaceState,
  type MirrorReceiverOptions,
} from "./index.js";

const execFileAsync = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", ["-C", cwd, ...args])).stdout.trim();
const key = Buffer.alloc(32, 9);
const roomId = "mirror-receiver-room";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function temporaryDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** A real encrypted checkpoint from a temporary host repository, split into `parts` chunks. */
async function hostCheckpoint(sequence = 1, parts = 3) {
  const repository = await temporaryDirectory("multicode-receiver-host-");
  await execFileAsync("git", ["init", "-q", repository]);
  await git(repository, "config", "user.email", "multicode@example.invalid");
  await git(repository, "config", "user.name", "MultiCode");
  await writeFile(path.join(repository, "file.txt"), "base\n");
  await git(repository, "add", "file.txt");
  await git(repository, "commit", "-qm", "base");
  const baseCommit = await git(repository, "rev-parse", "HEAD");
  await writeFile(path.join(repository, "file.txt"), `host version ${sequence}\n`);
  const internal = await createWorkspaceCheckpoint({ cwd: repository, roomId, sequence, baseCommit });
  if (!internal) throw new Error("Expected a checkpoint");
  const portable = await createPortableWorkspaceCheckpoint({ cwd: repository, roomId, sequence, baseCommit, sourceCommit: internal.commit });
  const encrypted = encryptWorkspaceCheckpointBundle(key, sequence, Buffer.from(portable.bundle, "base64"));
  const size = Math.ceil(encrypted.byteLength / parts);
  const chunks = Array.from({ length: parts }, (_, index) => encrypted.subarray(index * size, (index + 1) * size).toString("base64"));
  const descriptor: WorkspaceCheckpointDescriptor = {
    sequence,
    baseCommit,
    commit: portable.commit,
    ref: portable.ref,
    bundleBytes: encrypted.byteLength,
    bundleHash: createHash("sha256").update(encrypted).digest("hex"),
    chunkCount: parts,
    createdAt: portable.createdAt,
  };
  return { descriptor, chunks };
}

async function receiver(overrides: Partial<MirrorReceiverOptions> = {}) {
  const dataDirectory = await temporaryDirectory("multicode-receiver-data-");
  const sent: RoomClientMessage[] = [];
  const applied: MirroredWorkspaceState[] = [];
  const diagnostics: Array<{ event: string; details: Record<string, unknown> }> = [];
  let canSend = true;
  const mirror = new MirrorReceiver({
    dataDirectory,
    roomId: () => roomId,
    checkpointKey: () => key,
    send: (message) => {
      if (!canSend) return false;
      sent.push(message);
      return true;
    },
    onApplied: (state) => { applied.push(state); },
    onDiagnostic: (event, details) => diagnostics.push({ event, details }),
    ...overrides,
  });
  const deliver = async (descriptor: WorkspaceCheckpointDescriptor, chunks: string[], order = chunks.map((_, index) => index)) => {
    mirror.start(descriptor);
    for (const index of order) mirror.chunk({ sequence: descriptor.sequence, index, data: chunks[index] as string });
    await mirror.complete(descriptor.sequence);
  };
  return { mirror, dataDirectory, sent, applied, diagnostics, deliver, setCanSend: (value: boolean) => { canSend = value; } };
}

describe("MirrorReceiver", () => {
  it("requests an announced checkpoint, applies it, and acknowledges it", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    const { mirror, sent, applied, diagnostics, deliver, dataDirectory } = await receiver();

    await mirror.announced(descriptor);
    // The same or an older sequence is not requested twice.
    await mirror.announced(descriptor);
    expect(sent).toEqual([{ type: "workspace.checkpoint.request", sequence: 1 }]);

    await deliver(descriptor, chunks);
    expect(sent.at(-1)).toEqual({ type: "workspace.ack", sequence: 1, commit: descriptor.commit });
    expect(applied).toEqual([expect.objectContaining({ roomId, sequence: 1, commit: descriptor.commit })]);
    expect(applied[0]?.root.startsWith(path.join(await realpath(dataDirectory), "mirrors"))).toBe(true);
    expect(await readFile(path.join(applied[0]?.root as string, "file.txt"), "utf8")).toBe("host version 1\n");
    expect(diagnostics.map(({ event }) => event)).toEqual(["workspace.checkpoint_requested", "workspace.checkpoint_applied"]);
    expect(diagnostics[1]?.details).toEqual({ sequence: 1, commit: descriptor.commit.slice(0, 12), bundleBytes: descriptor.bundleBytes, chunks: 3 });
  });

  it("does not remember a request it could not send", async () => {
    const { descriptor } = await hostCheckpoint(1);
    const { mirror, sent, setCanSend } = await receiver();
    setCanSend(false);
    await mirror.announced(descriptor);
    expect(() => mirror.start(descriptor)).toThrow("Received an unexpected workspace checkpoint");
    setCanSend(true);
    await mirror.announced(descriptor);
    expect(sent).toEqual([{ type: "workspace.checkpoint.request", sequence: 1 }]);
  });

  it("rejects out-of-order chunks, and requests again after a reset", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    const { mirror, sent, applied, deliver } = await receiver();

    await mirror.announced(descriptor);
    await expect(deliver(descriptor, chunks, [1, 0, 2])).rejects.toThrow("Workspace checkpoint chunks arrived out of order");
    mirror.reset();
    await mirror.announced(descriptor);
    expect(sent).toEqual([
      { type: "workspace.checkpoint.request", sequence: 1 },
      { type: "workspace.checkpoint.request", sequence: 1 },
    ]);
    await deliver(descriptor, chunks);
    expect(applied).toHaveLength(1);
  });

  it("rejects a chunk for another sequence, a non-canonical chunk, and a chunk past the declared size", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    const { mirror } = await receiver();
    await mirror.announced(descriptor);

    mirror.start(descriptor);
    expect(() => mirror.chunk({ sequence: 2, index: 0, data: chunks[0] as string })).toThrow("Workspace checkpoint chunks arrived out of order");
    expect(() => mirror.chunk({ sequence: 1, index: 0, data: `${chunks[0] as string}\n` })).toThrow("Workspace checkpoint chunk encoding is invalid");

    mirror.start({ ...descriptor, bundleBytes: 4 });
    expect(() => mirror.chunk({ sequence: 1, index: 0, data: chunks[0] as string })).toThrow("Workspace checkpoint exceeds its declared size");
  });

  it("rejects a bundle whose hash, size or chunk count does not match its descriptor", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    for (const tampered of [
      { ...descriptor, bundleHash: "0".repeat(64) },
      { ...descriptor, bundleBytes: descriptor.bundleBytes + 1 },
      { ...descriptor, chunkCount: 4 },
    ]) {
      const { mirror, sent, applied, deliver } = await receiver();
      await mirror.announced(tampered);
      await expect(deliver(tampered, chunks)).rejects.toThrow("Workspace checkpoint failed integrity validation");
      expect(sent).toEqual([{ type: "workspace.checkpoint.request", sequence: 1 }]);
      expect(applied).toEqual([]);
    }
  });

  it("rejects a bundle sealed for another sequence", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    const relabelled = { ...descriptor, sequence: 2 };
    const { mirror, applied, deliver } = await receiver();
    await mirror.announced(relabelled);
    await expect(deliver(relabelled, chunks)).rejects.toThrow();
    expect(applied).toEqual([]);
  });

  it("rejects a start for a sequence it did not request", async () => {
    const { descriptor } = await hostCheckpoint(1);
    const { mirror } = await receiver();
    expect(() => mirror.start(descriptor)).toThrow("Received an unexpected workspace checkpoint");
    await mirror.announced(descriptor);
    expect(() => mirror.start({ ...descriptor, sequence: 2 })).toThrow("Received an unexpected workspace checkpoint");
  });

  it("rejects a completion without a matching transfer", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    const { mirror } = await receiver();
    await expect(mirror.complete(1)).rejects.toThrow("Workspace checkpoint completion is invalid");
    await mirror.announced(descriptor);
    mirror.start(descriptor);
    for (const [index, data] of chunks.entries()) mirror.chunk({ sequence: 1, index, data });
    await expect(mirror.complete(2)).rejects.toThrow("Workspace checkpoint completion is invalid");
    // The failed completion ended the transfer.
    await expect(mirror.complete(1)).rejects.toThrow("Workspace checkpoint completion is invalid");
  });

  it("drops a transfer in progress on reset", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    const { mirror, sent, applied } = await receiver();
    await mirror.announced(descriptor);
    mirror.start(descriptor);
    mirror.chunk({ sequence: 1, index: 0, data: chunks[0] as string });
    mirror.reset();
    expect(() => mirror.chunk({ sequence: 1, index: 1, data: chunks[1] as string })).toThrow("Workspace checkpoint chunks arrived out of order");
    await expect(mirror.complete(1)).rejects.toThrow("Workspace checkpoint completion is invalid");
    expect(() => mirror.start(descriptor)).toThrow("Received an unexpected workspace checkpoint");
    expect(applied).toEqual([]);
    expect(sent).toEqual([{ type: "workspace.checkpoint.request", sequence: 1 }]);
  });

  it("refuses to apply before the room is ready", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    for (const overrides of [{ roomId: () => undefined }, { checkpointKey: () => undefined }]) {
      const { mirror, applied, deliver } = await receiver(overrides);
      await mirror.announced(descriptor);
      await expect(deliver(descriptor, chunks)).rejects.toThrow("Workspace checkpoint arrived before the room was ready");
      expect(applied).toEqual([]);
    }
  });

  it("treats hostBack as a no-op", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    const { mirror, sent, applied, deliver } = await receiver();
    await mirror.announced(descriptor);
    mirror.hostBack();
    expect(sent).toHaveLength(1);
    await deliver(descriptor, chunks);
    expect(applied).toHaveLength(1);
  });
});

