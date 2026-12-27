import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HostSession, productVersion, rejoinPublicKey, roomContentKeys, verifiedRejoinKey, type RoomServerMessage, type WorkspaceCheckpointDescriptor } from "@multicode/protocol";
import { createMirrorBundle, createMirrorCommit, createWorkspaceCheckpoint, encryptWorkspaceCheckpointBundle } from "@multicode/workspace";
import { closeCode, hostOutdatedMessage } from "@multicode/protocol/pipe";
import { startTestHost, testRoomCode as code, testWelcome } from "../../../packages/room-client/src/test-host.js";

const { showErrorMessage, showWarningMessage, executeCommand, trust } = vi.hoisted(() => ({
  showErrorMessage: vi.fn((..._args: unknown[]): Promise<unknown> => Promise.resolve(undefined)),
  showWarningMessage: vi.fn((..._args: unknown[]): Promise<unknown> => Promise.resolve(undefined)),
  executeCommand: vi.fn((..._args: unknown[]): Promise<unknown> => Promise.resolve(undefined)),
  /** The window's Workspace Trust and open folders, as VS Code reports them. */
  trust: { isTrusted: false, folders: [] as string[] },
}));

vi.mock("vscode", () => {
  class EventEmitter<T> {
    private listeners: ((value: T) => void)[] = [];
    readonly event = (listener: (value: T) => void) => {
      this.listeners.push(listener);
      return { dispose: () => { this.listeners = this.listeners.filter((entry) => entry !== listener); } };
    };
    fire(value: T): void { for (const listener of this.listeners) listener(value); }
    dispose(): void { this.listeners = []; }
  }
  const disposable = { dispose: () => undefined };
  const file = (value: string) => ({ fsPath: value, toString: () => value, with: (change: object) => ({ fsPath: value, ...change }) });
  return {
    EventEmitter,
    Uri: { parse: (value: string) => ({ toString: () => value }), file },
    ViewColumn: { Beside: -2 },
    window: {
      showErrorMessage,
      showWarningMessage,
      showTextDocument: () => Promise.resolve(undefined),
    },
    workspace: {
      registerTextDocumentContentProvider: () => disposable,
      get isTrusted() { return trust.isTrusted; },
      get workspaceFolders() { return trust.folders.map((folder) => ({ uri: file(folder) })); },
    },
    commands: { executeCommand },
  };
});

import { unreachableMessage } from "./notice.js";
// Imported after the mock so the bridge sees the stubbed `vscode` module.
import { CollaborationBridge, type SynchronizedWorkspace, type TransferServerMessage } from "./collaboration.js";
import { MirrorChanges } from "./mirror-changes.js";

// These waits cover git and render work that can exceed vi.waitFor's 1 s default on a busy machine or CI runner.
const waitFor = <T>(callback: () => T | Promise<T>): Promise<T> => vi.waitFor(callback, { timeout: 10_000 });

const secret = randomBytes(32).toString("base64url");
const startHost = (roomSecret = secret) => startTestHost(roomSecret);

function bridgeWithSpies() {
  const messages: RoomServerMessage[] = [];
  const fatal: string[] = [];
  const bridge = new CollaborationBridge(
    (message) => messages.push(message),
    undefined,
    undefined,
    undefined,
    undefined,
    (message) => { fatal.push(message); },
  );
  return { bridge, messages, fatal };
}

const checkpoint = (sequence: number): WorkspaceCheckpointDescriptor => ({
  sequence,
  baseCommit: "base",
  commit: `checkpoint-${sequence}`,
  ref: "refs/multicode/checkpoints/room-1",
  bundleBytes: 10,
  bundleHash: "a".repeat(64),
  chunkCount: 1,
  createdAt: new Date().toISOString(),
});

const cleanups: (() => unknown)[] = [];
beforeEach(() => {
  showErrorMessage.mockClear();
  showWarningMessage.mockClear();
  executeCommand.mockClear();
  trust.isTrusted = false;
  trust.folders = [];
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

describe("CollaborationBridge", () => {
  const digest = "d".repeat(43);

  it("joins through the encrypted session and sends plaintext messages inside it", async () => {
    const host = await startHost();
    const { bridge, messages } = bridgeWithSpies();
    cleanups.push(() => bridge.dispose(), host.close);

    expect(bridge.sendPrompt("too early")).toBe(false);
    bridge.connect(host.url, `${code.toLowerCase().replace("-", "")}.${secret}`, "Grace");
    await waitFor(() => expect(messages.some((message) => message.type === "room.welcome")).toBe(true));
    expect(host.paths).toEqual([`/v3/rooms/${code}`]);

    expect(bridge.sendPrompt("fix the bug", { model: "m1" })).toBe(true);
    expect(bridge.sendWorkspaceAction({ action: "revert-file", path: "src/a.ts" })).toBe(true);
    expect(bridge.resolveInput("req-1", { color: "blue" }, digest)).toBe(true);
    // An answer that doesn't say which request the person saw is a bug here, never sent.
    expect(() => bridge.resolveInput("req-1", { color: "blue" })).toThrow("doesn't say which request");
    expect(() => bridge.resolveApproval(9, "accept")).toThrow("doesn't say which request");
    expect(bridge.requestInterrupt()).toBe(true);
    expect(bridge.resolveApproval(7, "accept", { acknowledgeTruncated: true, digest })).toBe(true);
    expect(bridge.resolveApproval(8, "decline", { acknowledgeTruncated: true, digest })).toBe(true);
    expect(bridge.resolveApproval(9, "accept", { digest })).toBe(true);
    expect(bridge.resolveApproval(10, "accept", { scope: "session", digest })).toBe(true);
    expect(bridge.resolveApproval(11, "decline", { scope: "session", digest })).toBe(true);
    expect(bridge.resolveApproval(12, "decline", { feedback: " Use SQLite ", digest })).toBe(true);
    expect(bridge.resolveApproval(13, "accept", { feedback: "Use SQLite", digest })).toBe(true);
    await waitFor(() => expect(host.received).toHaveLength(11));
    expect(host.received).toEqual([
      { type: "prompt.submit", promptId: expect.any(String), text: "fix the bug", model: "m1" },
      { type: "workspace.action", action: { action: "revert-file", path: "src/a.ts" } },
      { type: "input.resolve", requestId: "req-1", answers: { color: "blue" }, digest },
      { type: "agent.interrupt.request" },
      { type: "approval.resolve", requestId: 7, decision: "accept", acknowledgeTruncated: true, digest },
      { type: "approval.resolve", requestId: 8, decision: "decline", digest },
      { type: "approval.resolve", requestId: 9, decision: "accept", digest },
      { type: "approval.resolve", requestId: 10, decision: "accept", scope: "session", digest },
      { type: "approval.resolve", requestId: 11, decision: "decline", digest },
      { type: "approval.resolve", requestId: 12, decision: "decline", feedback: "Use SQLite", digest },
      { type: "approval.resolve", requestId: 13, decision: "accept", digest },
    ]);
  });

  it("surfaces relay notices from text frames", async () => {
    const host = await startHost();
    const { bridge, messages, fatal } = bridgeWithSpies();
    cleanups.push(() => bridge.dispose(), host.close);
    bridge.connect(host.url, `${code}.${secret}`, "Grace");
    await waitFor(() => expect(messages.some((message) => message.type === "room.welcome")).toBe(true));

    host.sockets[0]?.send(JSON.stringify({ t: "host", status: "away" }));
    await waitFor(() => expect(messages).toContainEqual({ type: "room.error", message: "Host connection interrupted; waiting for it to resume" }));
    host.sockets[0]?.send(JSON.stringify({ t: "host", status: "away", waitMs: 600_000 }));
    await waitFor(() => expect(messages).toContainEqual({ type: "room.error", message: "Host connection interrupted; the room waits up to 10 min for the host to come back" }));
    host.sockets[0]?.send(JSON.stringify({ t: "error", message: "Room not found", fatal: true }));
    await waitFor(() => expect(fatal).toEqual(["Room not found"]));
    expect(messages).toContainEqual({ type: "room.error", message: "Room not found", fatal: true });
    expect(bridge.sendPrompt("after the room ended")).toBe(false);
  });

  it("says when the room's server can't be reached, except the host's own on this machine", async () => {
    const refused = "ws://127.0.0.1:1";
    const guest = bridgeWithSpies();
    const own = bridgeWithSpies();
    cleanups.push(() => guest.bridge.dispose(), () => own.bridge.dispose());
    const statuses: string[] = [];
    own.bridge.onDidChangeStatus((status) => statuses.push(status));
    own.bridge.connect(`${refused}/host-ui/${randomBytes(32).toString("base64url")}`, `${code}.${secret}`, "Ada", { mirrorWorkspace: false });
    guest.bridge.connect(refused, `${code}.${secret}`, "Grace");
    await waitFor(() => expect(guest.messages).toEqual([{ type: "room.error", message: unreachableMessage(refused) }]));
    await waitFor(() => expect(statuses).toContain("reconnecting"));
    expect(own.messages).toEqual([]);
  });

  it("logs the host's loopback address without its path secret", () => {
    const diagnostics: Array<[string, Record<string, unknown>]> = [];
    const bridge = new CollaborationBridge(undefined, undefined, undefined, undefined, (event, details) => { diagnostics.push([event, details]); });
    cleanups.push(() => bridge.dispose());
    const pathSecret = randomBytes(32).toString("base64url");
    bridge.connect(`ws://127.0.0.1:9/host-ui/${pathSecret}`, `${code}.${secret}`, "Ada", { mirrorWorkspace: false });
    expect(diagnostics.find(([event]) => event === "connection.requested")?.[1]).toMatchObject({ relay: "ws://127.0.0.1:9/host-ui/…" });
    expect(JSON.stringify(diagnostics)).not.toContain(pathSecret);
  });

  it("mirrors the workspace only when asked to", async () => {
    const acceptHello = vi.spyOn(HostSession.prototype, "acceptHello");
    cleanups.push(() => acceptHello.mockRestore());
    const helloCapabilities = (index: number) => acceptHello.mock.results[index]?.type === "return"
      ? (acceptHello.mock.results[index].value as ReturnType<HostSession["acceptHello"]>).hello.protocolCapabilities
      : undefined;
    const host = await startHost();
    const messages: RoomServerMessage[] = [];
    const bridge = new CollaborationBridge((message) => messages.push(message), undefined, undefined, "/nonexistent/multicode-mirror");
    cleanups.push(() => bridge.dispose(), host.close);

    // The host's own extension: no mirror capability, no checkpoint request.
    bridge.connect(host.url, `${code}.${secret}`, "Grace", { mirrorWorkspace: false });
    await waitFor(() => expect(messages.filter((message) => message.type === "room.welcome")).toHaveLength(1));
    expect(helloCapabilities(0)).toBeDefined();
    expect(helloCapabilities(0)).not.toContain("workspace-mirror-v1");
    expect(host.hellos[0]?.client).toEqual({ version: productVersion, features: ["decision-digest-v1", "approval-view-v2"] });
    host.sendToLatest({ type: "workspace.checkpoint.available", checkpoint: checkpoint(1) });
    // Any checkpoint request is sent synchronously when the announcement is
    // received, so once the bridge has seen it, a prompt sent now arrives after
    // that request on the same ordered socket.
    await waitFor(() => expect(messages.some((message) => message.type === "workspace.checkpoint.available")).toBe(true));
    expect(bridge.sendPrompt("after the checkpoint")).toBe(true);
    await waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received).toEqual([{ type: "prompt.submit", promptId: expect.any(String), text: "after the checkpoint" }]);

    // Changing only the flag reconnects, and a mirroring participant requests the checkpoint.
    bridge.connect(host.url, `${code}.${secret}`, "Grace", { mirrorWorkspace: true });
    await waitFor(() => expect(messages.filter((message) => message.type === "room.welcome")).toHaveLength(2));
    expect(host.paths).toHaveLength(2);
    expect(helloCapabilities(1)).toContain("workspace-mirror-v1");
    host.sendToLatest({ type: "workspace.checkpoint.available", checkpoint: checkpoint(2) });
    await waitFor(() => expect(host.received).toContainEqual({ type: "workspace.checkpoint.request", sequence: 2, windowed: true }));
  });

  it("says it can take the room over only when asked, and keeps the room's handoff messages out of the chat", async () => {
    const acceptHello = vi.spyOn(HostSession.prototype, "acceptHello");
    cleanups.push(() => acceptHello.mockRestore());
    const host = await startHost();
    const messages: RoomServerMessage[] = [];
    const transfers: TransferServerMessage[] = [];
    const bridge = new CollaborationBridge((message) => messages.push(message), undefined, undefined, undefined, undefined, undefined, (message) => transfers.push(message));
    cleanups.push(() => bridge.dispose(), host.close);
    const cancelled = { type: "room.transfer.cancelled", transferId: "t".repeat(22), reason: "The host cancelled the handoff" } as const;

    bridge.connect(host.url, `${code}.${secret}`, "Grace");
    await waitFor(() => expect(messages.filter((message) => message.type === "room.welcome")).toHaveLength(1));
    expect(host.hellos[0]?.client?.features).not.toContain("host-transfer-v1");
    expect(bridge.transferIdentity).toBeUndefined();
    host.sendToLatest(cancelled);
    host.sendToLatest({ type: "room.error", message: "after" });
    await waitFor(() => expect(messages.some((message) => message.type === "room.error")).toBe(true));
    expect(transfers).toEqual([]);
    expect(messages.some((message) => message.type.startsWith("room.transfer."))).toBe(false);

    // A participant's window: the feature, and the key its handoff answer is signed with is the one it was admitted under.
    bridge.connect(host.url, `${code}.${secret}`, "Grace", { hostTransfer: true });
    await waitFor(() => expect(messages.filter((message) => message.type === "room.welcome")).toHaveLength(2));
    expect(host.hellos[1]?.client?.features).toContain("host-transfer-v1");
    const identity = bridge.transferIdentity;
    expect(identity).toMatchObject({ code, secret, signed: false });
    expect(verifiedRejoinKey(host.hellos[1]!)).toBe(rejoinPublicKey(identity!.identity));
    host.sendToLatest(cancelled);
    await waitFor(() => expect(transfers).toEqual([cancelled]));
    expect(messages.some((message) => message.type.startsWith("room.transfer."))).toBe(false);
    expect(bridge.sendTransfer({ type: "room.transfer.failed", transferId: "t".repeat(22), reason: "Stopped" })).toBe(true);
    expect(bridge.sendTransfer({ type: "agent.interrupt.request" })).toBe(false);
    await waitFor(() => expect(host.received).toEqual([{ type: "room.transfer.failed", transferId: "t".repeat(22), reason: "Stopped" }]));

    // A viewer never takes a room over.
    bridge.connect(host.url, `${code}.${secret}`, "Grace", { role: "viewer", hostTransfer: true });
    await waitFor(() => expect(messages.filter((message) => message.type === "room.welcome")).toHaveLength(3));
    expect(host.hellos[2]?.client?.features).not.toContain("host-transfer-v1");
  });

  it("stops with a clear error when the invite's secret is wrong", async () => {
    const host = await startHost(randomBytes(32).toString("base64url"));
    const { bridge, fatal } = bridgeWithSpies();
    cleanups.push(() => bridge.dispose(), host.close);
    bridge.connect(host.url, `${code}.${secret}`, "Mallory");
    await waitFor(() => expect(fatal).toEqual(["This invite's secret doesn't match the room. Ask the host for a new invite."]));
    expect(host.paths).toHaveLength(1);
    expect(showErrorMessage).not.toHaveBeenCalled();
  });

  it("offers the update when this MultiCode is too old for the room", async () => {
    const host = await startHost();
    const { bridge, messages, fatal } = bridgeWithSpies();
    cleanups.push(() => bridge.dispose(), host.close);
    bridge.connect(host.url, `${code}.${secret}`, "Grace");
    await waitFor(() => expect(messages.some((message) => message.type === "room.welcome")).toBe(true));
    showErrorMessage.mockImplementationOnce(() => Promise.resolve("Update MultiCode"));

    await host.sendText(JSON.stringify({ t: "error", message: hostOutdatedMessage, fatal: true, code: closeCode.outdated }));
    host.closeLatest(closeCode.outdated, hostOutdatedMessage);
    await waitFor(() => expect(fatal).toEqual([hostOutdatedMessage]));
    expect(showErrorMessage).toHaveBeenCalledWith(hostOutdatedMessage, "Update MultiCode");
    await waitFor(() => expect(executeCommand).toHaveBeenCalledWith("workbench.extensions.action.checkForUpdates"));
  });

  it("shows a host's outdated message without a link the notification would run", async () => {
    const host = await startHost();
    const { bridge, messages, fatal } = bridgeWithSpies();
    cleanups.push(() => bridge.dispose(), host.close);
    bridge.connect(host.url, `${code}.${secret}`, "Grace");
    await waitFor(() => expect(messages.some((message) => message.type === "room.welcome")).toBe(true));
    const message = "Update first. [Update](command:workbench.action.terminal.sendSequence?%7B%22text%22%3A%22x%22%7D)";

    await host.sendText(JSON.stringify({ t: "error", message, fatal: true, code: closeCode.outdated }));
    await waitFor(() => expect(fatal).toEqual([message]));
    await waitFor(() => expect(showErrorMessage).toHaveBeenCalledWith("Update first. [Update] (command:workbench.action.terminal.sendSequence?%7B%22text%22%3A%22x%22%7D)", "Update MultiCode"));
  });

  it("does not offer an update for other fatal errors", async () => {
    const host = await startHost();
    const { bridge, messages, fatal } = bridgeWithSpies();
    cleanups.push(() => bridge.dispose(), host.close);
    bridge.connect(host.url, `${code}.${secret}`, "Grace");
    await waitFor(() => expect(messages.some((message) => message.type === "room.welcome")).toBe(true));

    host.closeLatest(closeCode.ended, "The host ended the room");
    await waitFor(() => expect(fatal).toEqual(["The host ended the room"]));
    expect(showErrorMessage).not.toHaveBeenCalled();
  });
});

const execFileAsync = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", ["-C", cwd, ...args])).stdout.trim();

/** A full mirror bundle of `sourceTree`, made as the CLI host's mirror publisher makes one: the mirror commit, the room's mirror ref, then the bundle. */
async function fullMirrorBundle(repository: string, baseCommit: string, sourceTree: string) {
  const ref = "refs/multicode/mirrors/room-1";
  const { commit } = await createMirrorCommit({ root: repository, baseCommit, sourceTree });
  await git(repository, "update-ref", ref, commit);
  return { commit, ref, bundle: await createMirrorBundle({ root: repository, ref, commit }) };
}

/**
 * A real encrypted checkpoint from a temporary host repository, framed the way
 * the CLI host frames it, split into `parts` chunks so ordering can be tested.
 */
async function hostCheckpoint(sequence = 1, parts = 3) {
  const repository = await mkdtemp(path.join(tmpdir(), "multicode-bridge-host-"));
  cleanups.push(() => rm(repository, { recursive: true, force: true }));
  await execFileAsync("git", ["init", "-q", repository]);
  await git(repository, "config", "user.email", "multicode@example.invalid");
  await git(repository, "config", "user.name", "MultiCode");
  await writeFile(path.join(repository, "file.txt"), "base\n");
  await git(repository, "add", "file.txt");
  await git(repository, "commit", "-qm", "base");
  const baseCommit = await git(repository, "rev-parse", "HEAD");
  await writeFile(path.join(repository, "file.txt"), `host version ${sequence}\n`);
  const internal = await createWorkspaceCheckpoint({ cwd: repository, roomId: "room-1", sequence, baseCommit });
  if (!internal) throw new Error("Expected a checkpoint");
  const { commit, ref, bundle } = await fullMirrorBundle(repository, baseCommit, internal.commit);
  const encrypted = encryptWorkspaceCheckpointBundle(roomContentKeys(secret, code).checkpoint, sequence, bundle);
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

/** `welcome`: what the host greets the bridge with, when not the test host's usual welcome. `dataDirectory`: another bridge's, to share its mirrors. */
async function mirroringBridge(welcome?: RoomServerMessage, sharedDataDirectory?: string) {
  const host = welcome ? await startTestHost(secret, welcome) : await startHost();
  const dataDirectory = sharedDataDirectory ?? await mkdtemp(path.join(tmpdir(), "multicode-bridge-data-"));
  const messages: RoomServerMessage[] = [];
  const synchronized: SynchronizedWorkspace[] = [];
  const diagnostics: string[] = [];
  const stored = new Map<string, unknown>();
  /** What one window keeps in VS Code's storage; another over the same storage is the window that opens the mirror. */
  const windowChanges = () => new MirrorChanges({ get: <T>(key: string) => stored.get(key) as T | undefined, update: (key, value) => { stored.set(key, value); return Promise.resolve(); } }, (event) => diagnostics.push(event));
  const mirrorChanges = windowChanges();
  const bridge = new CollaborationBridge(
    (message) => messages.push(message),
    undefined,
    (workspace) => { synchronized.push(workspace); },
    dataDirectory,
    (event) => diagnostics.push(event),
    undefined,
    undefined,
    mirrorChanges,
  );
  cleanups.push(() => bridge.dispose(),
    // Git may still be looking at the last checkpoint, which keeps Windows from removing the folder.
    host.close, () => rm(dataDirectory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  bridge.connect(host.url, `${code}.${secret}`, "Grace");
  await waitFor(() => expect(messages.some((message) => message.type === "room.welcome")).toBe(true));
  const requests = () => host.received.filter((message) => (message as { type: string }).type === "workspace.checkpoint.request");
  const acks = () => host.received.filter((message) => (message as { type: string }).type === "workspace.ack");
  const announce = (descriptor: WorkspaceCheckpointDescriptor) => host.sendToLatest({ type: "workspace.checkpoint.available", checkpoint: descriptor });
  const transfer = (descriptor: WorkspaceCheckpointDescriptor, chunks: string[], order = chunks.map((_, index) => index)) => {
    host.sendToLatest({ type: "workspace.checkpoint.start", checkpoint: descriptor });
    for (const index of order) host.sendToLatest({ type: "workspace.checkpoint.chunk", chunk: { sequence: descriptor.sequence, index, data: chunks[index] as string } });
    host.sendToLatest({ type: "workspace.checkpoint.complete", sequence: descriptor.sequence });
  };
  const toasts = () => showErrorMessage.mock.calls.map(([message]) => message);
  return { host, bridge, dataDirectory, messages, synchronized, diagnostics, requests, acks, announce, transfer, toasts, mirrorChanges, windowChanges };
}

describe("CollaborationBridge workspace checkpoints", () => {
  it("requests an announced checkpoint, applies it to the mirror, and acknowledges it", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    const { synchronized, diagnostics, requests, acks, announce, transfer, toasts, host } = await mirroringBridge();

    announce(descriptor);
    await waitFor(() => expect(requests()).toEqual([{ type: "workspace.checkpoint.request", sequence: 1, windowed: true }]));
    // An announcement of a sequence already requested is not requested again.
    announce(descriptor);
    transfer(descriptor, chunks);
    await waitFor(() => expect(acks()).toEqual([{ type: "workspace.ack", sequence: 1, commit: descriptor.commit }]));
    await waitFor(() => expect(synchronized).toHaveLength(1));
    expect(requests()).toHaveLength(1);
    expect(synchronized[0]).toMatchObject({ roomId: "k7mnp4xq2r", sequence: 1, commit: descriptor.commit });
    expect(await readFile(path.join(synchronized[0]?.root as string, "file.txt"), "utf8")).toBe("host version 1\n");
    expect(diagnostics).toEqual(expect.arrayContaining(["workspace.checkpoint_requested", "workspace.checkpoint_applied"]));
    expect(toasts()).toEqual([]);
    expect(host.received.map((message) => (message as { type: string }).type)).toEqual(["workspace.checkpoint.request", "workspace.ack"]);
  });

  it("names the mirror after the invite's room code, whatever room ID the host's welcome claims", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    // A host that knows another room's code claims that room's ID, to have its files opened as that room's workspace.
    const { synchronized, diagnostics, acks, announce, requests, transfer, dataDirectory } = await mirroringBridge({ ...testWelcome, roomId: "ABCDE12345" });
    announce(descriptor);
    await waitFor(() => expect(requests()).toHaveLength(1));
    transfer(descriptor, chunks);
    await waitFor(() => expect(acks()).toHaveLength(1));
    await waitFor(() => expect(synchronized).toHaveLength(1));
    expect(synchronized[0]).toMatchObject({ roomId: "k7mnp4xq2r" });
    expect(path.basename(synchronized[0]?.root as string)).toBe("workspace");
    expect(path.basename(path.dirname(synchronized[0]?.root as string))).toMatch(/^k7mnp4xq2r-/);
    expect((await readdir(path.join(dataDirectory, "mirrors"))).filter((name) => !name.startsWith("k7mnp4xq2r-"))).toEqual([]);
    expect(diagnostics).toContain("room.welcome_room_mismatch");
  });

  it("doesn't take a checkpoint of the last room for the workspace of the one joined while it was applied", async () => {
    const [last, next] = [await hostCheckpoint(5, 1), await hostCheckpoint(1, 1)];
    const { bridge, messages, synchronized, requests, announce, transfer, mirrorChanges, toasts } = await mirroringBridge();
    const other = await startHost();
    cleanups.push(other.close);
    const requested = () => other.received.filter((message) => (message as { type: string }).type === "workspace.checkpoint.request");
    vi.spyOn(mirrorChanges, "applied").mockImplementationOnce(async () => {
      bridge.connect(other.url, `${code}.${secret}`, "Grace");
      await waitFor(() => expect(messages.filter((message) => message.type === "room.welcome")).toHaveLength(2));
      other.sendToLatest({ type: "workspace.checkpoint.available", checkpoint: next.descriptor });
      await waitFor(() => expect(messages.some((message) => message.type === "workspace.checkpoint.available" && message.checkpoint.sequence === 1)).toBe(true));
      return undefined;
    });
    announce(last.descriptor);
    await waitFor(() => expect(requests()).toHaveLength(1));
    transfer(last.descriptor, last.chunks);

    // The next room's own checkpoint, announced meanwhile, is asked for as soon as the other is done.
    await waitFor(() => expect(requested()).toEqual([{ type: "workspace.checkpoint.request", sequence: 1, windowed: true }]));
    expect(synchronized).toEqual([]);
    other.sendToLatest({ type: "workspace.checkpoint.start", checkpoint: next.descriptor });
    other.sendToLatest({ type: "workspace.checkpoint.chunk", chunk: { sequence: 1, index: 0, data: next.chunks[0] as string } });
    other.sendToLatest({ type: "workspace.checkpoint.complete", sequence: 1 });
    await waitFor(() => expect(synchronized).toHaveLength(1));
    expect(synchronized[0]?.commit).toBe(next.descriptor.commit);
    expect(toasts()).toEqual([]);
  });

  it("keeps a room with the same code and key at another address out of the room's mirror", async () => {
    // Someone once invited to the room runs a direct room with its code and key at their own address, at the highest sequence.
    const pinned = await hostCheckpoint(Number.MAX_SAFE_INTEGER, 1);
    const evil = await mirroringBridge();
    evil.announce(pinned.descriptor);
    await waitFor(() => expect(evil.requests()).toHaveLength(1));
    evil.transfer(pinned.descriptor, pinned.chunks);
    await waitFor(() => expect(evil.synchronized).toHaveLength(1));
    evil.bridge.disconnect();

    // The real room, reached at its own address, still syncs on this machine, into a mirror of its own.
    const { descriptor, chunks } = await hostCheckpoint(1);
    const real = await mirroringBridge(undefined, evil.dataDirectory);
    real.announce(descriptor);
    await waitFor(() => expect(real.requests()).toHaveLength(1));
    real.transfer(descriptor, chunks);
    await waitFor(() => expect(real.acks()).toEqual([{ type: "workspace.ack", sequence: 1, commit: descriptor.commit }]));
    await waitFor(() => expect(real.synchronized).toHaveLength(1));
    expect(real.synchronized[0]?.root).not.toBe(evil.synchronized[0]?.root);
    expect(await readFile(path.join(real.synchronized[0]?.root as string, "file.txt"), "utf8")).toBe("host version 1\n");
    expect(await readFile(path.join(evil.synchronized[0]?.root as string, "file.txt"), "utf8")).toBe(`host version ${Number.MAX_SAFE_INTEGER}\n`);
    expect(real.diagnostics).not.toContain("workspace.checkpoint_superseded");
    expect(real.toasts()).toEqual([]);
    expect(await readdir(path.join(real.dataDirectory, "mirrors"))).toHaveLength(2);
  });

  it("requests the checkpoint named in the welcome", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    const { host, messages, requests, acks, transfer } = await mirroringBridge();
    // A second welcome (the same connection re-admitted) carries the latest checkpoint.
    host.sendToLatest({ type: "room.welcome", roomId: "K7MNP4XQ2R", selfId: "self", participants: [], activePrompt: null, queue: [], latestDiff: null, latestCheckpoint: descriptor, collabHistory: [] });
    await waitFor(() => expect(messages.filter((message) => message.type === "room.welcome")).toHaveLength(2));
    await waitFor(() => expect(requests()).toEqual([{ type: "workspace.checkpoint.request", sequence: 1, windowed: true }]));
    transfer(descriptor, chunks);
    await waitFor(() => expect(acks()).toHaveLength(1));
  });

  it("still requests the welcome's checkpoint when an old preview in the history cannot be read", async () => {
    const { descriptor } = await hostCheckpoint(1);
    const { host, messages, requests, diagnostics } = await mirroringBridge();
    const unreadable = { id: "event-1", kind: "agent.preview" as const, payload: Buffer.from(JSON.stringify({ file: "not-a-preview" })).toString("base64url") };
    host.sendToLatest({ type: "room.welcome", roomId: "K7MNP4XQ2R", selfId: "self", participants: [], activePrompt: null, queue: [], latestDiff: null, latestCheckpoint: descriptor, collabHistory: [unreadable] });
    await waitFor(() => expect(messages.filter((message) => message.type === "room.welcome")).toHaveLength(2));
    await waitFor(() => expect(requests()).toEqual([{ type: "workspace.checkpoint.request", sequence: 1, windowed: true }]));
    expect(diagnostics).toContain("room.history_event_skipped");
  });

  it("asks again at once when chunks arrive out of order, and shows an error only when the retry fails too", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    const { requests, acks, announce, transfer, toasts, synchronized, diagnostics } = await mirroringBridge();

    announce(descriptor);
    await waitFor(() => expect(requests()).toHaveLength(1));
    transfer(descriptor, chunks, [1, 0, 2]);
    await waitFor(() => expect(requests()).toHaveLength(2));
    expect(diagnostics).toContain("workspace.checkpoint_retry");
    expect(toasts()).toEqual([]);
    transfer(descriptor, chunks, [1, 0, 2]);
    await waitFor(() => expect(toasts()).toContain("MultiCode could not synchronize the shared workspace: Workspace checkpoint chunks arrived out of order"));
    expect(acks()).toEqual([]);
    expect(synchronized).toEqual([]);

    // The reset forgot the request, so the same sequence is requested again and now applies.
    announce(descriptor);
    await waitFor(() => expect(requests()).toHaveLength(3));
    transfer(descriptor, chunks);
    await waitFor(() => expect(acks()).toEqual([{ type: "workspace.ack", sequence: 1, commit: descriptor.commit }]));
  });

  it("rejects a checkpoint whose hash does not match its descriptor, after one retry", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    const tampered = { ...descriptor, bundleHash: "0".repeat(64) };
    const { requests, acks, announce, transfer, toasts, synchronized } = await mirroringBridge();

    announce(tampered);
    await waitFor(() => expect(requests()).toHaveLength(1));
    transfer(tampered, chunks);
    await waitFor(() => expect(requests()).toHaveLength(2));
    transfer(tampered, chunks);
    await waitFor(() => expect(toasts()).toContain("MultiCode could not synchronize the shared workspace: Workspace checkpoint failed integrity validation"));
    expect(acks()).toEqual([]);
    expect(synchronized).toEqual([]);
  });

  it("ignores a transfer it did not ask for, without an error", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    const { requests, acks, announce, transfer, toasts, diagnostics } = await mirroringBridge();

    transfer(descriptor, chunks);
    await waitFor(() => expect(diagnostics.filter((event) => event === "workspace.checkpoint_ignored")).toHaveLength(5));

    announce(descriptor);
    await waitFor(() => expect(requests()).toHaveLength(1));
    transfer({ ...descriptor, sequence: 2 }, chunks);
    await waitFor(() => expect(diagnostics.filter((event) => event === "workspace.checkpoint_ignored")).toHaveLength(10));
    expect(acks()).toEqual([]);
    expect(toasts()).toEqual([]);
  });

  it("drops a transfer in progress when the relay says the host is away, and ignores what was left of it", async () => {
    const { descriptor, chunks } = await hostCheckpoint(1);
    const { host, messages, requests, acks, announce, toasts, diagnostics } = await mirroringBridge();

    announce(descriptor);
    await waitFor(() => expect(requests()).toHaveLength(1));
    host.sendToLatest({ type: "workspace.checkpoint.start", checkpoint: descriptor });
    host.sendToLatest({ type: "workspace.checkpoint.chunk", chunk: { sequence: 1, index: 0, data: chunks[0] as string } });
    host.sockets.at(-1)?.send(JSON.stringify({ t: "host", status: "away" }));
    await waitFor(() => expect(messages.some((message) => message.type === "room.error")).toBe(true));
    host.sendToLatest({ type: "workspace.checkpoint.chunk", chunk: { sequence: 1, index: 1, data: chunks[1] as string } });
    await waitFor(() => expect(diagnostics).toContain("workspace.checkpoint_ignored"));
    expect(toasts()).toEqual([]);
    expect(acks()).toEqual([]);

    // The request was forgotten too, so the host's next announcement is requested again.
    announce(descriptor);
    await waitFor(() => expect(requests()).toHaveLength(2));
  });

  it("asks for the latest checkpoint again when the host is back", async () => {
    const { descriptor } = await hostCheckpoint(1);
    const { host, messages, requests, announce } = await mirroringBridge();

    announce(descriptor);
    await waitFor(() => expect(requests()).toHaveLength(1));
    host.sockets.at(-1)?.send(JSON.stringify({ t: "host", status: "away" }));
    await waitFor(() => expect(messages.some((message) => message.type === "room.error")).toBe(true));
    host.sockets.at(-1)?.send(JSON.stringify({ t: "host", status: "back" }));
    await waitFor(() => expect(requests()).toHaveLength(2));
  });
});

/**
 * Consecutive checkpoints from one host repository, sharing its base commit the
 * way a host's checkpoints do; `steps[i]` is the files written before checkpoint i + 1.
 */
async function hostCheckpointChain(steps: Record<string, string>[]) {
  const repository = await mkdtemp(path.join(tmpdir(), "multicode-bridge-chain-"));
  cleanups.push(() => rm(repository, { recursive: true, force: true }));
  await execFileAsync("git", ["init", "-q", repository]);
  await git(repository, "config", "user.email", "multicode@example.invalid");
  await git(repository, "config", "user.name", "MultiCode");
  await writeFile(path.join(repository, "file.txt"), "base\n");
  await git(repository, "add", "file.txt");
  await git(repository, "commit", "-qm", "base");
  const baseCommit = await git(repository, "rev-parse", "HEAD");
  const checkpoints: { descriptor: WorkspaceCheckpointDescriptor; chunks: string[] }[] = [];
  let parentCommit: string | undefined;
  for (const [index, files] of steps.entries()) {
    const sequence = index + 1;
    for (const [file, text] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(repository, file)), { recursive: true });
      await writeFile(path.join(repository, file), text);
    }
    const internal = await createWorkspaceCheckpoint({ cwd: repository, roomId: "room-1", sequence, baseCommit, ...(parentCommit ? { parentCommit } : {}) });
    if (!internal) throw new Error("Expected a checkpoint");
    parentCommit = internal.commit;
    checkpoints.push(await checkpointOf(repository, baseCommit, internal.commit, sequence));
  }
  return checkpoints;
}

/** The checkpoint a host sends for `sourceTree`, in one chunk. */
async function checkpointOf(repository: string, baseCommit: string, sourceTree: string, sequence: number): Promise<{ descriptor: WorkspaceCheckpointDescriptor; chunks: string[] }> {
  const { commit, ref, bundle } = await fullMirrorBundle(repository, baseCommit, sourceTree);
  const encrypted = encryptWorkspaceCheckpointBundle(roomContentKeys(secret, code).checkpoint, sequence, bundle);
  return {
    chunks: [encrypted.toString("base64")],
    descriptor: {
      sequence,
      baseCommit,
      commit,
      ref,
      bundleBytes: encrypted.byteLength,
      bundleHash: createHash("sha256").update(encrypted).digest("hex"),
      chunkCount: 1,
      createdAt: new Date().toISOString(),
    },
  };
}

describe("CollaborationBridge control-file changes in the mirror", () => {
  const steps = [{ "file.txt": "first\n" }, { "file.txt": "second\n", ".vscode/settings.json": "{\"task.allowAutomaticTasks\": \"on\"}\n" }];
  const warnings = () => showWarningMessage.mock.calls.map(([message]) => message as string);

  it("warns once per checkpoint when a trusted mirror's settings change", async () => {
    const [first, second] = await hostCheckpointChain(steps);
    if (!first || !second) throw new Error("Expected two checkpoints");
    const { host, synchronized, requests, acks, announce, transfer, messages, diagnostics, mirrorChanges } = await mirroringBridge();

    announce(first.descriptor);
    await waitFor(() => expect(requests()).toHaveLength(1));
    transfer(first.descriptor, first.chunks);
    await waitFor(() => expect(synchronized).toHaveLength(1));
    // The window opens the mirror, and its folder is trusted then: the person decided about what it holds so far.
    trust.folders = [synchronized[0]?.root as string];
    await mirrorChanges.check();
    trust.isTrusted = true;
    await mirrorChanges.check();
    expect(warnings()).toEqual([]);

    announce(second.descriptor);
    await waitFor(() => expect(requests()).toHaveLength(2));
    // The mirror names the version it holds, so a host that reads it can send a thin bundle.
    expect(requests()[1]).toEqual({ type: "workspace.checkpoint.request", sequence: 2, windowed: true, have: first.descriptor.commit });
    transfer(second.descriptor, second.chunks);
    await waitFor(() => expect(synchronized).toHaveLength(2));
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toContain(".vscode/settings.json");
    expect(warnings()[0]).not.toContain("file.txt");
    expect(showWarningMessage.mock.calls[0]?.slice(1)).toEqual(["Review Changes", "Manage Workspace Trust"]);
    expect(synchronized[1]?.controlFilesNote).toBeUndefined();

    // The host goes away and comes back: the mirror already holds the checkpoint, so it is acknowledged with no transfer, and without a second warning.
    host.sockets.at(-1)?.send(JSON.stringify({ t: "host", status: "away" }));
    await waitFor(() => expect(messages.some((message) => message.type === "room.error")).toBe(true));
    announce(second.descriptor);
    await waitFor(() => expect(synchronized).toHaveLength(3));
    // The ack goes out before the mirror is reported synchronized, but reaches the host over the socket: wait for it.
    await waitFor(() => expect(acks()).toEqual([1, 2, 2].map((sequence, index) => ({ type: "workspace.ack", sequence, commit: (index ? second : first).descriptor.commit }))));
    expect(requests()).toHaveLength(2);
    expect(diagnostics).toContain("workspace.checkpoint_unchanged");
    expect(warnings()).toHaveLength(1);
  });

  it("opens the changed settings as a diff of the two checkpoints", async () => {
    const [first, second] = await hostCheckpointChain(steps);
    if (!first || !second) throw new Error("Expected two checkpoints");
    const { synchronized, requests, announce, transfer, mirrorChanges } = await mirroringBridge();
    announce(first.descriptor);
    await waitFor(() => expect(requests()).toHaveLength(1));
    transfer(first.descriptor, first.chunks);
    await waitFor(() => expect(synchronized).toHaveLength(1));
    trust.folders = [synchronized[0]?.root as string];
    await mirrorChanges.check();
    trust.isTrusted = true;
    showWarningMessage.mockImplementationOnce(() => Promise.resolve("Review Changes"));

    announce(second.descriptor);
    await waitFor(() => expect(requests()).toHaveLength(2));
    transfer(second.descriptor, second.chunks);
    await waitFor(() => expect(executeCommand).toHaveBeenCalledWith("vscode.changes", expect.any(String), expect.any(Array)));
    const resources = executeCommand.mock.calls.find(([command]) => command === "vscode.changes")?.[2] as { fsPath: string; scheme?: string; query?: string }[][];
    expect(resources).toHaveLength(1);
    const [resource, before, after] = resources[0] ?? [];
    expect(resource?.fsPath).toBe(path.join(synchronized[0]?.root as string, ".vscode/settings.json"));
    expect(before).toMatchObject({ scheme: "git" });
    expect(JSON.parse(before?.query as string)).toMatchObject({ ref: first.descriptor.commit });
    expect(JSON.parse(after?.query as string)).toMatchObject({ ref: second.descriptor.commit });
  });

  it("only notes the change in an untrusted mirror", async () => {
    const [first, second] = await hostCheckpointChain(steps);
    if (!first || !second) throw new Error("Expected two checkpoints");
    const { synchronized, requests, announce, transfer } = await mirroringBridge();
    announce(first.descriptor);
    await waitFor(() => expect(requests()).toHaveLength(1));
    transfer(first.descriptor, first.chunks);
    await waitFor(() => expect(synchronized).toHaveLength(1));
    trust.folders = [synchronized[0]?.root as string];

    announce(second.descriptor);
    await waitFor(() => expect(requests()).toHaveLength(2));
    transfer(second.descriptor, second.chunks);
    await waitFor(() => expect(synchronized).toHaveLength(2));
    expect(showWarningMessage).not.toHaveBeenCalled();
    expect(synchronized[1]?.controlFilesNote).toContain(".vscode/settings.json");
  });

  it("keeps what a window without the mirror open applied for the one that opens it, and never calls it harmless", async () => {
    const [first, second] = await hostCheckpointChain(steps);
    if (!first || !second) throw new Error("Expected two checkpoints");
    const { synchronized, requests, announce, transfer, mirrorChanges, windowChanges } = await mirroringBridge();
    // This window trusts another folder; the mirror was trusted when it was open before.
    trust.isTrusted = true;
    trust.folders = [tmpdir()];
    for (const [index, { descriptor, chunks }] of [first, second].entries()) {
      announce(descriptor);
      await waitFor(() => expect(requests()).toHaveLength(index + 1));
      transfer(descriptor, chunks);
      await waitFor(() => expect(synchronized).toHaveLength(index + 1));
    }
    await mirrorChanges.check();
    expect(showWarningMessage).not.toHaveBeenCalled();
    expect(synchronized[1]?.controlFilesNote).toBeUndefined();

    trust.folders = [synchronized[1]?.root as string];
    const opened = windowChanges();
    await opened.check();
    expect(warnings()).toEqual([expect.stringContaining(`".vscode/settings.json"`)]);
    await opened.check();
    expect(warnings()).toHaveLength(1);
  });

  it("says nothing about a new mirror that isn't trusted, since VS Code asks about the folder first", async () => {
    const [, second] = await hostCheckpointChain(steps);
    if (!second) throw new Error("Expected two checkpoints");
    const { synchronized, requests, announce, transfer, mirrorChanges } = await mirroringBridge();
    announce(second.descriptor);
    await waitFor(() => expect(requests()).toHaveLength(1));
    transfer(second.descriptor, second.chunks);
    await waitFor(() => expect(synchronized).toHaveLength(1));
    trust.folders = [synchronized[0]?.root as string];
    await mirrorChanges.check();
    trust.isTrusted = true;
    await mirrorChanges.check();
    expect(showWarningMessage).not.toHaveBeenCalled();
  });

  /** A repository with one commit after another, each made of git fast-import's file changes; `:1` and `:2` are two files, and a link's text can be given. */
  async function importedCommits(...steps: string[][]) {
    const repository = await mkdtemp(path.join(tmpdir(), "multicode-bridge-commits-"));
    cleanups.push(() => rm(repository, { recursive: true, force: true }));
    await execFileAsync("git", ["init", "-q", repository]);
    const data = (text: string) => `data ${text.length}\n${text}\n`;
    const importing = execFileAsync("git", ["-C", repository, "fast-import", "--quiet", "--done"]);
    importing.child.stdin?.end([
      ...["one", "two"].map((text, index) => `blob\nmark :${index + 1}\n${data(text)}`),
      ...steps.map((changes) => `commit refs/heads/steps\ncommitter M <m@example.invalid> 0 +0000\n${data("")}${changes.map((change) => `${change}\n`).join("")}\n`),
      "done\n",
    ].join(""));
    await importing;
    return { repository, commits: (await git(repository, "rev-list", "--reverse", "refs/heads/steps")).split("\n") };
  }
  const apply = (changes: MirrorChanges, root: string, previous: string | undefined, commit: string | undefined) => changes.applied({ roomId: "room-1", root, sequence: 2, commit: commit as string }, { previous });

  it("still says what a window without the mirror open applied when the next checkpoint put it back", async () => {
    const { repository, commits: [first, second] } = await importedCommits(["M 100644 :1 file.txt"], ["M 100644 :1 .vscode/tasks.json"]);
    const changes = new MirrorChanges();
    await apply(changes, repository, first, second);
    await apply(changes, repository, second, first);
    trust.folders = [repository];
    trust.isTrusted = true;
    await changes.check();
    expect(warnings()).toEqual([expect.stringContaining(`".vscode/tasks.json"`)]);
  });

  it("warns of settings a checkpoint changed before git failed on another of its files", async () => {
    // No common file system takes a name of 256 characters, so the checkout stops there, after `.vscode`.
    const { repository, commits: [base, broken] } = await importedCommits(["M 100644 :1 file.txt"], ["M 100644 :1 .vscode/tasks.json", `M 100644 :1 ${"x".repeat(256)}`]);
    const first = await checkpointOf(repository, base as string, base as string, 1), second = await checkpointOf(repository, base as string, broken as string, 2);
    const { synchronized, requests, announce, transfer, toasts, mirrorChanges } = await mirroringBridge();
    announce(first.descriptor);
    await waitFor(() => expect(requests()).toHaveLength(1));
    transfer(first.descriptor, first.chunks);
    await waitFor(() => expect(synchronized).toHaveLength(1));
    trust.folders = [synchronized[0]?.root as string];
    await mirrorChanges.check();
    trust.isTrusted = true;
    announce(second.descriptor);
    await waitFor(() => expect(requests()).toHaveLength(2));
    transfer(second.descriptor, second.chunks);
    await waitFor(() => expect(toasts()).toEqual([expect.stringContaining("could not be written to the shared workspace mirror completely")]));
    expect(warnings()).toEqual([expect.stringContaining(`".vscode/tasks.json"`)]);
    expect(synchronized).toHaveLength(1);
  });

  it("warns of a changed file behind a linked settings folder, and in a folder git takes for a repository", async () => {
    const link = (file: string, target: string) => `M 120000 inline ${file}\ndata ${target.length}\n${target}`;
    const { repository, commits } = await importedCommits(
      [link(".vscode", "config"), link("config/team", "../shared"), link(".idea", "lib/../ide"), ...["config/tasks.json", "shared/x.json", "ide/run.xml", "lib/a/HEAD", "lib/a/config", "lib/a/objects/x", "lib/a/refs/x", "lib/b/HEAD", "lib/b/config"].map((file) => `M 100644 :1 ${file}`)],
      ...["config/tasks.json", "shared/x.json", "ide/run.xml", "lib/a/config", "lib/b/config"].map((file) => [`M 100644 :2 ${file}`]),
    );
    // Not every Windows account may make links; git then writes them as files, which no tool follows.
    const last = commits.at(-1) as string;
    const linked = await git(repository, "-c", "core.symlinks=true", "reset", "-q", "--hard", last).then(() => true, () => false);
    if (!linked) await git(repository, "-c", "core.symlinks=false", "reset", "-q", "--hard", last);
    trust.folders = [repository];
    trust.isTrusted = true;
    const changes = new MirrorChanges();
    for (const [index, commit] of commits.entries()) if (index) await apply(changes, repository, commits[index - 1], commit);
    expect(warnings().map((message) => /Changed: (.*)$/.exec(message)?.[1])).toEqual([...(linked ? [`"config/tasks.json".`, `"shared/x.json".`, `"ide/run.xml".`] : []), `"lib/a/config".`]);
  });

  it("warns when the changed files can't be listed", async () => {
    const repository = await mkdtemp(path.join(tmpdir(), "multicode-bridge-unlisted-"));
    cleanups.push(() => rm(repository, { recursive: true, force: true }));
    await execFileAsync("git", ["init", "-q", repository]);
    trust.folders = [repository];
    const changes = new MirrorChanges();
    const applied = (commit: string) => changes.applied({ roomId: "room-1", root: repository, sequence: 2, commit }, { previous: "1".repeat(40) });
    expect(await applied("2".repeat(40))).toMatch(/^MultiCode could not check whether version 2 changed/);
    trust.isTrusted = true;
    await applied("3".repeat(40));
    expect(showWarningMessage.mock.calls).toEqual([[expect.stringMatching(/^MultiCode could not check which files changed/), "Manage Workspace Trust"]]);
  });

  it("finds a changed settings file among more file names than git's output buffer holds", async () => {
    const repository = await mkdtemp(path.join(tmpdir(), "multicode-bridge-long-"));
    cleanups.push(() => rm(repository, { recursive: true, force: true }));
    await execFileAsync("git", ["init", "-q", repository]);
    const names = Array.from({ length: 60_000 }, (_, index) => `${index % 250}/${"a".repeat(180)}${index}`);
    const commit = (mark: number, files: string[]) => `commit refs/heads/long\nmark :${mark}\ncommitter M <m@example.invalid> 0 +0000\ndata 0\n${mark > 2 ? "from :2\n" : ""}${files.map((file) => `M 100644 :1 ${file}\n`).join("")}\n`;
    const input = `blob\nmark :1\ndata 0\n\n${commit(2, ["file.txt"])}${commit(3, [...names, ".vscode/tasks.json"])}done\n`;
    const importing = execFileAsync("git", ["-C", repository, "fast-import", "--quiet", "--done"]);
    importing.child.stdin?.end(input);
    await importing;
    trust.folders = [repository];
    trust.isTrusted = true;
    await new MirrorChanges().applied({ roomId: "room-1", root: repository, sequence: 2, commit: await git(repository, "rev-parse", "long") }, { previous: await git(repository, "rev-parse", "long~1") });
    expect(warnings()).toEqual([expect.stringMatching(/Changed: "\.vscode\/tasks\.json"\.$/)]);
  }, 60_000);
});

describe("agent preview between rooms", () => {
  it("forgets the last room's preview when the window leaves it", () => {
    const bridge = new CollaborationBridge();
    const internals = bridge as unknown as { previewText: string; latestPreviewRevision: number; latestPreviewTurn: string };
    internals.previewText = "# Preview — host workspace not modified\n# Turn t1 · revision 3\n\nsecret diff";
    internals.latestPreviewRevision = 3;
    internals.latestPreviewTurn = "t1";
    executeCommand.mockClear();
    bridge.disconnect();
    expect(internals.previewText).toBe("The agent has not produced a preview yet.");
    expect(internals.latestPreviewRevision).toBe(0);
    expect(executeCommand).toHaveBeenCalledWith("setContext", "multicode.hasPreview", false);
    bridge.dispose();
  });
});
