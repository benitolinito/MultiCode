import { randomBytes } from "node:crypto";
import path from "node:path";
import { lstat, readFile, rm, writeFile } from "node:fs/promises";
import { replaceFile, sessionEndpoint, unknownRoomError } from "@multicode/session-core";
// `multicode relay serve`. The room transports also use @multicode/relay's socket helpers.
import { RelayServer, loadViewerAssets, parseTrustProxy } from "@multicode/relay";
import { cleanupLegacyHostedWorkspace, cleanupParticipantWorkspace, createWorkspaceCheckpoint, git, gitDiffArgs, gitRaw, listForMessage } from "@multicode/workspace";
import type { AgentProvider } from "@multicode/protocol";
import { agentProvider } from "./agent.js";
import { conversationAge, listAgentConversations, type RecentAgentConversation } from "./agent-session.js";
import { err, out } from "./output.js";
import { installStopHandlers, parsePort } from "./room-common.js";
import { sanitizeTerminalText } from "./terminal-text.js";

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
  if (!rawTrustProxy?.trim()) console.log(out.warning("Behind a proxy? Set MULTICODE_TRUST_PROXY=1 (nginx, Caddy, Traefik) or =cloudflare (Cloudflare Tunnel). Without it, everyone who comes through the proxy counts as one network and shares its room limit."));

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

/**
 * Writes the patch as a new file, then renames it over `output`: an agent can leave a link to a file outside the checkout
 * where the patch goes, and nothing may be written through it. `chosenOutside`: the checkout, when the host named
 * `output` themselves; outside it that may be what the shell gives them, such as /dev/stdout or a pipe.
 */
async function writePatch(output: string, patch: string, chosenOutside?: string): Promise<void> {
  const existing = await lstat(output).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return undefined; throw error; });
  if (existing && !existing.isFile()) {
    const inside = chosenOutside === undefined ? "" : path.relative(chosenOutside, output);
    const outside = inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside);
    if (!outside) throw new Error(`${output} is ${existing.isSymbolicLink() ? "a link" : "not a regular file"}, so the patch was not written. Remove it, or choose another name with --output.`);
    await writeFile(output, patch, "latin1");
    return;
  }
  const temporary = path.join(path.dirname(output), `.${path.basename(output)}.${randomBytes(6).toString("hex")}.tmp`);
  await writeFile(temporary, patch, { encoding: "latin1", flag: "wx" });
  try { await replaceFile(temporary, output); } catch (error) { await rm(temporary, { force: true }); throw error; }
}

export async function exportRoom(roomId: string, options: { format: "patch" | "branch" | "commit"; output?: string; branch?: string }): Promise<void> {
  const session = sessionEndpoint(roomId);
  const markerText = await readFile(path.join(session.directory, ".multicode-session.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
    throw error.code === "ENOENT" ? unknownRoomError(session.roomId, error) : error;
  });
  const marker = JSON.parse(markerText) as { repositoryRoot?: unknown; workspacePath?: unknown; sharedPath?: unknown; baseCommit?: unknown };
  // Direct rooms (version 4) record workspacePath; older worktree rooms recorded sharedPath.
  const cwd = [marker.workspacePath, marker.sharedPath, marker.repositoryRoot].find((value): value is string => typeof value === "string" && value.length > 0);
  if (!cwd || typeof marker.repositoryRoot !== "string" || typeof marker.baseCommit !== "string") throw new Error(`Session marker for room ${session.roomId} does not name its workspace`);
  let withheld: string[] = [];
  // Its own ref: moving the room's checkpoint ref would orphan the chain a paused room resumes from.
  const checkpoint = await createWorkspaceCheckpoint({ cwd, roomId: session.roomId, sequence: Date.now(), baseCommit: marker.baseCommit, parentCommit: marker.baseCommit, force: true, refFolder: "exports", onWithheld: (paths) => { withheld = paths; } });
  if (!checkpoint) throw new Error("Could not capture room workspace");
  // On stderr: a script reads the commit from stdout.
  if (withheld.length) console.error(err.warning(`Left out ${withheld.length === 1 ? "a file" : `${withheld.length} files`} that may hold secrets: ${sanitizeTerminalText(listForMessage(withheld))}`));
  if (options.format === "commit") { console.log(checkpoint.commit); return; }
  if (options.format === "branch") {
    const branch = options.branch ?? `multicode/export-${session.roomId}`;
    await git(marker.repositoryRoot, ["branch", branch, checkpoint.commit]);
    console.log(out.success(`${out.label("Exported branch")} ${out.value(branch)}`));
    return;
  }
  const patchText = await gitRaw(marker.repositoryRoot, gitDiffArgs(["--binary", marker.baseCommit, checkpoint.commit]), { maxBuffer: 32 * 1024 * 1024, encoding: "latin1" });
  const output = path.resolve(options.output ?? `multicode-${session.roomId}.patch`);
  await writePatch(output, patchText, options.output !== undefined ? marker.repositoryRoot : undefined);
  console.log(out.success(`${out.label("Exported patch")} ${out.value(output)}`));
}

/** The rows `multicode conversations` prints, one per conversation, with how to continue them. */
export function conversationLines(conversations: readonly (RecentAgentConversation & { provider: AgentProvider })[], now = Date.now()): string[] {
  if (!conversations.length) return [out.muted("This workspace hasn't hosted an agent conversation yet.")];
  const lines = conversations.map(({ provider, sessionId, updatedAt, title, claudeSandbox }) => {
    const name = provider === "claude" ? "Claude" : "Codex";
    return `${out.label(name.padEnd(6))} ${out.muted(conversationAge(updatedAt, now).padEnd(13))} ${title ? sanitizeTerminalText(title) : out.muted("(no prompt yet)")}${claudeSandbox ? out.muted(" · sandboxed") : ""}\n       ${out.muted(sessionId)}`;
  });
  return [...lines, "", out.muted("Continue one in a new room with `multicode host --agent <agent> --resume-conversation <id>`.")];
}

/** `multicode conversations`: the agent conversations hosted from this workspace, newest first. */
export async function listConversations(options: { agent?: string; json?: boolean }): Promise<void> {
  const providers: AgentProvider[] = options.agent ? [agentProvider(options.agent)] : ["claude", "codex"];
  const conversations = (await Promise.all(providers.map(async (provider) => (await listAgentConversations(provider, process.cwd())).map((conversation) => ({ provider, ...conversation })))))
    .flat()
    .sort((left, right) => right.updatedAt - left.updatedAt);
  if (options.json) {
    console.log(JSON.stringify(conversations.map(({ provider, sessionId, updatedAt, title, claudeSandbox }) => ({ agent: provider, id: sessionId, updatedAt, ...(title ? { title } : {}), ...(claudeSandbox ? { sandboxed: true } : {}) }))));
    return;
  }
  for (const line of conversationLines(conversations)) console.log(line);
}
