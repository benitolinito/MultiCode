import { homedir } from "node:os";
import path from "node:path";

// Where a room's host keeps its session and its token-gated control socket. Hosts, the CLI and the VS Code extension all derive the paths here.

export interface SessionEndpoint { roomId: string; directory: string; socketPath: string; tokenPath: string }

export function sessionsRoot(home = homedir()): string {
  return path.join(home, ".multicode", "sessions");
}

/** A room id as it names a session directory: lower case, `[a-z0-9_-]`, at most 64 characters. */
export function sanitizeSessionId(id: string): string {
  const sanitized = id.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
  if (!sanitized) throw new Error("Room ID must contain at least one letter or number");
  return sanitized;
}

/** The endpoint of a session directory: a named pipe on Windows (case-insensitive, so either case of the room code reaches the host), `daemon.sock` elsewhere. */
export function endpointAt(roomId: string, directory: string, platform: NodeJS.Platform = process.platform): SessionEndpoint {
  const socketPath = platform === "win32" ? `\\\\.\\pipe\\multicode-${roomId}` : path.join(directory, "daemon.sock");
  return { roomId, directory, socketPath, tokenPath: path.join(directory, "token") };
}

export function sessionEndpoint(roomId: string, options: { root?: string | undefined; platform?: NodeJS.Platform } = {}): SessionEndpoint {
  const id = sanitizeSessionId(roomId);
  return endpointAt(id, path.join(options.root ?? sessionsRoot(), id), options.platform);
}
