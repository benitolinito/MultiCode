import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { RoomClientMessage, WorkspaceCheckpointDescriptor } from "@multicode/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMirrorBundle,
  createMirrorCommit,
  createWorkspaceCheckpoint,
  encryptWorkspaceCheckpointBundle,
  MirrorCheckoutTooLargeError,
  MirrorReceiver,
  type MirroredWorkspaceState,
  type MirrorReceiverOptions,
} from "./index.js";

const execFileAsync = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", ["-C", cwd, ...args])).stdout.trim();
const key = Buffer.alloc(32, 9);
const roomId = "mirror-receiver-room";
const origin = "wss://relay.example";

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
  // As the host's mirror publisher makes a full bundle: the mirror commit, the room's mirror ref, then the bundle.
  const ref = `refs/multicode/mirrors/${roomId}`;
  const { commit } = await createMirrorCommit({ root: repository, baseCommit, sourceTree: internal.commit });
  await git(repository, "update-ref", ref, commit);
  const encrypted = encryptWorkspaceCheckpointBundle(key, sequence, await createMirrorBundle({ root: repository, ref, commit }));
  const size = Math.ceil(encrypted.byteLength / parts);
  const chunks = Array.from({ length: parts }, (_, index) => encrypted.subarray(index * size, (index + 1) * size).toString("base64"));
  const descriptor: WorkspaceCheckpointDescriptor = {
    sequence,
    baseCommit,
    commit,
    ref,
    bundleBytes: encrypted.byteLength,
    bundleHash: createHash("sha256").update(encrypted).digest("hex"),
    chunkCount: parts,
    createdAt: new Date().toISOString(),
  };
  return { descriptor, chunks };
}

/** Seal `bundle` as checkpoint `sequence` under `sealKey` and describe it, split into `parts` chunks. */
function sealed(bundle: Buffer, checkpoint: { sequence: number; baseCommit: string; commit: string; ref: string; prerequisite?: string }, parts = 1, sealKey = key) {
  const encrypted = encryptWorkspaceCheckpointBundle(sealKey, checkpoint.sequence, bundle);
  const size = Math.ceil(encrypted.byteLength / parts);
  const chunks = Array.from({ length: parts }, (_, index) => encrypted.subarray(index * size, (index + 1) * size).toString("base64"));
  const descriptor: WorkspaceCheckpointDescriptor = {
    ...checkpoint,
    bundleBytes: encrypted.byteLength,
    bundleHash: createHash("sha256").update(encrypted).digest("hex"),
    chunkCount: parts,
    createdAt: new Date().toISOString(),
  };
  return { descriptor, chunks };
}

/**
 * A host repository whose successive versions are mirrored with deterministic commits, in full or thin against `have`,
 * sealed under `sealKey`. A version is the host's file.txt with `content`, or the tree `content` writes in the repository.
 */
async function hostMirror(sealKey = key) {
  const repository = await temporaryDirectory("multicode-receiver-thin-host-");
  await execFileAsync("git", ["init", "-q", repository]);
  await git(repository, "config", "user.email", "multicode@example.invalid");
  await git(repository, "config", "user.name", "MultiCode");
  await writeFile(path.join(repository, "file.txt"), "base\n");
  await git(repository, "add", "file.txt");
  await git(repository, "commit", "-qm", "base");
  const baseCommit = await git(repository, "rev-parse", "HEAD");
  const ref = `refs/multicode/mirrors/${roomId}`;
  return async (sequence: number, content: string | ((repository: string) => Promise<string>), have?: string) => {
    let sourceTree: string;
    if (typeof content === "string") {
      await writeFile(path.join(repository, "file.txt"), content);
      const internal = await createWorkspaceCheckpoint({ cwd: repository, roomId, sequence, baseCommit, force: true });
      if (!internal) throw new Error("Expected a checkpoint");
      sourceTree = internal.commit;
    } else {
      sourceTree = await content(repository);
    }
    const { commit } = await createMirrorCommit({ root: repository, baseCommit, sourceTree });
    await git(repository, "update-ref", ref, commit);
    const full = sealed(await createMirrorBundle({ root: repository, ref, commit }), { sequence, baseCommit, commit, ref }, 1, sealKey);
    const thin = have ? sealed(await createMirrorBundle({ root: repository, ref, commit, have }), { sequence, baseCommit, commit, ref, prerequisite: have }, 1, sealKey) : undefined;
    return { commit, full, thin };
  };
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
    origin: () => origin,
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
    const { mirror, sent, setCanSend, diagnostics } = await receiver();
    setCanSend(false);
    await mirror.announced(descriptor);
    mirror.start(descriptor);
    expect(diagnostics.map(({ event }) => event)).toEqual(["workspace.checkpoint_ignored"]);
    setCanSend(true);
    await mirror.announced(descriptor);
    expect(sent).toEqual([{ type: "workspace.checkpoint.request", sequence: 1 }]);
  });

  it("asks once more at once after out-of-order chunks, and throws when the retry fails too", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    const { mirror, sent, applied, deliver, diagnostics } = await receiver();

    await mirror.announced(descriptor);
    await deliver(descriptor, chunks, [1, 0, 2]);
    expect(diagnostics.find(({ event }) => event === "workspace.checkpoint_retry")?.details).toEqual({ sequence: 1, message: "Workspace checkpoint chunks arrived out of order" });
    expect(sent).toEqual([
      { type: "workspace.checkpoint.request", sequence: 1 },
      { type: "workspace.checkpoint.request", sequence: 1 },
    ]);
    await expect(deliver(descriptor, chunks, [1, 0, 2])).rejects.toThrow("Workspace checkpoint chunks arrived out of order");
    expect(sent).toHaveLength(2);
    // After the caller's reset the next announcement is requested again, and applies.
    mirror.reset();
    await mirror.announced(descriptor);
    await deliver(descriptor, chunks);
    expect(applied).toHaveLength(1);
  });

  it("rejects a chunk for another sequence, a non-canonical chunk, and a chunk past the declared size", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    for (const [bad, error] of [
      [(mirror: MirrorReceiver) => mirror.chunk({ sequence: 2, index: 0, data: chunks[0] as string }), "Workspace checkpoint chunks arrived out of order"],
      [(mirror: MirrorReceiver) => mirror.chunk({ sequence: 1, index: 0, data: `${chunks[0] as string}\n` }), "Workspace checkpoint chunk encoding is invalid"],
    ] as const) {
      const { mirror, sent } = await receiver();
      await mirror.announced(descriptor);
      mirror.start(descriptor);
      bad(mirror);
      expect(sent).toHaveLength(2);
      mirror.start(descriptor);
      expect(() => bad(mirror)).toThrow(error);
    }
    const { mirror } = await receiver();
    const small = { ...descriptor, bundleBytes: 4 };
    await mirror.announced(small);
    mirror.start(small);
    mirror.chunk({ sequence: 1, index: 0, data: chunks[0] as string });
    mirror.start(small);
    expect(() => mirror.chunk({ sequence: 1, index: 0, data: chunks[0] as string })).toThrow("Workspace checkpoint exceeds its declared size");
  });

  it("rejects a bundle whose hash, size or chunk count does not match its descriptor, after one retry", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    for (const tampered of [
      { ...descriptor, bundleHash: "0".repeat(64) },
      { ...descriptor, bundleBytes: descriptor.bundleBytes + 1 },
      { ...descriptor, chunkCount: 4 },
    ]) {
      const { mirror, sent, applied, deliver } = await receiver();
      await mirror.announced(tampered);
      await deliver(tampered, chunks);
      await expect(deliver(tampered, chunks)).rejects.toThrow("Workspace checkpoint failed integrity validation");
      expect(sent).toEqual([{ type: "workspace.checkpoint.request", sequence: 1 }, { type: "workspace.checkpoint.request", sequence: 1 }]);
      expect(applied).toEqual([]);
    }
  });

  it("rejects a bundle sealed for another sequence", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    const relabelled = { ...descriptor, sequence: 2 };
    const { mirror, applied, deliver } = await receiver();
    await mirror.announced(relabelled);
    await deliver(relabelled, chunks);
    await expect(deliver(relabelled, chunks)).rejects.toThrow();
    expect(applied).toEqual([]);
  });

  it("ignores a start it did not ask for, and leftovers with no transfer, as diagnostics", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    const { mirror, sent, applied, diagnostics, deliver } = await receiver();
    mirror.start(descriptor);
    mirror.chunk({ sequence: 1, index: 0, data: chunks[0] as string });
    await mirror.complete(1);
    await mirror.announced(descriptor);
    mirror.start({ ...descriptor, sequence: 2 });
    expect(diagnostics.filter(({ event }) => event === "workspace.checkpoint_ignored").map(({ details }) => details.message)).toEqual(["start", "chunk", "complete", "start"]);
    await deliver(descriptor, chunks);
    expect(applied).toHaveLength(1);
    // A second start for a sequence that already ended is a leftover too.
    mirror.start(descriptor);
    expect(diagnostics.at(-1)).toEqual({ event: "workspace.checkpoint_ignored", details: { message: "start", sequence: 1 } });
    expect(sent.filter((message) => message.type === "workspace.checkpoint.request")).toHaveLength(1);
  });

  it("retries a completion for another sequence", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    const { mirror, sent } = await receiver();
    await mirror.announced(descriptor);
    mirror.start(descriptor);
    for (const [index, data] of chunks.entries()) mirror.chunk({ sequence: 1, index, data });
    await mirror.complete(2);
    expect(sent).toHaveLength(2);
    // The failed completion ended the transfer: what follows is a leftover.
    await mirror.complete(1);
    mirror.start(descriptor);
    for (const [index, data] of chunks.entries()) mirror.chunk({ sequence: 1, index, data });
    await expect(mirror.complete(2)).rejects.toThrow("Workspace checkpoint completion is invalid");
  });

  it("drops a transfer in progress on reset", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    const { mirror, sent, applied, diagnostics } = await receiver();
    await mirror.announced(descriptor);
    mirror.start(descriptor);
    mirror.chunk({ sequence: 1, index: 0, data: chunks[0] as string });
    mirror.reset();
    mirror.chunk({ sequence: 1, index: 1, data: chunks[1] as string });
    await mirror.complete(1);
    mirror.start(descriptor);
    expect(diagnostics.filter(({ event }) => event === "workspace.checkpoint_ignored")).toHaveLength(3);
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

  it("asks again when the host is back, unless the mirror has the latest checkpoint or it is on its way", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    const { mirror, sent, applied, deliver } = await receiver();
    await mirror.announced(descriptor);
    mirror.hostBack();
    expect(sent).toHaveLength(1);
    // The host went away (the caller resets), then came back.
    mirror.reset();
    mirror.hostBack();
    expect(sent).toHaveLength(2);
    await deliver(descriptor, chunks);
    expect(applied).toHaveLength(1);
    mirror.reset();
    mirror.hostBack();
    expect(sent.filter((message) => message.type === "workspace.checkpoint.request")).toHaveLength(2);
  });
});

describe("MirrorReceiver, windowed", () => {
  it("asks for windowed transfers, reports progress every `ackEvery` chunks and at the last, and asks for the latest only after the transfer", async () => {
    const first = await hostCheckpoint(1, 6);
    const second = await hostCheckpoint(2, 1);
    const { mirror, sent, applied } = await receiver({ features: { windowed: true } });
    await mirror.announced(first.descriptor);
    expect(sent).toEqual([{ type: "workspace.checkpoint.request", sequence: 1, windowed: true }]);
    mirror.start({ ...first.descriptor, transferId: "t1", window: 12, ackEvery: 4 });
    for (const [index, data] of first.chunks.entries()) {
      mirror.chunk({ sequence: 1, index, data });
      // A newer announcement mid-transfer is remembered, not requested.
      if (index === 2) await mirror.announced(second.descriptor);
    }
    expect(sent.slice(1)).toEqual([
      { type: "workspace.checkpoint.progress", sequence: 1, transferId: "t1", received: 4 },
      { type: "workspace.checkpoint.progress", sequence: 1, transferId: "t1", received: 6 },
    ]);
    await mirror.complete(1);
    expect(applied).toHaveLength(1);
    expect(sent.slice(3)).toEqual([
      { type: "workspace.ack", sequence: 1, commit: first.descriptor.commit },
      { type: "workspace.checkpoint.request", sequence: 2, windowed: true },
    ]);
  });

  it("after a reset during the apply, asks again only for a newer checkpoint than the one applied", async () => {
    const first = await hostCheckpoint(1, 2);
    const second = await hostCheckpoint(2, 1);
    let onApply: (() => void) | undefined;
    const { mirror, sent, deliver } = await receiver({ features: { windowed: true }, onApplied: () => onApply?.() });
    await mirror.announced(first.descriptor);
    onApply = () => mirror.reset();
    await deliver(first.descriptor, first.chunks);
    expect(sent.map((message) => message.type)).toEqual(["workspace.checkpoint.request", "workspace.ack"]);
    await mirror.announced(second.descriptor);
    onApply = async () => { mirror.reset(); await mirror.announced({ ...second.descriptor, sequence: 3 }); };
    await deliver(second.descriptor, second.chunks);
    expect(sent.filter((message) => message.type === "workspace.checkpoint.request").map((message) => message.sequence)).toEqual([1, 2, 3]);
  });

  it("sends no progress for a start without a transfer ID (an older host)", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1, 4);
    const { mirror, sent, applied, deliver } = await receiver({ features: { windowed: true } });
    await mirror.announced(descriptor);
    await deliver(descriptor, chunks);
    expect(applied).toHaveLength(1);
    expect(sent.map((message) => message.type)).toEqual(["workspace.checkpoint.request", "workspace.ack"]);
  });

  it("gives up on a transfer with no chunk for 60 s and asks for the latest checkpoint again", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1, 3);
    let now = 0;
    const timers: Array<{ at: number; run: () => void }> = [];
    const setTimer = ((run: () => void, ms: number) => { timers.push({ at: now + ms, run }); return { unref: () => undefined }; }) as unknown as typeof setTimeout;
    const advance = (ms: number) => {
      now += ms;
      for (let due = timers.findIndex((timer) => timer.at <= now); due >= 0; due = timers.findIndex((timer) => timer.at <= now)) timers.splice(due, 1)[0]?.run();
    };
    const { mirror, sent, diagnostics, deliver, applied } = await receiver({ features: { windowed: true }, now: () => now, setTimer });
    await mirror.announced(descriptor);
    mirror.start(descriptor);
    advance(30_000);
    mirror.chunk({ sequence: 1, index: 0, data: chunks[0] as string });
    advance(59_000);
    expect(sent).toHaveLength(1);
    advance(1_000);
    expect(diagnostics.at(-2)).toEqual({ event: "workspace.checkpoint_stalled", details: { sequence: 1, received: 1 } });
    expect(sent).toEqual([{ type: "workspace.checkpoint.request", sequence: 1, windowed: true }, { type: "workspace.checkpoint.request", sequence: 1, windowed: true }]);
    // The host restarts the transfer; what was in flight from the old one is ignored.
    mirror.chunk({ sequence: 1, index: 1, data: chunks[1] as string });
    await deliver(descriptor, chunks);
    expect(applied).toHaveLength(1);
  });
});

describe("MirrorReceiver, thin bundles", () => {
  const features = { windowed: true, have: true, skipUnchanged: true };
  const requests = (sent: RoomClientMessage[]) => sent.filter((message) => message.type === "workspace.checkpoint.request");

  it("names the mirror's commit as `have` and applies the thin bundle; one that fails to apply is asked for once more in full", async () => {
    const version = await hostMirror();
    const { mirror, sent, applied, diagnostics, deliver } = await receiver({ features });
    const first = await version(1, "one\n");
    await mirror.announced(first.full.descriptor);
    // No mirror yet, so no `have`.
    expect(requests(sent)).toEqual([{ type: "workspace.checkpoint.request", sequence: 1, windowed: true }]);
    await deliver(first.full.descriptor, first.full.chunks);

    const second = await version(2, "two\n", first.commit);
    await mirror.announced(second.full.descriptor);
    expect(requests(sent).at(-1)).toEqual({ type: "workspace.checkpoint.request", sequence: 2, windowed: true, have: first.commit });
    const thin = second.thin as ReturnType<typeof sealed>;
    await deliver(thin.descriptor, thin.chunks);
    expect(applied.at(-1)).toMatchObject({ sequence: 2, commit: second.commit });
    expect(await readFile(path.join(applied[0]?.root as string, "file.txt"), "utf8")).toBe("two\n");

    // A thin bundle built against a commit the mirror lacks fails before anything changes, and is asked for again without `have`.
    const third = await version(3, "three\n", second.commit);
    await mirror.announced(third.full.descriptor);
    expect(requests(sent).at(-1)).toEqual({ type: "workspace.checkpoint.request", sequence: 3, windowed: true, have: second.commit });
    const thinThird = third.thin as ReturnType<typeof sealed>;
    await deliver({ ...thinThird.descriptor, prerequisite: "f".repeat(40) }, thinThird.chunks);
    expect(diagnostics.filter(({ event }) => event === "workspace.checkpoint_thin_failed")).toEqual([
      { event: "workspace.checkpoint_thin_failed", details: { sequence: 3, message: expect.stringMatching(/lacks the version/) } },
    ]);
    expect(requests(sent).at(-1)).toEqual({ type: "workspace.checkpoint.request", sequence: 3, windowed: true });
    expect(await readFile(path.join(applied[0]?.root as string, "file.txt"), "utf8")).toBe("two\n");
    await deliver(third.full.descriptor, third.full.chunks);
    expect(applied.at(-1)).toMatchObject({ sequence: 3, commit: third.commit });
    expect(sent.at(-1)).toEqual({ type: "workspace.ack", sequence: 3, commit: third.commit });
  });

  it("surfaces the error when the full transfer after a failed thin one fails too", async () => {
    const version = await hostMirror();
    const { mirror, sent, deliver } = await receiver({ features });
    const first = await version(1, "one\n");
    await mirror.announced(first.full.descriptor);
    await deliver(first.full.descriptor, first.full.chunks);
    const second = await version(2, "two\n", first.commit);
    await mirror.announced(second.full.descriptor);
    const thin = second.thin as ReturnType<typeof sealed>;
    await deliver({ ...thin.descriptor, prerequisite: "f".repeat(40) }, thin.chunks);
    expect(requests(sent).at(-1)).toEqual({ type: "workspace.checkpoint.request", sequence: 2, windowed: true });
    await expect(deliver({ ...second.full.descriptor, bundleHash: "0".repeat(64) }, second.full.chunks)).rejects.toThrow(/integrity/);
  });

  it("surfaces a thin checkpoint too large to check out, without asking for it again in full", async () => {
    const version = await hostMirror();
    const { mirror, sent, diagnostics, applied, deliver } = await receiver({ features });
    const first = await version(1, "one\n");
    await mirror.announced(first.full.descriptor);
    await deliver(first.full.descriptor, first.full.chunks);
    // 500 directories of the same 500 files: 250,500 entries from three small objects.
    const second = await version(2, async (repository) => {
      // The listing goes on stdin: as an argument it would pass Windows' 32,767-character command-line limit.
      const tree = (entries: string) => new Promise<string>((resolve, reject) => {
        const child = execFile("git", ["-C", repository, "mktree"], { encoding: "utf8" }, (error, stdout) => (error ? reject(error) : resolve(stdout.trim())));
        child.stdin?.end(entries);
      });
      const blob = (await execFileAsync("sh", ["-c", 'printf x | git -C "$1" hash-object -w --stdin', "sh", repository])).stdout.trim();
      const names = Array.from({ length: 500 }, (_, index) => `n${index}`);
      const inner = await tree(names.map((name) => `100644 blob ${blob}\t${name}\n`).join(""));
      return tree(names.map((name) => `040000 tree ${inner}\t${name}\n`).join(""));
    }, first.commit);
    await mirror.announced(second.full.descriptor);
    const asked = requests(sent).length;
    const thin = second.thin as ReturnType<typeof sealed>;
    await expect(deliver(thin.descriptor, thin.chunks)).rejects.toBeInstanceOf(MirrorCheckoutTooLargeError);
    expect(requests(sent)).toHaveLength(asked);
    expect(diagnostics.filter(({ event }) => event === "workspace.checkpoint_thin_failed")).toEqual([]);
    expect(applied.at(-1)).toMatchObject({ sequence: 1, commit: first.commit });
    expect(await readFile(path.join(applied[0]?.root as string, "file.txt"), "utf8")).toBe("one\n");
  });

  it("adopts an announced checkpoint the mirror already holds, acknowledging it with no transfer, unless the mirror changed", async () => {
    const version = await hostMirror();
    const first = await version(1, "one\n");
    const original = await receiver({ features });
    await original.mirror.announced(first.full.descriptor);
    await original.deliver(first.full.descriptor, first.full.chunks);

    // The host restarted over the same tree: it announces the same commit under a new sequence.
    const restarted = await receiver({ features, dataDirectory: original.dataDirectory });
    await restarted.mirror.announced({ ...first.full.descriptor, sequence: 5 });
    expect(restarted.sent).toEqual([{ type: "workspace.ack", sequence: 5, commit: first.commit }]);
    expect(restarted.applied).toEqual([expect.objectContaining({ sequence: 5, commit: first.commit })]);
    expect(restarted.diagnostics.map(({ event }) => event)).toEqual(["workspace.checkpoint_unchanged"]);
    // A leftover start for it is ignored, and the host coming back asks for nothing.
    restarted.mirror.start({ ...first.full.descriptor, sequence: 5 });
    restarted.mirror.hostBack();
    expect(restarted.sent).toHaveLength(1);

    // Edited in the mirror: asked for in full, so applying reports the local changes as before.
    await writeFile(path.join(restarted.applied[0]?.root as string, "file.txt"), "edited\n");
    await restarted.mirror.announced({ ...first.full.descriptor, sequence: 6 });
    expect(restarted.sent.at(-1)).toEqual({ type: "workspace.checkpoint.request", sequence: 6, windowed: true });
    expect(restarted.diagnostics.map(({ event }) => event)).toContain("workspace.checkpoint_adopt_failed");
  });

  it("asks for a checkpoint announced while a failed adopt ran, not the one it tried to adopt", async () => {
    const version = await hostMirror();
    const first = await version(1, "one\n");
    const original = await receiver({ features });
    await original.mirror.announced(first.full.descriptor);
    await original.deliver(first.full.descriptor, first.full.chunks);
    await writeFile(path.join(original.applied[0]?.root as string, "file.txt"), "edited\n");

    const second = await version(2, "two\n");
    let newer: Promise<void> | undefined;
    const sent: RoomClientMessage[] = [];
    const restarted = new MirrorReceiver({
      dataDirectory: original.dataDirectory,
      roomId: () => roomId,
      checkpointKey: () => key,
      origin: () => origin,
      send: (message) => { sent.push(message); return true; },
      onApplied: () => undefined,
      // The newer announcement lands while the adopt is still running.
      onDiagnostic: (event) => { if (event === "workspace.checkpoint_adopt_failed") newer = restarted.announced({ ...second.full.descriptor, sequence: 6 }); },
      features,
    });
    await restarted.announced({ ...first.full.descriptor, sequence: 5 });
    await newer;
    expect(sent.filter((message) => message.type === "workspace.checkpoint.request")).toEqual([
      { type: "workspace.checkpoint.request", sequence: 6, windowed: true, have: first.commit },
    ]);
  });

  it("names no `have` and adopts nothing without the features", async () => {
    const version = await hostMirror();
    const first = await version(1, "one\n");
    const { mirror, sent, deliver, dataDirectory } = await receiver({ features: { windowed: true } });
    await mirror.announced(first.full.descriptor);
    await deliver(first.full.descriptor, first.full.chunks);
    const second = await version(2, "two\n");
    await mirror.announced(second.full.descriptor);
    expect(requests(sent).at(-1)).toEqual({ type: "workspace.checkpoint.request", sequence: 2, windowed: true });
    const plain = await receiver({ features: { windowed: true }, dataDirectory });
    await plain.mirror.announced({ ...first.full.descriptor, sequence: 7 });
    expect(plain.sent).toEqual([{ type: "workspace.checkpoint.request", sequence: 7, windowed: true }]);
  });
});

describe("MirrorReceiver, another room under the same room ID", () => {
  const features = { windowed: true, have: true, skipUnchanged: true };
  const otherKey = Buffer.alloc(32, 4);

  it("applies each room's checkpoints to its own mirror, whichever room came first", async () => {
    const real = await hostMirror();
    const other = await hostMirror(otherKey);
    const a = await real(5, "FROM HOST A\n");
    const b = await other(Number.MAX_SAFE_INTEGER, "FROM HOST B\n");

    // The other room first, at the highest sequence, then the real room.
    const first = await receiver({ features, checkpointKey: () => otherKey });
    await first.mirror.announced(b.full.descriptor);
    await first.deliver(b.full.descriptor, b.full.chunks);
    const otherRoot = first.applied[0]?.root as string;
    const second = await receiver({ features, dataDirectory: first.dataDirectory });
    await second.mirror.announced(a.full.descriptor);
    // The other room's commit is not named as `have` to this room's host.
    expect(second.sent).toEqual([{ type: "workspace.checkpoint.request", sequence: 5, windowed: true }]);
    await second.deliver(a.full.descriptor, a.full.chunks);
    expect(second.sent.filter((message) => message.type === "workspace.ack")).toEqual([{ type: "workspace.ack", sequence: 5, commit: a.commit }]);
    expect(second.applied).toEqual([expect.objectContaining({ sequence: 5, commit: a.commit })]);
    expect(second.applied[0]?.root).not.toBe(otherRoot);
    expect(await readFile(path.join(second.applied[0]?.root as string, "file.txt"), "utf8")).toBe("FROM HOST A\n");
    expect(await readFile(path.join(otherRoot, "file.txt"), "utf8")).toBe("FROM HOST B\n");

    // The real room first: the other room's checkpoint leaves its files alone.
    const real2 = await receiver({ features });
    await real2.mirror.announced(a.full.descriptor);
    await real2.deliver(a.full.descriptor, a.full.chunks);
    const root = real2.applied[0]?.root as string;
    const intruder = await receiver({ features, checkpointKey: () => otherKey, dataDirectory: real2.dataDirectory });
    await intruder.mirror.announced(b.full.descriptor);
    expect(intruder.sent).toEqual([{ type: "workspace.checkpoint.request", sequence: Number.MAX_SAFE_INTEGER, windowed: true }]);
    await intruder.deliver(b.full.descriptor, b.full.chunks);
    expect(intruder.applied[0]?.root).not.toBe(root);
    expect(await readFile(path.join(root, "file.txt"), "utf8")).toBe("FROM HOST A\n");
    // The real room's next checkpoint still names its own mirror's commit, and applies.
    const next = await real(6, "A again\n", a.commit);
    await real2.mirror.announced(next.full.descriptor);
    expect(real2.sent.at(-1)).toEqual({ type: "workspace.checkpoint.request", sequence: 6, windowed: true, have: a.commit });
  });

  it("acknowledges only the version the mirror holds, never a checkpoint it kept out for holding a later one", async () => {
    const version = await hostMirror();
    const later = await version(9, "later\n");
    const earlier = await version(4, "earlier\n");
    const ahead = await receiver({ features: { windowed: true } });
    await ahead.mirror.announced(later.full.descriptor);
    await ahead.deliver(later.full.descriptor, later.full.chunks);

    const behind = await receiver({ features: { windowed: true }, dataDirectory: ahead.dataDirectory });
    await behind.mirror.announced(earlier.full.descriptor);
    await expect(behind.deliver(earlier.full.descriptor, earlier.full.chunks)).rejects.toThrow(/holds a later version/);
    expect(behind.sent.filter((message) => message.type === "workspace.ack")).toEqual([]);
    expect(behind.applied).toEqual([]);
    expect(behind.diagnostics.map(({ event }) => event)).toContain("workspace.checkpoint_superseded");
  });
});
