import path from "node:path";
import { readFile, readdir } from "node:fs/promises";
import { endpointAt, sessionsRoot, type SessionEndpoint } from "./endpoint.js";
import { requestLocalIpc } from "./index.js";

async function hasLiveDaemon(directory: string, roomId: string): Promise<boolean> {
  const { socketPath, tokenPath } = endpointAt(roomId, directory);
  try {
    const status = await requestLocalIpc<{ roomId?: unknown }>(socketPath, (await readFile(tokenPath, "utf8")).trim(), { type: "status" }, 500);
    // Hosts report the room code's form (`HH5U4LJM3N`); session directories are named in lower case.
    return typeof status.roomId === "string" && status.roomId.toLowerCase() === roomId.toLowerCase();
  } catch { return false; }
}

/** Find the one live room associated with a checkout, ignoring historical markers. */
export async function discoverLiveSession(cwd: string, options: { root?: string | undefined; probe?: (directory: string, roomId: string) => Promise<boolean> } = {}): Promise<SessionEndpoint> {
  const root = options.root ?? sessionsRoot(); const probe = options.probe ?? hasLiveDaemon; const resolvedCwd = path.resolve(cwd);
  const matches: SessionEndpoint[] = [];
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const directory = path.join(root, entry.name);
    try {
      const marker = JSON.parse(await readFile(path.join(directory, ".multicode-session.json"), "utf8")) as { repositoryRoot?: string; sharedPath?: string; agentPath?: string; roomId?: string };
      if (![marker.repositoryRoot, marker.sharedPath, marker.agentPath].some((candidate) => candidate && path.resolve(candidate) === resolvedCwd)) continue;
      const roomId = marker.roomId ?? entry.name;
      if (await probe(directory, roomId)) matches.push(endpointAt(roomId, directory));
    } catch {
      // Ignore unrelated and incomplete historical session directories.
    }
  }
  if (matches.length === 0) throw new Error("No live MultiCode session is associated with this checkout; specify --session <room-id>");
  if (matches.length > 1) throw new Error(`Multiple live MultiCode sessions are associated with this checkout (${matches.map((match) => match.roomId).join(", ")}); specify --session <room-id>`);
  return matches[0] as SessionEndpoint;
}
