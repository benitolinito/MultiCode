import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { createInterface, type Interface } from "node:readline";
import { promisify } from "node:util";
import { isSensitiveWorkspacePath, publicRelayUrl, roomJoinUrl } from "@multicode/protocol";
import {
  inspectManagedRoomWorktree,
  inspectRepository,
  prepareDirectHostedWorkspace,
  type DirectHostedWorkspace,
} from "@multicode/workspace";
import { type AgentLaunchOptions } from "./agent.js";
import { err, out } from "./output.js";
import { decodeUiInput, emitSessionStatus, uiEventsEnabled } from "./ui-events.js";

export const execFileAsync = promisify(execFile);
export const defaultRelayUrl = process.env.MULTICODE_RELAY_URL ?? publicRelayUrl;
export const marketplaceExtensionUrl = "https://marketplace.visualstudio.com/items?itemName=benitolinito1.multicode-vscode";
export const inviteAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export function localInviteCode(): string { const bytes = randomBytes(10); const value = [...bytes].map((byte) => inviteAlphabet[byte % inviteAlphabet.length]).join(""); return `${value.slice(0, 5)}-${value.slice(5)}`; }

export async function prepareRoom(dryRun = false, includeSensitive = false): Promise<{
  roomId: string;
  workspacePath?: string;
  baseCommit?: string;
}> {
  const repository = await inspectRepository(process.cwd());
  const managedWorktree = await inspectManagedRoomWorktree(repository.root);
  if (managedWorktree) {
    throw new Error(`Refusing to host from a MultiCode ${managedWorktree.role} worktree. Open the original repository at ${managedWorktree.repositoryRoot}`);
  }
  const tracked = (await execFileAsync("git", ["-C", repository.root, "ls-files", "-z"], { encoding: "utf8" })).stdout.split("\0").filter(Boolean);
  const sensitive = tracked.filter(isSensitiveWorkspacePath);
  if (sensitive.length && !includeSensitive) throw new Error(`Tracked sensitive files require explicit confirmation: ${sensitive.slice(0, 5).join(", ")}. Re-run with --include-sensitive only if every participant may receive them.`);
  if (!uiEventsEnabled()) console.log(out.success(`${out.label("Repository")} ${out.value(repository.root)}`));
  if (repository.dirty) throw new Error("Commit or stash all tracked and untracked changes before starting a room");
  if (repository.operationInProgress) throw new Error("Finish the current Git operation before creating a room");
  if (dryRun) {
    console.log(out.success(`${out.label("Base commit")} ${out.muted(repository.head)}`));
    console.log(out.success("Repository is ready for a shared agent room"));
    return { roomId: "dry-run" };
  }

  const roomId = randomUUID().split("-")[0] as string;
  if (!uiEventsEnabled()) console.log(out.success(`${out.label("Workspace")} ${out.value(repository.root)}`));
  if (!uiEventsEnabled()) console.log(out.success(`${out.label("Branch")} ${out.value(repository.branch ?? "detached HEAD")}`));
  return { roomId, workspacePath: repository.root, baseCommit: repository.head };
}

export async function prepareHostedWorkspace(roomId: string): Promise<DirectHostedWorkspace> {
  const room = await prepareDirectHostedWorkspace({
    cwd: process.cwd(),
    roomId,
    onStaleLease: (previous) => console.error(err.warning(`Took over this checkout from room ${previous}, which ended without releasing it.`)),
  });
  if (!uiEventsEnabled()) console.log(out.success(`${out.label("Room workspace")} ${out.value(room.workspacePath)}`));
  if (!uiEventsEnabled()) console.log(out.success(`${out.label("Room session")} ${out.value(room.roomId)}`));
  emitSessionStatus({ kind: "workspace", path: room.workspacePath, sessionId: room.roomId });
  return room;
}

export function parsePort(value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error(`Invalid port: ${value}`);
  return port;
}

export function defaultPublicHost(listenHost: string): string {
  if (listenHost !== "0.0.0.0" && listenHost !== "::") return listenHost;
  for (const addresses of Object.values(networkInterfaces())) {
    const address = addresses?.find((candidate) => candidate.family === "IPv4" && !candidate.internal);
    if (address) return address.address;
  }
  return "localhost";
}

/** A direct invite: the host's own address with the room path, and the full token in the fragment so it is never sent to a server. */
export function inviteUrl(options: { publicUrl?: string; listenHost: string; port: number; code: string; token: string }): string {
  const base = options.publicUrl ?? `ws://${defaultPublicHost(options.listenHost)}:${options.port}`;
  const url = roomJoinUrl(base, options.code);
  url.hash = new URLSearchParams({ token: options.token }).toString();
  return url.toString();
}

export function remoteUrl(base: string, path: string): URL {
  const url = new URL(base);
  if (url.protocol !== "ws:" && url.protocol !== "wss:") throw new Error("Relay URL must use ws:// or wss://");
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol === "ws:" && !loopback) throw new Error("Remote relays must use wss:// to protect room traffic");
  url.hash = "";
  url.search = "";
  url.pathname = `${url.pathname.replace(/\/$/, "")}${path}`;
  return url;
}

export function promptInput(onLine: (line: string) => void): Interface {
  const input = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  const structured = uiEventsEnabled();
  input.on("line", (line) => {
    const text = (structured ? decodeUiInput(line) : line).trim();
    if (text) onLine(text);
  });
  return input;
}

export function installStopHandlers(stop: () => Promise<void>): () => void {
  let stopping = false;
  const handler = () => {
    if (stopping) return;
    stopping = true;
    void stop();
  };
  // SIGHUP arrives when the terminal window or tab is closed; without it the room would exit without releasing the checkout.
  const signals: NodeJS.Signals[] = process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.once(signal, handler);
  return () => {
    for (const signal of signals) process.removeListener(signal, handler);
  };
}

export interface HostRoomOptions extends AgentLaunchOptions {
  prompt?: string;
  model?: string;
  effort?: string;
  name: string;
  listen: string;
  port: string;
  publicUrl?: string;
  relay?: string;
  local?: boolean;
  includeSensitive?: boolean;
  /** Prompts each participant may run; the host and reviewers are exempt. */
  promptLimit?: string;
}
