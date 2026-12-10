import { homedir } from "node:os";
import path from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { requestLocalIpc } from "@multicode/session-core";
import { parseApprovalRequestId, type AgentInputAnswers, type Capability, type RoomParticipant } from "@multicode/protocol";
import { RelayServer } from "@multicode/relay";
import { cleanupLegacyHostedWorkspace, cleanupParticipantWorkspace, createWorkspaceCheckpoint, sanitizeRoomId } from "@multicode/workspace";
import { discoverLiveSessionForWorkspace } from "./live-session.js";
import { isApprovalDecision, structuredAnswerCommand } from "./agent.js";
import { err, out, workspaceActionSummary } from "./output.js";
import { execFileAsync, installStopHandlers, parsePort } from "./room-common.js";

export async function serveRelay(options: { host: string; port: string; maxRooms: string; roomsPerIp: string; maxParticipantsPerRoom: string }): Promise<void> {
  const maxRooms = Number(options.maxRooms);
  if (!Number.isInteger(maxRooms) || maxRooms < 1) throw new Error(`Invalid room limit: ${options.maxRooms}`);
  const maxRoomsPerIp = Number(options.roomsPerIp);
  if (!Number.isInteger(maxRoomsPerIp) || maxRoomsPerIp < 1) throw new Error(`Invalid per-IP room limit: ${options.roomsPerIp}`);
  const maxParticipantsPerRoom = Number(options.maxParticipantsPerRoom);
  if (!Number.isInteger(maxParticipantsPerRoom) || maxParticipantsPerRoom < 2) throw new Error(`Invalid participant limit: ${options.maxParticipantsPerRoom}`);
  const relay = new RelayServer({ maxRooms, maxRoomsPerIp, maxParticipantsPerRoom });
  const bound = await relay.listen({ host: options.host, port: parsePort(options.port) });
  console.log(out.success(`${out.label("MultiCode relay")} ${out.value(`http://${bound.host}:${bound.port}`)}`));
  console.log(out.success(`${out.label("Health check")} ${out.value(`http://${bound.host}:${bound.port}/health`)}`));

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

export interface LiveSessionStatus { roomId: string; mode: string; workspacePath: string; participants: RoomParticipant[]; relayConnected?: boolean }

export async function sessionDirectoryFor(roomId?: string): Promise<{ roomId: string; directory: string }> {
  const root = path.join(homedir(), ".multicode", "sessions");
  if (roomId) { const safe = sanitizeRoomId(roomId); return { roomId: safe, directory: path.join(root, safe) }; }
  return discoverLiveSessionForWorkspace(root, process.cwd());
}

export async function liveSessionRequest<T>(roomId: string | undefined, payload: unknown, timeoutMs = 5_000): Promise<T> {
  const session = await sessionDirectoryFor(roomId); const token = (await readFile(path.join(session.directory, "token"), "utf8")).trim();
  const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\multicode-${session.roomId}` : path.join(session.directory, "daemon.sock");
  return requestLocalIpc<T>(socketPath, token, payload, timeoutMs);
}

export async function showSessionStatus(roomId?: string): Promise<void> {
  const status = await liveSessionRequest<LiveSessionStatus>(roomId, { type: "status" });
  console.log(`${out.label("Room")} ${out.value(status.roomId)} ${out.muted(status.mode)}`);
  console.log(`${out.label("Workspace")} ${status.workspacePath}`);
  console.log(`${out.label("Relay")} ${status.relayConnected === false ? err.error("reconnecting") : out.success("connected")}`);
  console.log(`${out.label("Participants")} ${status.participants.length || "none"}`);
}

export async function resolveLiveApproval(roomId: string | undefined, requestId: string, decision: string): Promise<void> {
  if (!isApprovalDecision(decision)) throw new Error("Approval decision must be accept, decline, or cancel");
  const parsedRequestId = parseApprovalRequestId(requestId);
  await liveSessionRequest(roomId, { type: "approval.resolve", requestId: parsedRequestId, decision });
  console.log(out.success(`${out.label("Approval resolved")} ${out.muted(`request ${requestId}: ${decision}`)}`));
}

export async function applyLiveWorkspaceAction(roomId: string | undefined, action: { action: "undo-turn"; turnId?: string } | { action: "revert-file" | "accept-file"; path: string }): Promise<void> {
  const event = await liveSessionRequest<{ actorName: string; action: string; paths: string[]; skipped: string[] }>(roomId, { type: "workspace.action", action }, 30_000);
  console.log(out.success(workspaceActionSummary(event)));
}

export async function resolveLiveInput(roomId: string | undefined, requestId: string, answerJson: string): Promise<void> {
  const command = structuredAnswerCommand(`/answer ${requestId} ${answerJson}`) as { requestId: string; answers: AgentInputAnswers | null };
  await liveSessionRequest(roomId, { type: "input.resolve", requestId: command.requestId, answers: command.answers });
  console.log(out.success(`${out.label("Input resolved")} ${out.muted(`request ${requestId}`)}`));
}

export async function updateParticipantCapability(roomId: string | undefined, participantQuery: string, capability: Capability, grant: boolean): Promise<void> {
  const status = await liveSessionRequest<LiveSessionStatus>(roomId, { type: "status" });
  const participant = status.participants.find((candidate) => candidate.id === participantQuery || candidate.name === participantQuery);
  if (!participant) throw new Error("Participant not found"); const capabilities = new Set(participant.capabilities);
  if (grant) capabilities.add(capability); else capabilities.delete(capability);
  await liveSessionRequest(roomId, { type: "capabilities", participantId: participant.id, capabilities: [...capabilities] });
  console.log(out.success(`${grant ? "Granted" : "Revoked"} ${capability} ${grant ? "to" : "from"} ${participant.name}`));
}

export async function exportRoom(roomId: string, options: { format: "patch" | "branch" | "commit"; output?: string; branch?: string }): Promise<void> {
  const session = await sessionDirectoryFor(roomId);
  const marker = JSON.parse(await readFile(path.join(session.directory, ".multicode-session.json"), "utf8")) as { repositoryRoot?: unknown; workspacePath?: unknown; sharedPath?: unknown; baseCommit?: unknown };
  // Direct rooms (version 4) record workspacePath; older worktree rooms recorded sharedPath.
  const cwd = [marker.workspacePath, marker.sharedPath, marker.repositoryRoot].find((value): value is string => typeof value === "string" && value.length > 0);
  if (!cwd || typeof marker.repositoryRoot !== "string" || typeof marker.baseCommit !== "string") throw new Error(`Session marker for room ${session.roomId} does not name its workspace`);
  const checkpoint = await createWorkspaceCheckpoint({ cwd, roomId: session.roomId, sequence: Date.now(), baseCommit: marker.baseCommit, parentCommit: marker.baseCommit, force: true });
  if (!checkpoint) throw new Error("Could not capture room workspace");
  if (options.format === "commit") { console.log(checkpoint.commit); return; }
  if (options.format === "branch") {
    const branch = options.branch ?? `multicode/export-${session.roomId}`; await execFileAsync("git", ["-C", marker.repositoryRoot, "branch", branch, checkpoint.commit]); console.log(out.success(`${out.label("Exported branch")} ${out.value(branch)}`)); return;
  }
  const patchText = (await execFileAsync("git", ["-C", marker.repositoryRoot, "diff", "--binary", marker.baseCommit, checkpoint.commit], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 })).stdout;
  const output = path.resolve(options.output ?? `multicode-${session.roomId}.patch`); await writeFile(output, patchText, "utf8"); console.log(out.success(`${out.label("Exported patch")} ${out.value(output)}`));
}
