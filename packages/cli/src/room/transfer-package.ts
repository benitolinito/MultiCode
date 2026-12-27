/**
 * What a room handoff carries, and putting it in place on the new host.
 *
 * The package (sent first, after the person accepts) holds the room's files as a thin bundle and the conversation:
 * Claude's transcript when the old host chose to send it, and always a summary, which the new host falls back to
 * when the transcript can't be resumed. The commit (sent once the package is in place) holds the room itself: its
 * code and secret, the relay credentials that let the new host take it over, the room's state (who is remembered,
 * queue, conversation shown to clients) and any files that changed since the package.
 *
 * The person accepted what the offer said, so that is what is installed: the agent, its mode, sandbox and limits come
 * from the offer (`installedAgent`), the relay is the one they are in the room through, and a conversation is resumed
 * only if this handoff put it here. Who may approve what the agent does is theirs to choose, so no reviewer comes along.
 */
import { readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { exportClaudeTranscript, installClaudeTranscript, parseSandboxDomains, type ClaudeTranscript, type ClaudeTranscriptInstall } from "@multicode/agent-adapters";
import { canonicalRoomCode, decodeTransferPackage, delegatedHostIdentity, encodeTransferPackage, hostDelegationsSchema, invitedHostKey, promptAuthorText, type RejoinIdentity, type TranscriptEntry, type TransferOffer } from "@multicode/protocol";
import { adoptDirectHostedWorkspace, inspectAdoptableCheckout, receiveHandoffBundle } from "@multicode/workspace";
import { z } from "zod";
import { originalHostId, type RoomHostSnapshot } from "./room-host.js";
import { defaultRelayUrl, remoteUrl } from "../room-common.js";
import { currentRoomStateVersion, parseSavedRoom } from "./room-state-schema.js";
import { savedAgentMode, savedAgentModeFields, type RoomStateStore, type SavedRoom } from "./room-state.js";

/** The most summary text the new host's agent is given, in UTF-8 bytes. */
export const maxSummaryBytes = 24_000;

const commit = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
const ref = z.string().regex(/^refs\/multicode\/handoff\/[a-z0-9_-]{1,64}$/);

const packageHeaderSchema = z.object({
  kind: z.literal("multicode-handoff-package"),
  version: z.literal(1),
  baseCommit: commit,
  handoff: z.object({ commit, ref }),
  summary: z.string().max(maxSummaryBytes * 2),
  /** Present when the transcript is the package's second part. */
  transcript: z.object({ sessionId: z.string(), root: z.string() }).optional(),
});
export type PackageHeader = z.infer<typeof packageHeaderSchema>;

const commitHeaderSchema = z.object({
  kind: z.literal("multicode-handoff-commit"),
  version: z.literal(1),
  from: z.string().min(1).max(200),
  room: z.object({
    code: z.string(),
    secret: z.string(),
    /** For a room whose host signs its frames: the handoffs that led to this one, the last naming the target's rejoin key. */
    hostDelegations: hostDelegationsSchema.optional(),
    relay: z.object({ url: z.string(), resumeToken: z.string().min(1) }),
  }),
  /** Only compared with the offer (see `agentMismatch`); anything else in it is dropped. */
  agent: z.object({
    provider: z.enum(["claude", "codex"]),
    model: z.string().optional(),
    effort: z.string().optional(),
    mode: z.string().optional(),
    permissionMode: z.string().optional(),
    claudeSandbox: z.object({ allowedDomains: z.array(z.string()) }).optional(),
  }),
  checkpointSequence: z.number().int().nonnegative(),
  /** The final handoff commit; when it is not the package's, the delta bundle is the commit's first part. */
  handoff: z.object({ commit, ref }),
  room_state: z.unknown(),
});
export type CommitHeader = Omit<z.infer<typeof commitHeaderSchema>, "agent" | "room_state"> & {
  agent: Omit<SavedRoom["agent"], "threadId" | "conversation">;
  room_state: RoomHostSnapshot;
};

/** A line of the conversation for the summary: who asked what, and what the agent answered. */
function summaryLine(entry: TranscriptEntry): string | undefined {
  const message = entry.message;
  if (message.type === "prompt.started" || message.type === "prompt.steered") return `${promptAuthorText(message.prompt)}${message.type === "prompt.steered" ? " (steering)" : ""}: ${message.prompt.text}`;
  if (message.type === "agent.event" && message.event.type === "agent.message.completed") return `Agent: ${message.event.text}`;
  return undefined;
}

/**
 * The room's conversation as plain text for the new host's agent: the prompts and the agent's answers, newest kept
 * when it is too long, each cut to a few thousand characters. It leaves out tool calls and their output.
 */
export function conversationSummary(entries: readonly TranscriptEntry[], maxBytes = maxSummaryBytes): string {
  const lines: string[] = [];
  let bytes = 0;
  for (const entry of [...entries].reverse()) {
    const line = summaryLine(entry);
    if (!line) continue;
    const cut = line.length > 4_000 ? `${line.slice(0, 4_000)}…` : line;
    const size = Buffer.byteLength(cut, "utf8") + 2;
    if (bytes + size > maxBytes) { lines.push("(earlier conversation left out)"); break; }
    lines.push(cut);
    bytes += size;
  }
  return lines.reverse().join("\n\n");
}

/** What the new host's agent is told with its first prompt, so it knows where it is and what came before. */
export function handoffNote(note: HandoffNote): string {
  const moved = `(This MultiCode room was handed over from ${JSON.stringify(note.from)}'s machine to this one; the workspace is now ${JSON.stringify(note.workspace)}.`;
  if (note.conversation === "transcript" && note.transcript === "existing") return `${moved} You have this conversation as it was when this machine last hosted the room; it may be missing what came after, so here is a summary of the whole of it. Read files again before you rely on them:\n\n${note.summary || "(no conversation yet)"}\n\nEnd of summary.)`;
  if (note.conversation === "transcript") return `${moved} Read a file again before you edit it.)`;
  return `${moved} You don't have the conversation itself, only this summary of it, so read files again before you rely on them:\n\n${note.summary || "(no conversation yet)"}\n\nEnd of summary.)`;
}

/** Left in the new host's session directory for the room to announce when it starts (see HostedRoom). */
export interface HandoffNote {
  from: string;
  workspace: string;
  conversation: "transcript" | "summary";
  /** With the transcript: whether it was new here, brought an earlier copy up to date, or an earlier copy was kept. */
  transcript?: TranscriptOutcome;
  summary: string;
  branch: string;
  held: string[];
  withheld: string[];
  /** Domains the old host's sandbox allowed that its offer didn't mention, so they weren't taken over. */
  droppedDomains?: string[];
}

export const handoffNoteFile = "handoff.json";

/** The handoff note in a session directory, there until the room has started here once (see `clearHandoffNote`). */
export async function readHandoffNote(sessionDirectory: string): Promise<HandoffNote | undefined> {
  try {
    const note = JSON.parse(await readFile(path.join(sessionDirectory, handoffNoteFile), "utf8")) as HandoffNote;
    return typeof note.from === "string" && typeof note.workspace === "string" ? note : undefined;
  } catch {
    return undefined;
  }
}

/** Forget the handoff note, so a later restart doesn't repeat it. */
export async function clearHandoffNote(sessionDirectory: string): Promise<void> { await rm(path.join(sessionDirectory, handoffNoteFile), { force: true }).catch(() => undefined); }

/** The package's plaintext, on the old host. */
export async function encodePackage(options: { baseCommit: string; handoff: { commit: string; ref: string; bundle?: Buffer }; summary: string; transcriptOf?: { sessionId: string; cwd: string } }): Promise<{ plaintext: Buffer; conversation: "transcript" | "summary"; transcriptError?: string }> {
  let transcript: ClaudeTranscript | undefined;
  let transcriptError: string | undefined;
  if (options.transcriptOf) {
    try { transcript = await exportClaudeTranscript(options.transcriptOf.sessionId, options.transcriptOf.cwd); } catch (error) { transcriptError = error instanceof Error ? error.message : String(error); }
  }
  const header: PackageHeader = {
    kind: "multicode-handoff-package",
    version: 1,
    baseCommit: options.baseCommit,
    handoff: { commit: options.handoff.commit, ref: options.handoff.ref },
    summary: options.summary,
    ...(transcript ? { transcript: { sessionId: transcript.sessionId, root: transcript.root } } : {}),
  };
  const parts = [options.handoff.bundle ?? Buffer.alloc(0), ...(transcript ? [Buffer.from(JSON.stringify(transcript.files), "utf8")] : [])];
  return { plaintext: encodeTransferPackage(header, parts), conversation: transcript ? "transcript" : "summary", ...(transcriptError ? { transcriptError } : {}) };
}

/** The commit's plaintext, on the old host. */
export function encodeCommit(header: CommitHeader, delta?: Buffer): Buffer {
  return encodeTransferPackage(header, delta ? [delta] : []);
}

/** What the new host ends up with. */
export interface AdoptedRoom { code: string; root: string; branch: string; conversation: "transcript" | "summary"; transcript?: TranscriptOutcome; held: string[]; note?: string }

/** How the transcript arrived, when the agent resumes it (see ClaudeTranscriptInstall). */
export type TranscriptOutcome = Exclude<ClaudeTranscriptInstall["outcome"], "unreadable">;

/** A line for the people in the room about where the agent's conversation came from. */
export function conversationLine(conversation: "transcript" | "summary", transcript: TranscriptOutcome | undefined): string {
  if (conversation === "summary") return "The agent starts a new conversation with a summary of the old one.";
  if (transcript === "existing") return "The agent resumes this machine's earlier copy of the conversation, which may be missing its latest turns, and gets a summary of the rest.";
  if (transcript === "updated") return "The agent carries on the same conversation (this machine's earlier copy was brought up to date).";
  return "The agent carries on the same conversation.";
}

/** The agent settings an accepted offer installs. Nothing else of the old host's agent comes along, a conversation to resume least of all. */
export function installedAgent(offer: TransferOffer["agent"]): Omit<SavedRoom["agent"], "threadId" | "conversation"> {
  return {
    provider: offer.provider,
    ...(offer.model ? { model: offer.model } : {}),
    ...(offer.effort ? { effort: offer.effort } : {}),
    ...savedAgentModeFields(offer.provider, offer.permissionMode),
    ...(offer.sandboxed && offer.provider === "claude" ? { claudeSandbox: { allowedDomains: parseSandboxDomains(offer.sandboxDomains ?? []) } } : {}),
  };
}

/** A participant ID as a room makes them (a UUID), and never the host's own. */
const participantId = /^(?!host$|previous-host$|original-host$)[A-Za-z0-9_-]{1,64}$/;

/**
 * The room's state as it moves to another host: people keep their prompting role, and nobody is a reviewer or host there.
 * `ownWindows`: the ids of the VS Code windows the old host hosted from.
 */
export function stateToHandOver(state: RoomHostSnapshot, limits: TransferOffer["limits"], ownWindows: readonly string[] = []): RoomHostSnapshot {
  // "host" is whoever hosts: a prompt the old host queued or changed is one more participant's now, not the new host's own.
  const past = <T extends { participantId: string }>(entry: T): T => entry.participantId === "host" || ownWindows.includes(entry.participantId) ? { ...entry, participantId: "previous-host" } : entry;
  return {
    ...state,
    returning: state.returning.filter(([, remembered]) => participantId.test(remembered.id)).map(([key, { id, name, capabilities, byHost, held }]) => [key, { id, ...(name !== undefined ? { name } : {}), capabilities: capabilities.filter((capability) => capability !== "reviewer" && capability !== "host"), ...(byHost ? { byHost } : {}), ...(held ? { held } : {}) }]),
    queue: state.queue.map((prompt) => ({ ...past(prompt), ...(prompt.editedBy ? { editedBy: prompt.editedBy.map(past) } : {}) })),
    promptRecords: state.promptRecords.map(({ byHost: _oldHost, ...record }) => record),
    // What the old host used stays under their name alone: a room may have had several, and an ID can stand for one of them.
    usage: state.usage.map((entry) => entry.participants ? { ...entry, participants: entry.participants.filter(({ id }) => id !== "host") } : entry),
    ...(limits ? { promptLimit: limits.prompts, spendLimitUsd: limits.spendUsd } : {}),
  };
}

/** Why the room's agent can't come as it was offered, or nothing when it matches. */
export function agentMismatch(offer: TransferOffer["agent"], agent: CommitHeader["agent"]): string | undefined {
  if (agent.provider !== offer.provider) return `the offer was for a ${offer.provider} agent, but ${agent.provider} arrived`;
  const { mode, ignored } = savedAgentMode(agent);
  if (ignored !== undefined || mode !== offer.permissionMode) return `the offer was for ${offer.permissionMode ?? "the default"} mode, but ${mode ?? "another"} arrived`;
  if (Boolean(agent.claudeSandbox) !== Boolean(offer.sandboxed)) return offer.sandboxed ? "the offer was for a sandboxed agent, but it arrived without the sandbox" : "the offer was for an agent without the sandbox, but it arrived sandboxed";
  const allowed = new Set(agent.claudeSandbox?.allowedDomains), offered = offer.sandboxDomains;
  if (offered && (offered.length !== allowed.size || offered.some((domain) => !allowed.has(domain)))) return "the sandbox arrived with other allowed domains than the offer named";
  return undefined;
}

/**
 * The new host's side: checks this checkout can take the room, receives the package without touching any file,
 * then on the commit puts the files in place on a new branch, installs the conversation (or falls back to the
 * summary), and saves the room as paused here, so `multicode host --resume` carries it on.
 */
export class HandoffTarget {
  private received: { header: PackageHeader; transcript?: ClaudeTranscript } | undefined;
  adopted: AdoptedRoom | undefined;

  /** The room's ID as sessions and saved rooms use it: its code without the dash. */
  private readonly roomId: string;

  constructor(private readonly options: {
    /** The room's code, from the invite this client joined with. */
    code: string;
    /** The room's secret, from the same invite; an older VS Code extension with this CLI doesn't say. */
    secret?: string;
    /** The invite names the room's host key, so the room must come with the old host's signature for this machine's. */
    signed?: boolean;
    /** The key pair the host admitted this client under, which becomes its key as the room's host. */
    identity: RejoinIdentity;
    cwd: string;
    /** The new host's display name. */
    name: string;
    /** The relay this client is in the room through, where the room stays. */
    relay?: string;
    store: RoomStateStore;
    dataDirectory?: string;
    install?: (transcript: ClaudeTranscript, cwd: string) => Promise<ClaudeTranscriptInstall>;
  }) {
    const code = canonicalRoomCode(options.code);
    if (!code) throw new Error("Invalid room code");
    this.roomId = code.replace("-", "");
  }

  /** Why this checkout can't take the room over, or nothing when it can. */
  async refusal(offer: TransferOffer): Promise<string | undefined> {
    try {
      // Before anything is answered, so settings that can't be installed don't fail once the credentials are here.
      installedAgent(offer.agent);
      const { root } = await inspectAdoptableCheckout({ cwd: this.options.cwd, baseCommit: offer.workspace.baseCommit });
      if (root !== await realpath(this.options.cwd)) return `Run multicode join from the repository's top folder (${root}) to take the room over`;
      return undefined;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * The relay to carry the room on through: the one this client reached it by, whatever the old host names. A client
   * that didn't say (an older VS Code extension with this CLI) can only be on the public one.
   */
  private relayFor(named: string): string {
    if (this.options.relay) return this.options.relay;
    if (remoteUrl(named, "").href !== remoteUrl(defaultRelayUrl, "").href) throw new Error("This MultiCode extension is too old to take a room over on this relay. Update it, then ask for the room again");
    return defaultRelayUrl;
  }

  async applyPackage(offer: TransferOffer, plaintext: Buffer): Promise<void> {
    const { header, parts } = decodeTransferPackage(plaintext);
    const parsed = packageHeaderSchema.safeParse(header);
    if (!parsed.success) throw new Error("The room's package is malformed");
    if (parsed.data.baseCommit !== offer.workspace.baseCommit) throw new Error("The room's package is for another base commit");
    const refused = await this.refusal(offer);
    if (refused) throw new Error(refused);
    const [bundle, transcriptPart] = parts;
    if (bundle?.byteLength) await receiveHandoffBundle({ cwd: this.options.cwd, roomId: this.roomId, baseCommit: offer.workspace.baseCommit, bundle, ref: parsed.data.handoff.ref, commit: parsed.data.handoff.commit });
    let transcript: ClaudeTranscript | undefined;
    if (offer.conversation === "transcript" && parsed.data.transcript && transcriptPart) {
      try {
        transcript = { ...parsed.data.transcript, files: JSON.parse(transcriptPart.toString("utf8")) as ClaudeTranscript["files"] };
      } catch {
        transcript = undefined;
      }
    }
    this.received = { header: parsed.data, ...(transcript ? { transcript } : {}) };
  }

  async applyCommit(offer: TransferOffer, plaintext: Buffer): Promise<void> {
    const received = this.received;
    if (!received) throw new Error("The room's state arrived before its files");
    const { header: raw, parts } = decodeTransferPackage(plaintext);
    const parsed = commitHeaderSchema.safeParse(raw);
    if (!parsed.success) throw new Error("The room's state is malformed");
    const header = parsed.data as unknown as CommitHeader;
    const roomId = this.roomId;
    if (canonicalRoomCode(header.room.code)?.replace("-", "") !== roomId) throw new Error("The room's state is for another room");
    const relay = this.relayFor(header.room.relay.url);
    // Another secret would leave out the people who hold this room's invites, and could drop its host key.
    if (this.options.secret !== undefined && header.room.secret !== this.options.secret) throw new Error("The room's state doesn't fit the invite you joined with");
    // Without the old host's signature for this machine's key, the people in the room would refuse it as their host.
    if (!header.room.hostDelegations && (this.options.signed || invitedHostKey(header.room.secret))) throw new Error("The room came without its old host's signature for this machine, so the people in it would refuse it as their host");
    const hostIdentity = header.room.hostDelegations ? delegatedHostIdentity(header.room.code, header.room.secret, header.room.hostDelegations, this.options.identity) : undefined;
    // The person accepted the agent the offer described; one that runs differently is refused, not adopted.
    const mismatch = agentMismatch(offer.agent, header.agent);
    if (mismatch) throw new Error(`The room's agent doesn't match the offer (${mismatch})`);
    if (header.handoff.commit !== received.header.handoff.commit) {
      const delta = parts[0];
      if (!delta?.byteLength) throw new Error("The room's latest files are missing");
      await receiveHandoffBundle({ cwd: this.options.cwd, roomId, baseCommit: offer.workspace.baseCommit, bundle: delta, ref: header.handoff.ref, commit: header.handoff.commit });
    }
    const root = await realpath(this.options.cwd);

    // The conversation first, so a transcript that can't be resumed falls back before anything changes.
    let threadId: string | undefined;
    let transcript: TranscriptOutcome | undefined;
    if (offer.agent.provider === "claude" && offer.conversation === "transcript" && received.transcript) {
      const installed = await (this.options.install ?? installClaudeTranscript)(received.transcript, root).catch(() => ({ outcome: "unreadable" }) as const);
      if (installed.outcome !== "unreadable") { threadId = installed.sessionId; transcript = installed.outcome; }
    }
    const conversation = threadId ? "transcript" as const : "summary" as const;
    const draft = (workspace: string, checkpointParent: string): SavedRoom => ({
      version: currentRoomStateVersion,
      roomId,
      code: header.room.code,
      secret: header.room.secret,
      ...(hostIdentity ? { hostIdentity } : {}),
      transport: { kind: "relay", url: relay, resumeToken: header.room.relay.resumeToken },
      workspace,
      baseCommit: offer.workspace.baseCommit,
      agent: { ...installedAgent(offer.agent), ...(threadId ? { threadId } : {}) },
      hostName: this.options.name,
      pid: process.pid,
      checkpoint: { sequence: header.checkpointSequence, parent: checkpointParent },
      room: header.room_state,
      turns: { turns: [], completed: [] },
    });
    // Checked as a restarted host will read it, before the checkout changes.
    const check = parseSavedRoom(JSON.parse(JSON.stringify(draft(root, header.handoff.commit))));
    if (!check.ok) throw new Error(`The room's state can't be resumed here (${check.reason})`);
    // Whatever the old host's version sent.
    const state = check.room.room = stateToHandOver(check.room.room, offer.limits);
    // One signature in the chain: whoever hands the room over is who started it.
    if (hostIdentity?.delegations.length === 1) {
      const original = <T extends { participantId: string }>(entry: T): T => entry.participantId === "previous-host" ? { ...entry, participantId: originalHostId } : entry;
      state.queue = state.queue.map((prompt) => ({ ...original(prompt), ...(prompt.editedBy ? { editedBy: prompt.editedBy.map(original) } : {}) }));
    }

    const branch = `multicode/handoff-${roomId.toLowerCase()}`;
    const droppedDomains = offer.agent.sandboxed && !offer.agent.sandboxDomains ? header.agent.claudeSandbox?.allowedDomains ?? [] : [];
    const { hosted, branch: adoptedBranch, held } = await adoptDirectHostedWorkspace({
      cwd: root, roomId, baseCommit: offer.workspace.baseCommit, commit: header.handoff.commit, branch, ...(this.options.dataDirectory ? { dataDirectory: this.options.dataDirectory } : {}),
      // The note first and the saved room last: a saved room here is the room's credentials on a second machine, so
      // it exists only once everything else is in place, and is taken back out if saving it fails part-way.
      finish: async (adopted) => {
        const workspace = adopted.hosted.workspacePath;
        const note: HandoffNote = { from: offer.from.name, workspace, conversation, ...(transcript ? { transcript } : {}), summary: received.header.summary, branch: adopted.branch, held: adopted.held, withheld: offer.workspace.withheld, ...(droppedDomains.length ? { droppedDomains } : {}) };
        await writeFile(path.join(adopted.hosted.sessionDirectory, handoffNoteFile), JSON.stringify(note), { mode: 0o600 });
        try {
          await this.options.store.save({ ...check.room, workspace });
        } catch (error) {
          await this.options.store.delete(workspace, roomId).catch(() => undefined);
          throw error;
        }
      },
    });
    this.adopted = { code: header.room.code, root: hosted.workspacePath, branch: adoptedBranch, conversation, ...(transcript ? { transcript } : {}), held };
  }
}
