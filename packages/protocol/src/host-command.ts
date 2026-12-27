import { z } from "zod";
import { decisionDigestSchema } from "./decision-digest.js";
import type { Capability, RoomParticipant, WorkspaceActionAppliedEvent } from "./index.js";
import { sameParticipantName, shortParticipantId, shortParticipantIdLength } from "./names.js";
import type { UsageReport } from "./usage.js";

/*
 * The commands a room's host accepts over its local, token-gated IPC socket
 * (`multicode status`, `multicode pr` and the other session subcommands).
 * The union describes exactly what hosts already accept, so a new client works
 * with every existing host and no version negotiation is needed: a command a
 * host does not know is answered with
 * `unsupportedHostCommand`, which is the feature probe.
 *
 * The approval, answer and workspace-action schemas live here, not in
 * index.ts, because the room messages in index.ts reuse them and index.ts
 * re-exports this module (a value import the other way would be circular).
 */

/** A room member's request to change the host's workspace, sent end-to-end encrypted. */
export const workspaceActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("undo-turn"), turnId: z.string().min(1).max(256) }),
  z.object({ action: z.literal("revert-file"), path: z.string().min(1).max(2_048) }),
  /**
   * `turnId`: the turn whose diff the person looked at; the host refuses once a later turn began. `version`: the file's in
   * that diff (WorkspaceDiffFile); the host refuses when the file is no longer that. An older host strips both.
   */
  z.object({ action: z.literal("accept-file"), path: z.string().min(1).max(2_048), turnId: z.string().min(1).max(256).exactOptional(), version: z.string().min(1).max(128).exactOptional() }),
  /**
   * Discard one hunk of a file's uncommitted change: `hunk` is its `diffHunkId`. Sent only to a host whose welcome lists
   * `hostFeature.revertHunk`; an older host refuses the message as invalid.
   */
  z.object({ action: z.literal("revert-hunk"), path: z.string().min(1).max(2_048), hunk: z.string().regex(/^[A-Za-z0-9_-]{22}$/) }),
  /**
   * Restore the files to before `turnId`: undo it and every later turn that changed files, newest first, in one step.
   * Sent only to a host whose welcome lists `hostFeature.rewind`. `conversation` takes the agent's conversation back to
   * before the turn too; sent only when canRewindConversation holds (an older host strips it and rewinds files only).
   */
  z.object({ action: z.literal("rewind"), turnId: z.string().min(1).max(256), conversation: z.literal(true).exactOptional() }),
]);
export type WorkspaceAction = z.infer<typeof workspaceActionSchema>;

export const approvalRequestIdSchema = z.union([z.string().min(1).max(128), z.number().int()]);
export const approvalDecisionSchema = z.enum(["accept", "decline", "cancel"]);
/**
 * How far an accept reaches. "session": this exact command in this directory is allowed again, without asking, until
 * the host revokes it, changes mode or restarts the agent. Offered only when the request lists the `accept-session` option.
 */
export const approvalScopeSchema = z.enum(["session"]);
export type ApprovalScope = z.infer<typeof approvalScopeSchema>;
/** The most a reviewer may write when sending a plan back with changes (`feedback` on approval.resolve). */
export const maxPlanFeedbackChars = 4_000;
/**
 * What a reviewer wants changed in a plan they decline: the agent gets it as instructions, at a prompt's trust, and
 * keeps planning in the same turn. Only on a decline of a plan approval, and only to a host whose welcome lists
 * `hostFeature.planFeedback`: an older host strips it and declines the plan as before.
 */
export const planFeedbackSchema = z.string().trim().min(1).max(maxPlanFeedbackChars);
export const agentInputAnswersSchema = z.record(z.string().min(1).max(512), z.union([
  z.string().max(10_000),
  z.array(z.string().max(1_000)).max(20),
]));
/** The capabilities a host may grant or revoke; `host` is never one of them. */
export const grantableCapabilitySchema = z.enum(["viewer", "prompter", "reviewer"]);
export type GrantableCapability = z.infer<typeof grantableCapabilitySchema>;

/** A host fills a missing undo-turn id with its most recent turn. */
const hostWorkspaceActionSchema = z.discriminatedUnion("action", [
  workspaceActionSchema.options[0].extend({ turnId: workspaceActionSchema.options[0].shape.turnId.exactOptional() }),
  workspaceActionSchema.options[1],
  workspaceActionSchema.options[2],
  workspaceActionSchema.options[3],
  workspaceActionSchema.options[4],
]);

/** Every variant strips unknown keys, as the untyped IPC handler always ignored them. */
export const hostCommandSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("status") }),
  z.object({ type: z.literal("prompt"), text: z.string().min(1), model: z.string().exactOptional(), effort: z.string().exactOptional() }),
  z.object({ type: z.literal("interrupt") }),
  z.object({ type: z.literal("workspace.action"), action: hostWorkspaceActionSchema }),
  /** The host validates the mode itself, against what its agent supports. */
  z.object({ type: z.literal("mode"), mode: z.string() }),
  /**
   * `scope` makes an accept a session grant; hosts before it strip it and do a plain accept. `feedback` sends a declined
   * plan back with changes (planFeedbackSchema); hosts before it strip it and do a plain decline, so clients send it only
   * to a host whose welcome lists `hostFeature.planFeedback`. `digest`: the `decisionDigest` of the request the person
   * was shown, which the host checks against the one that is open; programs from before it send none, and hosts from
   * before it strip it. `acknowledgeTruncated` accepts a request that can't plainly be seen, for an answer with no digest.
   */
  z.object({ type: z.literal("approval.resolve"), requestId: approvalRequestIdSchema, decision: approvalDecisionSchema, scope: approvalScopeSchema.exactOptional(), feedback: planFeedbackSchema.exactOptional(), digest: decisionDigestSchema.exactOptional(), acknowledgeTruncated: z.literal(true).exactOptional() }),
  z.object({ type: z.literal("input.resolve"), requestId: z.string(), answers: agentInputAnswersSchema.nullable().exactOptional(), digest: decisionDigestSchema.exactOptional() }),
  /** The whole capability set. The host drops `host` itself, so this stays as loose as it always was. */
  z.object({ type: z.literal("capabilities"), participantId: z.string().min(1), capabilities: z.array(z.string()) }),
  /** Grant or revoke one capability of the person `roleChange` finds. Hosts before it answer `unsupportedHostCommand`. */
  z.object({ type: z.literal("role"), participant: z.string().min(1), capability: grantableCapabilitySchema, grant: z.boolean() }),
  /**
   * Give the host's own window the reviewer role. The window names itself by the key its connection proved when it joined
   * (`rejoinPublicKey`), which nobody else can show: its participant id is only what the room told it. Hosts before it
   * answer `unsupportedHostCommand`.
   */
  z.object({ type: z.literal("own-window"), rejoinKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }),
  z.object({ type: z.literal("usage") }),
  z.object({ type: z.literal("limit"), limit: z.union([z.string(), z.number(), z.null()]).exactOptional() }),
  /** The room's spending cap in dollars (see parseSpendLimit); absent or null removes it. Hosts before it answer `unsupportedHostCommand`. */
  z.object({ type: z.literal("spend-limit"), limit: z.union([z.string(), z.number(), z.null()]).exactOptional() }),
  z.object({ type: z.literal("viewer-invite"), action: z.enum(["share", "share-patches", "stop", "status"]) }),
  z.object({ type: z.literal("reviewer-invite"), rotate: z.boolean().exactOptional() }),
  // Use a distinct type. An older host strips unknown fields on "pr" and would push a branch.
  z.object({ type: z.literal("pr-preview"), title: z.string().exactOptional(), creditMultiCode: z.boolean().exactOptional() }),
  /** An absent `draft` opens a draft. */
  z.object({ type: z.literal("pr"), title: z.string().exactOptional(), draft: z.boolean().exactOptional(), creditMultiCode: z.boolean().exactOptional(), previewId: z.string().min(1).exactOptional() }),
  z.object({ type: z.literal("end") }),
  /** Drop every session grant. Hosts before it answer `unsupportedHostCommand`. */
  z.object({ type: z.literal("revoke-grants") }),
  /** Start queued prompts again after the queue paused for a usage limit. Hosts before it answer `unsupportedHostCommand`. */
  z.object({ type: z.literal("resume-queue") }),
  /** Let people the room doesn't recognise prompt again, after the host stopped someone from prompting. Hosts before it answer `unsupportedHostCommand`. */
  z.object({ type: z.literal("allow-newcomers") }),
  /**
   * Hand the room to another participant, resolved by exact id, then exact name. `conversation` has no default: the
   * host picks the full transcript (everything the agent read on this machine) or a summary every time.
   * Hosts before it answer `unsupportedHostCommand`.
   */
  z.object({ type: z.literal("transfer"), participant: z.string().min(1), conversation: z.enum(["transcript", "summary"]) }),
  /** Stop a handoff before the new host has the room. Hosts before it answer `unsupportedHostCommand`. */
  z.object({ type: z.literal("transfer-cancel") }),
  /**
   * Save the room's conversation as a read-only HTML file, redacted (see the CLI's share-document.ts). `path`: an
   * absolute path ending in .html, else a new file under ~/.multicode/shares/. `patches` adds the latest diff;
   * `anonymize` replaces people's names. Hosts before it answer `unsupportedHostCommand`.
   */
  z.object({ type: z.literal("share.export"), path: z.string().min(1).exactOptional(), patches: z.boolean().exactOptional(), anonymize: z.boolean().exactOptional() }),
]);
export type HostCommand = z.infer<typeof hostCommandSchema>;
export type HostCommandType = HostCommand["type"];

const hostCommandTypes = new Set<string>(hostCommandSchema.options.map((option) => option.shape.type.value));

/** Someone whose roles the host can change: in the room, or remembered for when they come back. */
export type RolePerson = Pick<RoomParticipant, "id" | "name" | "capabilities">;

export interface HostStatus {
  roomId: string;
  mode: "remote" | "local";
  workspacePath: string;
  participants: RoomParticipant[];
  /** The people the room remembers who aren't here, with the roles they come back with. Absent when there are none, and from hosts before it. */
  away?: RolePerson[];
  /** Present for relay rooms. */
  relayConnected?: boolean;
  /** The commands allowed for the session (see `approvalScopeSchema`); hosts before session grants omit it. */
  sessionGrants?: SessionGrant[];
}

/** One command a session grant allows without asking: exact text, in exactly this directory. */
export interface SessionGrant { command: string; cwd?: string; actorName: string }

export interface PullRequestPreview {
  title: string;
  body: string;
  /** Empty when the changes are all in commits already made. */
  commitMessage: string;
  base: string;
  previewId: string;
  /** What becomes of the commits already on the host's branch; hosts before it omit it. */
  note?: string;
}

export interface PullRequestResult {
  branch: string;
  base: string;
  files: number;
  additions: number;
  deletions: number;
  /** The pull request, when the GitHub CLI created it. */
  url?: string;
  /** Where to open one by hand when the GitHub CLI is missing or failed. */
  compareUrl?: string;
  /** Why the pull request was not created automatically. */
  note?: string;
}

/** What the host replies to each command. */
export interface HostCommandResults {
  status: HostStatus;
  prompt: { queued: true };
  interrupt: { interrupted: true };
  "workspace.action": WorkspaceActionAppliedEvent;
  mode: { mode: string };
  "approval.resolve": { resolved: true };
  "input.resolve": { resolved: true };
  /** `warning`: what the change did not do, such as a revoke the person can undo by rejoining with the reviewer invite. Hosts before it omit it. */
  capabilities: { updated: true; warning?: string };
  role: { participant: RolePerson; warning?: string };
  "own-window": { granted: true };
  usage: UsageReport;
  limit: UsageReport;
  "spend-limit": UsageReport;
  "viewer-invite": { active: boolean; url?: string; expires?: number };
  /** `command` joins with no secret on its command line; `invite` is what to paste when it asks (the token, or a direct room's URL). Hosts before it omit `invite` and put the token in `command`. */
  "reviewer-invite": { token: string; command: string; invite?: string };
  "pr-preview": PullRequestPreview;
  pr: PullRequestResult;
  /** `ended`: set when the host was still taking a resumed room back on the relay, so it ended the room there before answering; false if the relay could not, and its saved state is kept. Hosts before it omit it. */
  end: { ending: true; ended?: boolean };
  "revoke-grants": { revoked: number };
  /** `reason`: why nothing resumed (the queue wasn't paused, or the agent has stopped). */
  "resume-queue": { resumed: boolean; reason?: string };
  /** `allowed`: false when newcomers could already prompt. */
  "allow-newcomers": { allowed: boolean };
  /** The offer went out; how it ends is told in the room. */
  /** `participantId`: whom, as names are labels anyone can choose; older hosts don't say. */
  transfer: { offered: true; participant: string; participantId?: string };
  /** `cancelled`: false when there was nothing to cancel, or the new host already has the room. */
  "transfer-cancel": { cancelled: boolean };
  /** `entries`: how many rows the transcript has; `truncated`: earlier activity is missing from it. */
  "share.export": { path: string; bytes: number; entries: number; truncated: boolean };
}
export type HostCommandResult<T extends HostCommandType> = HostCommandResults[T];

/** How long a client waits for each command; the slow ones touch git, the network or a shutdown. */
export function hostCommandTimeoutMs(type: HostCommandType): number {
  if (type === "workspace.action" || type === "share.export") return 30_000;
  if (type === "end") return 15_000;
  if (type === "pr" || type === "pr-preview") return 120_000;
  if (type === "transfer") return 60_000;
  return 5_000;
}

/**
 * A `role` command applied to `people`: whom it names, with their capabilities after it. By id or the start of one. A
 * name is a label anyone can choose, also that of someone who isn't here, so it only ever takes a role away, and only
 * when nobody else's looks the same.
 * Hosts run it; clients run it against an older host's `status`, then send the whole set as `capabilities`.
 */
export function roleChange<P extends RolePerson>(people: readonly P[], command: Pick<Extract<HostCommand, { type: "role" }>, "participant" | "capability" | "grant">): P {
  const { participant: query, capability, grant } = command;
  const started = query.length >= shortParticipantIdLength ? people.filter(({ id }) => id.startsWith(query.toLowerCase())) : [];
  let match = people.find(({ id }) => id === query) ?? (started.length === 1 ? started[0] : undefined);
  if (!match) {
    const named = people.filter(({ name }) => sameParticipantName(name, query));
    if (!named.length) throw new Error("Participant not found");
    if (grant || named.length > 1) {
      const lines = named.map(({ id, name, capabilities }) => `  ${shortParticipantId(id)}  ${name}  [${capabilities.join(", ")}]`);
      throw new Error(`Anyone can call themselves ${query}, so say who you mean by id. ${named.length === 1 ? "The one the room knows is" : "The ones the room knows are"}:\n${lines.join("\n")}\nThen: ${grant ? "grant" : "revoke"} ${shortParticipantId((named[0] as P).id)} ${capability}`);
    }
    match = named[0] as P;
  }
  const capabilities = new Set<Capability>(match.capabilities);
  if (grant) capabilities.add(capability); else capabilities.delete(capability);
  return { ...match, capabilities: [...capabilities] };
}

/** What every host replies to a command it does not know. */
export const unsupportedHostCommand = "Unsupported session command";

export function parseHostCommand(payload: unknown): { ok: true; command: HostCommand } | { ok: false; error: string } {
  const type = payload && typeof payload === "object" ? (payload as { type?: unknown }).type : undefined;
  if (typeof type !== "string" || !hostCommandTypes.has(type)) return { ok: false, error: unsupportedHostCommand };
  const parsed = hostCommandSchema.safeParse(payload);
  if (parsed.success) return { ok: true, command: parsed.data };
  const issue = parsed.error.issues[0];
  const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
  return { ok: false, error: `Invalid ${type} command: ${where}${issue?.message ?? "malformed"}` };
}
