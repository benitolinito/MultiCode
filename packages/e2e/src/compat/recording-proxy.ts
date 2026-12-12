/**
 * A WebSocket proxy that sits between hosts or participants and a relay and
 * records everything that crosses it, for the golden wire fixtures
 * (capture-wire.ts). Each accepted connection is forwarded to the relay with
 * the same path and query (less a `/p/<name>` prefix, which labels the
 * connection with a participant's name); every frame and the first close of each
 * connection are recorded in arrival order, so the record is one global
 * timeline across every connection.
 */
import WebSocket, { WebSocketServer, type RawData } from "ws";
import { maxPipeFrameBytes } from "@multicode/protocol";

/** `up` travels toward the relay, `down` toward the host or participant. */
export type ProxyDirection = "up" | "down";

export type ProxyEvent =
  /** `who`: the name in a `/p/<name>` prefix, which the proxy strips before forwarding. */
  | { kind: "open"; side: "host" | "client"; conn: number; path: string; who?: string }
  | { kind: "binary"; side: "host" | "client"; conn: number; dir: ProxyDirection; bytes: Buffer }
  | { kind: "text"; side: "host" | "client"; conn: number; dir: ProxyDirection; text: string }
  /** `by`: which end closed first. The proxy passes the same code and reason on to the other end. */
  | { kind: "close"; side: "host" | "client"; conn: number; by: "relay" | "peer"; code: number; reason: string };

export interface RecordingProxy {
  /** The URL to give hosts and participants instead of the relay's. */
  url: string;
  events: ProxyEvent[];
  close(): Promise<void>;
}

function bytesOf(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/** Codes that may be sent in a close frame; 1005 and 1006 only describe what happened. */
function sendable(code: number): boolean {
  return code === 1000 || (code >= 1001 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) || (code >= 3000 && code <= 4999);
}

function closeWith(socket: WebSocket, code: number, reason: string): void {
  if (socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) return;
  if (socket.readyState === WebSocket.CONNECTING) { socket.terminate(); return; }
  if (sendable(code)) socket.close(code, reason);
  else socket.terminate();
}

export async function startRecordingProxy(relayUrl: string): Promise<RecordingProxy> {
  const events: ProxyEvent[] = [];
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, maxPayload: maxPipeFrameBytes });
  const sockets = new Set<WebSocket>();
  let nextConn = 0;

  server.on("connection", (downstream, request) => {
    const conn = ++nextConn;
    const requested = request.url ?? "/";
    const labelled = /^\/p\/([^/]+)(\/.*)$/.exec(requested);
    const path = labelled ? labelled[2] as string : requested;
    const side = path.startsWith("/v3/host") ? "host" : "client";
    events.push({ kind: "open", side, conn, path, ...(labelled ? { who: decodeURIComponent(labelled[1] as string) } : {}) });
    const upstream = new WebSocket(new URL(path, relayUrl), { maxPayload: maxPipeFrameBytes });
    sockets.add(downstream).add(upstream);
    let closed = false;
    const pending: Array<{ data: Buffer; binary: boolean }> = [];

    const record = (dir: ProxyDirection, data: Buffer, binary: boolean) => {
      if (binary) events.push({ kind: "binary", side, conn, dir, bytes: Buffer.from(data) });
      else events.push({ kind: "text", side, conn, dir, text: data.toString("utf8") });
    };

    downstream.on("message", (raw, binary) => {
      const data = bytesOf(raw);
      record("up", data, binary);
      if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary });
      else pending.push({ data, binary });
    });
    upstream.on("open", () => {
      for (const { data, binary } of pending.splice(0)) upstream.send(data, { binary });
    });
    upstream.on("message", (raw, binary) => {
      const data = bytesOf(raw);
      record("down", data, binary);
      if (downstream.readyState === WebSocket.OPEN) downstream.send(data, { binary });
    });
    upstream.on("close", (code, reason) => {
      sockets.delete(upstream);
      if (!closed) { closed = true; events.push({ kind: "close", side, conn, by: "relay", code, reason: reason.toString() }); }
      closeWith(downstream, code, reason.toString());
    });
    downstream.on("close", (code, reason) => {
      sockets.delete(downstream);
      if (!closed) { closed = true; events.push({ kind: "close", side, conn, by: "peer", code, reason: reason.toString() }); }
      closeWith(upstream, code, reason.toString());
    });
    upstream.on("error", () => closeWith(downstream, 1011, "Relay connection failed"));
    downstream.on("error", () => closeWith(upstream, 1011, "Proxy connection failed"));
  });

  await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
  const { port } = server.address() as { port: number };
  return {
    url: `ws://127.0.0.1:${port}`,
    events,
    close: async () => {
      for (const socket of sockets) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
