import path from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { sessionEndpoint } from "@multicode/session-core";
// The CLI's only runtime use of @multicode/relay: `multicode relay serve`.
import { RelayServer, parseTrustProxy } from "@multicode/relay";
import { cleanupLegacyHostedWorkspace, cleanupParticipantWorkspace, createWorkspaceCheckpoint, git, gitDiffArgs, gitRaw } from "@multicode/workspace";
import { err, out } from "./output.js";
import { installStopHandlers, parsePort } from "./room-common.js";

export async function serveRelay(options: { viewerDir?: string; host: string; port: string; maxRooms: string; roomsPerIp: string; maxParticipantsPerRoom: string; trustProxy?: string }): Promise<void> {
  const rawTrustProxy = options.trustProxy ?? process.env.MULTICODE_TRUST_PROXY;
  const trustProxy = parseTrustProxy(rawTrustProxy);
  const maxRooms = Number(options.maxRooms);
  if (!Number.isInteger(maxRooms) || maxRooms < 1) throw new Error(`Invalid room limit: ${options.maxRooms}`);
  const maxRoomsPerIp = Number(options.roomsPerIp);
  if (!Number.isInteger(maxRoomsPerIp) || maxRoomsPerIp < 1) throw new Error(`Invalid per-IP room limit: ${options.roomsPerIp}`);
  const maxParticipantsPerRoom = Number(options.maxParticipantsPerRoom);
  if (!Number.isInteger(maxParticipantsPerRoom) || maxParticipantsPerRoom < 2) throw new Error(`Invalid participant limit: ${options.maxParticipantsPerRoom}`);
  const viewerAssets = options.viewerDir ? {
    html: await readFile(path.join(options.viewerDir, "index.html"), "utf8"),
    script: await readFile(path.join(options.viewerDir, "viewer.js"), "utf8"),
    style: await readFile(path.join(options.viewerDir, "viewer.css"), "utf8"),
  } : undefined;
  const relay = new RelayServer({ ...(viewerAssets ? { viewerAssets } : {}), maxRooms, maxRoomsPerIp, maxParticipantsPerRoom, trustProxy });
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
    const branch = options.branch ?? `multicode/export-${session.roomId}`; await git(marker.repositoryRoot, ["branch", branch, checkpoint.commit]); console.log(out.success(`${out.label("Exported branch")} ${out.value(branch)}`)); return;
  }
  const patchText = await gitRaw(marker.repositoryRoot, gitDiffArgs(["--binary", marker.baseCommit, checkpoint.commit]), { maxBuffer: 32 * 1024 * 1024 });
  const output = path.resolve(options.output ?? `multicode-${session.roomId}.patch`); await writeFile(output, patchText, "utf8"); console.log(out.success(`${out.label("Exported patch")} ${out.value(output)}`));
}
