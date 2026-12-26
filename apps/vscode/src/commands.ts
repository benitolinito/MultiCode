import { spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import * as vscode from "vscode";
import { describeSpend, describeUsage, extractInvite, nameLook, parseInvite, parseSpendLimit, promptCount, publicRelayUrl, pullRequestPreviewDetail, shortParticipantId, usageTotals } from "@multicode/protocol";
import type { AgentPermissionMode, AgentProvider, WorkspaceAction } from "@multicode/protocol";
import { agentExecutable, type CliCommand } from "./cli.js";
import type { MultiCodeController } from "./extension.js";
import { inviteShareText } from "./invite.js";
import { plainNotice } from "./notice.js";
import { errorText, notify } from "./notify.js";
import type { ActionResult } from "./room-actions.js";
import { saveSetting, setting } from "./settings.js";

/** Every command in package.json's `contributes.commands`, on the controller or the helpers below. */
export function registerCommands(context: vscode.ExtensionContext, c: MultiCodeController): void {
  const commands: Record<string, (uri?: vscode.Uri) => unknown> = {
    "multicode.host": () => c.host(),
    "multicode.join": () => c.join(),
    "multicode.openChat": () => c.openChat(),
    "multicode.sendPrompt": () => sendPrompt(c),
    "multicode.addFileToPrompt": (uri) => c.addFileToPrompt(uri),
    "multicode.addSelectionToPrompt": () => c.addSelectionToPrompt(),
    "multicode.doctor": () => doctor(c),
    "multicode.selectClaudeAuthentication": () => c.signIn.selectClaudeAuthentication(),
    "multicode.configureClaudeApiKey": () => c.signIn.configureClaudeApiKey(),
    "multicode.forgetClaudeApiKey": () => c.signIn.forgetClaudeApiKey(),
    "multicode.selectAgentMode": () => selectAgentMode(c),
    // The command's name before Codex had modes, kept for keybindings: Claude's modes, as it always offered.
    "multicode.selectClaudeMode": () => selectAgentMode(c, "claude"),
    "multicode.stop": () => c.stop(),
    "multicode.browserGuests": () => copyInvite(c),
    "multicode.saveTranscript": () => saveTranscript(c),
    "multicode.copyReviewerInvite": () => copyReviewerInvite(c),
    "multicode.replaceReviewerInvite": () => replaceReviewerInvite(c),
    "multicode.revokeSessionGrants": () => revokeSessionGrants(c),
    "multicode.resumeQueue": () => resumeQueue(c),
    "multicode.allowNewcomers": () => allowNewcomers(c),
    "multicode.openPullRequest": () => openPullRequest(c),
    "multicode.setPromptLimit": () => setPromptLimit(c),
    "multicode.setSpendLimit": () => setSpendLimit(c),
    "multicode.showUsage": () => showUsage(c),
    "multicode.openPreview": () => c.openPreview(),
    "multicode.handOff": () => handOffRoom(c),
    "multicode.cancelHandoff": () => cancelHandoff(c),
    "multicode.acceptHandoff": () => c.acceptHandoff(),
    "multicode.declineHandoff": () => c.declineHandoff(),
  };
  // A failure is said here: VS Code would put the error in a notification of its own, with any link in its text.
  context.subscriptions.push(...Object.entries(commands).map(([id, run]) => vscode.commands.registerCommand(id, async (uri?: vscode.Uri) => {
    try { await run(uri); }
    catch (error) { void notify.error(`MultiCode: ${errorText(error)}`); }
  })));
}

/** A failed action as a notification: an error for a failed request, a warning otherwise. Undefined on failure. */
function report<T>(result: ActionResult<T>): T | undefined {
  if (result.ok) return result.value;
  void (result.reason === "error" ? notify.error : notify.warn)(result.message);
  return undefined;
}

/** The invite in what was pasted (a whole invite message, a join command, a link or a token), or why there is none. */
export function roomInvite(value: string): { invite: string } | { error: string } {
  try {
    const invite = extractInvite(value);
    parseInvite(invite, publicRelayUrl);
    return { invite };
  } catch (error) {
    return { error: errorText(error) };
  }
}

export function validRoomToken(value: string): boolean {
  return "invite" in roomInvite(value);
}

export function askRoomToken(): Thenable<string | undefined> {
  return vscode.window.showInputBox({
    title: "Join a MultiCode room",
    prompt: "Paste the invite message or the room token shared by the host",
    password: true,
    placeHolder: "K7MNP-4XQ2R.<room-secret>",
    ignoreFocusOut: true,
    validateInput: (value) => {
      if (!value.trim()) return undefined;
      const result = roomInvite(value);
      return "error" in result ? plainNotice(result.error) : undefined;
    },
  });
}

/** Host: which agent, with an installed one first, then the configured default. One that isn't installed says so. */
export async function pickHostAgent(installed: (provider: AgentProvider) => boolean): Promise<AgentProvider | undefined> {
  const configured = setting<AgentProvider>("defaultAgent", "codex");
  const providers = [
    { label: "Codex", description: "OpenAI Codex app-server", provider: "codex" as const },
    { label: "Claude", description: "Claude Code CLI", provider: "claude" as const },
  ].map((agent) => {
    const missing = !installed(agent.provider);
    return { ...agent, missing, ...(missing ? { description: "Not installed" } : {}) };
  }).sort((left, right) => Number(left.missing) - Number(right.missing) || Number(right.provider === configured) - Number(left.provider === configured));
  return (await vscode.window.showQuickPick(providers, { placeHolder: "Choose the coding agent for this room", ignoreFocusOut: true }))?.provider;
}

/** A conversation this workspace hosted, as `multicode conversations --json` lists it. */
export interface RecentConversation {
  id: string;
  updatedAt: number;
  title?: string;
  sandboxed?: true;
}

/** `multicode conversations --json` output for `provider`, newest first; undefined when it isn't that list (an older CLI). */
export function parseConversations(json: string, provider: AgentProvider): RecentConversation[] | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { return undefined; }
  if (!Array.isArray(parsed)) return undefined;
  return parsed.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") return [];
    const { agent, id, updatedAt, title, sandboxed } = entry as Record<string, unknown>;
    if (agent !== provider || typeof id !== "string" || !id || typeof updatedAt !== "number") return [];
    return [{ id, updatedAt, ...(typeof title === "string" && title ? { title } : {}), ...(sandboxed === true ? { sandboxed: true as const } : {}) }];
  });
}

/** When a conversation was last used, for the picker. */
export function conversationAge(updatedAt: number, now = Date.now()): string {
  if (!updatedAt) return "";
  const minutes = Math.max(0, Math.round((now - updatedAt) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days < 30 ? `${days} d ago` : new Date(updatedAt).toLocaleDateString();
}

/**
 * Which of the workspace's earlier conversations to continue: the ID, or
 * null for a new conversation. Undefined when dismissed.
 */
export async function pickConversation(provider: AgentProvider, conversations: readonly RecentConversation[], now = Date.now()): Promise<string | null | undefined> {
  const agentName = provider === "claude" ? "Claude" : "Codex";
  const items: (vscode.QuickPickItem & { id: string | null })[] = [
    { label: "$(add) Start a new conversation", id: null },
    { label: "Earlier conversations", kind: vscode.QuickPickItemKind.Separator, id: null },
    ...conversations.map((conversation) => ({
      // A title is any participant's prompt: $(name) in it must not render as an icon.
      label: conversation.title ? conversation.title.replaceAll("$(", "$\u200b(") : "Untitled conversation",
      description: [conversationAge(conversation.updatedAt, now), conversation.sandboxed ? "sandboxed" : ""].filter(Boolean).join(" · "),
      id: conversation.id,
    })),
  ];
  const choice = await vscode.window.showQuickPick(items, { placeHolder: `Continue an earlier ${agentName} conversation from this workspace, or start a new one`, matchOnDescription: true, ignoreFocusOut: true });
  return choice ? choice.id : undefined;
}

/** This workspace hosted the agent before: continue that conversation? Undefined when dismissed. For a CLI without `multicode conversations`. */
export async function askContinueConversation(provider: AgentProvider): Promise<boolean | undefined> {
  const agentName = provider === "claude" ? "Claude" : "Codex";
  const choice = await vscode.window.showQuickPick([
    { label: `Continue previous ${agentName} conversation`, resume: true },
    { label: "Start a new conversation", resume: false },
  ], { placeHolder: `This workspace hosted a ${agentName} room before`, ignoreFocusOut: true });
  return choice?.resume;
}

async function sendPrompt(c: MultiCodeController): Promise<void> {
  if (c.idle) {
    const action = await notify.info("Join or host a MultiCode room first.", "Host", "Join");
    if (action === "Host") await c.host();
    if (action === "Join") await c.join();
    return;
  }
  const prompt = await vscode.window.showInputBox({ title: "Send a prompt to MultiCode", prompt: "Prompts from all participants run in queue order", ignoreFocusOut: true });
  if (prompt?.trim()) report(await c.actions.prompt(prompt));
}

/** Undo, revert, or accept on the host workspace, confirming first when files would be overwritten. */
export async function workspaceAction(c: MultiCodeController, action: WorkspaceAction): Promise<void> {
  const agent = c.agentProvider === "claude" ? "Claude" : "Codex";
  const undoAuthor = action.action === "undo-turn" ? c.chat.undoAuthor(action.turnId) : undefined;
  const confirmations: Partial<Record<WorkspaceAction["action"], { message: string; detail: string; button: string }>> = {
    "undo-turn": {
      message: undoAuthor ? `Undo the turn ${undoAuthor} prompted?` : `Undo ${agent}'s latest turn?`,
      detail: `Files ${agent} changed in that turn go back to how they were before it. Files someone edited after the turn are left alone. The conversation itself is not rewound; ${agent} is told about the change with the next prompt. To go further back, undo again.`,
      button: "Undo turn",
    },
    rewind: {
      message: "Rewind the files to before this turn?",
      detail: `Files ${agent} changed in this turn and in every later one go back to how they were before it. Files someone edited since are left alone. The conversation itself is not rewound; ${agent} is told about the change with the next prompt.`,
      button: "Rewind",
    },
    "revert-hunk": { message: `Discard this change to ${"path" in action ? action.path : "this file"}?`, detail: "These lines go back to their last committed version on the host, even if they are uncommitted edits that are not from the agent. This cannot be undone.", button: "Discard change" },
    "revert-file": { message: `Discard all changes to ${"path" in action ? action.path : "this file"}?`, detail: "The file goes back to its last committed version on the host, including any uncommitted edits that are not from the agent. This cannot be undone.", button: "Discard changes" },
  };
  const confirmation = confirmations[action.action];
  if (confirmation && await notify.warn(confirmation.message, { modal: true, detail: confirmation.detail }, confirmation.button) !== confirmation.button) return;
  await c.chatAction(c.actions.workspace(action));
}

/**
 * Takes the agent's conversation and the files back to before a prompt's turn, for everyone in the room, then puts the
 * prompt in the message box to edit and send again, as Claude Code's rewind does.
 */
export async function rewindToPrompt(c: MultiCodeController, promptId: string): Promise<void> {
  const prompt = c.chat.rewindablePrompt(promptId);
  if (!prompt) return;
  const agent = c.agentProvider === "claude" ? "Claude" : "Codex";
  const choice = await notify.warn("Rewind to before this prompt?", {
    modal: true,
    detail: `${agent} forgets this prompt and everything after it, for everyone in the room. Files ${agent} changed in this turn and in every later one go back to how they were before it; files someone edited since are left alone. The prompt goes back in your message box, to edit and send again.`,
  }, "Rewind");
  if (choice !== "Rewind") return;
  // Set before sending: the host's own room reports the rewind before the request resolves.
  c.chat.refillAfterRewind(prompt.turnId, prompt.text);
  const result = await c.actions.workspace({ action: "rewind", turnId: prompt.turnId, conversation: true });
  if (!result.ok) c.chat.cancelRefill();
  await c.chatAction(result);
}

export async function openPullRequest(c: MultiCodeController): Promise<void> {
  if (!report(c.actions.host())) return;
  const title = await vscode.window.showInputBox({
    title: "Open a pull request",
    prompt: "Preview the draft, including prompt excerpts and contributor details, before pushing a new branch.",
    placeHolder: "Title (leave empty to use the first prompt)",
    ignoreFocusOut: true,
  });
  if (title === undefined) return;
  // Read once, so the pull request is opened exactly as previewed.
  const credit = setting("mentionMultiCodeInPullRequests", true);
  const preview = report(await c.actions.previewPr(title.trim(), credit));
  if (!preview) return;
  const publish = "Push and Open Draft";
  const choice = await notify.warn(
    `Push a new branch and open a draft against ${preview.base}?`,
    { modal: true, detail: pullRequestPreviewDetail(preview) },
    publish,
  );
  if (choice !== publish) return;
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Opening a pull request…" }, async () => {
    const result = report(await c.actions.pr(title.trim(), preview.previewId, credit));
    if (!result) return;
    if (result.url) {
      if (await notify.info("Opened a draft pull request.", "Open Pull Request")) await vscode.env.openExternal(vscode.Uri.parse(result.url));
      return;
    }
    const choice = await notify.warn(`Pushed ${result.branch}. ${result.note ?? ""}`.trim(), ...(result.compareUrl ? ["Open on GitHub"] : []));
    if (choice && result.compareUrl) await vscode.env.openExternal(vscode.Uri.parse(result.compareUrl));
  });
}

export async function setPromptLimit(c: MultiCodeController): Promise<void> {
  if (!report(c.actions.host())) return;
  const value = await vscode.window.showInputBox({
    title: "Limit prompts per participant",
    prompt: "How many prompts each participant may run in this room. You and reviewers are exempt. Enter off to remove the limit.",
    placeHolder: "10, or off",
    ignoreFocusOut: true,
    validateInput: (text) => /^(\d{1,6}|off|none)$/i.test(text.trim()) ? undefined : "Enter a whole number, or off",
  });
  if (value !== undefined) report(await c.actions.limit(value.trim()));
}

export async function setSpendLimit(c: MultiCodeController): Promise<void> {
  if (!report(c.actions.host())) return;
  const value = await vscode.window.showInputBox({
    title: "Set a spending cap for this room",
    prompt: "Pause the queue once the agent's cost estimate for the whole room reaches this many US dollars. On a plan the estimate is the API-equivalent price. Enter off to remove the cap.",
    placeHolder: "5, 2.50, or off",
    ignoreFocusOut: true,
    validateInput: (text) => { try { parseSpendLimit(text); return undefined; } catch { return "Enter an amount in dollars, such as 5 or 2.50, or off"; } },
  });
  if (value === undefined) return;
  const result = report(await c.actions.spendLimit(value.trim()));
  if (result) void notify.info(result.spendLimitUsd ? `Spending cap: ${describeSpend(usageTotals(result.usage).costUsd ?? 0, result.spendLimitUsd)}. The queue pauses when the room reaches it.` : "No spending cap in this room.");
}

/** The host asks its own process; a participant reads what the welcome and `room.usage` reported. */
async function showUsage(c: MultiCodeController): Promise<void> {
  const hosted = c.state.mode === "join" ? undefined : report(await c.actions.usage());
  if (!hosted && c.state.mode !== "join") return;
  const usageReport = c.chat.usageReport(hosted);
  const { usage, promptLimit, spendLimitUsd } = usageReport;
  if (!usage.length) { void notify.info("No prompts have run in this room yet."); return; }
  const totals = usageTotals(usage);
  await vscode.window.showQuickPick([
    ...usage.map((entry) => ({ label: entry.name, description: describeUsage(entry, promptLimit ?? null) })),
    { label: "Total", description: describeUsage(totals) },
    ...(spendLimitUsd ? [{ label: "Spending cap", description: describeSpend(totals.costUsd ?? 0, spendLimitUsd) }] : []),
  ], { title: promptLimit ? `Usage in this room · limit ${promptCount(promptLimit)} per participant` : "Usage in this room", placeHolder: "Cost is the agent's estimate; on a plan it is the API-equivalent price." });
}

/** Each provider's modes as the picker offers them, its default first. */
const agentModeChoices: Record<AgentProvider, Array<vscode.QuickPickItem & { value: AgentPermissionMode }>> = {
  codex: [
    { label: "Sandboxed", description: "Edits and commands inside Codex's sandbox run without approval; going outside it asks", value: "sandboxed" },
    { label: "Ask before changes", description: "Every edit and command needs approval; approved commands run outside the sandbox", value: "ask" },
    { label: "Auto-edit", description: "Workspace file edits run without approval; commands still ask", value: "auto-edit" },
    { label: "Plan only", description: "Read-only: Codex plans, and file changes and commands are declined", value: "plan" },
  ],
  claude: [
    { label: "Ask before changes", description: "Every edit and command needs approval", value: "ask" },
    { label: "Auto-edit", description: "Workspace file edits run without approval; commands still ask", value: "auto-edit" },
    { label: "Plan only", description: "Read-only until a reviewer approves the plan", value: "plan" },
  ],
};

/**
 * Picks an approval mode: for the room this window hosts, or else the
 * setting new rooms start with (multicode.codexMode or multicode.claudeMode)
 * for the default agent, or for `provider` when given.
 */
async function selectAgentMode(c: MultiCodeController, provider?: AgentProvider): Promise<void> {
  const hosting = c.state.mode === "host" && Boolean(c.state.sessionId) && (!provider || provider === c.agentProvider);
  const agent = hosting ? c.agentProvider : provider ?? setting<AgentProvider>("defaultAgent", "codex");
  const name = agent === "claude" ? "Claude" : "Codex";
  const selected = await vscode.window.showQuickPick(agentModeChoices[agent], { title: "MultiCode: Select Agent Approval Mode", placeHolder: hosting ? `${name} approval mode for this room` : `${name} approval mode for new rooms`, ignoreFocusOut: true });
  if (!selected) return;
  if (hosting) await c.chatAction(c.actions.mode(selected.value));
  else await saveSetting(agent === "claude" ? "claudeMode" : "codexMode", selected.value);
}

/** One explicit choice before anything is copied or a current browser link is replaced. */
export async function copyInvite(c: MultiCodeController): Promise<void> {
  const { roomCode, hostControl: room } = c.state;
  if (c.state.mode !== "host" || !roomCode) {
    void notify.info("Host a room to invite someone.");
    return;
  }
  const current = () => c.state.mode === "host" && room === c.state.hostControl && roomCode === c.state.roomCode;
  const response = room ? await c.actions.viewerInvite("status") : undefined;
  if (!current()) return;
  // Older hosts can still share their regular room invite.
  const status = response?.ok ? response.value : undefined;
  const collaborate = { label: "$(organization) Collaborate", detail: "Join in an editor or terminal to prompt, steer and review changes.", action: "collaborate" } as const;
  const reviewer = { label: "$(shield) Review", detail: "Collaborate, and also approve commands and undo turns. Share only with people you trust.", action: "reviewer" } as const;
  const watch = [
    { label: "$(eye) Watch only", detail: "Read new prompts, replies and activity in a browser for up to one hour.", action: "share" },
    { label: "$(diff) Watch with code", detail: "Also share the latest diff for up to one hour. Earlier edits and secrets may be visible.", action: "share-patches" },
  ] as const;
  const stop = { label: "$(circle-slash) Stop sharing", detail: "Revoke the browser link for everyone.", action: "stop" } as const;
  const replaceReviewer = { label: "$(refresh) Replace reviewer invite", detail: "The current reviewer invite stops working, and people who joined with it lose review rights.", action: "replace-reviewer" } as const;
  const expiry = status?.expires ? " until " + new Date(status.expires).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
  const choice = await vscode.window.showQuickPick([collaborate, ...(c.state.reviewerToken ? [reviewer] : []), ...(status ? watch : []), ...(status?.active ? [stop] : []), ...(c.state.reviewerToken ? [replaceReviewer] : [])], {
    title: "Invite to MultiCode",
    placeHolder: !status ? "Browser sharing is unavailable. Collaborators can prompt the agent."
      : status.active ? "Sharing" + expiry + ". A new browser link revokes the existing link."
      : "Choose what your teammate can do. Keep the invitation private.",
  });
  if (!choice || !current()) return;
  if (choice.action === "collaborate") {
    await vscode.env.clipboard.writeText(inviteShareText(roomCode));
    void notify.info("Collaborator invite copied. Anyone with this invite can prompt the agent.");
    return;
  }
  if (choice.action === "reviewer") {
    await copyReviewerInvite(c);
    return;
  }
  if (choice.action === "replace-reviewer") {
    await replaceReviewerInvite(c);
    return;
  }
  if (!status) return;
  const result = report(await c.actions.viewerInvite(choice.action));
  if (!result || !current()) return;
  if (!result.active) {
    void notify.info("Browser sharing stopped.");
  } else if (result.url) {
    try {
      await vscode.env.clipboard.writeText(result.url);
      const scope = choice.action === "share-patches" ? "Browser link with code copied." : "Read-only browser link copied.";
      void notify.info(scope + " To revoke it, choose Invite → Stop sharing.");
    } catch {
      void notify.error("Could not copy the link. Choose Invite → Stop sharing to revoke it.");
    }
  }
}

/**
 * The room's conversation as a read-only HTML file: what to include, then where, then the host writes it. Reasoning,
 * command output and approval details never go in, and secrets that look like keys are redacted (the CLI's share-document.ts).
 */
export async function saveTranscript(c: MultiCodeController): Promise<void> {
  const { roomCode } = c.state;
  if (c.state.mode !== "host" || !roomCode) {
    void notify.info("Host a room to save its transcript.");
    return;
  }
  const choices = [
    { label: "$(comment-discussion) Conversation", detail: "Prompts, replies, commands and approvals, with names and times. Reasoning and command output are left out.", patches: false, anonymize: false },
    { label: "$(diff) Conversation and code", detail: "Also the latest diff, which may contain private code.", patches: true, anonymize: false },
    { label: "$(person) Conversation without names", detail: "People are shown as Host, Participant 1, Participant 2…", patches: false, anonymize: true },
  ];
  const choice = await vscode.window.showQuickPick(choices, { title: "Save Read-Only Transcript", placeHolder: "Anyone with the file can read it, and it can't be revoked." });
  if (!choice || c.state.roomCode !== roomCode) return;
  const day = new Date().toISOString().slice(0, 10);
  // `roomCode` is the whole invite: only its public part may go into the name of a file made to be shared.
  const publicCode = roomCode.split(".")[0] as string;
  const target = await vscode.window.showSaveDialog({
    title: "Save Read-Only Transcript",
    saveLabel: "Save Transcript",
    defaultUri: vscode.Uri.file(path.join(homedir(), "Downloads", `multicode-${publicCode}-${day}.html`)),
    filters: { HTML: ["html"] },
  });
  if (!target || c.state.roomCode !== roomCode) return;
  if (target.scheme !== "file") {
    void notify.warn("Choose a file on this computer: the room's host writes the transcript.");
    return;
  }
  const file = /\.html$/i.test(target.fsPath) ? target.fsPath : `${target.fsPath}.html`;
  const result = report(await c.actions.shareExport(file, choice));
  if (!result) return;
  const missing = result.truncated ? " Earlier activity is not included: the room keeps only its most recent conversation." : "";
  const action = await notify.info(`Saved a read-only transcript.${missing} Anyone with the file can read it; check it before you share it.`, "Open", "Reveal");
  if (action === "Open") await vscode.env.openExternal(vscode.Uri.file(result.path));
  else if (action === "Reveal") await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(result.path));
}

/** The host's reviewer invite: whoever joins with it can also approve commands and undo turns. */
async function copyReviewerInvite(c: MultiCodeController): Promise<void> {
  const invite = report(await c.actions.reviewerInvite());
  if (!invite) return;
  await vscode.env.clipboard.writeText(inviteShareText(invite));
  void notify.warn("Reviewer invite copied. Whoever joins with it can approve commands and undo turns, so share it only with people you trust.");
}

/** A new reviewer invite, after a confirmation: whoever joined with the old one stops being a reviewer when they next connect. */
async function replaceReviewerInvite(c: MultiCodeController): Promise<void> {
  const replace = "Replace Invite";
  const choice = await notify.warn("Replace the reviewer invite?", { modal: true, detail: "People who joined with the current reviewer invite lose their review rights, and it no longer works. The new invite is copied for you to share." }, replace);
  if (choice !== replace) return;
  const invite = report(await c.actions.reviewerInvite(true));
  if (!invite) return;
  await vscode.env.clipboard.writeText(inviteShareText(invite));
  void notify.warn("Replaced the reviewer invite and copied the new one. Share it only with people you trust to approve commands.");
}

/** Someone the host may hand the room to: one connection, with its MultiCode version when its client says. */
export interface HandoffCandidate { id: string; name: string; joinedAt?: string; version?: string }

/** "here since 10:32": what a host can check a name against, which anyone can choose. */
function hereSince(joinedAt: string | undefined): string {
  const joined = new Date(joinedAt ?? "");
  return Number.isNaN(joined.getTime()) ? "" : `here since ${joined.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

/** The people to hand the room to, for the picker: one entry per connection, those under one name told apart. */
export function handoffTargetItems(candidates: readonly HandoffCandidate[]): Array<vscode.QuickPickItem & { candidate: HandoffCandidate }> {
  const count = new Map<string, number>();
  for (const { name } of candidates) count.set(nameLook(name), (count.get(nameLook(name)) ?? 0) + 1);
  const seen = new Map<string, number>();
  return candidates.map((candidate) => {
    const key = nameLook(candidate.name), many = (count.get(key) ?? 0) > 1, index = (seen.get(key) ?? 0) + 1;
    seen.set(key, index);
    // A name is the person's own text: $(name) in it must not render as an icon.
    const label = candidate.name.replaceAll("$(", "$\u200b(");
    const description = [candidate.version ? `MultiCode ${candidate.version}` : "", many ? `connection ${index} of ${count.get(key)}` : "", hereSince(candidate.joinedAt), `id ${shortParticipantId(candidate.id)}`].filter(Boolean).join(" · ");
    return { label, description, candidate };
  });
}

/**
 * What the new host's agent gets: Claude's whole conversation or a summary, the person's choice; Codex's is always a
 * summary, said rather than asked. Undefined when dismissed.
 */
export async function pickHandoffConversation(provider: AgentProvider, name: string): Promise<"transcript" | "summary" | undefined> {
  if (provider !== "claude") return "summary";
  const choice = await vscode.window.showQuickPick([
    { label: "Full conversation", description: "Claude carries on the same conversation", detail: "Everything the agent read on this machine goes too, file contents and command output included.", conversation: "transcript" as const },
    { label: "Summary", description: "Claude starts a new conversation", detail: "The prompts and the agent's answers, as text. Tool calls and their output stay here.", conversation: "summary" as const },
  ], { title: `Hand the room to ${name}`, placeHolder: `What ${name}'s Claude gets`, ignoreFocusOut: true });
  return choice?.conversation;
}

/** The confirmation before the offer goes out: what happens, to whom, and what goes with the room. */
export function handoffConfirmation(name: string, provider: AgentProvider, conversation: "transcript" | "summary", since = ""): { message: string; detail: string } {
  const agent = provider === "claude" ? "Claude" : "Codex";
  const gets = provider === "claude"
    ? conversation === "transcript" ? `${name}'s Claude carries on the full conversation, which holds everything the agent read on this machine, file contents and command output included.` : `${name}'s Claude starts a new conversation with a summary of this one: the prompts and the agent's answers, as text.`
    : `Codex conversations can't move to another machine yet, so ${name}'s Codex starts a new conversation with a summary of this one: the prompts and the agent's answers, as text.`;
  return {
    message: `Hand the room to ${name}?`,
    detail: [
      `${name} hosts the room from then on, from their own clean checkout of this repository, and its ${agent} agent runs on their account and bills to them. They accept or decline the offer first.`,
      `This is the ${name} who is ${since || "in the room now"}. Anyone with an invite can use any name, so be sure it's them: they get the files, the conversation and control of the room.`,
      gets,
      "The room's changes go to them as uncommitted changes on a new branch; this checkout keeps its copy. Sensitive files stay here, and their checkout keeps its own agent and editor settings, hooks and CI.",
      "Until it's done, prompts wait in the queue and no one changes files or settings. If it fails once the room itself is on its way, the room pauses here rather than carry on in two places; resume it here if they don't have it.",
      `${name} needs MultiCode 0.7.0 or newer in a terminal, or this version of the VS Code extension. The room must use a relay.`,
    ].join("\n\n"),
  };
}

/** Host: offer the room to someone here; `participantIds` (one person's connections, from the People panel) skips asking whom. */
export async function handOffRoom(c: MultiCodeController, participantIds?: readonly string[]): Promise<void> {
  if (!report(c.actions.host())) return;
  const pending = c.state.handoff;
  if (pending) {
    const choice = await notify.info(`The room is already being handed to ${pending.name}.`, "Cancel Handoff");
    if (choice) await cancelHandoff(c);
    return;
  }
  const candidates = c.chat.handoffCandidates().filter((candidate) => !participantIds?.length || participantIds.includes(candidate.id));
  if (!candidates.length) { void notify.info(participantIds?.length ? "They aren't in the room anymore." : "There's no one else in the room to hand it to."); return; }
  const items = handoffTargetItems(candidates);
  const target = items.length === 1 && participantIds?.length ? items[0]?.candidate
    : (await vscode.window.showQuickPick(items, { title: "Hand Off Room", placeHolder: "Who hosts it from now on. They need to be a participant, not a viewer, on a MultiCode that can take a room over.", ignoreFocusOut: true }))?.candidate;
  if (!target) return;
  const name = plainNotice(target.name);
  const conversation = await pickHandoffConversation(c.agentProvider, name);
  if (!conversation) return;
  const { message, detail } = handoffConfirmation(name, c.agentProvider, conversation, hereSince(target.joinedAt));
  if (await notify.warn(message, { modal: true, detail }, "Hand Off Room") !== "Hand Off Room") return;
  const result = report(await c.actions.transfer(target.id, conversation));
  if (!result) return;
  c.handoffOffered(result.participant);
  const choice = await notify.info(`Offered the room to ${result.participant}. They accept or decline it; the room says how it goes.`, "Cancel Handoff");
  if (choice) await cancelHandoff(c);
}

/** Host: stop the handoff under way, until the new host has the room. The room says that it was cancelled. */
export async function cancelHandoff(c: MultiCodeController): Promise<void> {
  const result = report(await c.actions.cancelTransfer());
  if (result && !result.cancelled) void notify.info("There's no handoff to cancel, or the new host may already have the room.");
}

/**
 * Where to take a room over: one of this window's folders, or another chosen on disk. It must be a clean checkout of
 * the room's repository; `multicode receive-handoff` checks that before answering. Undefined when dismissed.
 */
export async function pickHandoffCheckout(folders: readonly string[], from: string): Promise<string | undefined> {
  const browse = { label: "$(folder-opened) Choose a folder…", folder: undefined };
  const items = [...folders.map((folder) => ({ label: `$(repo) ${path.basename(folder)}`, description: folder, folder })), browse];
  const picked = folders.length ? await vscode.window.showQuickPick(items, { title: `Take over the room from ${from}`, placeHolder: "Your own clean checkout of the room's repository", ignoreFocusOut: true }) : browse;
  if (!picked) return undefined;
  if (picked.folder) return picked.folder;
  const chosen = await vscode.window.showOpenDialog({ title: "Choose your clean checkout of the room's repository", openLabel: "Take Over Here", canSelectFiles: false, canSelectFolders: true, canSelectMany: false });
  const folder = chosen?.[0];
  if (folder && folder.scheme !== "file") { void notify.warn("Choose a folder on this computer: the room runs here."); return undefined; }
  return folder?.fsPath;
}

/** Drop every command someone allowed "for this session", so each asks again. */
async function revokeSessionGrants(c: MultiCodeController): Promise<void> {
  const result = report(await c.actions.revokeGrants());
  if (result && !result.revoked) void notify.info("No commands are allowed for this session.");
}

/** Start queued prompts again after the agent's usage limit paused the queue. */
async function resumeQueue(c: MultiCodeController): Promise<void> {
  const result = report(await c.actions.resumeQueue());
  if (result && !result.resumed && result.reason) void notify.info(result.reason);
}

/** Let newcomers prompt again after the host took someone's prompter role away. */
export async function allowNewcomers(c: MultiCodeController): Promise<void> {
  const result = report(await c.actions.allowNewcomers());
  if (result) void notify.info(result.allowed ? "Newcomers can prompt again. Whoever you stopped from prompting still can't, but could rejoin as someone new." : "Newcomers can already prompt.");
}

/**
 * Check Setup. In a folder that is not trusted, doctor runs from the home
 * directory with --no-repository, so neither git nor the agent runs in the
 * folder: git status would run filter drivers from the folder's own .git.
 */
export async function doctor(c: MultiCodeController, provider = setting<AgentProvider>("defaultAgent", "codex")): Promise<void> {
  // The output also holds a live room's log: keep it, and set this run apart instead.
  if (c.idle) c.output.clear();
  else c.output.appendLine(`\n──── MultiCode: Check Setup (${new Date().toLocaleTimeString()}) ────`);
  c.output.show(true);
  const trusted = vscode.workspace.isTrusted;
  const { args: authArgs, credentials } = await c.signIn.doctorLaunch(provider);
  c.output.appendLine(`$ multicode doctor --agent ${provider}${trusted ? "" : " --no-repository"}\n`);
  if (!trusted) c.output.appendLine(`This folder is not trusted, so the repository${provider === "codex" ? " and Codex sandbox" : ""} checks are skipped. Trust the folder and run Check Setup again to include them.\n`);
  let command: CliCommand;
  try {
    command = c.cli.command();
  } catch (error) {
    c.reportLaunchError(error instanceof Error ? error : new Error(String(error)));
    return;
  }
  const configuredExecutable = agentExecutable(provider);
  const args = [...command.prefixArgs, "doctor", "--agent", provider, ...authArgs, ...(configuredExecutable ? ["--agent-executable", configuredExecutable] : []), ...(trusted ? [] : ["--no-repository"])];
  const child = spawn(command.executable, args, { cwd: trusted ? c.workspaceDirectory() : homedir(), env: c.cli.environment(credentials) });
  child.stdout.on("data", (data: Buffer) => c.output.append(data.toString()));
  child.stderr.on("data", (data: Buffer) => c.output.append(data.toString()));
  child.once("error", (error) => c.reportLaunchError(error));
  child.once("close", (code) => c.output.appendLine(`\nMultiCode doctor exited with code ${code ?? "unknown"}.`));
}
