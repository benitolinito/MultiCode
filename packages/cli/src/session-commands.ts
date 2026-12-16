import path from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { sessionEndpoint } from "@multicode/session-core";
// The CLI's only runtime use of @multicode/relay: `multicode relay serve`.
import { RelayServer, loadViewerAssets, parseTrustProxy } from "@multicode/relay";
import { cleanupLegacyHostedWorkspace, cleanupParticipantWorkspace, createWorkspaceCheckpoint, git, gitDiffArgs, gitRaw } from "@multicode/workspace";
import { err, out } from "./output.js";
import { installStopHandlers, parsePort } from "./room-common.js";

interface ServeRelayOptions {
  host: string;
  port: string;
  maxRooms: string;
  roomsPerIp: string;
  maxParticipantsPerRoom: string;
  trustProxy?: string;
  viewerDir?: string;
}

function parseLimit(raw: string, label: string, minimum = 1): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum) throw new Error(`Invalid ${label} limit: ${raw}`);
  return value;
}

export async function serveRelay(options: ServeRelayOptions): Promise<void> {
  const rawTrustProxy = options.trustProxy ?? process.env.MULTICODE_TRUST_PROXY;
  const relay = new RelayServer({
    trustProxy: parseTrustProxy(rawTrustProxy),
    maxRooms: parseLimit(options.maxRooms, "room"),
    maxRoomsPerIp: parseLimit(options.roomsPerIp, "per-IP room"),
    maxParticipantsPerRoom: parseLimit(options.maxParticipantsPerRoom, "participant", 2),
    ...(options.viewerDir ? { viewerAssets: await loadViewerAssets(options.viewerDir) } : {}),
  });
  const bound = await relay.listen({ host: options.host, port: parsePort(options.port) });
  console.log(out.success(`${out.label("MultiCode relay")} ${out.value(`http://${bound.host}:${bound.port}`)}`));
  console.log(out.success(`${out.label("Health check")} ${out.value(`http://${bound.host}:${bound.port}/health`)}`));
  if (rawTrustProxy === undefined) console.log(out.muted("Behind a proxy? Set MULTICODE_TRUST_PROXY=1 (nginx, Caddy, Traefik) or =cloudflare (Cloudflare Tunnel) so clients cannot fake their address."));

  await new Promise<void>((resolve) => {
    const cleanupSignals = installStopHandlers(async () => {
      console.error(`\n${err.info("■", "Stopping relay…")}`);
      cleanupSignals();
      await relay.close();
      resolve();
    });
  });
}

export async function cleanupRoomWorkspace(roomId: string, options: { force?: boolean }): Promise<void> {
  try {
    const removed = await cleanupParticipantWorkspace({ roomId, ...(options.force ? { force: true } : {}) });
    console.log(out.success(`${out.label("Removed room workspace")} ${out.value(removed)}`));
  } catch (participantError) {
    if (!options.force) throw participantError;
    try {
      const removed = await cleanupLegacyHostedWorkspace({ roomId });
      console.log(out.success(`${out.label("Removed legacy host worktrees")} ${out.value(`${removed.sharedPath}, ${removed.agentPath}`)}`));
    } catch {
      throw participantError;
    }
  }
}

export async function exportRoom(roomId: string, options: { format: "patch" | "branch" | "commit"; output?: string; branch?: string }): Promise<void> {
  const session = sessionEndpoint(roomId);
  const marker = JSON.parse(await readFile(path.join(session.directory, ".multicode-session.json"), "utf8")) as { repositoryRoot?: unknown; workspacePath?: unknown; sharedPath?: unknown; baseCommit?: unknown };
  // Direct rooms (version 4) record workspacePath; older worktree rooms recorded sharedPath.
  const cwd = [marker.workspacePath, marker.sharedPath, marker.repositoryRoot].find((value): value is string => typeof value === "string" && value.length > 0);
  if (!cwd || typeof marker.repositoryRoot !== "string" || typeof marker.baseCommit !== "string") throw new Error(`Session marker for room ${session.roomId} does not name its workspace`);
  const checkpoint = await createWorkspaceCheckpoint({ cwd, roomId: session.roomId, sequence: Date.now(), baseCommit: marker.baseCommit, parentCommit: marker.baseCommit, force: true });
  if (!checkpoint) throw new Error("Could not capture room workspace");
  if (options.format === "commit") { console.log(checkpoint.commit); return; }
  if (options.format === "branch") {
    const branch = options.branch ?? `multicode/export-${session.roomId}`;
    await git(marker.repositoryRoot, ["branch", branch, checkpoint.commit]);
    console.log(out.success(`${out.label("Exported branch")} ${out.value(branch)}`));
    return;
  }
  const patchText = await gitRaw(marker.repositoryRoot, gitDiffArgs(["--binary", marker.baseCommit, checkpoint.commit]), { maxBuffer: 32 * 1024 * 1024 });
  const output = path.resolve(options.output ?? `multicode-${session.roomId}.patch`);
  await writeFile(output, patchText, "utf8");
  console.log(out.success(`${out.label("Exported patch")} ${out.value(output)}`));
}
