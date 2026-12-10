import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostSession, type RoomServerMessage, type WorkspaceCheckpointDescriptor } from "@multicode/protocol";
import { startTestHost, testRoomCode as code } from "../../../packages/room-client/src/test-host.js";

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
  return {
    EventEmitter,
    Uri: { parse: (value: string) => ({ toString: () => value }) },
    ViewColumn: { Beside: -2 },
    window: {
      createOutputChannel: () => ({ append: () => undefined, clear: () => undefined, dispose: () => undefined }),
      showErrorMessage: () => Promise.resolve(undefined),
      showTextDocument: () => Promise.resolve(undefined),
    },
    workspace: { registerTextDocumentContentProvider: () => disposable },
    commands: { executeCommand: () => Promise.resolve(undefined) },
  };
});

// Imported after the mock so the bridge sees the stubbed `vscode` module.
import { CollaborationBridge } from "./collaboration.js";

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
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

describe("CollaborationBridge", () => {
  it("joins through the encrypted session and sends plaintext messages inside it", async () => {
    const host = await startHost();
    const { bridge, messages } = bridgeWithSpies();
    cleanups.push(() => bridge.dispose(), host.close);

    expect(bridge.sendPrompt("too early")).toBe(false);
    bridge.connect(host.url, `${code.toLowerCase().replace("-", "")}.${secret}`, "Grace");
    await vi.waitFor(() => expect(messages.some((message) => message.type === "room.welcome")).toBe(true));
    expect(host.paths).toEqual([`/v3/rooms/${code}`]);

    expect(bridge.sendPrompt("fix the bug", { model: "m1" })).toBe(true);
    expect(bridge.sendWorkspaceAction({ action: "revert-file", path: "src/a.ts" })).toBe(true);
    expect(bridge.resolveInput("req-1", { color: "blue" })).toBe(true);
    expect(bridge.requestInterrupt()).toBe(true);
    await vi.waitFor(() => expect(host.received).toHaveLength(4));
    expect(host.received).toEqual([
      { type: "prompt.submit", promptId: expect.any(String), text: "fix the bug", model: "m1" },
      { type: "workspace.action", action: { action: "revert-file", path: "src/a.ts" } },
      { type: "input.resolve", requestId: "req-1", answers: { color: "blue" } },
      { type: "agent.interrupt.request" },
    ]);
  });

  it("surfaces relay notices from text frames", async () => {
    const host = await startHost();
    const { bridge, messages, fatal } = bridgeWithSpies();
    cleanups.push(() => bridge.dispose(), host.close);
    bridge.connect(host.url, `${code}.${secret}`, "Grace");
    await vi.waitFor(() => expect(messages.some((message) => message.type === "room.welcome")).toBe(true));

    host.sockets[0]?.send(JSON.stringify({ t: "host", status: "away" }));
    await vi.waitFor(() => expect(messages).toContainEqual({ type: "room.error", message: "Host connection interrupted; waiting for it to resume" }));
    host.sockets[0]?.send(JSON.stringify({ t: "host", status: "away", waitMs: 600_000 }));
    await vi.waitFor(() => expect(messages).toContainEqual({ type: "room.error", message: "Host connection interrupted; the room waits up to 10 min for the host to come back" }));
    host.sockets[0]?.send(JSON.stringify({ t: "error", message: "Room not found", fatal: true }));
    await vi.waitFor(() => expect(fatal).toEqual(["Room not found"]));
    expect(messages).toContainEqual({ type: "room.error", message: "Room not found", fatal: true });
    expect(bridge.sendPrompt("after the room ended")).toBe(false);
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
    await vi.waitFor(() => expect(messages.filter((message) => message.type === "room.welcome")).toHaveLength(1));
    expect(helloCapabilities(0)).toBeDefined();
    expect(helloCapabilities(0)).not.toContain("workspace-mirror-v1");
    host.sendToLatest({ type: "workspace.checkpoint.available", checkpoint: checkpoint(1) });
    // Any checkpoint request is sent synchronously when the announcement is
    // received, so once the bridge has seen it, a prompt sent now arrives after
    // that request on the same ordered socket.
    await vi.waitFor(() => expect(messages.some((message) => message.type === "workspace.checkpoint.available")).toBe(true));
    expect(bridge.sendPrompt("after the checkpoint")).toBe(true);
    await vi.waitFor(() => expect(host.received).toHaveLength(1));
    expect(host.received).toEqual([{ type: "prompt.submit", promptId: expect.any(String), text: "after the checkpoint" }]);

    // Changing only the flag reconnects, and a mirroring participant requests the checkpoint.
    bridge.connect(host.url, `${code}.${secret}`, "Grace", { mirrorWorkspace: true });
    await vi.waitFor(() => expect(messages.filter((message) => message.type === "room.welcome")).toHaveLength(2));
    expect(host.paths).toHaveLength(2);
    expect(helloCapabilities(1)).toContain("workspace-mirror-v1");
    host.sendToLatest({ type: "workspace.checkpoint.available", checkpoint: checkpoint(2) });
    await vi.waitFor(() => expect(host.received).toContainEqual({ type: "workspace.checkpoint.request", sequence: 2 }));
  });

  it("stops with a clear error when the invite's secret is wrong", async () => {
    const host = await startHost(randomBytes(32).toString("base64url"));
    const { bridge, fatal } = bridgeWithSpies();
    cleanups.push(() => bridge.dispose(), host.close);
    bridge.connect(host.url, `${code}.${secret}`, "Mallory");
    await vi.waitFor(() => expect(fatal).toEqual(["This invite's secret doesn't match the room. Ask the host for a new invite."]));
    expect(host.paths).toHaveLength(1);
  });
});
