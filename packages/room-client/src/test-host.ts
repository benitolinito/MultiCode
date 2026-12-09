import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { HostSession, roomClientMessageSchema, sessionKey, type HostChannel, type RoomServerMessage } from "@multicode/protocol";

/**
 * Test helper, not part of the package: a minimal host that admits every
 * connection holding the room key and greets it with `room.welcome`.
 */

export const testRoomCode = "K7MNP-4XQ2R";

export const testWelcome: RoomServerMessage = {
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

export async function startTestHost(secret: string) {
  const host = new HostSession(sessionKey(secret, testRoomCode));
  const server = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const received: unknown[] = [];
  const paths: string[] = [];
  const sockets: WebSocket[] = [];
  const channels: HostChannel[] = [];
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
        channels.push(channel);
        socket.send(host.accepted(channel));
        socket.send(channel.seal(testWelcome));
        return;
      }
      received.push(roomClientMessageSchema.parse(channel.open(bytes)));
    });
  });
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    received,
    paths,
    sockets,
    /** Seal a message to the most recently admitted connection. */
    sendToLatest(message: RoomServerMessage): void {
      const channel = channels.at(-1);
      const socket = sockets.at(-1);
      if (!channel || !socket) throw new Error("No admitted connection");
      socket.send(channel.seal(message));
    },
    close: () => new Promise<void>((resolve) => {
      for (const socket of server.clients) socket.terminate();
      server.close(() => resolve());
    }),
  };
}
