import {
  agentModesOf,
  approvalOutcome,
  besideCommand,
  joinedUnderSameName,
  promptByline,
  planFeedbackText,
  sessionGrantText,
  canRun,
  decisionKey,
  requestDigests,
  type DecisionKey,
  currentHostFeatures,
  describeAgentPolicy,
  diffHunks,
  handoffOfferText,
  hostFeature,
  describeMcpServers,
  describeProjectCommands,
  projectCommandsOf,
  reasoningHeadline,
  type AgentConfig,
  type AgentPlanItem,
  type AgentStatusEvent,
  type ApprovalView,
  type ParticipantUsage,
  type QueuedPrompt,
  type RoomCommandId,
  type RoomParticipant,
  type WorkspaceDiffFile,
  type TransferOffer,
} from "@multicode/protocol";
import { canCompact, canRewindConversation, decisionExpiryNotice, filesFromPatch, historyTruncatedNotice, hostingView, createRoomView, isWorking, newPolicyWarnings, promptLimitNotice, reduceRoom, roleName, undoAuthor, undoableTurnId, welcomeLimitNotice, workspaceActionText, type OpenStream, type PendingQuestion, type RoomFact, type RoomView } from "@multicode/protocol/room-reducer";
import { sanitizeTerminalValue } from "./terminal-text.js";
import type { UiEvent } from "./ui-events.js";

type Distribute<T> = T extends unknown ? T & { id: number } : never;

/** One finished entry in the scrollback. Entries are only ever appended, and dropped from the start once printed. */
export type TranscriptItem = Distribute<
  /** `mode` picks the welcome box's tips. */
  | { kind: "banner"; title: string; cwd?: string; mode?: "host" | "join" }
  | { kind: "log"; level: LogLevel; text: string }
  | { kind: "invite"; token: string; command: string; invite: string; localOnly?: boolean; expanded?: boolean }
  /** `images`: how many images came with the prompt; only the host and the agent see them. */
  /** `edited`: "edited by Grace", when someone else changed it. */
  | { kind: "prompt"; author: string; self: boolean; by?: string; edited?: string; text: string; steered?: boolean; images?: number }
  | { kind: "message"; text: string }
  /** A finished thought: one line with its headline, or the whole text when `full` (from /thinking). */
  | { kind: "thinking"; text: string; headline?: string; durationMs?: number; full?: boolean }
  | { kind: "tool"; name: string; detail: string; status: ToolStatus; output: string; durationMs?: number }
  /** An open approval in full, from its box's "see all of it". */
  | { kind: "request"; approval: ApprovalView }
  /** `expired`: nobody decided; the turn ended, the agent exited, or the agent withdrew the request. */
  | { kind: "decision"; outcome: "approved" | "denied" | "stopped" | "answered" | "skipped" | "expired"; text: string }
  | { kind: "diff"; files: WorkspaceDiffFile[]; additions: number; deletions: number }
  | { kind: "turn"; durationMs?: number; status?: string }
  /** The agent's checklist as it stood when the turn ended. */
  | { kind: "plan"; items: AgentPlanItem[] }
  | { kind: "event"; tone: "muted" | "warning" | "error"; text: string }
  | { kind: "participants"; participants: RoomParticipant[]; selfId?: string }
  | { kind: "help"; commands: SlashCommand[] }
  | { kind: "usage"; usage: ParticipantUsage[]; promptLimit: number | null; spendLimitUsd?: number | null }
  /** What /find found: who or what said it, and the line around each match. `total` counts matches past the ones shown. */
  | { kind: "found"; query: string; hits: FoundHit[]; total: number }
>;

/** One /find match: `before` + `match` + `after` is one line of the item around it. */
export interface FoundHit { source: string; before: string; match: string; after: string }

export type LogLevel = "info" | "success" | "warning" | "error";
export type ToolStatus = "completed" | "failed" | "interrupted";
/** `lost`: the host's room could not be resumed on the relay; the room process is still stopping, and `ended` follows when it exits. */
export type Connection = "starting" | "connected" | "reconnecting" | "lost" | "ended";

/** An approval mode as the VS Code sidebar names it (apps/vscode/src/webview/format.ts); a mode it doesn't know, by its ID. */
export function approvalModeLabel(mode: string): string {
  return ({ ask: "Ask first", "auto-edit": "Auto-edit", plan: "Plan", sandboxed: "Sandboxed" } as Record<string, string>)[mode] ?? mode;
}

/** A reasoning effort as the sidebar's picker names it. */
export function effortLabel(effort: string): string {
  return ({ none: "No reasoning", minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max", ultra: "Ultra" } as Record<string, string>)[effort] ?? effort;
}

export interface SessionState {
  transcript: TranscriptItem[];
  /** How many older items `trimTranscript` dropped from its start. */
  dropped: number;
  nextId: number;
  /** Who this is, who else is here, usage and the limit, the agent's config and context, the queue, what is running, the open approvals and questions, the plan, the undo target, streamed text and running tools: the shared room reducer's view. */
  room: RoomView;
  /** The running tools' output so far (its last 8k), by item ID; the room view keeps none. */
  outputs: Record<string, string>;
  /** A transient agent status (a retry, a usage limit) shown on the working line in place of "working". */
  status?: Pick<AgentStatusEvent, "kind" | "text" | "tone" | "until">;
  connection: Connection;
  /** The agent process exited and the room is still open (its queue is held): until the agent starts again. */
  agentStopped?: boolean;
  invite?: { token: string; command: string; invite: string; localOnly?: boolean };
  /** How the host's agent is billed, such as "Anthropic API key"; set on the host only. */
  billing?: string;
  /** The billing is per token (an API key, a cloud provider or a gateway), not a plan: the host's status line shows it in colour. */
  billingMetered?: boolean;
  /** Who prompted what started last, for the turns that follow it: how /rewind names a turn. */
  turnPrompt?: TurnPrompt;
  /** Turns that ended, oldest first, with how many files each changed in the room's diff: what /rewind offers. */
  changedTurns: ChangedTurn[];
  /** The host's latest workspace diff: where /discard finds a file's hunks. */
  latestDiff?: LatestDiff;
  /** The last conversation rewind the room reported: the turn asked for, the turns the agent forgot (none: it kept them), and when (a transcript ID). */
  conversationRewind?: { turnId: string; forgotten: string[]; at: number };
  /** Someone offered this participant the room (see join.ts), until they answer or it ends. */
  handoffOffer?: TransferOffer;
  /** The room was handed to this participant and saved here: the UI hosts it once this session ends. */
  handedOver?: boolean;
  /**
   * The `decisionDigest` of each open approval and question as the room sent it, by decision key. What is drawn has been
   * made safe for a terminal, so it can't be worked out from that.
   */
  decisionDigests: Partial<Record<DecisionKey, string>>;
  /** The last answer the host refused (`at`: a transcript ID), which the UI offers again. */
  refusedDecision?: { kind: "approval" | "input"; requestId: string | number; at: number };
}

export interface TurnPrompt { author: string; self: boolean; by?: string; text: string }
/** Who a prompt is shown as from: `by` when that is more than a name (an id beside it), else "You" or the name. */
export const promptBy = ({ author, self, by }: Pick<TurnPrompt, "author" | "self" | "by">): string => by ?? (self ? "You" : author);
/** A turn that ended: who prompted it and with what, and how many files changed in the diff it ended with (0 for none). */
export interface ChangedTurn extends TurnPrompt { turnId: string; files: number }
/**
 * `stale`: files an undo, rewind or discard changed since, whose hunks the host would no longer match (a hunk's ID
 * hashes its line numbers, and the host sends no new diff until the next turn ends).
 */
export interface LatestDiff { text: string; truncated: boolean; files: WorkspaceDiffFile[]; stale: string[] }

/**
 * `command`: the room command it runs, whose role (protocol's roomCommands) says who may use it; none for what stays in
 * this terminal. `project`: one of the project's commands the host lets the room run, sent to the host as a prompt.
 */
export interface SlashCommand { name: string; args?: string; description: string; command?: RoomCommandId; project?: true }

const slashCommands: SlashCommand[] = [
  { name: "/help", description: "Show the commands you can use" },
  { name: "/stop", description: "Stop the agent's current turn", command: "stop" },
  { name: "/undo", description: "Undo the files the agent changed in its latest turn; repeat to go further back", command: "undo" },
  { name: "/rewind", description: "Go back to before an earlier turn: its files, and the agent's conversation when it can", command: "undo" },
  { name: "/discard", args: "[file]", description: "Discard one change the agent made in a file", command: "revert" },
  { name: "/mode", args: "ask|auto-edit|plan", description: "Change the agent's approval mode", command: "mode" },
  { name: "/participants", description: "List who is in the room and what they can do", command: "participants" },
  { name: "/thinking", description: "Show the agent's latest thinking in full" },
  { name: "/find", args: "<text>", description: "List the prompts, replies and commands that mention some text" },
  { name: "/compact", description: "Summarize the conversation so far to free context", command: "compact" },
  { name: "/usage", description: "Show the prompts, tokens, and cost each person has used", command: "usage" },
  { name: "/limit", args: "<count|off>", description: "Limit prompts per participant (you and reviewers are exempt)", command: "limit" },
  { name: "/spend", args: "<dollars|off>", description: "Pause the queue once the room's cost reaches an amount", command: "spend" },
  { name: "/pr", args: "[--preview] [--no-credit] [title]", description: "Open a draft pull request or preview it first", command: "pr" },
  { name: "/grant", args: "<name> <viewer|prompter|reviewer>", description: "Give someone a role", command: "grant" },
  { name: "/revoke", args: "<name> <viewer|prompter|reviewer>", description: "Take a role away", command: "revoke" },
  { name: "/allow-newcomers", description: "Let newcomers prompt again after you took someone's prompter role", command: "allow-newcomers" },
  { name: "/revoke-grants", description: "Drop every command allowed for this session", command: "revoke-grants" },
  { name: "/invite", description: "Show the invite again", command: "invite" },
  { name: "/handoff", args: "<id> full|summary | cancel", description: "Hand the room to someone, who hosts it from their machine and agent account", command: "handoff" },
  { name: "/accept-handoff", description: "Take over the room you were offered" },
  { name: "/decline-handoff", description: "Say no to hosting the room you were offered" },
  { name: "/reviewer-invite", args: "[new]", description: "Show the reviewer invite; new replaces it", command: "reviewer-invite" },
  { name: "/viewer-invite", args: "[patches|stop]", description: "Share a one-hour read-only browser link", command: "viewer-invite" },
  { name: "/share", args: "[patches] [anonymous]", description: "Save the conversation as a read-only HTML file", command: "share" },
  { name: "/quit", description: "Leave the room" },
];

/** The most /find lists; it says how many more there were. */
const maxFoundHits = 20;

/**
 * The transcript's prompts, replies, thoughts and commands that mention `query`, case ignored, newest last, each as
 * the line around the match cut to about `width` characters.
 */
export function findInTranscript(transcript: readonly TranscriptItem[], query: string, agentName: string, width = 72): { hits: FoundHit[]; total: number } {
  const trimmed = query.trim();
  const hits: FoundHit[] = [];
  let total = 0;
  if (!trimmed) return { hits, total };
  // A case-blind pattern on the line itself, so a match's place is the line's own: lowercasing can change a line's length.
  const pattern = new RegExp(trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const searched = (item: TranscriptItem): Array<[source: string, text: string]> => {
    switch (item.kind) {
      case "prompt": return [[promptBy(item), item.edited ? `${item.text}\n${item.edited}` : item.text]];
      case "message": return [[agentName, item.text]];
      case "thinking": return [[`${agentName} (thinking)`, item.text]];
      case "tool": return [[item.name, `${item.detail}\n${item.output}`]];
      default: return [];
    }
  };
  for (const item of transcript) {
    for (const [source, text] of searched(item)) {
      for (const line of text.split("\n")) {
        const found = pattern.exec(line);
        if (!found) continue;
        total += 1;
        if (hits.length >= maxFoundHits) continue;
        const at = found.index, match = found[0];
        const room = Math.max(8, Math.floor((width - match.length) / 2));
        const start = Math.max(0, at - room), end = Math.min(line.length, at + match.length + room);
        hits.push({
          source,
          before: (start > 0 ? "…" : "") + line.slice(start, at).trimStart(),
          match,
          after: line.slice(at + match.length, end).trimEnd() + (end < line.length ? "…" : ""),
        });
      }
    }
  }
  return { hits, total };
}

/** What /quit does for the host, which owns the room: it ends it for everyone. */
const hostQuit: SlashCommand = { name: "/quit", description: "End the room for everyone" };

/**
 * The agent policy's warnings, for a notice that stays on screen while they
 * hold (such as Codex running without MultiCode's read sandbox). Undefined
 * when there are none, or when the host predates the policy statement.
 */
export function policyNotice(state: Pick<SessionState, "room">): string | undefined {
  const warnings = state.room.agentConfig?.policy?.warnings ?? [];
  return warnings.length ? warnings.join(" · ") : undefined;
}

/**
 * Transcript lines for a new agent config: its warnings when they are new,
 * and the policy statement when it changed (the room opened, or the mode did).
 */
function policyItems(previous: AgentConfig | undefined, next: AgentConfig | undefined, warnings = next ? newPolicyWarnings(previous, next) : []): NewItem[] {
  if (!next?.policy) return [];
  const withServers = (config: AgentConfig, lines: string[]) => [...lines, ...[describeMcpServers(config, config.displayName), describeProjectCommands(config, config.displayName)].filter((line): line is string => line !== undefined)];
  const statement = withServers(next, describeAgentPolicy(next.policy, next.displayName));
  const before = previous?.policy ? withServers(previous, describeAgentPolicy(previous.policy, previous.displayName)) : [];
  const changed = statement.join("\n") !== before.join("\n");
  return [
    ...warnings.map((text): NewItem => ({ kind: "event", tone: "warning", text })),
    ...(changed ? statement.map((text): NewItem => ({ kind: "event", tone: "muted", text })) : []),
  ];
}

/** Whether the room's host takes `feature` (see `hostFeature`). A host's own room process is this build or newer, so it does. */
export function hostOffers(room: RoomView, feature: string): boolean {
  return room.localRole === "host" ? currentHostFeatures.includes(feature) : Boolean(room.hostFeatures?.includes(feature));
}

/**
 * The commands this participant can use now; /mode lists the modes the room's agent takes. /rewind and /discard need
 * a host that takes them, and /rewind is offered only while nothing runs.
 */
export function availableCommands({ room, handoffOffer }: Pick<SessionState, "room" | "handoffOffer">): SlashCommand[] {
  // The project's commands the host allows, after the room's own, which they can't shadow (reservedCommandNames).
  const project = canRun(room, "prompt") ? projectCommandsOf(room.agentConfig).map((command): SlashCommand => ({ name: `/${command.name}`, ...(command.argumentHint ? { args: command.argumentHint } : {}), description: command.description ?? "Project command", command: "prompt", project: true })) : [];
  const quit = slashCommands.length - 1;
  return [...slashCommands.slice(0, quit), ...project, ...slashCommands.slice(quit)].filter((command) => {
    if (command.project) return true;
    if (command.name === "/accept-handoff" || command.name === "/decline-handoff") return Boolean(handoffOffer);
    if (command.command && !canRun(room, command.command)) return false;
    if (command.name === "/rewind") return hostOffers(room, hostFeature.rewind) && !isWorking(room);
    if (command.name === "/discard") return hostOffers(room, hostFeature.revertHunk);
    return command.name === "/mode" ? Boolean(room.agentConfig?.permissionMode) : command.name !== "/compact" || canCompact(room);
  }).map((command) => command.name === "/mode" ? { ...command, args: agentModesOf(room.agentConfig).join("|") }
    : command.name === "/quit" && room.localRole === "host" ? hostQuit
    : command);
}

export function initialSession(banner?: { title: string; cwd?: string; mode?: "host" | "join" }): SessionState {
  const state: SessionState = { transcript: [], dropped: 0, nextId: 1, room: createRoomView(), outputs: {}, connection: "starting", changedTurns: [], decisionDigests: {} };
  return banner ? append(state, { kind: "banner", ...banner }) : state;
}

type NewItem = TranscriptItem extends infer T ? T extends unknown ? Omit<T, "id"> : never : never;

export function append(state: SessionState, ...items: NewItem[]): SessionState {
  if (!items.length) return state;
  let nextId = state.nextId;
  const added = items.map((item) => ({ ...item, id: nextId++ }) as TranscriptItem);
  return { ...state, transcript: [...state.transcript, ...added], nextId };
}

/** The most the transcript keeps: the terminal has the rest in its own scrollback. */
export const maxTranscriptItems = 3_000;
export const maxTranscriptChars = 8_000_000;
const itemChars = new WeakMap<TranscriptItem, number>();
function charsOf(item: TranscriptItem): number {
  let chars = itemChars.get(item);
  if (chars === undefined) itemChars.set(item, chars = JSON.stringify(item).length);
  return chars;
}

/**
 * Once the transcript is past what it keeps, drops its oldest third, of the items the terminal has printed: up to the one
 * with ID `printed`. A third at once, so a busy room doesn't do this at every line.
 */
export function trimTranscript(state: SessionState, printed: number): SessionState {
  const { transcript } = state;
  let chars = transcript.reduce((total, item) => total + charsOf(item), 0), drop = 0;
  if (transcript.length <= maxTranscriptItems && chars <= maxTranscriptChars) return state;
  for (const item of transcript) {
    if (item.id > printed || (transcript.length - drop <= maxTranscriptItems * 2 / 3 && chars <= maxTranscriptChars * 2 / 3)) break;
    chars -= charsOf(item);
    drop += 1;
  }
  return drop ? { ...state, transcript: transcript.slice(drop), dropped: state.dropped + drop } : state;
}

const maxToolOutput = 8_000;
const tail = (value: string): string => value.length > maxToolOutput ? value.slice(-maxToolOutput) : value;

/** `/undo`: the line to send the room process for the turn the reducer says an undo would revert, and what to tell the person. */
export function undoRequest({ room }: Pick<SessionState, "room">): { line?: string; notice: string } {
  const turnId = undoableTurnId(room), author = turnId && undoAuthor(room, turnId);
  return turnId ? { line: `/undo ${turnId}`, notice: author ? `Undoing the turn ${author} prompted…` : "Undoing the last turn…" } : { notice: "Nothing to undo" };
}

/** The most turns /rewind lists: the host keeps snapshots of its last 20 turns only. */
const maxChangedTurns = 20;

/** Why /rewind can't be offered now, or undefined when it can. */
export function rewindRefusal({ room }: Pick<SessionState, "room">): string | undefined {
  if (!canRun(room, "undo")) return "Only the host and reviewers can rewind.";
  if (!hostOffers(room, hostFeature.rewind)) return "The host runs an older MultiCode that can't rewind. /undo goes back one turn at a time.";
  if (isWorking(room)) return "Wait for the agent's turn to finish before rewinding.";
  return undefined;
}

/**
 * The turns /rewind offers, newest first. When the agent's conversation can go back too, every turn it still
 * remembers; otherwise those that changed files and are not undone.
 */
export function rewindChoices({ room, changedTurns }: Pick<SessionState, "room" | "changedTurns">): ChangedTurn[] {
  const conversation = canRewindConversation(room);
  return changedTurns.filter((turn) => conversation ? !room.forgottenTurnIds?.includes(turn.turnId) : turn.files > 0 && !room.undoneTurnIds.includes(turn.turnId)).reverse();
}

/** One hunk /discard offers: its ID, header, how many lines it adds and removes, and its lines to show. */
export interface HunkChoice { id: string; path: string; header: string; additions: number; deletions: number; lines: string[] }

/**
 * The files /discard offers, with their hunks, from the host's latest diff, in its order. A hunk the diff's cut may
 * have ended early is left out (its ID would not match the host's), and so are files changed since (`stale`).
 */
export function discardChoices({ latestDiff }: Pick<SessionState, "latestDiff">): Array<{ path: string; hunks: HunkChoice[] }> {
  if (!latestDiff) return [];
  const lines = latestDiff.text.split("\n");
  const hunks = diffHunks(latestDiff.text);
  if (latestDiff.truncated) hunks.pop();
  const files = new Map<string, HunkChoice[]>();
  for (const hunk of hunks) {
    if (latestDiff.stale.includes(hunk.path)) continue;
    const body = lines.slice(hunk.start + 1, hunk.end).map((line) => line.replace(/\r$/, ""));
    const choice = { id: hunk.id, path: hunk.path, header: hunk.header, additions: body.filter((line) => line.startsWith("+")).length, deletions: body.filter((line) => line.startsWith("-")).length, lines: body };
    files.set(hunk.path, [...files.get(hunk.path) ?? [], choice]);
  }
  return [...files].map(([path, choices]) => ({ path, hunks: choices }));
}

/** How many files changed between two diffs: added, dropped, or with other line counts. */
function changedBetween(before: readonly WorkspaceDiffFile[], after: readonly WorkspaceDiffFile[]): number {
  const counts = (file: WorkspaceDiffFile) => `${file.additions}:${file.deletions}:${file.binary ? 1 : 0}`;
  const old = new Map(before.map((file) => [file.path, counts(file)]));
  const paths = new Set(after.map((file) => file.path));
  return after.filter((file) => old.get(file.path) !== counts(file)).length + [...old.keys()].filter((path) => !paths.has(path)).length;
}

/**
 * A new diff from the host. Each is the whole workspace's, so a turn changed files when its diff differs from the one
 * before it; that turn is what /rewind offers, labeled by the prompt that started it.
 */
function noteDiff(state: SessionState, diff: { text?: string; truncated?: boolean }, files: WorkspaceDiffFile[], turnId: string | undefined): SessionState {
  const previous = state.latestDiff, text = diff.text ?? "";
  const latestDiff: LatestDiff = { text, truncated: Boolean(diff.truncated), files, stale: [] };
  if (!turnId) return { ...state, latestDiff };
  const changed = Math.max(changedBetween(previous?.files ?? [], files), text !== (previous?.text ?? "") ? 1 : 0);
  if (!changed) return { ...state, latestDiff };
  return noteTurn({ ...state, latestDiff }, turnId, changed);
}

/** Records that `turnId` ended (and how many files it changed), named by the prompt that started it. */
function noteTurn(state: SessionState, turnId: string, files: number): SessionState {
  const known = state.changedTurns.find((entry) => entry.turnId === turnId);
  // A turn keeps the prompt it was first noted with: a diff may arrive after the next prompt has started.
  const prompt = known ? { author: known.author, self: known.self, ...(known.by ? { by: known.by } : {}), text: known.text } : state.turnPrompt ?? { author: "Someone", self: false, text: "" };
  const turn: ChangedTurn = { turnId, ...prompt, files: Math.max(files, known?.files ?? 0) };
  // In place when known, so a late diff doesn't move its turn after later ones.
  if (known) return { ...state, changedTurns: state.changedTurns.map((entry) => entry === known ? turn : entry) };
  return { ...state, changedTurns: [...state.changedTurns, turn].slice(-maxChangedTurns) };
}

/** A line of ordinary text the room process printed: setup steps, warnings, and connection notices. Text only: the connection state comes from `connection` events. */
export function applyLogLine(state: SessionState, raw: string): SessionState {
  const line = raw.trimEnd();
  if (!line.trim()) return state;
  const symbol = line.trimStart()[0];
  const level: LogLevel = symbol === "✓" ? "success" : symbol === "!" ? "warning" : symbol === "✗" ? "error" : "info";
  const text = level === "info" && symbol !== "■" ? line.trim() : line.trimStart().slice(1).trim();
  return append(state, { kind: "log", level, text });
}

export function applyUiEvent(state: SessionState, event: UiEvent, now = Date.now()): SessionState {
  switch (event.kind) {
    case "hosting": {
      // The agent's names can be another person's text: a room handed over keeps the model its old host chose.
      const hosting = sanitizeTerminalValue(event);
      return append(
        { ...state, room: hostingView(state.room, hosting), connection: "connected" },
        { kind: "log", level: "success", text: `Room ${hosting.roomCode} is open${hosting.agentConfig ? ` · ${hosting.agentConfig.displayName} is ready` : ""}` },
        ...policyItems(state.room.agentConfig, hosting.agentConfig),
      );
    }
    case "connection":
      // Events written just before the process exited can arrive after it was marked ended.
      return state.connection === "ended" || state.connection === event.state ? state : { ...state, connection: event.state };
    case "invite": {
      const invite = { token: event.token, command: event.command, invite: event.invite, ...(event.localOnly ? { localOnly: true } : {}) };
      return append({ ...state, invite }, { kind: "invite", ...invite });
    }
    case "room": {
      // Prompts, names, questions, and diffs come from other people; Ink passes OSC sequences through.
      const { view, facts } = reduceRoom(state.room, sanitizeTerminalValue(event.message), now);
      let next = view === state.room ? state : { ...state, room: view, decisionDigests: openDigests(state.decisionDigests, event.message, view) };
      for (const fact of facts) next = applyFact(next, fact);
      return next;
    }
    case "transfer": {
      if (event.state === "offered") return append({ ...state, handoffOffer: event.offer }, ...handoffOfferText(event.offer, "terminal").map((text, index): NewItem => ({ kind: "event", tone: index ? "muted" : "warning", text })));
      if (event.state === "notice") return append(state, { kind: "event", tone: "warning", text: sanitizeTerminalValue(event.text) });
      const { handoffOffer: _offer, ...rest } = state;
      return event.state === "hosting" ? { ...rest, handedOver: true } : rest;
    }
    default:
      // A parent that outlived an upgrade on disk can run a newer child; a kind it doesn't know is ignored.
      event satisfies never;
      return state;
  }
}

/** The digests of the requests still open in `room`, after `message`. */
function openDigests(known: SessionState["decisionDigests"], message: Extract<UiEvent, { kind: "room" }>["message"], room: RoomView): SessionState["decisionDigests"] {
  const digests: SessionState["decisionDigests"] = { ...known, ...Object.fromEntries(requestDigests(message)) };
  const open = [...room.approvals.map((item) => item.event), ...room.questions.map((item) => item.event)].map(decisionKey);
  return Object.fromEntries(open.flatMap((key) => digests[key] ? [[key, digests[key]]] : []));
}

/** One fact from the room reducer, as transcript lines; the types no reducer family owns yet go through applyRoomMessage. */
function applyFact(state: SessionState, fact: RoomFact): SessionState {
  // A late resolution's decision was already shown as expired.
  if ("afterExpiry" in fact && fact.afterExpiry) return state;
  switch (fact.kind) {
    case "received":
      return applyRoomMessage(state, fact.message);
    case "joined": {
      // The host sends the current status again after the welcome and history.
      const { status: _status, ...rest } = state;
      return append({ ...rest, connection: "connected" }, { kind: "log", level: "success", text: `Joined room ${fact.roomCode}${fact.others.length ? ` with ${fact.others.join(", ")}` : ""}` });
    }
    case "historyTruncated":
      return append(state, { kind: "event", tone: "muted", text: historyTruncatedNotice });
    case "replaySettled":
      // A truncated replay can lose the running prompt's start; a reconnect has already shown it.
      return fact.activePrompt && !fact.promptShown ? append({ ...state, turnPrompt: turnPrompt({ prompt: fact.activePrompt, ...promptByline(state.room, fact.activePrompt), self: fact.activePrompt.participantId === state.room.selfId }) }, promptItem({ prompt: fact.activePrompt, ...promptByline(state.room, fact.activePrompt), self: fact.activePrompt.participantId === state.room.selfId })) : state;
    case "promptStarted":
      return append({ ...state, turnPrompt: turnPrompt(fact) }, promptItem(fact));
    case "promptSteered":
      return append(state, promptItem(fact, true));
    case "interruptRequested":
      return append(state, { kind: "event", tone: "warning", text: `${fact.self ? "You" : fact.label} stopped the turn` });
    case "turnEnded":
      // Its streams and tools were settled just before; show its plan, then mark its end.
      return append(endTurn(noteTurn(state, fact.turnId, 0), fact.plan?.items), { kind: "turn", ...(fact.durationMs !== undefined ? { durationMs: fact.durationMs } : {}), ...(fact.status && fact.status !== "completed" ? { status: fact.status } : {}) });
    case "agentExited": {
      const { plan } = state.room, settled = endTurn({ ...state, agentStopped: true }, plan && fact.abandonedTurnIds.includes(plan.turnId) ? plan.items : undefined), agentName = state.room.agentConfig?.displayName ?? "The agent";
      if (fact.exitCode === 0 || state.connection === "ended") return append(settled, { kind: "event", tone: "muted", text: `${agentName} stopped` });
      return append(settled, { kind: "log", level: "error", text: `${agentName} exited${fact.exitCode !== null ? ` (exit ${fact.exitCode})` : fact.signal ? ` (${fact.signal})` : ""}` });
    }
    case "decisionsExpired":
      // Old hosts and replays never resolve these, so say they expired rather than letting them vanish.
      return append(state, ...[...fact.approvals.map((approval) => approvalSubject(approval.view)), ...fact.questions.map(questionSubject)].map((subject): NewItem => ({ kind: "decision", outcome: "expired", text: `${subject} · ${decisionExpiryNotice[fact.reason]}` })));
    case "approvalResolved": {
      const resolved = approvalOutcome(fact.event), { outcome, reason, actorName } = resolved, subject = approvalSubject(fact.approval?.view);
      // A session grant answered a request this room never saw: say whose grant allowed what.
      if (resolved.session && !fact.approval) return append(state, { kind: "decision", outcome, text: sessionGrantText(resolved) });
      // A plan sent back: "Ana asked for changes: …", in full, so the room reads what the agent was told.
      if (resolved.feedback) return append(state, { kind: "decision", outcome, text: `${subject} · ${planFeedbackText(resolved.feedback, actorName)}` });
      return append(state, { kind: "decision", outcome, text: outcome === "expired" ? `${subject} · ${reason ?? "Withdrawn"}` : `${subject}${resolved.session ? " · for this session" : ""}${byActor(actorName)}` });
    }
    case "questionAnswered": {
      const answer = (value: string | string[] | undefined): string => Array.isArray(value) ? value.join(", ") : value ?? "—";
      const text = fact.question?.questions.map((question) => `${question.header || question.question}: ${answer(fact.answers[question.id])}`).join(" · ") || "Question answered";
      return append(state, { kind: "decision", outcome: "answered", text: `${text}${byActor(fact.event.actorName)}` });
    }
    case "questionCancelled":
      if (!fact.event.withdrawn) {
        // Named like an answered one ("Skipped Color · Ben"); the adapters' own reasons ("Skipped", "Cancelled by user") only repeat the label.
        const reason = fact.reason?.trim();
        const detail = reason && !/^(skipped|cancelled)( by user)?$/i.test(reason) ? ` · ${reason}` : "";
        return append(state, { kind: "decision", outcome: "skipped", text: `${questionSubject(fact.question)}${detail}${byActor(fact.event.actorName)}` });
      }
      return append(state, { kind: "decision", outcome: "expired", text: `${questionSubject(fact.question)} · ${fact.reason?.trim() || "Withdrawn"}` });
    case "promptLimit":
      return append(state, { kind: "event", tone: "muted", text: fact.initial && fact.limit ? welcomeLimitNotice(fact.limit) : promptLimitNotice(fact.limit) });
    case "participantJoined":
      return append(state, { kind: "event", tone: "muted", text: `${fact.label} joined as ${roleName(fact.participant).replace(/^(the|a) /, "")}${fact.firstConnection ? "" : joinedUnderSameName}` });
    case "participantLeft":
      return append(state, { kind: "event", tone: "muted", text: `${fact.label} left` });
    case "roleChanged":
      return append(state, { kind: "event", tone: "muted", text: `${fact.self ? "You are" : `${fact.label} is`} now ${roleName(fact.participant)}` });
    case "agentModeChanged":
      return append(state, { kind: "event", tone: "muted", text: `Approval mode is now ${approvalModeLabel(fact.to)}` });
    case "agentConfigChanged":
      return append(state, ...policyItems(fact.previous, fact.config, fact.newWarnings));
    case "diff":
      return appendDiff(noteDiff(state, fact.diff, fact.files, fact.turnId), fact.files, fact.diff.additions, fact.diff.deletions);
    case "workspaceAction": {
      const { latestDiff } = state, paths = fact.event.action === "accept-file" ? [] : fact.event.paths;
      let next = latestDiff && paths.length ? { ...state, latestDiff: { ...latestDiff, stale: [...new Set([...latestDiff.stale, ...paths])] } } : state;
      if (fact.event.action === "undo-turn" && (fact.event.conversation || fact.event.conversationKept !== undefined)) next = { ...next, conversationRewind: { turnId: fact.event.turnId ?? "", forgotten: fact.event.conversation?.turnIds ?? [], at: next.nextId } };
      return append(next, { kind: "event", tone: "muted", text: workspaceActionText(fact.event) });
    }
    case "streamCompleted": {
      // A thought a turn end cut off is dropped; a cut-off message is kept as far as it got.
      const text = fact.text.trim(), durationMs = fact.at - fact.startedAt, headline = fact.stream === "reasoning" ? reasoningHeadline(text) : undefined;
      if (!text || (fact.stream === "reasoning" && fact.interrupted)) return state;
      return append(state, fact.stream === "message" ? { kind: "message", text } : { kind: "thinking", text, ...(headline ? { headline } : {}), ...(durationMs >= 1_000 ? { durationMs } : {}) });
    }
    case "toolOutput":
      // Output for a tool that is not running (it already finished, or its start was never seen) has nowhere to show.
      if (!state.room.tools.some((tool) => tool.itemId === fact.itemId)) return state;
      return { ...state, outputs: { ...state.outputs, [fact.itemId]: tail((state.outputs[fact.itemId] ?? "") + fact.chunk) } };
    case "toolFinished": {
      const { [fact.itemId]: output = "", ...outputs } = state.outputs;
      // An unreported exit code (null) reads as completed here; VS Code says "exit unknown".
      const status = fact.status === "unknown" ? "completed" : fact.status;
      return append({ ...state, outputs }, { kind: "tool", name: fact.name, detail: oneLine(fact.tool?.detail ?? ""), status, output: tail(fact.output ?? output), ...(fact.durationMs !== undefined ? { durationMs: fact.durationMs } : {}) });
    }
    case "agentStarted": {
      if (!state.agentStopped) return state;
      const { agentStopped: _restarted, ...rest } = state;
      return rest;
    }
    case "agentError":
      return append(state, { kind: "log", level: "error", text: fact.message });
    default:
      return state;
  }
}

/** `author` and `editors`: the prompt's, as `promptByline` gives them. */
interface PromptFrom { prompt: QueuedPrompt; author: string; editors?: string; self: boolean }
const turnPrompt = ({ prompt, author: by, self }: PromptFrom): TurnPrompt => ({ author: prompt.participantName, self, ...(by !== (self ? "You" : prompt.participantName) ? { by } : {}), text: prompt.text });
const promptItem = (from: PromptFrom, steered = false, { prompt } = from): NewItem => ({ kind: "prompt", ...turnPrompt(from), ...(from.editors ? { edited: from.editors } : {}), ...(steered ? { steered } : {}), ...(prompt.attachments?.length ? { images: prompt.attachments.length } : {}) });

/** What no reducer family decides: room errors and the agent's status. */
function applyRoomMessage(state: SessionState, message: Extract<UiEvent, { kind: "room" }>["message"]): SessionState {
  if (message.type === "room.error") {
    const logged = append(state, { kind: "log", level: "error", text: message.message });
    return message.decision ? { ...logged, refusedDecision: { kind: message.decision.kind, requestId: message.decision.requestId, at: state.nextId } } : logged;
  }
  // A welcome carries the latest diff, which a late joiner's /discard reads; its history replays no older one.
  if (message.type === "room.welcome" && message.latestDiff) {
    const { latestDiff: diff } = message;
    return { ...state, latestDiff: { text: diff.text ?? "", truncated: Boolean(diff.truncated), files: diff.files?.length ? diff.files : filesFromPatch(diff.text ?? ""), stale: [] } };
  }
  const event = message.type === "agent.event" ? message.event : undefined;
  if (event?.type !== "agent.status" || typeof event.text !== "string") return state;
  const { status: _previous, ...rest } = state;
  if (!event.transient) return event.text ? append(state, { kind: "event", tone: event.tone === "warning" ? "warning" : "muted", text: event.text }) : state;
  return event.text ? { ...rest, status: { kind: event.kind, text: event.text, ...(event.tone ? { tone: event.tone } : {}), ...(typeof event.until === "number" ? { until: event.until } : {}) } } : rest;
}

/** " · Ana" after a decision someone made; hosts before decision attribution name nobody. */
const byActor = (actorName: string | undefined): string => actorName?.trim() ? ` · ${actorName.trim()}` : "";
const approvalSubject = (view: ApprovalView | undefined): string => view?.isPlan ? "Plan" : view && besideCommand(view) ? `${view.heading} ${view.command}` : view?.command ?? view?.summary ?? view?.heading ?? "Request";
const questionSubject = (question: PendingQuestion | undefined): string => question?.questions.map((item) => item.header || item.question).join(" · ") || "Question";

/** A turn ended, or the agent exited: its status line goes, and its plan is shown. */
function endTurn(state: SessionState, plan?: AgentPlanItem[]): SessionState {
  const { status: _status, ...rest } = state;
  return plan?.length ? append(rest, { kind: "plan", items: plan }) : rest;
}

function appendDiff(state: SessionState, files: WorkspaceDiffFile[], additions?: number, deletions?: number): SessionState {
  if (!files.length) return state;
  return append(state, { kind: "diff", files, additions: additions ?? files.reduce((sum, file) => sum + file.additions, 0), deletions: deletions ?? files.reduce((sum, file) => sum + file.deletions, 0) });
}

export const oneLine = (value: string): string => value.replace(/\s+/g, " ").trim();

/** The thinking line: the latest thought still streaming. */
export const liveThinking = ({ room }: Pick<SessionState, "room">): OpenStream | undefined => room.streams.filter((stream) => stream.stream === "reasoning").at(-1);

/** The newest finished thought, to show in full. */
export function latestThinking(state: Pick<SessionState, "transcript">): Extract<TranscriptItem, { kind: "thinking" }> | undefined {
  for (let index = state.transcript.length - 1; index >= 0; index -= 1) {
    const item = state.transcript[index];
    if (item?.kind === "thinking") return item;
  }
  return undefined;
}
