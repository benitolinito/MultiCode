import { execFile, spawn, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import * as vscode from "vscode";
import { AgentSignIn, claudeAuthLabel } from "./agent-sign-in.js";
import { hostApprovalCliArgs } from "./approval.js";
import { MultiCodeChatView } from "./chat-view.js";
import { agentExecutable, MultiCodeCli, noticeWorkspaceExecutables, type AgentCredentials } from "./cli.js";
import { CollaborationBridge, type SynchronizedWorkspace } from "./collaboration.js";
import { inviteShareText } from "./invite.js";
import { parseWorkspaceFileReference, selectionLines } from "./file-link.js";
import { hostPromptFallbackArgs } from "./host-prompt.js";
import { hostingRepositoryWarning, resolveHostingDirectory } from "./host-workspace.js";
import { buildWorkspaceHandoff, readWorkspaceHandoffs, withWorkspaceHandoff, workspaceHandoffId, workspaceHandoffsKey, workspaceHandoffSecretKey, type WorkspaceHandoff } from "./workspace-handoff.js";
import { shouldOpenAsSoleWorkspaceRoot } from "./workspace-root.js";
import { ensureTrustedToHost, mirrorTrustNotice } from "./workspace-trust.js";
import { describeUsage, parseInvite, parseSessionStatusEvent, promptCount, publicRelayUrl, sessionStatusFdEnv, usageTotals } from "@multicode/protocol";
import type { AgentInputAnswers, AgentPermissionMode, AgentProvider, ApprovalDecision, ParticipantUsage, RoomAlert, SessionStatusEvent, WorkspaceAction } from "@multicode/protocol";
import { inspectManagedRoomWorktree, inspectRepository } from "@multicode/workspace";

type SessionMode = "host" | "join";
const conversationKey = (provider: AgentProvider, workspace: string) => `multicode.${provider}-conversation.${workspaceHandoffId(workspace)}`;
/** Set once the participant has been told that a shared mirror needs no trust. */
const mirrorTrustNoticeKey = "multicode.mirrorTrustNoticeShown";
class MultiCodeController implements vscode.Disposable {
  private readonly output = vscode.window.createOutputChannel("MultiCode");
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 25);
  private process: ChildProcess | undefined;
  private mode: SessionMode | undefined;
  private roomCode: string | undefined;
  private roomWorkspace: string | undefined;
  private roomSessionId: string | undefined;
  private stopping = false;
  private agentProvider: AgentProvider = "codex";
  private reviewerGrantPending = false;
  /** The host's reviewer invite, for its own client and "Copy reviewer invite". */
  private reviewerToken: string | undefined;
  /** Why a `--resume-room-only` host started nothing. */
  private resumeFailure: string | undefined;
  /** Keeps the host room's handoff marked alive, so a reload can tell a room it just paused from an old one. */
  private aliveTimer: ReturnType<typeof setInterval> | undefined;
  readonly chat: MultiCodeChatView;
  private roomWorkspaceReady = false;
  private pendingCollaboration: { relay: string; token: string; name: string; role: "viewer" | "participant" } | undefined;
  private activeCollaboration: { relay: string; token: string; name: string; role: "viewer" | "participant" } | undefined;
  private readonly collaboration: CollaborationBridge;
  private readonly cli: MultiCodeCli;
  readonly signIn: AgentSignIn;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.cli = new MultiCodeCli(context.extensionPath, this.output, [context.globalStorageUri.fsPath]);
    this.signIn = new AgentSignIn(context, this.cli, this.output, () => this.workspaceDirectory(false));
    this.chat = new MultiCodeChatView(context.extensionUri, {
      back: () => this.backToStart(),
      host: () => this.host(),
      join: (token) => this.join(token),
      stop: () => this.stop(),
      openPullRequest: () => this.openPullRequest(),
      setPromptLimit: () => this.setPromptLimit(),
      submit: (text, settings) => this.submitPrompt(text, settings),
      updateAgentSettings: (model, effort) => this.updateAgentSettings(model, effort),
      updateQueuedPrompt: (promptId, text, settings) => this.updateQueuedPrompt(promptId, text, settings),
      removeQueuedPrompt: (promptId) => this.removeQueuedPrompt(promptId),
      steerQueuedPrompt: (promptId) => this.steerQueuedPrompt(promptId),
      setAgentMode: (mode) => this.setAgentMode(mode),
      setRole: (participantIds, capability, grant) => this.setRole(participantIds, capability, grant),
      interrupt: () => this.interruptTurn(),
      undoTurn: (turnId) => this.workspaceAction({ action: "undo-turn", turnId }),
      revertFile: (file) => this.workspaceAction({ action: "revert-file", path: file }),
      acceptFile: (file) => this.workspaceAction({ action: "accept-file", path: file }),
      searchFiles: (query) => this.searchWorkspaceFiles(query),
      approve: (requestId, decision, options) => this.resolveApproval(requestId, decision, options),
      answer: (requestId, answers) => this.resolveInput(requestId, answers),
      copyInvite: () => this.copyInvite(),
      openOutput: () => this.openOutput(),
      reviewChanges: () => this.reviewChanges(),
      openChangedFile: (file) => this.openChangedFile(file),
      openWorkspaceFile: (reference) => this.openWorkspaceFile(reference),
    });
    this.collaboration = new CollaborationBridge((message) => {
      if (message.type === "agent.config") {
        this.agentProvider = message.config.provider;
        void this.updateWorkspaceHandoffProvider(message.config.provider);
      }
      if (message.type === "room.welcome" && this.mode === "host") {
        const self = message.participants.find((participant) => participant.id === message.selfId);
        if (self && !self.capabilities.includes("reviewer")) void this.grantHostReviewer(self.id);
      }
      const alert = this.chat.alertFor(message);
      this.chat.handle(message);
      if (alert) this.notify(alert);
      if (message.type === "agent.event" && message.event.type === "turn.completed") {
        void vscode.commands.executeCommand("git.refresh");
      }
    }, (turnId, revision, diff) => this.chat.previewWorkspaceDiff(turnId, revision, diff),
    (workspace) => this.workspaceSynchronized(workspace), context.globalStorageUri.fsPath,
    (event, details) => this.output.appendLine(`[${new Date().toISOString()}] ${event} ${JSON.stringify(details)}`),
    (message, info) => this.handleFatalRoomError(message, info?.outdated === true));
    this.status.name = "MultiCode";
    this.status.command = "multicode.host";
    this.setIdle();
    this.status.show();
    this.context.subscriptions.push(this.collaboration.onDidChangeStatus((status) => {
      if (!this.roomWorkspaceReady) return;
      this.status.text = status === "connected" ? `$(people) MultiCode: ${this.roomCode?.slice(0, 11) ?? "connected"}` : `$(sync~spin) MultiCode: ${status}`;
    }));
  }

  async host(): Promise<void> {
    if (!this.ensureIdle()) return;
    if (!await this.trustedToHost()) return;
    await this.refreshAuthor();
    await this.signIn.migrateClaudeAuthentication();
    const workspaceDirectory = this.workspaceDirectory();
    if (!workspaceDirectory) return;
    const cwd = await this.ensureDirectWorkspace(workspaceDirectory);
    if (!cwd) return;

    try {
      const warning = hostingRepositoryWarning(await inspectRepository(cwd));
      if (warning) {
        await vscode.window.showWarningMessage(warning, { modal: true });
        return;
      }
    } catch {
      // Let the CLI surface its more specific repository validation error.
    }

    const config = vscode.workspace.getConfiguration("multicode");
    const configuredProvider = config.get<AgentProvider>("defaultAgent", "codex");
    const providers = [
      { label: "Codex", description: "OpenAI Codex app-server", provider: "codex" as const },
      { label: "Claude", description: "Claude CLI (experimental)", provider: "claude" as const },
    ];
    providers.sort((left, right) => Number(right.provider === configuredProvider) - Number(left.provider === configuredProvider));
    const selection = await vscode.window.showQuickPick(providers, { placeHolder: "Choose the coding agent for this room", ignoreFocusOut: true });
    if (!selection) return;
    this.agentProvider = selection.provider;
    const launch = await this.signIn.prepareHost(selection.provider, agentExecutable(selection.provider));
    if (!launch) return;
    const args = this.hostArguments(selection.provider, launch.claudeAuth);
    if (this.context.workspaceState.get<boolean>(conversationKey(selection.provider, cwd))) {
      const agentName = selection.provider === "claude" ? "Claude" : "Codex";
      const choice = await vscode.window.showQuickPick([
        { label: `Continue previous ${agentName} conversation`, resume: true },
        { label: "Start a new conversation", resume: false },
      ], { placeHolder: `This workspace hosted a ${agentName} room before`, ignoreFocusOut: true });
      if (!choice) return;
      // --resume-claude also works with a custom MultiCode executable that predates --resume.
      if (choice.resume) args.push(selection.provider === "claude" ? "--resume-claude" : "--resume");
    }
    await this.context.workspaceState.update(conversationKey(selection.provider, cwd), true);
    this.startSession("host", args, cwd, {
      credentials: launch.credentials,
      ...(selection.provider === "claude" ? { tooltip: `Open MultiCode output\nClaude authentication: ${claudeAuthLabel(launch.claudeAuth)}` } : {}),
    });
  }

  /** Hosting runs an agent on this folder, so it needs Workspace Trust; joining and viewing work in Restricted Mode. */
  private trustedToHost(): Promise<boolean> {
    return ensureTrustedToHost({
      isTrusted: vscode.workspace.isTrusted,
      showWarningMessage: (message, options, ...items) => vscode.window.showWarningMessage(message, options, ...items),
      executeCommand: (command) => vscode.commands.executeCommand(command),
    });
  }

  /** `multicode host` arguments from the settings; the caller adds any resume flags. */
  private hostArguments(provider: AgentProvider, claudeAuth: string | undefined, name?: string): string[] {
    const config = vscode.workspace.getConfiguration("multicode");
    const args = ["host", "--agent", provider, "--name", name ?? (config.get<string>("displayName")?.trim() || this.defaultName())];
    if (provider === "claude") {
      args.push("--claude-auth", claudeAuth ?? "api-key");
      const claudeMode = config.get<AgentPermissionMode>("claudeMode", "ask");
      if (claudeMode !== "ask") args.push("--claude-mode", claudeMode);
      if (config.get<boolean>("claudeProjectSettings", false)) args.push("--claude-project-settings");
    }
    const providerExecutable = agentExecutable(provider);
    if (providerExecutable) args.push("--agent-executable", providerExecutable);
    const relay = config.get<string>("relayUrl")?.trim();
    if (relay) args.push("--relay", relay);
    const promptLimit = config.get<number>("promptLimit", 0);
    if (Number.isInteger(promptLimit) && promptLimit > 0) args.push("--prompt-limit", String(promptLimit));
    return args;
  }

  /**
   * After a window reload (or a VS Code restart) the host process is gone, but
   * its room is paused, not ended: the relay keeps it open for 10 minutes. A
   * room this window was hosting moments ago comes back by itself; an older one
   * is offered, without a dialog in the way.
   */
  private async resumeHostedRoom(handoff: WorkspaceHandoff, workspace: string): Promise<void> {
    const age = Date.now() - handoff.updatedAt;
    if (age > 11 * 60_000) { await this.forgetWorkspaceHandoff(workspace); return; }
    if (!await this.trustedToHost()) return;
    if (age > 90_000) {
      const choice = await vscode.window.showInformationMessage(`Your MultiCode room ${handoff.roomLabel} is paused. It stays open for participants for up to 10 minutes.`, "Resume Room", "End Room");
      if (choice === "End Room") {
        await this.forgetWorkspaceHandoff(workspace);
        await this.cli.run(["end"], workspace).catch((error: unknown) => this.output.appendLine(`Could not end the paused room: ${error instanceof Error ? error.message : String(error)}`));
        return;
      }
      if (choice !== "Resume Room" || this.process) return;
    }
    const provider = handoff.provider ?? "codex";
    const launch = await this.signIn.prepareHost(provider, agentExecutable(provider));
    if (!launch || this.process) return;
    this.agentProvider = provider;
    this.roomCode = undefined;
    this.startSession("host", [...this.hostArguments(provider, launch.claudeAuth, handoff.name), "--resume", "--resume-room-only"], workspace, { credentials: launch.credentials });
  }

  async restoreWorkspaceSession(): Promise<void> {
    if (this.process || this.roomWorkspaceReady) return;
    const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspace) return;
    const handoffs = this.storedWorkspaceHandoffs();
    const handoff = handoffs[workspaceHandoffId(workspace)];
    if (!handoff || path.resolve(handoff.workspace) !== path.resolve(workspace)) return;
    if (handoff.mode === "host") { await this.resumeHostedRoom(handoff, workspace); return; }
    const token = await this.context.secrets.get(workspaceHandoffSecretKey(workspace));
    if (!token || !this.validRoomToken(token)) return;

    this.mode = handoff.mode;
    this.agentProvider = handoff.provider ?? "codex";
    this.roomCode = token;
    this.roomWorkspace = workspace;
    this.roomSessionId = handoff.roomId;
    this.roomWorkspaceReady = true;
    this.chat.start(handoff.mode, handoff.roomLabel);
    this.chat.ready(handoff.roomLabel);
    this.status.text = `$(people) MultiCode: ${handoff.roomLabel}`;
    this.status.tooltip = "Click to send a prompt";
    this.status.command = "multicode.sendPrompt";
    void vscode.commands.executeCommand("setContext", "multicode.connected", true);
    const name = handoff.name ?? (vscode.workspace.getConfiguration("multicode").get<string>("displayName")?.trim() || this.defaultName());
    this.activeCollaboration = { relay: handoff.relay, token, name, role: handoff.role };
    this.collaboration.connect(handoff.relay, token, name, { role: handoff.role });
    this.openChat();
  }

  async join(providedToken?: string): Promise<void> {
    if (!this.ensureIdle()) return;
    await this.refreshAuthor();
    const cwd = this.workspaceDirectory(false);
    const code = providedToken ?? await vscode.window.showInputBox({
        title: "Join a MultiCode room",
        prompt: "Paste the room token shared by the host",
        placeHolder: "K7MNP-4XQ2R.<room-secret>",
        ignoreFocusOut: true,
        validateInput: (value) => this.validRoomToken(value) ? undefined : "Paste the complete MultiCode room token",
    });
    if (!code) return;
    if (!this.validRoomToken(code)) {
      void vscode.window.showErrorMessage("Paste the complete MultiCode room token.");
      return;
    }
    const config = vscode.workspace.getConfiguration("multicode");
    const name = config.get<string>("displayName")?.trim() || this.defaultName();
    const relay = config.get<string>("relayUrl")?.trim();
    const invite = code.trim(); const args = ["join", invite, "--name", name];
    args.push("--bootstrap-only");
    if (relay) args.push("--relay", relay);
    this.roomCode = code.trim();
    this.startSession("join", args, cwd);
    const parsed = parseInvite(invite, relay || publicRelayUrl);
    this.pendingCollaboration = { relay: parsed.baseUrl, token: `${parsed.code}.${parsed.secret}${parsed.reviewerSecret ? `.${parsed.reviewerSecret}` : ""}`, name, role: "participant" };
  }

  async sendPrompt(): Promise<void> {
    if (!this.process && !this.roomWorkspaceReady) {
      const action = await vscode.window.showInformationMessage("Join or host a MultiCode room first.", "Host", "Join");
      if (action === "Host") await this.host();
      if (action === "Join") await this.join();
      return;
    }
    const prompt = await vscode.window.showInputBox({
      title: "Send a prompt to MultiCode",
      prompt: "Prompts from all participants run in queue order",
      ignoreFocusOut: true,
    });
    if (prompt?.trim()) await this.submitPrompt(prompt);
  }

  async submitPrompt(text: string, settings: { model?: string; effort?: string } = {}): Promise<void> {
    const prompt = text.trim();
    if (!prompt) return;
    if (this.roomWorkspaceReady && this.collaboration.sendPrompt(prompt, settings)) return;
    // Never write the prompt to the child's stdin: there it would be split into
    // lines and read as host slash commands. The host's `multicode prompt`
    // sends it over IPC as one prompt. Model and effort are not carried.
    if (this.mode !== "host" || !this.roomWorkspace || !this.roomSessionId) {
      void vscode.window.showWarningMessage("MultiCode is reconnecting; the prompt was not sent.");
      return;
    }
    try {
      await this.cli.run(hostPromptFallbackArgs(this.roomSessionId, prompt), this.roomWorkspace);
    } catch (error) {
      void vscode.window.showWarningMessage(`MultiCode could not send the prompt: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  updateAgentSettings(model: string, effort: string): void {
    if (this.collaboration.updateAgentSettings(model, effort)) return;
    void vscode.window.showWarningMessage("MultiCode is reconnecting; the shared agent settings were not updated.");
  }

  updateQueuedPrompt(promptId: string, text: string, settings: { model?: string; effort?: string } = {}): void {
    if (text.trim() && this.collaboration.updateQueuedPrompt(promptId, text.trim(), settings)) return;
    void vscode.window.showWarningMessage("MultiCode is reconnecting; the queued prompt was not updated.");
  }

  removeQueuedPrompt(promptId: string): void {
    if (this.collaboration.removeQueuedPrompt(promptId)) return;
    void vscode.window.showWarningMessage("MultiCode is reconnecting; the queued prompt was not removed.");
  }

  steerQueuedPrompt(promptId: string): void {
    if (this.collaboration.steerQueuedPrompt(promptId)) return;
    void vscode.window.showWarningMessage("MultiCode is reconnecting; the steer was not sent.");
  }

  /** `acknowledgeTruncated` goes to a remote host only: the host's own approval goes through its trusted CLI and needs none. */
  async resolveApproval(requestId: string | number, decision: ApprovalDecision, options: { acknowledgeTruncated?: true } = {}): Promise<void> {
    if (this.mode === "host" && this.roomWorkspace) {
      await this.cli.run(hostApprovalCliArgs(this.roomSessionId, requestId, decision), this.roomWorkspace);
      return;
    }
    if (this.collaboration.resolveApproval(requestId, decision, options)) return;
    throw new Error("MultiCode is reconnecting; the approval was not sent");
  }

  async resolveInput(requestId: string, answers: AgentInputAnswers | null): Promise<void> {
    if (this.mode === "host" && this.roomWorkspace) {
      await this.cli.run(["answer", requestId, answers === null ? "cancel" : JSON.stringify(answers), ...(this.roomSessionId ? ["--session", this.roomSessionId] : [])], this.roomWorkspace);
      return;
    }
    if (this.collaboration.resolveInput(requestId, answers)) return;
    throw new Error("MultiCode is reconnecting; the answer was not sent");
  }

  async interruptTurn(): Promise<void> {
    if (this.mode === "host" && this.roomWorkspace && this.roomSessionId) {
      await this.cli.run(["interrupt", "--session", this.roomSessionId], this.roomWorkspace);
      return;
    }
    if (!this.collaboration.requestInterrupt()) void vscode.window.showWarningMessage("MultiCode is reconnecting; the stop request was not sent.");
  }

  /** Undo, revert, or accept on the host workspace, confirming first when files would be overwritten. */
  async workspaceAction(action: WorkspaceAction): Promise<void> {
    const agent = this.agentProvider === "claude" ? "Claude" : "Codex";
    const undoAuthor = action.action === "undo-turn" ? this.chat.undoAuthor(action.turnId) : undefined;
    const confirmations: Partial<Record<WorkspaceAction["action"], { message: string; detail: string; button: string }>> = {
      "undo-turn": {
        message: undoAuthor ? `Undo the turn ${undoAuthor} prompted?` : `Undo ${agent}'s latest turn?`,
        detail: `Files ${agent} changed in that turn go back to how they were before it. Files someone edited after the turn are left alone, and the conversation itself is not rewound. To go further back, undo again.`,
        button: "Undo turn",
      },
      "revert-file": { message: `Discard all changes to ${"path" in action ? action.path : "this file"}?`, detail: "The file goes back to its last committed version on the host, including any uncommitted edits that are not from the agent. This cannot be undone.", button: "Discard changes" },
    };
    const confirmation = confirmations[action.action];
    if (confirmation && await vscode.window.showWarningMessage(confirmation.message, { modal: true, detail: confirmation.detail }, confirmation.button) !== confirmation.button) return;
    if (this.mode === "host" && this.roomWorkspace && this.roomSessionId) {
      const args = action.action === "undo-turn" ? ["undo", "--turn", action.turnId] : [action.action === "revert-file" ? "revert" : "accept", action.path];
      await this.cli.run([...args, "--session", this.roomSessionId], this.roomWorkspace);
      return;
    }
    if (!this.collaboration.sendWorkspaceAction(action)) void vscode.window.showWarningMessage("MultiCode is reconnecting; the request was not sent.");
  }

  /** Shows a notification for something that needs this person, unless they are already looking at the room. */
  private notify(alert: RoomAlert): void {
    if (!vscode.workspace.getConfiguration("multicode").get<boolean>("notifications", true)) return;
    if (vscode.window.state.focused && this.chat.visible) return;
    const show = alert.kind === "approval" || alert.kind === "question" ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
    void show(alert.text, "Open MultiCode").then((choice) => { if (choice) this.openChat(); });
  }

  /** The git identity sent to the host for co-author credit, unless the person turned it off. */
  private async refreshAuthor(): Promise<void> {
    if (!vscode.workspace.getConfiguration("multicode").get<boolean>("creditInPullRequests", true)) { this.collaboration.setAuthor(undefined); return; }
    const cwd = this.workspaceDirectory(false);
    const read = (key: string) => new Promise<string>((resolve) => execFile("git", ["config", key], { cwd, timeout: 5_000 }, (error, stdout) => resolve(error ? "" : String(stdout).trim())));
    const [name, email] = await Promise.all([read("user.name"), read("user.email")]);
    this.collaboration.setAuthor(name && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) ? { name: name.slice(0, 128), email: email.slice(0, 256) } : undefined);
  }

  private hostSession(): { workspace: string; session: string } | undefined {
    if (this.mode !== "host" || !this.roomWorkspace || !this.roomSessionId) {
      void vscode.window.showWarningMessage("Only the host can do that, while their room is running.");
      return undefined;
    }
    return { workspace: this.roomWorkspace, session: this.roomSessionId };
  }

  async openPullRequest(): Promise<void> {
    const host = this.hostSession();
    if (!host) return;
    const title = await vscode.window.showInputBox({
      title: "Open a pull request",
      prompt: "Commits the room's changes to a new branch, pushes it, and opens a draft pull request that lists the room's prompts and credits everyone who prompted. Your working tree is left as it is.",
      placeHolder: "Title (leave empty to use the first prompt)",
      ignoreFocusOut: true,
    });
    if (title === undefined) return;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Opening a pull request…" }, async () => {
      try {
        const output = await this.cli.run(["pr", "--json", ...(title.trim() ? ["--title", title.trim()] : []), "--session", host.session], host.workspace);
        const result = JSON.parse(output.trim().split("\n").at(-1) ?? "{}") as { url?: string; compareUrl?: string; note?: string; branch?: string };
        if (result.url) {
          const choice = await vscode.window.showInformationMessage("Opened a draft pull request.", "Open Pull Request");
          if (choice) await vscode.env.openExternal(vscode.Uri.parse(result.url));
        } else {
          const choice = await vscode.window.showWarningMessage(`Pushed ${result.branch ?? "the branch"}. ${result.note ?? ""}`.trim(), ...(result.compareUrl ? ["Open on GitHub"] : []));
          if (choice && result.compareUrl) await vscode.env.openExternal(vscode.Uri.parse(result.compareUrl));
        }
      } catch (error) {
        void vscode.window.showErrorMessage(`Could not open a pull request: ${error instanceof Error ? error.message.replace(/^\s*✗\s*Error\s*/, "") : String(error)}`);
      }
    });
  }

  async setPromptLimit(): Promise<void> {
    const host = this.hostSession();
    if (!host) return;
    const value = await vscode.window.showInputBox({
      title: "Limit prompts per participant",
      prompt: "How many prompts each participant may run in this room. You and reviewers are exempt. Enter off to remove the limit.",
      placeHolder: "10, or off",
      ignoreFocusOut: true,
      validateInput: (text) => /^(\d{1,6}|off|none)$/i.test(text.trim()) ? undefined : "Enter a whole number, or off",
    });
    if (value === undefined) return;
    try { await this.cli.run(["limit", value.trim(), "--session", host.session], host.workspace); }
    catch (error) { void vscode.window.showErrorMessage(`Could not change the prompt limit: ${error instanceof Error ? error.message : String(error)}`); }
  }

  async showUsage(): Promise<void> {
    const host = this.hostSession();
    if (!host) return;
    try {
      const output = await this.cli.run(["usage", "--json", "--session", host.session], host.workspace);
      const report = JSON.parse(output.trim().split("\n").at(-1) ?? "{}") as { usage?: ParticipantUsage[]; promptLimit?: number | null };
      const usage = report.usage ?? [];
      if (!usage.length) { void vscode.window.showInformationMessage("No prompts have run in this room yet."); return; }
      await vscode.window.showQuickPick([
        ...usage.map((entry) => ({ label: entry.name, description: describeUsage(entry, report.promptLimit ?? null) })),
        { label: "Total", description: describeUsage(usageTotals(usage)) },
      ], { title: report.promptLimit ? `Usage in this room · limit ${promptCount(report.promptLimit)} per participant` : "Usage in this room", placeHolder: "Cost is the agent's estimate; on a plan it is the API-equivalent price." });
    } catch (error) {
      void vscode.window.showErrorMessage(`Could not read room usage: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private fileIndex: { root: string; files: string[]; at: number } | undefined;

  /** Repository-relative paths for the composer's @ picker, best matches first. */
  async searchWorkspaceFiles(query: string): Promise<string[]> {
    const root = path.resolve(this.roomWorkspace ?? this.workspaceDirectory(false));
    if (!this.fileIndex || this.fileIndex.root !== root || Date.now() - this.fileIndex.at > 30_000) {
      const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(root, "**/*"), "{**/node_modules/**,**/.git/**,**/dist/**,**/build/**,**/out/**,**/coverage/**,**/.next/**}", 20_000);
      const files = uris.map((uri) => path.relative(root, uri.fsPath).split(path.sep).join("/")).filter((file) => file && !file.startsWith("..")).sort();
      this.fileIndex = { root, files, at: Date.now() };
    }
    const needle = query.trim().toLowerCase();
    const score = (file: string): number => {
      if (!needle) return file.split("/").length;
      const lower = file.toLowerCase();
      const name = lower.slice(lower.lastIndexOf("/") + 1);
      if (name === needle) return 0;
      if (name.startsWith(needle)) return 1;
      if (name.includes(needle)) return 2;
      if (lower.includes(needle)) return 3;
      let position = 0;
      for (const character of needle) { position = lower.indexOf(character, position); if (position < 0) return Infinity; position += 1; }
      return 4;
    };
    return this.fileIndex.files
      .map((file) => ({ file, rank: score(file) }))
      .filter((entry) => Number.isFinite(entry.rank))
      .sort((a, b) => a.rank - b.rank || a.file.length - b.file.length)
      .slice(0, 12)
      .map((entry) => entry.file);
  }

  /** "Add Selection to Prompt": mention the selected lines as `@file#L10-20`, or the whole file when nothing is selected. */
  async addSelectionToPrompt(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    await this.addFileToPrompt(editor.document.uri, selectionLines(editor.selection));
  }

  /** Explorer and editor "Add File to Prompt": insert an @mention into the composer. */
  async addFileToPrompt(uri: vscode.Uri | undefined, lines?: string): Promise<void> {
    const target = uri ?? vscode.window.activeTextEditor?.document.uri;
    if (!target) return;
    const root = path.resolve(this.roomWorkspace ?? this.workspaceDirectory(false));
    const relative = path.relative(root, target.fsPath).split(path.sep).join("/");
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      void vscode.window.showWarningMessage("That file is outside the room workspace, so the agent can't see it.");
      return;
    }
    await this.openChat();
    this.chat.insertMention(lines ? `${relative}#${lines}` : relative);
  }

  async setAgentMode(mode: AgentPermissionMode): Promise<void> {
    if (this.mode !== "host" || !this.roomWorkspace || !this.roomSessionId) {
      void vscode.window.showWarningMessage("Only the host can change the agent's approval mode.");
      return;
    }
    await this.cli.run(["mode", mode, "--session", this.roomSessionId], this.roomWorkspace);
  }

  /** Host only: let someone prompt or review, or take that away, on every connection they have open. */
  async setRole(participantIds: string[], capability: "prompter" | "reviewer", grant: boolean): Promise<void> {
    if (this.mode !== "host" || !this.roomWorkspace || !this.roomSessionId) {
      void vscode.window.showWarningMessage("Only the host can change what people in the room can do.");
      return;
    }
    try {
      for (const participantId of participantIds) await this.cli.run([grant ? "grant" : "revoke", participantId, capability, "--session", this.roomSessionId], this.roomWorkspace);
    } catch (error) {
      void vscode.window.showErrorMessage(`MultiCode could not change that role: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async selectClaudeMode(): Promise<void> {
    const options: Array<vscode.QuickPickItem & { value: AgentPermissionMode }> = [
      { label: "Ask before changes", description: "Every edit and command needs approval", value: "ask" },
      { label: "Auto-edit", description: "Workspace file edits run without approval; commands still ask", value: "auto-edit" },
      { label: "Plan only", description: "Read-only until a reviewer approves the plan", value: "plan" },
    ];
    const selected = await vscode.window.showQuickPick(options, { placeHolder: "Claude approval mode", ignoreFocusOut: true });
    if (!selected) return;
    if (this.mode === "host" && this.roomSessionId && this.agentProvider === "claude") await this.setAgentMode(selected.value);
    else await vscode.workspace.getConfiguration("multicode").update("claudeMode", selected.value, vscode.ConfigurationTarget.Global);
  }

  async copyInvite(): Promise<void> {
    if (!this.roomCode) return;
    await vscode.env.clipboard.writeText(inviteShareText(this.roomCode));
    if (this.mode !== "host" || !this.reviewerToken) { void vscode.window.showInformationMessage("MultiCode invite instructions copied."); return; }
    const choice = await vscode.window.showInformationMessage("MultiCode invite instructions copied. People who join with it can prompt.", "Copy Reviewer Invite Instead");
    if (choice) await this.copyReviewerInvite();
  }

  /** The host's reviewer invite: whoever joins with it can also approve commands and undo turns. */
  async copyReviewerInvite(): Promise<void> {
    if (this.mode !== "host" || !this.reviewerToken) {
      void vscode.window.showInformationMessage("Reviewer invites come from the room's host. Start a room to get one.");
      return;
    }
    await vscode.env.clipboard.writeText(inviteShareText(this.reviewerToken));
    void vscode.window.showWarningMessage("Reviewer invite copied. Whoever joins with it can approve commands and undo turns, so share it only with people you trust.");
  }

  openOutput(): void {
    this.output.show(true);
  }

  async reviewChanges(): Promise<void> {
    await vscode.commands.executeCommand("git.refresh");
    await vscode.commands.executeCommand("workbench.view.scm");
  }

  async openChangedFile(file: string): Promise<void> {
    const root = path.resolve(this.roomWorkspace ?? this.workspaceDirectory(false));
    const target = path.resolve(root, file);
    const relative = path.relative(root, target);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      void vscode.window.showWarningMessage("MultiCode refused to open a change outside the room workspace.");
      return;
    }
    const uri = vscode.Uri.file(target);
    const commands = await vscode.commands.getCommands(true);
    if (commands.includes("git.openChange")) {
      await vscode.commands.executeCommand("git.openChange", uri);
      return;
    }
    try { await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri)); }
    catch { await this.reviewChanges(); }
  }

  async openWorkspaceFile(reference: string): Promise<void> {
    const parsed = parseWorkspaceFileReference(reference);
    if (!parsed) return;
    const root = path.resolve(this.roomWorkspace ?? this.workspaceDirectory(false));
    const target = path.resolve(root, parsed.file);
    try {
      const realRoot = realpathSync.native(root);
      const realTarget = realpathSync.native(target);
      const relative = path.relative(realRoot, realTarget);
      if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        void vscode.window.showWarningMessage("MultiCode refused to open a link outside the room workspace.");
        return;
      }
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(realTarget));
      const line = Math.min(Math.max(0, (parsed.line ?? 1) - 1), Math.max(0, document.lineCount - 1));
      const maxColumn = document.lineAt(line).text.length;
      const column = Math.min(Math.max(0, (parsed.column ?? 1) - 1), maxColumn);
      const position = new vscode.Position(line, column);
      await vscode.window.showTextDocument(document, { preview: true, selection: new vscode.Range(position, position) });
    } catch {
      void vscode.window.showWarningMessage(`MultiCode could not open ${parsed.file}.`);
    }
  }

  openChat(): void {
    void vscode.commands.executeCommand(`${MultiCodeChatView.viewType}.focus`);
  }

  async doctor(provider: AgentProvider = vscode.workspace.getConfiguration("multicode").get<AgentProvider>("defaultAgent", "codex")): Promise<void> {
    const cwd = this.workspaceDirectory(false);
    this.output.clear();
    this.output.show(true);
    const { args: authArgs, credentials } = await this.signIn.doctorLaunch(provider);
    this.output.appendLine(`$ multicode doctor --agent ${provider}\n`);
    const command = this.cli.command();
    const configuredExecutable = agentExecutable(provider);
    const child = spawn(command.executable, [...command.prefixArgs, "doctor", "--agent", provider, ...authArgs, ...(configuredExecutable ? ["--agent-executable", configuredExecutable] : [])], { cwd, env: this.cli.environment(credentials) });
    child.stdout.on("data", (data: Buffer) => this.output.append(data.toString()));
    child.stderr.on("data", (data: Buffer) => this.output.append(data.toString()));
    child.once("error", (error) => this.reportLaunchError(error));
    child.once("close", (code) => {
      this.output.appendLine(`\nMultiCode doctor exited with code ${code ?? "unknown"}.`);
    });
  }

  async stop(): Promise<void> {
    if (!this.process) {
      await this.forgetWorkspaceHandoff();
      this.clearRoom();
      this.chat.stopped();
      return;
    }
    this.stopping = true;
    this.chat.stopping();
    this.status.text = "$(sync~spin) MultiCode: stopping";
    this.process.kill("SIGINT");
    const activeProcess = this.process;
    // Not SIGTERM: that pauses a room for a restart, and Stop means end it.
    setTimeout(() => {
      if (this.process === activeProcess) activeProcess.kill("SIGKILL");
    }, 10_000);
  }

  async openPreview(): Promise<void> { await this.collaboration.showPreview(); }

  dispose(): void {
    // SIGTERM pauses a hosted room, which the next window resumes. Let go of the process first,
    // so its exit doesn't forget the room's handoff on the way out.
    const child = this.process;
    this.process = undefined;
    if (this.aliveTimer) clearInterval(this.aliveTimer);
    child?.kill("SIGTERM");
    this.chat.dispose();
    this.collaboration.dispose();
    this.output.dispose();
    this.status.dispose();
  }

  private startSession(mode: SessionMode, args: string[], cwd: string, launch: { credentials?: AgentCredentials; tooltip?: string } = {}): void {
    const command = this.cli.command();
    this.mode = mode;
    this.stopping = false;
    this.roomWorkspace = undefined;
    this.roomSessionId = undefined;
    this.roomWorkspaceReady = false;
    this.pendingCollaboration = undefined;
    this.activeCollaboration = undefined;
    this.collaboration.disconnect();
    this.output.clear();
    this.output.appendLine(`$ multicode ${args.join(" ")}\n`);
    this.chat.start(mode, mode === "join" ? this.roomCode?.slice(0, 11) : undefined);
    this.openChat();
    this.status.text = `$(sync~spin) MultiCode: ${mode === "host" ? "hosting" : "joining"}`;
    this.status.tooltip = launch.tooltip ?? "Open MultiCode output";
    this.status.command = "multicode.sendPrompt";
    void vscode.commands.executeCommand("setContext", "multicode.connected", true);

    // The CLI reports the room's state as JSON lines on fd 3 (see `sessionStatusFdEnv`); stdout and stderr are its text log.
    const child = spawn(command.executable, [...command.prefixArgs, ...args], {
      cwd,
      env: { ...this.cli.environment(launch.credentials), [sessionStatusFdEnv]: "3" },
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
    this.process = child;
    child.stdout?.on("data", (data: Buffer) => this.output.append(data.toString()));
    child.stderr?.on("data", (data: Buffer) => this.output.append(data.toString()));
    createInterface({ input: child.stdio[3] as Readable }).on("line", (line) => {
      const event = parseSessionStatusEvent(line);
      if (event && this.process === child) this.handleSessionStatus(event);
    });
    child.once("error", (error) => this.reportLaunchError(error));
    child.once("close", (code, signal) => {
      if (this.process !== child) return;
      this.output.appendLine(`\nMultiCode ${mode} session ended (${signal ?? `code ${code ?? "unknown"}`}).`);
      const unexpected = !this.stopping && code !== 0;
      const continueParticipantSession = !this.stopping && mode === "join" && this.roomWorkspaceReady;
      this.process = undefined;
      this.pendingCollaboration = undefined;
      if (continueParticipantSession) {
        this.chat.ready(this.roomCode?.slice(0, 11) ?? "connected");
        this.status.text = `$(people) MultiCode: ${this.roomCode?.slice(0, 11) ?? "connected"}`;
        this.status.tooltip = "Open the shared agent room";
      } else {
        const resumeFailure = this.resumeFailure;
        void this.forgetWorkspaceHandoff();
        this.clearRoom();
        this.chat.stopped(resumeFailure ? `The room couldn't be resumed: ${resumeFailure}.` : unexpected ? `Session ended unexpectedly (${signal ?? `code ${code ?? "unknown"}`})` : "Room closed");
      }
      if (unexpected) void vscode.window.showErrorMessage("The MultiCode session ended unexpectedly. See the MultiCode output for details.");
    });
  }

  private handleSessionStatus(event: SessionStatusEvent): void {
    if (event.kind === "workspace" && this.mode === "host") {
      this.roomWorkspace = event.path;
      this.roomSessionId = event.sessionId;
      this.roomWorkspaceReady = true;
      this.connectCollaborationWhenSafe();
    } else if (event.kind === "invite" && this.mode === "host" && event.token !== this.roomCode) {
      this.roomCode = event.token;
      this.reviewerToken = event.reviewerToken;
      this.chat.ready(this.roomCode.slice(0, 11));
      this.status.text = `$(broadcast) MultiCode: ${this.roomCode.slice(0, 11)}`;
      this.status.tooltip = "Click to send a prompt";
      if (event.resumed) {
        // Everyone already has the invite; don't overwrite the clipboard.
        void vscode.window.showInformationMessage(`Resumed your MultiCode room ${this.roomCode.slice(0, 11)}.`, "End Room").then((choice) => { if (choice) void this.stop(); });
      } else {
        void vscode.env.clipboard.writeText(inviteShareText(this.roomCode));
        void vscode.window.showInformationMessage("MultiCode room is ready. Shareable install and join instructions were copied to your clipboard.");
      }
      const name = vscode.workspace.getConfiguration("multicode").get<string>("displayName")?.trim() || this.defaultName();
      // The host's own client joins as a reviewer, on a channel nobody else in the room can forge.
      this.pendingCollaboration = { relay: event.relayUrl, token: event.reviewerToken ?? this.roomCode, name, role: "participant" };
      this.connectCollaborationWhenSafe();
    } else if (event.kind === "resume-failed" && this.mode === "host") {
      this.resumeFailure = event.reason;
    } else if (event.kind === "agent-version" && this.mode === "host") {
      void this.warnAgentVersion(event);
    } else if (event.kind === "joined" && this.mode === "join") {
      this.roomWorkspace ??= this.workspaceDirectory(false);
      this.roomWorkspaceReady = true;
      this.connectCollaborationWhenSafe();
      this.status.text = `$(people) MultiCode: ${this.roomCode?.slice(0, 11) ?? "joined"}`;
    }
  }

  /** The agent CLI is older than MultiCode supports: say so once per provider and version, with a way to see more. */
  private async warnAgentVersion(event: Extract<SessionStatusEvent, { kind: "agent-version" }>): Promise<void> {
    const key = `multicode.agentVersionWarned.${event.provider}`;
    if (this.context.globalState.get<string>(key) === event.version) return;
    await this.context.globalState.update(key, event.version);
    if (await vscode.window.showWarningMessage(event.message, "Run doctor")) await this.doctor(event.provider);
  }

  private connectCollaborationWhenSafe(): void {
    if (!this.roomWorkspaceReady || !this.pendingCollaboration) return;
    const pending = this.pendingCollaboration;
    this.pendingCollaboration = undefined;
    this.activeCollaboration = pending;
    this.collaboration.connect(pending.relay, pending.token, pending.name, { role: pending.role, mirrorWorkspace: this.mode !== "host" });
    void this.persistWorkspaceHandoff(pending);
    if (this.mode === "host") {
      if (this.aliveTimer) clearInterval(this.aliveTimer);
      this.aliveTimer = setInterval(() => void this.touchWorkspaceHandoff(), 30_000);
    }
  }

  private async workspaceSynchronized(workspace: SynchronizedWorkspace): Promise<void> {
    if (this.mode !== "join") return;
    const previousWorkspace = this.roomWorkspace;
    if (previousWorkspace && path.resolve(previousWorkspace) !== path.resolve(workspace.root)) {
      await this.forgetWorkspaceHandoff(previousWorkspace);
    }
    this.roomWorkspace = workspace.root;
    this.roomSessionId = workspace.roomId;
    this.roomWorkspaceReady = true;
    if (this.activeCollaboration) await this.persistWorkspaceHandoff(this.activeCollaboration);
    this.status.text = `$(check) MultiCode: synced ${workspace.commit.slice(0, 8)}`;
    this.status.tooltip = `Shared workspace synchronized at version ${workspace.sequence}${workspace.controlFilesNote ? `\n${workspace.controlFilesNote}` : ""}`;

    const uri = vscode.Uri.file(workspace.root);
    const roots = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
    if (shouldOpenAsSoleWorkspaceRoot(roots, workspace.root)) {
      this.status.text = "$(sync~spin) MultiCode: opening shared workspace";
      // VS Code may ask whether to trust the mirror as it opens; say first that it need not be.
      if (!this.context.globalState.get<boolean>(mirrorTrustNoticeKey)) {
        await this.context.globalState.update(mirrorTrustNoticeKey, true);
        await vscode.window.showInformationMessage(mirrorTrustNotice, { modal: true, detail: "If VS Code asks whether you trust the authors of the folder it opens next, you can say no: prompts, approvals and previews still work." });
      }
      await vscode.commands.executeCommand("vscode.openFolder", uri, { forceNewWindow: false });
      return;
    }
    void vscode.commands.executeCommand("git.refresh");
  }

  private async persistWorkspaceHandoff(connection: { relay: string; token: string; name: string; role: "viewer" | "participant" }): Promise<void> {
    const workspace = this.roomWorkspace;
    if (!workspace) return;
    const handoff = buildWorkspaceHandoff({ workspace, connection, mode: this.mode, provider: this.agentProvider, roomId: this.roomSessionId, now: Date.now() });
    try {
      await this.context.secrets.store(workspaceHandoffSecretKey(workspace), connection.token);
      await this.context.globalState.update(workspaceHandoffsKey, withWorkspaceHandoff(this.storedWorkspaceHandoffs(), handoff));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.output.appendLine(`\nUnable to save the room handoff: ${message}`);
      void vscode.window.showWarningMessage("The room is running, but MultiCode could not save its reconnect state. See the MultiCode output for details.");
    }
  }

  /** The saved handoffs, validated: whatever an older or newer extension wrote, invalid records read as absent. */
  private storedWorkspaceHandoffs(): Record<string, WorkspaceHandoff> {
    return readWorkspaceHandoffs(this.context.globalState.get<unknown>(workspaceHandoffsKey));
  }

  private async forgetWorkspaceHandoff(workspaceOverride?: string): Promise<void> {
    const workspace = workspaceOverride ?? this.roomWorkspace;
    if (!workspace) return;
    const id = workspaceHandoffId(workspace);
    const existing = this.storedWorkspaceHandoffs();
    if (existing[id]) {
      const remaining = { ...existing };
      delete remaining[id];
      await this.context.globalState.update(workspaceHandoffsKey, remaining);
    }
    await this.context.secrets.delete(workspaceHandoffSecretKey(workspace));
  }

  private async touchWorkspaceHandoff(): Promise<void> {
    const workspace = this.roomWorkspace;
    if (!workspace || !this.process) return;
    const id = workspaceHandoffId(workspace);
    const existing = this.storedWorkspaceHandoffs();
    const handoff = existing[id];
    if (handoff) await this.context.globalState.update(workspaceHandoffsKey, { ...existing, [id]: { ...handoff, updatedAt: Date.now() } });
  }

  private async updateWorkspaceHandoffProvider(provider: AgentProvider): Promise<void> {
    const workspace = this.roomWorkspace;
    if (!workspace) return;
    const id = workspaceHandoffId(workspace);
    const existing = this.storedWorkspaceHandoffs();
    const handoff = existing[id];
    if (!handoff || handoff.provider === provider) return;
    await this.context.globalState.update(workspaceHandoffsKey, { ...existing, [id]: { ...handoff, provider, updatedAt: Date.now() } });
  }

  private async grantHostReviewer(participantId: string): Promise<void> {
    if (this.reviewerGrantPending) return;
    this.reviewerGrantPending = true;
    try {
      await this.cli.run(["grant", participantId, "reviewer", ...(this.roomSessionId ? ["--session", this.roomSessionId] : [])], this.roomWorkspace ?? this.workspaceDirectory(false));
    } catch (error) {
      this.output.appendLine(`\nUnable to grant the host review controls: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.reviewerGrantPending = false;
    }
  }

  private workspaceDirectory(required = true): string {
    const directory = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (directory) return directory;
    if (required) void vscode.window.showErrorMessage("Open a Git repository before hosting a MultiCode room.");
    return process.cwd();
  }

  private ensureIdle(): boolean {
    if (!this.process && !this.roomWorkspaceReady) return true;
    void vscode.window.showWarningMessage("A MultiCode session is already running. Stop it before starting another.");
    return false;
  }

  private async backToStart(): Promise<void> {
    if (this.process || this.roomWorkspaceReady) throw new Error("Stop the active MultiCode session before returning to the start screen");
    await this.forgetWorkspaceHandoff();
    this.clearRoom();
  }

  /** `outdated`: the bridge already shows the error with an update action, so no second toast. */
  private async handleFatalRoomError(message: string, outdated: boolean): Promise<void> {
    const child = this.process;
    this.process = undefined;
    child?.kill("SIGINT");
    try {
      await this.forgetWorkspaceHandoff();
    } catch (error) {
      this.output.appendLine(`Could not remove the expired room handoff: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.clearRoom();
    this.chat.reset();
    if (!outdated) void vscode.window.showErrorMessage(`MultiCode room ended: ${message}`);
  }

  /** Forget the current room and return the status bar to idle. Call forgetWorkspaceHandoff first: it needs roomWorkspace. */
  private clearRoom(): void {
    this.collaboration.disconnect();
    if (this.aliveTimer) clearInterval(this.aliveTimer);
    this.aliveTimer = undefined;
    this.mode = undefined;
    this.roomCode = undefined;
    this.reviewerToken = undefined;
    this.resumeFailure = undefined;
    this.roomWorkspace = undefined;
    this.roomSessionId = undefined;
    this.roomWorkspaceReady = false;
    this.pendingCollaboration = undefined;
    this.activeCollaboration = undefined;
    this.stopping = false;
    this.setIdle();
    void vscode.commands.executeCommand("setContext", "multicode.connected", false);
  }

  private validRoomToken(value: string): boolean {
    try { parseInvite(value, publicRelayUrl); return true; } catch { return false; }
  }

  private defaultName(): string {
    try {
      return userInfo().username;
    } catch {
      return "participant";
    }
  }

  private async ensureDirectWorkspace(directory: string): Promise<string | undefined> {
    const managed = await inspectManagedRoomWorktree(directory).catch(() => null);
    const original = managed?.repositoryRoot ?? await resolveHostingDirectory(directory);
    if (path.resolve(original) === path.resolve(directory)) return original;
    if (managed?.version === 2) {
      try {
        await this.cli.run(["cleanup", managed.roomId, "--force"], original);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.output.appendLine(`\nUnable to remove the legacy room worktrees: ${message}`);
        void vscode.window.showErrorMessage("MultiCode could not remove the legacy room worktrees. See the MultiCode output for details.");
        return undefined;
      }
      await vscode.window.showInformationMessage("Legacy room worktrees were removed. Reopen Host or Join after this window switches to the original checkout.");
    } else {
      await vscode.window.showInformationMessage("MultiCode uses the original checkout directly. Reopen Host or Join after this window switches folders.");
    }
    await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(original), { forceNewWindow: false });
    return undefined;
  }

  private reportLaunchError(error: Error): void {
    this.output.appendLine(`\nUnable to launch MultiCode: ${error.message}`);
    this.chat.fail(`Unable to launch MultiCode: ${error.message}`);
    void vscode.window.showErrorMessage(
      "Unable to launch the MultiCode CLI. Run npm run setup:cli or set multicode.executable in Settings.",
      "Open Settings",
    ).then((selection) => {
      if (selection === "Open Settings") void vscode.commands.executeCommand("workbench.action.openSettings", "multicode.executable");
    });
  }

  private setIdle(): void {
    this.status.text = "$(broadcast) MultiCode";
    this.status.tooltip = "Host a MultiCode room";
    this.status.command = "multicode.host";
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const controller = new MultiCodeController(context);
  void controller.signIn.migrateClaudeAuthentication().catch((error: unknown) => {
    void vscode.window.showWarningMessage(`MultiCode could not migrate Claude authentication settings: ${error instanceof Error ? error.message : String(error)}`);
  });
  void noticeWorkspaceExecutables(context.globalState).catch(() => undefined);
  void controller.restoreWorkspaceSession().catch((error: unknown) => {
    void vscode.window.showWarningMessage(`MultiCode could not restore this room connection: ${error instanceof Error ? error.message : String(error)}`);
  });
  context.subscriptions.push(
    controller,
    vscode.window.registerWebviewViewProvider(MultiCodeChatView.viewType, controller.chat, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("multicode.host", () => controller.host()),
    vscode.commands.registerCommand("multicode.join", () => controller.join()),
    vscode.commands.registerCommand("multicode.openChat", () => controller.openChat()),
    vscode.commands.registerCommand("multicode.sendPrompt", () => controller.sendPrompt()),
    vscode.commands.registerCommand("multicode.addFileToPrompt", (uri?: vscode.Uri) => controller.addFileToPrompt(uri)),
    vscode.commands.registerCommand("multicode.addSelectionToPrompt", () => controller.addSelectionToPrompt()),
    vscode.commands.registerCommand("multicode.doctor", () => controller.doctor()),
    vscode.commands.registerCommand("multicode.selectClaudeAuthentication", () => controller.signIn.selectClaudeAuthentication()),
    vscode.commands.registerCommand("multicode.configureClaudeApiKey", () => controller.signIn.configureClaudeApiKey()),
    vscode.commands.registerCommand("multicode.forgetClaudeApiKey", () => controller.signIn.forgetClaudeApiKey()),
    vscode.commands.registerCommand("multicode.selectClaudeMode", () => controller.selectClaudeMode()),
    vscode.commands.registerCommand("multicode.stop", () => controller.stop()),
    vscode.commands.registerCommand("multicode.copyReviewerInvite", () => controller.copyReviewerInvite()),
    vscode.commands.registerCommand("multicode.openPullRequest", () => controller.openPullRequest()),
    vscode.commands.registerCommand("multicode.setPromptLimit", () => controller.setPromptLimit()),
    vscode.commands.registerCommand("multicode.showUsage", () => controller.showUsage()),
    vscode.commands.registerCommand("multicode.openPreview", () => controller.openPreview()),
  );
}

export function deactivate(): void {}
