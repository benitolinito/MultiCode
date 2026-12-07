import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { HostSession, roomClientMessageSchema, sessionKey, type HostChannel, type RoomServerMessage } from "@multicode/protocol";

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

const code = "K7MNP-4XQ2R";
const secret = randomBytes(32).toString("base64url");

const welcome: RoomServerMessage = {
  type: "room.welcome",
  roomId: "room-1",
  selfId: "self",
  participants: [],
  activePrompt: null,
  queue: [],
  latestDiff: null,
  latestCheckpoint: null,
  collabHistory: [],
};

/** A minimal host that admits every connection holding the room key. */
async function startHost(roomSecret = secret) {
  const host = new HostSession(sessionKey(roomSecret, code));
  const server = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const received: unknown[] = [];
  const paths: string[] = [];
  const sockets: WebSocket[] = [];
  server.on("connection", (socket, request) => {
    paths.push(request.url ?? "");
    sockets.push(socket);
    const { challenge, frame } = host.challenge();
    let channel: HostChannel | undefined;
    socket.send(frame);
    socket.on("message", (data) => {
      const bytes = new Uint8Array(data as Buffer);
      if (!channel) {
        try {
          channel = host.acceptHello(challenge, bytes).channel;
        } catch {
          socket.close(4001, "Invalid room key");
          return;
        }
        socket.send(host.accepted(channel));
        socket.send(channel.seal(welcome));
        return;
      }
      received.push(roomClientMessageSchema.parse(channel.open(bytes)));
    });
  });
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, received, paths, sockets, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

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
    host.sockets[0]?.send(JSON.stringify({ t: "error", message: "Room not found", fatal: true }));
    await vi.waitFor(() => expect(fatal).toEqual(["Room not found"]));
    expect(messages).toContainEqual({ type: "room.error", message: "Room not found", fatal: true });
    expect(bridge.sendPrompt("after the room ended")).toBe(false);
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
