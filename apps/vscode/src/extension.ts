import { execFile, spawn } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import * as vscode from "vscode";
import { AgentSignIn, agentLoginFailure, type HostBilling } from "./agent-sign-in.js";
import { MultiCodeChatView } from "./chat-view.js";
import { agentExecutable, CliTimeoutError, MultiCodeCli, noticeWorkspaceExecutables, type AgentCredentials } from "./cli.js";
import { CollaborationBridge, type SynchronizedWorkspace } from "./collaboration.js";
import { allowNewcomers, askContinueConversation, askRoomToken, cancelHandoff, copyInvite, doctor, handOffRoom, openPullRequest, parseConversations, pickConversation, pickHandoffCheckout, pickHostAgent, registerCommands, rewindToPrompt, roomInvite, saveTranscript, setPromptLimit, setSpendLimit, validRoomToken, workspaceAction } from "./commands.js";
import { filesNamed, followLinksInside, linkOnDisk, parseWorkspaceFileReference, rankFileMatches, resolveChangedFile, resolveWorkspaceFile, roomRelativePath, selectionLines } from "./file-link.js";
import { HostConnectionChoice } from "./host-connection.js";
import { HostControl } from "./host-control.js";
import { hostingRepositoryWarning, sensitiveFilesQuestion } from "./host-workspace.js";
import { handoffExit, hostedResume, hostHandoffEvent, type HostHandoff } from "./host-handoff.js";
import { MirrorChanges } from "./mirror-changes.js";
import { IncomingHandoff, type IncomingOutcome } from "./incoming-handoff.js";
import { inviteShareText } from "./invite.js";
import { fromSourceCheckout, minimumNodeVersion, nodeDownloadUrl, nodeMissing, nodeTooOld, nodeVersion } from "./node-runtime.js";
import { plainNotice, unreachableMessage, withoutIcons } from "./notice.js";
import { errorText, notify } from "./notify.js";
import { offerOldPublisherUninstall, oldPublisherInstalled } from "./old-publisher.js";
import { RoomActions, type ActionResult } from "./room-actions.js";
import { RoomProcess, type RoomProcessExit, claudeCommandArguments, claudeSandboxArguments, codexModeArguments, mcpServerArguments } from "./room-process.js";
import { ignoredFolderSettings, loadProjectSettings, modeSetting, setting, validPromptLimit, validSpendLimit } from "./settings.js";
import { HandoffStore, workspaceHandoffId, type WorkspaceHandoff } from "./workspace-handoff.js";
import { isWithin, samePath, shouldOpenAsSoleWorkspaceRoot } from "./workspace-root.js";
import { ensureTrustedToHost, mirrorTrustNotice } from "./workspace-trust.js";
import { closeCode, handoffOfferText, parseInvite, publicRelayUrl, validDisplayName } from "@multicode/protocol";
import type { AgentPermissionMode, AgentProvider, RoomAlert, SessionStatusEvent, TransferOffer } from "@multicode/protocol";
import { programPath } from "@multicode/protocol/windows-command";
import type { RoomClientFatalInfo } from "@multicode/room-client";
import { hiddenChangesMessage, inspectHosting, inspectManagedRoomWorktree } from "@multicode/workspace";

type Connection = { relay: string; token: string; name: string; role: "viewer" | "participant" };
/** Everything about the current room. clearRoom replaces it whole. */
interface RoomSessionState {
  mode?: "host" | "join" | undefined;
  roomCode?: string | undefined;
  /** The host's reviewer invite, for its own client. */
  reviewerToken?: string | undefined;
  workspace?: string | undefined;
  /** Host mode only: the folder this window hosts from, which may be inside the checkout (`workspace`). */
  folder?: string | undefined;
  sessionId?: string | undefined;
  /** Host mode only, from the host's `workspace` event: every host action goes over its control socket. */
  hostControl?: HostControl | undefined;
  /** Host mode only: whether its own client joins over the host's loopback listener or the relay. */
  hostConnection?: HostConnectionChoice | undefined;
  /** The room's workspace is known, so the bridge may connect. */
  ready: boolean;
  /** Host mode only: who pays for the room's prompts, as sign-in found it. */
  billing?: HostBilling | undefined;
  pending?: Connection | undefined;
  active?: Connection | undefined;
  /** Why a `--resume-room-only` host started nothing. */
  resumeFailure?: string | undefined;
  /** Why the CLI failed, from its `error` status event, to show rather than "ended unexpectedly". */
  failure?: string | undefined;
  /** Join mode only: the host has admitted this window, so the room is showing (and a fatal error ends a room, not a join). */
  admitted?: boolean | undefined;
  /** Host mode only: a handoff of the room, from the offer until the room carries on or the host stops (see host-handoff.ts). */
  handoff?: HostHandoff | undefined;
  /** Host mode only: the room is full and has no place for this window, which was told so. */
  leftOut?: boolean | undefined;
}
const idleState = (): RoomSessionState => ({ ready: false });
const conversationKey = (provider: AgentProvider, workspace: string) => `multicode.${provider}-conversation.${workspaceHandoffId(workspace)}`;
/** Set once the participant has been told that a shared mirror needs no trust. */
const mirrorTrustNoticeKey = "multicode.mirrorTrustNoticeShown";
/** How long `multicode conversations` may take before Host gives up on it. */
const conversationsTimeoutMs = 15_000;

export class MultiCodeController implements vscode.Disposable {
  readonly output = vscode.window.createOutputChannel("MultiCode");
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 25);
  state = idleState();
  agentProvider: AgentProvider = "codex";
  readonly chat: MultiCodeChatView;
  readonly cli: MultiCodeCli;
  readonly signIn: AgentSignIn;
  readonly actions = new RoomActions(() => ({ mode: this.state.mode, hostControl: this.state.hostControl, bridge: this.collaboration }));
  private readonly collaboration: CollaborationBridge;
  readonly mirrorChanges: MirrorChanges;
  private readonly process: RoomProcess;
  private readonly handoffs: HandoffStore;
  private reviewerGrantPending = false;
  private bridgeStatus: "connecting" | "connected" | "reconnecting" | "disconnected" = "disconnected";
  /** Keeps the host room's handoff marked alive, so a reload can tell a room it just paused from an old one. */
  private aliveTimer: ReturnType<typeof setInterval> | undefined;
  private fileIndex: { root: string; files: string[]; at: number } | undefined;
  /** A room handoff offered to this window, received by `multicode receive-handoff` in the checkout the person picks. */
  private readonly incoming = new IncomingHandoff({
    send: (message) => this.collaboration.sendTransfer(message),
    signed: () => this.collaboration.transferIdentity?.signed === true,
    spawn: (checkout, args) => {
      const command = this.cli.command();
      return spawn(command.executable, [...command.prefixArgs, ...args], { cwd: checkout, env: this.cli.environment(), stdio: "pipe" });
    },
    log: (text) => this.output.append(text),
    onOffer: (offer) => this.handoffOfferArrived(offer),
    onUnusable: (from, reason) => this.chat.note(`${from} offered to hand you this room, but it can't be taken over: ${reason}.`, true),
    onWithdrawn: (offer, reason) => {
      this.clearIncomingOffer();
      const text = `The offer of the room from ${offer.from.name} ended: ${reason}.`;
      this.chat.note(text);
      void notify.info(text);
    },
    onRefused: (offer, reason) => void this.handoffRefused(offer, reason),
    onProgress: (phase, received, total) => this.setStatus(`$(sync~spin) MultiCode: receiving the room ${phase === "package" ? "" : "state "}${Math.min(100, Math.round(received / Math.max(1, total) * 100))}%`),
    onCommitting: (offer, checkout) => void this.recordIncoming(offer, checkout, false),
    onEnd: (outcome) => void this.incomingEnded(outcome),
  });

  constructor(private readonly context: vscode.ExtensionContext) {
    this.cli = new MultiCodeCli(context.extensionPath, this.output, [context.globalStorageUri.fsPath]);
    this.signIn = new AgentSignIn(context, this.cli, this.output, () => this.workspaceDirectory());
    this.handoffs = new HandoffStore(context.globalState, context.secrets);
    this.process = new RoomProcess(this.cli, this.output, { onStatus: (event) => this.onStatus(event), onExit: (exit) => this.onExit(exit), onError: (error) => this.reportLaunchError(error) });
    this.chat = new MultiCodeChatView(context.extensionUri, {
      back: () => this.backToStart(),
      host: () => this.host(),
      join: (token) => this.join(token),
      stop: () => this.stop(),
      openPullRequest: () => openPullRequest(this),
      setPromptLimit: () => setPromptLimit(this),
      setSpendLimit: () => setSpendLimit(this),
      submit: (text, settings, images) => this.chatAction(this.actions.prompt(text, settings, images), true),
      updateAgentSettings: (model, effort) => this.chatAction(this.actions.settings(model, effort)),
      updateQueuedPrompt: (promptId, text, settings) => this.chatAction(this.actions.updateQueued(promptId, text, settings), true),
      removeQueuedPrompt: (promptId) => this.chatAction(this.actions.removeQueued(promptId)),
      steerQueuedPrompt: (promptId) => this.chatAction(this.actions.steerQueued(promptId)),
      setAgentMode: (mode: AgentPermissionMode) => this.chatAction(this.actions.mode(mode)),
      setRole: (participantIds, capability, grant) => this.chatAction(this.actions.role(participantIds, capability, grant)),
      interrupt: () => this.chatAction(this.actions.interrupt()),
      undoTurn: (turnId) => workspaceAction(this, { action: "undo-turn", turnId }),
      rewindTurn: (turnId) => workspaceAction(this, { action: "rewind", turnId }),
      rewindToPrompt: (promptId) => rewindToPrompt(this, promptId),
      revertFile: (file) => workspaceAction(this, { action: "revert-file", path: file }),
      revertHunk: (file, hunk) => workspaceAction(this, { action: "revert-hunk", path: file, hunk }),
      acceptFile: (file, turnId) => workspaceAction(this, { action: "accept-file", path: file, ...(turnId ? { turnId } : {}) }),
      searchFiles: (query) => this.searchWorkspaceFiles(query),
      approve: (requestId, decision, options) => this.chatAction(this.actions.approve(requestId, decision, options), true),
      answer: (requestId, answers, digest) => this.chatAction(this.actions.answer(requestId, answers, digest), true),
      copyInvite: () => copyInvite(this),
      saveTranscript: () => saveTranscript(this),
      openOutput: () => this.output.show(true),
      reviewChanges: () => this.reviewChanges(),
      resumeQueue: () => { void vscode.commands.executeCommand("multicode.resumeQueue"); },
      revokeGrants: () => { void vscode.commands.executeCommand("multicode.revokeSessionGrants"); },
      openChangedFile: (file) => this.openChangedFile(file),
      openWorkspaceFile: (reference) => this.openWorkspaceFile(reference),
      allowNewcomers: () => allowNewcomers(this),
      handOff: (participantIds) => handOffRoom(this, participantIds),
      cancelHandoff: () => cancelHandoff(this),
      acceptHandoff: () => this.acceptHandoff(),
      declineHandoff: () => this.declineHandoff(),
    });
    const diagnostic = (event: string, details: Record<string, unknown>) => this.output.appendLine(`[${new Date().toISOString()}] ${event} ${JSON.stringify(details)}`);
    this.mirrorChanges = new MirrorChanges(context.globalState, diagnostic);
    this.collaboration = new CollaborationBridge((message) => {
      // handleFatalRoomError says it: this window is out for now, but the room is not over.
      if (message.type === "room.error" && message.fatal && this.leftOut(message.code)) return;
      if (message.type === "agent.config") {
        this.agentProvider = message.config.provider;
        if (this.state.workspace) void this.handoffs.setProvider(this.state.workspace, message.config.provider);
      }
      if (message.type === "room.welcome") { this.state.hostConnection?.welcome(); this.state.leftOut = false; }
      if (message.type === "room.welcome" && this.state.mode === "join" && !this.state.admitted) this.joined();
      if (message.type === "room.welcome" && this.state.mode === "host") {
        const self = message.participants.find((participant) => participant.id === message.selfId);
        if (self && !(self.hostWindow && self.capabilities.includes("reviewer"))) void this.grantHostReviewer(self.capabilities.includes("reviewer") ? undefined : self.id);
      }
      const alert = this.chat.alertFor(message);
      this.chat.handle(message);
      if (alert) this.notify(alert);
      if (message.type === "agent.event" && message.event.type === "turn.completed") void vscode.commands.executeCommand("git.refresh");
    }, (turnId, revision, diff) => this.chat.previewWorkspaceDiff(turnId, revision, diff),
    (workspace) => this.workspaceSynchronized(workspace), context.globalStorageUri.fsPath,
    diagnostic,
    (message, info) => this.handleFatalRoomError(message, info),
    (message) => this.incoming.receive(message), this.mirrorChanges);
    this.status.name = "MultiCode";
    this.setIdle();
    this.status.show();
    context.subscriptions.push(this.collaboration.onDidChangeStatus((status) => {
      this.bridgeStatus = status;
      if (status === "reconnecting") this.chat.reconnecting();
      this.state.hostConnection?.bridgeStatus(status);
      this.showConnection();
    }));
  }

  get idle(): boolean { return !this.process.running && !this.state.ready; }

  async host(): Promise<void> {
    if (!this.ensureIdle() || !await this.trustedToHost()) return;
    await this.refreshAuthor();
    const folder = this.hostFolder();
    if (!folder) return;
    const cwd = await this.ensureDirectWorkspace(folder);
    if (!cwd) return;
    let includeSensitive = false;
    try {
      const { repository, sensitivePaths, hiddenPaths } = await inspectHosting(cwd);
      const warning = hostingRepositoryWarning(repository) ?? (hiddenPaths.length ? hiddenChangesMessage(hiddenPaths) : undefined);
      if (warning) {
        const choice = await notify.warn(warning, { modal: true }, ...(repository.dirty ? ["Open Source Control"] : []));
        if (choice === "Open Source Control") void vscode.commands.executeCommand("workbench.view.scm");
        return;
      }
      if (sensitivePaths.length) {
        const { message, detail } = sensitiveFilesQuestion(sensitivePaths);
        if (await notify.warn(message, { modal: true, detail }, "Share These Files") !== "Share These Files") return;
        includeSensitive = true;
      }
    } catch (error) {
      // Not a repository, no commits yet, or git missing: the CLI would stop on the same thing, after the agent picker.
      void notify.error(errorText(error));
      return;
    }
    const provider = await pickHostAgent((agent) => this.cli.agentInstalled(agent));
    if (!provider) return;
    this.agentProvider = provider;
    const projectSettings = provider === "claude" && await this.projectSettings();
    if (projectSettings === undefined) return;
    const launch = await this.signIn.prepareHost(provider, agentExecutable(provider), projectSettings);
    if (!launch) return;
    const args = this.hostArguments(provider, launch.claudeAuth, cwd, projectSettings);
    if (includeSensitive) args.push("--include-sensitive");
    // A CLI without `multicode conversations` (a custom multicode.executable) is only asked whether to continue the last one.
    // One that never answers would leave Host doing nothing, so it is stopped and the room is not started.
    let conversations: ReturnType<typeof parseConversations>;
    try {
      conversations = parseConversations(await this.cli.run(["conversations", "--agent", provider, "--json"], cwd, { echo: "stderr", timeoutMs: conversationsTimeoutMs, maxBytes: 1024 * 1024 }), provider);
    } catch (error) {
      if (error instanceof CliTimeoutError) {
        void notify.error(`MultiCode did not list your ${provider === "claude" ? "Claude" : "Codex"} conversations within ${conversationsTimeoutMs / 1000} seconds, so the room was not started. If multicode.executable is set, check that it runs.`);
        return;
      }
      conversations = undefined;
    }
    if (conversations) {
      if (conversations.length) {
        const picked = await pickConversation(provider, conversations);
        if (picked === undefined) return;
        if (picked) args.push("--resume-conversation", picked);
      }
    } else if (this.context.workspaceState.get<boolean>(conversationKey(provider, cwd))) {
      const resume = await askContinueConversation(provider);
      if (resume === undefined) return;
      // --resume-claude also works with a custom MultiCode executable that predates --resume.
      if (resume) args.push(provider === "claude" ? "--resume-claude" : "--resume");
    }
    await this.context.workspaceState.update(conversationKey(provider, cwd), true);
    this.startSession("host", args, cwd, { credentials: launch.credentials, billing: launch.billing });
  }

  /** Hosting runs an agent on this folder, so it needs Workspace Trust; joining and viewing work in Restricted Mode. */
  private trustedToHost(): Promise<boolean> {
    return ensureTrustedToHost({
      isTrusted: vscode.workspace.isTrusted,
      showWarningMessage: notify.warn,
      executeCommand: (command) => vscode.commands.executeCommand(command),
    });
  }

  /** Whether the room loads the repository's Claude settings; asks when only the folder's settings say so (see loadProjectSettings). */
  private async projectSettings(): Promise<boolean | undefined> {
    return loadProjectSettings(this.context.workspaceState, notify.warn);
  }

  /**
   * `multicode host` arguments from the settings; the caller adds any resume flags. A room that is `resumed` stays on the
   * relay it was opened on, and in the approval mode it was left in, whatever the settings say by now: the host may have
   * made it stricter during the room. One `handedOver` from another machine keeps its limits too, as its new host
   * accepted them.
   */
  private hostArguments(provider: AgentProvider, claudeAuth: string | undefined, workspace: string, projectSettings: boolean, resumed?: { name: string | undefined; handedOver: boolean }): string[] {
    const handedOver = resumed?.handedOver === true, name = resumed?.name;
    const args = ["host", "--agent", provider, "--name", name ?? this.displayName()];
    if (provider === "claude") {
      args.push("--claude-auth", claudeAuth ?? "api-key");
      const { mode } = modeSetting("claude");
      if (mode !== "ask" && !resumed) args.push("--claude-mode", mode);
      if (projectSettings) args.push("--claude-project-settings");
      // An older CLI refuses the flag; RoomProcess explains that.
      args.push(...claudeSandboxArguments(setting("claudeSandbox", false), setting<unknown>("claudeSandboxAllowedDomains", [])));
      args.push(...mcpServerArguments(setting<unknown>("claudeMcpServers", [])));
      // The setting is for every project; each gets the ones it has.
      const commands = claudeCommandArguments(setting<unknown>("claudeCommands", []), workspace);
      if (commands.missing.length) this.output.appendLine(`This workspace has no ${commands.missing.map((name) => `/${name}`).join(", ")} in .claude/commands or .claude/skills, so the room can't run ${commands.missing.length === 1 ? "it" : "them"}.`);
      args.push(...commands.args);
    }
    // Only a mode other than the default is passed, so a custom multicode.executable from before Codex had modes still starts.
    if (provider === "codex" && !resumed) { const { mode, defaultMode } = modeSetting("codex"); args.push(...codexModeArguments(mode, defaultMode)); }
    // An older CLI refuses --mcp-server for Codex and says so.
    if (provider === "codex") args.push(...mcpServerArguments(setting<unknown>("codexMcpServers", [])));
    const providerExecutable = agentExecutable(provider);
    if (providerExecutable) args.push("--agent-executable", providerExecutable);
    if (handedOver) return args;
    const relay = resumed ? "" : setting("relayUrl", "").trim();
    if (relay) args.push("--relay", relay);
    const promptLimit = setting("promptLimit", 0);
    if (validPromptLimit(promptLimit)) args.push("--prompt-limit", String(promptLimit));
    const spendLimit = setting("spendLimitUsd", 0);
    if (validSpendLimit(spendLimit)) args.push("--spend-limit", spendLimit.toFixed(2));
    return args;
  }

  /**
   * After a window reload (or a VS Code restart) the host process is gone, but
   * its room is paused, not ended: the relay keeps it open for 10 minutes. A
   * room this window was hosting moments ago comes back by itself; an older one
   * is offered, without a dialog in the way. So is a room handed to this person:
   * one that arrived comes back by itself, one whose handoff stopped partway is
   * offered (see `hostedResume`).
   */
  private async resumeHostedRoom(handoff: WorkspaceHandoff, workspace: string): Promise<void> {
    const plan = hostedResume(handoff, Date.now());
    if (plan.action === "forget") {
      await this.handoffs.forget(workspace);
      if (plan.text) void notify.warn(plan.text);
      return;
    }
    if (!await this.trustedToHost()) return;
    if (plan.action === "ask") {
      const choice = await (handoff.handedOver ? notify.warn : notify.info)(plan.text, plan.resume, plan.other);
      if (choice === "Leave It") { await this.handoffs.forget(workspace); return; }
      if (choice === "End Room") {
        await this.handoffs.forget(workspace);
        await this.cli.run(["end"], workspace).catch((error: unknown) => this.output.appendLine(`Could not end the paused room: ${errorText(error)}`));
        return;
      }
      if (choice !== plan.resume || this.process.running) return;
    }
    const provider = handoff.provider ?? "codex";
    const projectSettings = provider === "claude" && await this.projectSettings();
    if (projectSettings === undefined) return;
    const launch = await this.signIn.prepareHost(provider, agentExecutable(provider), projectSettings);
    if (!launch || this.process.running) return;
    this.agentProvider = provider;
    this.startSession("host", [...this.hostArguments(provider, launch.claudeAuth, workspace, projectSettings, { name: handoff.name, handedOver: handoff.handedOver !== undefined }), "--resume", "--resume-room-only"], workspace, { credentials: launch.credentials, billing: launch.billing });
  }

  async restoreWorkspaceSession(): Promise<void> {
    const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!this.idle || !workspace) return;
    const saved = await this.handoffs.get(workspace);
    if (!saved) return;
    const { handoff, token } = saved;
    if (handoff.mode === "host") { await this.resumeHostedRoom(handoff, workspace); return; }
    if (!token || !validRoomToken(token)) return;
    const name = handoff.name ?? this.displayName();
    this.agentProvider = handoff.provider ?? "codex";
    this.state = { mode: "join", roomCode: token, workspace, sessionId: handoff.roomId, ready: true, admitted: true, active: { relay: handoff.relay, token, name, role: handoff.role } };
    this.chat.start("join", handoff.roomLabel);
    this.chat.ready(handoff.roomLabel);
    this.setStatus(`$(people) MultiCode: ${handoff.roomLabel}`, "Click to send a prompt", "multicode.sendPrompt");
    void vscode.commands.executeCommand("setContext", "multicode.connected", true);
    // Opening the room's mirror restarts the extension, and the host takes co-author credit from each new hello.
    await this.refreshAuthor();
    this.collaboration.connect(handoff.relay, token, name, { role: handoff.role, hostTransfer: true });
    this.openChat();
  }

  async join(providedToken?: string): Promise<void> {
    if (!this.ensureIdle()) return;
    const name = this.displayName();
    if (!validDisplayName(name)) {
      void notify.error("multicode.displayName cannot contain control characters, line breaks or text-direction characters. Change it to join a room.", "Open Settings").then((selection) => {
        if (selection === "Open Settings") void vscode.commands.executeCommand("workbench.action.openSettings", "multicode.displayName");
      });
      return;
    }
    await this.refreshAuthor();
    const pasted = providedToken ?? await askRoomToken();
    if (!pasted?.trim()) return;
    // Only the token or link goes to the CLI, which may be an older one that reads nothing else.
    const found = roomInvite(pasted);
    if ("error" in found) { void notify.error(`Could not join: ${found.error}`); return; }
    const relay = setting("relayUrl", "").trim();
    const invite = found.invite;
    const parsed = parseInvite(invite, relay || publicRelayUrl);
    // This window joins itself, as it already does after a reload: no CLI (and so no Node.js) is needed to join.
    // The git identity it shares for co-author credit was set (or cleared, with credit off) by refreshAuthor above.
    this.state.hostConnection?.dispose();
    this.collaboration.disconnect();
    this.state = {
      ready: true,
      mode: "join",
      roomCode: invite,
      workspace: this.workspaceDirectory(),
      pending: { relay: parsed.baseUrl, token: `${parsed.code}.${parsed.secret}${parsed.reviewerSecret ? `.${parsed.reviewerSecret}` : ""}`, name, role: "participant" },
    };
    this.output.appendLine(`\nJoining room ${parsed.code} as ${name}…`);
    this.chat.start("join", this.roomLabel());
    this.openChat();
    this.setStatus("$(sync~spin) MultiCode: joining", "Open the shared agent room", "multicode.sendPrompt");
    void vscode.commands.executeCommand("setContext", "multicode.connected", true);
    this.connectWhenSafe();
  }

  /** The host admitted this window's join: show the room. */
  private joined(): void {
    this.state.admitted = true;
    const label = this.roomLabel() ?? "connected";
    this.chat.ready(label);
    this.setStatus(`$(people) MultiCode: ${label}`, "Open the shared agent room", "multicode.sendPrompt");
  }

  /** Host: the offer went out (`handOffRoom`); the host's `handoff` status events say the rest. */
  handoffOffered(name: string): void {
    if (this.state.handoff) return;
    this.state.handoff = { name, state: "offered" };
    this.chat.setHandoff({ handoffTo: name });
    void vscode.commands.executeCommand("setContext", "multicode.handoffPending", true);
  }

  /** Host: where a handoff stands, as the host tells this window (for one started here or in a terminal). */
  private hostHandoffStatus(event: Extract<SessionStatusEvent, { kind: "handoff" }>): void {
    const { handoff, show, text } = hostHandoffEvent(this.state.handoff, event);
    this.state.handoff = handoff;
    if (!show) return;
    this.chat.setHandoff(show === "pending" ? { handoffTo: event.participant.name } : {});
    void vscode.commands.executeCommand("setContext", "multicode.handoffPending", show === "pending");
    // A host that stops next says how the room ended as it exits (see handoffExit).
    if (show === "carried-on" && text) void notify.warn(text);
  }

  /** The host stopped after a handoff: someone else hosts the room now, or it paused here because the handoff didn't finish. */
  private endAfterHandoff(state: RoomSessionState, after: NonNullable<ReturnType<typeof handoffExit>>): void {
    if (after.outcome === "handed-off") {
      void this.forgetHandoff();
      this.clearRoom();
      this.chat.stopped(after.text);
      void notify.info(after.text);
      return;
    }
    // The room is saved here, paused, and so is this window's record of it: the new host may hold it, or may not.
    if (state.workspace) void this.handoffs.touch(state.workspace);
    this.clearRoom();
    this.chat.stopped(after.text);
    void notify.warn(after.text, "Resume Room").then((choice) => { if (choice) void this.restoreWorkspaceSession(); });
  }

  /** An offer to hand this window the room: in the chat, the / menu and a notification, until it is answered or withdrawn. */
  private handoffOfferArrived(offer: TransferOffer): void {
    const lines = handoffOfferText(offer, "window");
    this.chat.setHandoff({ handoffOffer: { from: offer.from.name } });
    this.chat.note(`${lines.join(" ")} Accept or decline it from the / menu.`, true);
    void vscode.commands.executeCommand("setContext", "multicode.handoffOffered", true);
    void notify.info(lines[0] ?? "", "Accept…", "Decline", "Details").then((choice) => {
      if (this.incoming.offer !== offer) return;
      if (choice === "Accept…") void this.acceptHandoff();
      else if (choice === "Decline") this.declineHandoff();
      else if (choice === "Details") this.openChat();
    });
  }

  private clearIncomingOffer(): void {
    this.chat.setHandoff({});
    void vscode.commands.executeCommand("setContext", "multicode.handoffOffered", false);
  }

  /**
   * Take the room offered to this window, in a clean checkout of its repository that the person picks (this window's
   * own folder is usually MultiCode's read-only mirror of the room). `multicode receive-handoff` checks the checkout,
   * then receives the room into it; see IncomingHandoff.
   */
  async acceptHandoff(): Promise<void> {
    const offer = this.incoming.offer;
    if (!offer || this.incoming.receiving) { void notify.info(this.incoming.receiving ? "The room is already on its way to you." : "No one has offered you the room."); return; }
    const from = plainNotice(offer.from.name);
    const checkout = await pickHandoffCheckout(this.handoffCheckouts(), from);
    if (!checkout) return;
    // Withdrawn or expired while the picker was open: its notification may have gone unseen behind the picker.
    const gone = `The offer of the room from ${from} ended while you were choosing a folder, so nothing was taken over.`;
    if (this.incoming.offer !== offer) { void notify.info(gone); return; }
    if (this.inMultiCodeStorage(checkout)) { void notify.warn("That folder is MultiCode's copy of the room. Choose your own clean checkout of the repository."); return; }
    // Checking the checkout runs git there, which can run programs that the folder's own git settings name.
    const ownFolder = this.handoffCheckouts().some((folder) => isWithin(folder, checkout));
    if (ownFolder && !await this.trustedToHost()) return;
    const take = "Take Over Room";
    const detail = [...handoffOfferText(offer, "window"), `It moves into ${checkout}, and this window then hosts the room from there.${ownFolder ? "" : " MultiCode runs git in that folder with the folder's own settings, so continue only if you trust what is in it."}`].map(plainNotice).join("\n\n");
    if (await notify.warn(`Take over the room from ${from}?`, { modal: true, detail }, take) !== take) return;
    if (this.incoming.offer !== offer || this.incoming.receiving) { void notify.info(this.incoming.receiving ? "The room is already on its way to you." : gone.replace("choosing a folder", "confirming")); return; }
    const connection = this.collaboration.transferIdentity;
    if (!connection) { void notify.warn("This window isn't connected to the room, so the handoff wasn't accepted."); return; }
    if (!this.incoming.accept(checkout, { code: connection.code, secret: connection.secret, name: this.state.active?.name ?? this.displayName(), identity: connection.identity, relay: this.state.active?.relay ?? "", signed: connection.signed })) return;
    this.setStatus("$(sync~spin) MultiCode: receiving the room", "Checking your checkout, then receiving the room");
    this.chat.note(`Checking ${checkout}, then receiving the room…`);
  }

  declineHandoff(): void {
    if (this.incoming.receiving) { void notify.info("The room is already on its way to you."); return; }
    if (!this.incoming.decline()) void notify.info("No one has offered you the room.");
  }

  /** This window's folders a room could move into: not the room's mirror, which MultiCode keeps in its own storage. */
  private handoffCheckouts(): string[] {
    return (vscode.workspace.workspaceFolders ?? []).filter((folder) => folder.uri.scheme === "file").map((folder) => folder.uri.fsPath).filter((folder) => !this.inMultiCodeStorage(folder));
  }

  private inMultiCodeStorage(folder: string): boolean {
    return isWithin(this.context.globalStorageUri.fsPath, folder);
  }

  /** The checkout can't take the room (or the CLI couldn't start): the offer still stands, so offer another folder. */
  private async handoffRefused(offer: TransferOffer, reason: string): Promise<void> {
    this.showConnection();
    const text = `That folder can't take the room over: ${reason}`;
    this.chat.note(text, true);
    const choice = await notify.error(text, "Choose Another Folder", "Decline");
    if (this.incoming.offer !== offer || this.incoming.receiving) return;
    if (choice === "Choose Another Folder") await this.acceptHandoff();
    else if (choice === "Decline") this.declineHandoff();
  }

  private async incomingEnded(outcome: IncomingOutcome): Promise<void> {
    this.clearIncomingOffer();
    if (outcome.outcome === "hosting") { await this.takeOverRoom(outcome); return; }
    this.showConnection();
    if (outcome.outcome === "declined") { this.chat.note("You declined the room."); return; }
    const ended = `The handoff ${outcome.outcome === "cancelled" ? "was cancelled" : "failed"}: ${outcome.reason}`;
    if (!outcome.mayBeIn) {
      this.chat.note(ended, true);
      void notify.warn(ended);
      return;
    }
    // The room's credentials reached the checkout, so the room may be saved there, as the old host's side says too.
    // The record written as they arrived makes the window that opens the checkout ask before resuming it.
    const from = outcome.offer.from.name;
    const here = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const opensHere = here !== undefined && samePath(here, outcome.mayBeIn);
    const text = `${ended}. The room may be saved, paused, in ${outcome.mayBeIn}. Resume it there only if ${from} doesn't have it: ${opensHere ? "leave the room and reload this window" : "open that folder"}, and MultiCode asks.`;
    this.chat.note(text, true);
    const open = "Open Folder";
    const choice = await notify.warn(text, ...(opensHere ? [] : [open]));
    if (choice === open) await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(outcome.mayBeIn), { forceNewWindow: false });
  }

  /**
   * Note in the checkout's record that a room handed to this window is there (`arrived`), or may be: its state started
   * arriving, so if the handoff stops or this window closes now, the window that opens the checkout can say so and ask.
   */
  private async recordIncoming(offer: TransferOffer, checkout: string, arrived: boolean): Promise<void> {
    await this.handoffs.persist({
      workspace: checkout,
      connection: { relay: this.state.active?.relay ?? "", name: this.state.active?.name ?? this.displayName(), role: "participant" },
      mode: "host",
      provider: offer.agent.provider,
      roomLabel: this.roomLabel() ?? "",
      roomId: undefined,
      now: Date.now(),
      handedOver: { from: offer.from.name, arrived },
    }).catch((error: unknown) => this.output.appendLine(`Could not note where the room is arriving: ${errorText(error)}`));
  }

  /**
   * The room is saved in the checkout, paused: leave it as a participant and carry it on as its host, as the terminal
   * does after /accept-handoff. In this window when it has the checkout open; otherwise the window opens the checkout,
   * and the window that opens resumes the room (`handedOver`), as after a reload.
   */
  private async takeOverRoom(outcome: Extract<IncomingOutcome, { outcome: "hosting" }>): Promise<void> {
    const { offer, checkout, branch, conversation } = outcome;
    // This window's join is over; the checkout's record says the room arrived there, for whichever window carries it on.
    await this.forgetHandoff().catch(() => undefined);
    await this.recordIncoming(offer, checkout, true);
    this.clearRoom();
    const text = `The room is yours. Its changes are uncommitted on branch ${branch}. ${conversation} Starting to host it…`;
    // No Back to start while the room is being taken up: going back would forget the record its resume reads. It
    // returns if the resume ends without starting the room (it starts the chat afresh when it does).
    this.chat.stopped(text, true);
    void notify.info(text);
    const here = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    try {
      if (here && samePath(here, checkout)) await this.restoreWorkspaceSession();
      else await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(checkout), { forceNewWindow: false });
    } finally {
      this.chat.continued();
    }
  }

  /** For the chat view: a failed request rejects, so the view reports it on the action (any failure with `rejectAll`); the rest are warnings. */
  async chatAction(pending: ActionResult | Promise<ActionResult>, rejectAll = false): Promise<void> {
    const result = await pending;
    if (result.ok) { if (result.warning) void notify.warn(result.warning); return; }
    if (rejectAll || result.reason === "error") throw new Error(result.message);
    void notify.warn(result.message);
  }

  /** Shows a notification for something that needs this person, unless they are already looking at the room. */
  private notify(alert: RoomAlert): void {
    if (!setting("notifications", true)) return;
    if (vscode.window.state.focused && this.chat.visible) return;
    const show = alert.kind === "approval" || alert.kind === "question" ? notify.warn : notify.info;
    void show(alert.text, "Open MultiCode").then((choice) => { if (choice) this.openChat(); });
  }

  /** The git identity sent to the host for co-author credit, unless the person turned it off. */
  private async refreshAuthor(): Promise<void> {
    if (!setting("creditInPullRequests", true)) { this.collaboration.setAuthor(undefined); return; }
    const cwd = this.workspaceDirectory();
    // git from PATH only: the folder may be untrusted, or a room's mirror, and on Windows a git.exe in it would run instead.
    const env = this.cli.environment();
    const read = (key: string) => new Promise<string>((resolve) => execFile(programPath("git", { environment: env }), ["config", key], { cwd, env, timeout: 5_000 }, (error, stdout) => resolve(error ? "" : String(stdout).trim()))).catch(() => "");
    const [name, email] = await Promise.all([read("user.name"), read("user.email")]);
    this.collaboration.setAuthor(name && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) ? { name: name.slice(0, 128), email: email.slice(0, 256) } : undefined);
  }

  private roomRoot(): string { return path.resolve(this.state.workspace ?? this.workspaceDirectory()); }

  /** Repository-relative paths for the composer's @ picker, best matches first. */
  async searchWorkspaceFiles(query: string): Promise<string[]> {
    return rankFileMatches(await this.workspaceFiles(), query);
  }

  /** The room workspace's files, listed again after 30 seconds, or now when `refresh` is set. */
  private async workspaceFiles(refresh = false): Promise<string[]> {
    const root = this.roomRoot();
    if (refresh || !this.fileIndex || this.fileIndex.root !== root || Date.now() - this.fileIndex.at > 30_000) {
      const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(root, "**/*"), "{**/node_modules/**,**/.git/**,**/dist/**,**/build/**,**/out/**,**/coverage/**,**/.next/**}", 20_000);
      const files = uris.flatMap((uri) => roomRelativePath(root, uri.fsPath) ?? []).sort();
      this.fileIndex = { root, files, at: Date.now() };
    }
    return this.fileIndex.files;
  }

  /** "Add Selection to Prompt": mention the selected lines as `@file#L10-20`, or the whole file when nothing is selected. */
  async addSelectionToPrompt(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (editor) await this.addFileToPrompt(editor.document.uri, selectionLines(editor.selection));
  }

  /** Explorer and editor "Add File to Prompt": insert an @mention into the composer. */
  async addFileToPrompt(uri: vscode.Uri | undefined, lines?: string): Promise<void> {
    const target = uri ?? vscode.window.activeTextEditor?.document.uri;
    if (!target) return;
    const relative = roomRelativePath(this.roomRoot(), target.fsPath);
    if (!relative) {
      void notify.warn("That file is outside the room workspace, so the agent can't see it.");
      return;
    }
    this.openChat();
    this.chat.insertMention(lines ? `${relative}#${lines}` : relative);
  }

  async reviewChanges(): Promise<void> {
    await vscode.commands.executeCommand("git.refresh");
    await vscode.commands.executeCommand("workbench.view.scm");
  }

  async openChangedFile(file: string): Promise<void> {
    // The host names the file, and a symlink in the mirror could point anywhere.
    let target: string | undefined;
    try {
      target = resolveChangedFile(this.roomRoot(), file, realpathSync.native, linkOnDisk, (candidate) => { try { lstatSync(candidate); return true; } catch { return false; } });
    } catch { /* A dangling link: refused below. */ }
    if (!target) {
      void notify.warn("MultiCode refused to open a change outside the room workspace.");
      return;
    }
    const uri = vscode.Uri.file(target);
    if ((await vscode.commands.getCommands(true)).includes("git.openChange")) {
      await vscode.commands.executeCommand("git.openChange", uri);
      return;
    }
    try { await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri)); }
    catch { await this.reviewChanges(); }
  }

  async openWorkspaceFile(reference: string): Promise<void> {
    const parsed = parseWorkspaceFileReference(reference);
    if (!parsed) return;
    const root = this.roomRoot();
    let file = parsed.file;
    try {
      const inside = !path.isAbsolute(file) && roomRelativePath(root, file) && followLinksInside(root, path.resolve(root, file), realpathSync.native, linkOnDisk);
      if (inside && !existsSync(inside)) {
        // Agents often name a file without its folder.
        const named = filesNamed(await this.workspaceFiles(true), file);
        const chosen = named.length > 1 ? (await vscode.window.showQuickPick(named.map((name) => ({ label: withoutIcons(name), name })), { placeHolder: `Which ${plainNotice(file)}?` }))?.name : named[0];
        if (named.length > 1 && !chosen) return;
        file = chosen ?? file;
      }
      const realTarget = resolveWorkspaceFile(root, file, realpathSync.native, linkOnDisk);
      if (!realTarget) {
        void notify.warn("MultiCode refused to open a link outside the room workspace.");
        return;
      }
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(realTarget));
      const line = Math.min(Math.max(0, (parsed.line ?? 1) - 1), Math.max(0, document.lineCount - 1));
      const column = Math.min(Math.max(0, (parsed.column ?? 1) - 1), document.lineAt(line).text.length);
      const position = new vscode.Position(line, column);
      await vscode.window.showTextDocument(document, { preview: true, selection: new vscode.Range(position, position) });
    } catch {
      void notify.warn(`MultiCode could not open ${parsed.file}.`);
    }
  }

  openChat(): void { void vscode.commands.executeCommand(`${MultiCodeChatView.viewType}.focus`); }

  async stop(): Promise<void> {
    if (!this.process.running) {
      await this.forgetHandoff();
      this.clearRoom();
      this.chat.stopped();
      return;
    }
    this.chat.stopping();
    this.status.text = "$(sync~spin) MultiCode: stopping";
    this.process.stop();
  }

  async openPreview(): Promise<void> { await this.collaboration.showPreview(); }

  dispose(): void {
    this.state.hostConnection?.dispose();
    // Pauses a hosted room, which the next window resumes, without its exit forgetting the room's handoff on the way out.
    this.process.pause();
    if (this.aliveTimer) clearInterval(this.aliveTimer);
    for (const disposable of [this.chat, this.collaboration, this.output, this.status]) disposable.dispose();
  }

  /** `args` are written to the output channel, so they never hold a secret; `launch.env` carries those. */
  private startSession(mode: "host", args: string[], cwd: string, launch: { credentials?: AgentCredentials | undefined; billing?: HostBilling | undefined; roomCode?: string; env?: NodeJS.ProcessEnv } = {}): void {
    this.state.hostConnection?.dispose();
    this.state = { ready: false, mode, folder: cwd, roomCode: launch.roomCode, hostConnection: mode === "host" ? this.newHostConnection() : undefined, billing: launch.billing };
    this.collaboration.disconnect();
    this.output.clear();
    // No secret to hide: a join's invite, with the room secret and any reviewer credential, is in `launch.env`.
    this.output.appendLine(`$ multicode ${args.join(" ")}\n`);
    this.chat.start(mode, this.roomLabel(), launch.billing);
    this.openChat();
    this.setStatus(`$(sync~spin) MultiCode: ${mode === "host" ? "hosting" : "joining"}`, this.withBilling("Open MultiCode output"), "multicode.sendPrompt");
    void vscode.commands.executeCommand("setContext", "multicode.connected", true);
    void vscode.commands.executeCommand("setContext", "multicode.hosting", true);
    this.process.start(mode, args, cwd, { credentials: launch.credentials, ...(launch.env ? { env: launch.env } : {}) });
  }

  private onStatus(event: SessionStatusEvent): void {
    const state = this.state;
    // Only a host runs the CLI; a window joins rooms itself.
    if (state.mode !== "host") return;
    if (event.kind === "workspace") {
      Object.assign(state, { workspace: event.path, sessionId: event.sessionId, hostControl: new HostControl(event.sessionId), ready: true } satisfies Partial<RoomSessionState>);
      this.connectWhenSafe();
    } else if (event.kind === "loopback") {
      state.hostConnection?.loopbackAnnounced(event.url);
    } else if (event.kind === "invite" && event.token !== state.roomCode) {
      const label = event.token.slice(0, 11);
      Object.assign(state, { roomCode: event.token, reviewerToken: event.reviewerToken } satisfies Partial<RoomSessionState>);
      state.hostControl?.markReady();
      this.chat.ready(label);
      this.setStatus(`$(broadcast) MultiCode: ${label}`, this.withBilling("Click to send a prompt"));
      if (event.resumed) {
        // Everyone already has the invite; don't overwrite the clipboard.
        void notify.info(`Resumed your MultiCode room ${label}.`, "End Room").then((choice) => { if (choice) void this.stop(); });
      } else {
        void vscode.env.clipboard.writeText(inviteShareText(event.token));
        void notify.info("MultiCode room is ready. Shareable install and join instructions were copied to your clipboard.");
      }
      // The host's own client joins as a reviewer, on a channel nobody else in the room can forge.
      state.pending = { relay: event.relayUrl, token: event.reviewerToken ?? event.token, name: this.displayName(), role: "participant" };
      state.hostConnection?.invite(event.relayUrl, state.pending.token);
      this.connectWhenSafe();
    } else if (event.kind === "reviewer-invite") {
      state.reviewerToken = event.reviewerToken;
      state.hostConnection?.reviewerInvite(event.reviewerToken);
    } else if (event.kind === "relay") {
      // No room yet: the host is still trying to create it, and the chat would only say it is starting.
      if (!state.ready && event.state === "reconnecting" && event.relayUrl) this.chat.handle({ type: "room.error", message: unreachableMessage(event.relayUrl) });
      if (!state.hostConnection?.relayChanged(event.state)) return;
      this.showConnection();
      if (event.state !== "connected") this.chat.handle({ type: "room.error", message: event.state === "lost" ? "The relay closed the room, so participants can't reach it." : "Participants can't reach the room; reconnecting to the relay." });
    } else if (event.kind === "error") {
      state.failure = agentLoginFailure(this.agentProvider, event.message);
    } else if (event.kind === "newcomers") {
      this.chat.setNewcomersView(event.viewing);
    } else if (event.kind === "handoff") {
      this.hostHandoffStatus(event);
    } else if (event.kind === "resume-failed") {
      // A room handed to someone else stops this way too, after its `handoff` event: that is how a handoff ends well.
      if (state.handoff?.state !== "handed-off") state.resumeFailure = event.reason;
    } else if (event.kind === "agent-version") {
      void this.warnAgentVersion(event);
    }
  }

  private onExit({ code, signal, stopping }: RoomProcessExit): void {
    const state = this.state;
    const after = handoffExit(state.handoff);
    if (after) { this.endAfterHandoff(state, after); return; }
    const unexpected = !stopping && code !== 0;
    const failure = unexpected ? state.failure : undefined;
    state.pending = undefined;
    void this.forgetHandoff();
    this.clearRoom();
    this.chat.stopped(state.resumeFailure ? `The room couldn't be resumed: ${state.resumeFailure}.` : failure ? failure : unexpected ? `Session ended unexpectedly (${signal ?? `code ${code ?? "unknown"}`})` : "Room closed");
    if (unexpected) void this.reportUnexpectedExit(failure);
  }

  /**
   * Say why the CLI stopped: its own error when it sent one, else a Node.js too old
   * to run it, else that it ended unexpectedly. Each offers the output and Check Setup.
   */
  private async reportUnexpectedExit(failure?: string): Promise<void> {
    if (!failure && this.cli.runsNode()) {
      const version = await nodeVersion(this.cli.environment());
      if (version && nodeTooOld(version)) { this.reportNodeNeeded(`Node.js ${version} is on your PATH.`); return; }
    }
    const choice = await notify.error(failure ? `MultiCode: ${failure}` : "The MultiCode session ended unexpectedly. See the MultiCode output for details.", "Show Output", "Check Setup");
    if (choice === "Show Output") this.output.show(true);
    else if (choice === "Check Setup") void vscode.commands.executeCommand("multicode.doctor");
  }

  /** The agent CLI is older than MultiCode supports: say so once per provider and version, with a way to see more. */
  private async warnAgentVersion(event: Extract<SessionStatusEvent, { kind: "agent-version" }>): Promise<void> {
    const key = `multicode.agentVersionWarned.${event.provider}`;
    if (this.context.globalState.get<string>(key) === event.version) return;
    await this.context.globalState.update(key, event.version);
    if (await notify.warn(event.message, "Run doctor")) await doctor(this, event.provider);
  }

  private connectWhenSafe(): void {
    const state = this.state;
    const connection = state.ready ? state.pending : undefined;
    if (!connection) return;
    state.pending = undefined;
    state.active = connection;
    if (state.hostConnection) state.hostConnection.connect();
    // A participant's window can take the room over (see IncomingHandoff); the host's own never is offered it.
    else this.collaboration.connect(connection.relay, connection.token, connection.name, { role: connection.role, mirrorWorkspace: state.mode !== "host", hostTransfer: state.mode === "join" });
    // Saves `connection.relay`, never the host's loopback address.
    void this.persistHandoff();
    if (state.mode !== "host") return;
    if (this.aliveTimer) clearInterval(this.aliveTimer);
    this.aliveTimer = setInterval(() => { if (this.process.running && this.state.workspace) void this.handoffs.touch(this.state.workspace); }, 30_000);
  }

  private newHostConnection(): HostConnectionChoice {
    const choice: HostConnectionChoice = new HostConnectionChoice({
      connect: (target) => {
        if (this.state.hostConnection !== choice) return;
        this.collaboration.connect(target.url, target.token, this.state.active?.name ?? this.displayName(), { mirrorWorkspace: false });
        // Before the room admits it, so its arrival isn't announced as someone else's under the host's name. The welcome asks
        // again if the host didn't hear it in time, or is an older one that refuses a key it hasn't met.
        const rejoinKey = this.collaboration.rejoinKey;
        if (rejoinKey) void this.state.hostControl?.grantOwnWindow(rejoinKey);
      },
      log: (message) => this.output.appendLine(`\n${message}`),
    });
    return choice;
  }

  /** Display the public code only, including when the invite was a direct link. */
  private roomLabel(): string | undefined {
    const token = this.state.roomCode;
    if (!token) return undefined;
    try { return parseInvite(token, publicRelayUrl).code; }
    catch { return undefined; }
  }

  /** The status bar for a ready room: the bridge's status, or on loopback whether participants can reach the room. */
  private showConnection(): void {
    if (!this.state.ready) return;
    const label = this.state.hostConnection?.label(this.bridgeStatus) ?? this.bridgeStatus;
    this.status.text = label === "connected" ? `$(people) MultiCode: ${this.roomLabel() ?? "connected"}` : `$(${label === "relay lost" ? "warning" : "sync~spin"}) MultiCode: ${label}`;
  }

  private async workspaceSynchronized(workspace: SynchronizedWorkspace): Promise<void> {
    const state = this.state;
    if (state.mode !== "join") return;
    if (state.workspace && !samePath(state.workspace, workspace.root)) await this.handoffs.forget(state.workspace);
    Object.assign(state, { workspace: workspace.root, sessionId: workspace.roomId, ready: true } satisfies Partial<RoomSessionState>);
    await this.persistHandoff();
    this.setStatus(`$(check) MultiCode: synced ${workspace.commit.slice(0, 8)}`, `Shared workspace synchronized at version ${workspace.sequence}${workspace.controlFilesNote ? `\n${workspace.controlFilesNote}` : ""}`);
    const roots = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
    if (!shouldOpenAsSoleWorkspaceRoot(roots, workspace.root)) { void vscode.commands.executeCommand("git.refresh"); return; }
    this.status.text = "$(sync~spin) MultiCode: opening shared workspace";
    // VS Code may ask whether to trust the mirror as it opens; say first that it need not be.
    if (!this.context.globalState.get<boolean>(mirrorTrustNoticeKey)) {
      await this.context.globalState.update(mirrorTrustNoticeKey, true);
      await notify.info(mirrorTrustNotice, { modal: true, detail: "If VS Code asks whether you trust the authors of the folder it opens next, you can say no: prompts, approvals and previews still work." });
    }
    await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(workspace.root), { forceNewWindow: false });
  }

  private async persistHandoff(): Promise<void> {
    const { workspace, folder, active, mode, sessionId } = this.state;
    if (!workspace || !active) return;
    try {
      await this.handoffs.persist({ workspace, folder, connection: active, token: active.token, mode, provider: this.agentProvider, roomLabel: active.token.slice(0, 11), roomId: sessionId, now: Date.now() });
    } catch (error) {
      this.output.appendLine(`\nUnable to save the room handoff: ${errorText(error)}`);
      void notify.warn("The room is running, but MultiCode could not save its reconnect state. See the MultiCode output for details.");
    }
  }

  private async forgetHandoff(): Promise<void> { if (this.state.workspace) await this.handoffs.forget(this.state.workspace); }

  /**
   * Marks this window as the host's own, with every role. `selfId`: given only when it lacks the reviewer role. It is just
   * the room's word for who this window is, so it counts on the loopback connection alone (see HostControl.grantOwnWindow).
   */
  private async grantHostReviewer(selfId: string | undefined): Promise<void> {
    const { hostControl, hostConnection } = this.state, rejoinKey = this.collaboration.rejoinKey;
    if (this.reviewerGrantPending || !hostControl || !rejoinKey) return;
    this.reviewerGrantPending = true;
    const failure = await hostControl.grantOwnWindow(rejoinKey, hostConnection?.onLoopback ? selfId : undefined);
    if (failure && selfId) this.output.appendLine(`\nUnable to grant the host review controls: ${failure}`);
    this.reviewerGrantPending = false;
  }

  /** The open folder, or the extension host's own directory when none is open (for commands that work anywhere). */
  workspaceDirectory(): string {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
  }

  /** The folder to host from; with none open, says so (offering to open one) and gives undefined, so hosting stops there. */
  private hostFolder(): string | undefined {
    const directory = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (directory) return directory;
    void notify.error("Open a Git repository before hosting a MultiCode room.", "Open Folder").then((choice) => {
      if (choice === "Open Folder") void vscode.commands.executeCommand("vscode.openFolder");
    });
    return undefined;
  }

  private displayName(): string {
    const configured = setting("displayName", "").trim();
    if (configured) return configured;
    try { return userInfo().username; } catch { return "participant"; }
  }

  private ensureIdle(): boolean {
    if (this.idle) return true;
    void notify.warn("A MultiCode session is already running. Stop it before starting another.");
    return false;
  }

  private async backToStart(): Promise<void> {
    if (!this.idle) throw new Error("Stop the active MultiCode session before returning to the start screen");
    await this.forgetHandoff();
    this.clearRoom();
  }

  /** Whether a refusal with this code means only that a full room has no place for the window that hosts it: the host still runs the room for everyone in it. */
  private leftOut(code: number | undefined): boolean { return this.state.mode === "host" && this.process.running && code === closeCode.full; }

  private async handleFatalRoomError(message: string, info?: RoomClientFatalInfo): Promise<void> {
    if (this.leftOut(info?.code)) {
      this.chat.reconnecting();
      this.setStatus("$(warning) MultiCode: room full");
      if (!this.state.leftOut) this.chat.note("Your room is full, so there is no place in it for this window right now. The room carries on, and this window joins again once someone leaves.", true);
      this.state.leftOut = true;
      this.state.hostConnection?.refused();
      return;
    }
    const guest = this.state.mode === "join";
    const neverAdmitted = guest && !this.state.admitted;
    this.process.pause("SIGINT");
    await this.forgetHandoff().catch((error: unknown) => this.output.appendLine(`Could not remove the expired room handoff: ${errorText(error)}`));
    this.clearRoom();
    this.chat.reset();
    // The bridge already shows this error with an update action, so no second toast.
    if (info?.outdated) return;
    // The host ending the room is how a room normally finishes, not an error. The text is frozen in hosts and relays.
    if (guest && /^The host ended the room\b/i.test(message)) {
      const hostOwn = "Host your own room";
      void notify.info("The host ended the MultiCode room.", hostOwn).then((choice) => { if (choice === hostOwn) void this.host(); });
      return;
    }
    if (neverAdmitted) {
      void notify.error(`Could not join the MultiCode room: ${message}`, "Try Again").then((choice) => { if (choice) void this.join(); });
      return;
    }
    void notify.error(`MultiCode room ended: ${message}`);
  }

  /** Forget the current room and return the status bar to idle. Call forgetHandoff first: it needs the room's workspace. */
  private clearRoom(): void {
    this.incoming.dispose();
    this.state.hostConnection?.dispose();
    this.collaboration.disconnect();
    if (this.aliveTimer) clearInterval(this.aliveTimer);
    this.aliveTimer = undefined;
    this.state = idleState();
    this.setIdle();
    void vscode.commands.executeCommand("setContext", "multicode.connected", false);
    void vscode.commands.executeCommand("setContext", "multicode.hosting", false);
    void vscode.commands.executeCommand("setContext", "multicode.handoffPending", false);
    void vscode.commands.executeCommand("setContext", "multicode.handoffOffered", false);
  }

  private async ensureDirectWorkspace(directory: string): Promise<string | undefined> {
    const managed = await inspectManagedRoomWorktree(directory).catch(() => null);
    const original = managed?.repositoryRoot ?? directory;
    if (samePath(original, directory)) return original;
    if (managed?.version === 2) {
      try {
        await this.cli.run(["cleanup", managed.roomId, "--force"], original);
      } catch (error) {
        this.output.appendLine(`\nUnable to remove the legacy room worktrees: ${errorText(error)}`);
        void notify.error("MultiCode could not remove the legacy room worktrees. See the MultiCode output for details.");
        return undefined;
      }
      await notify.info("Legacy room worktrees were removed. Reopen Host or Join after this window switches to the original checkout.");
    } else {
      await notify.info("MultiCode uses the original checkout directly. Reopen Host or Join after this window switches folders.");
    }
    await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(original), { forceNewWindow: false });
    return undefined;
  }

  reportLaunchError(error: Error): void {
    this.output.appendLine(`\nUnable to launch MultiCode: ${error.message}`);
    if (nodeMissing(error, this.cli.runsNode())) {
      this.chat.fail(`MultiCode needs Node.js ${minimumNodeVersion} or newer on your PATH.`);
      this.reportNodeNeeded("No node was found on your PATH.");
      return;
    }
    this.chat.fail(`Unable to launch MultiCode: ${error.message}`);
    // `npm run setup:cli` only means something in a checkout of the MultiCode repository.
    const setup = fromSourceCheckout(this.context.extensionPath, this.context.extensionMode === vscode.ExtensionMode.Development)
      ? "Run npm run setup:cli or set multicode.executable in Settings."
      : "See the MultiCode output for details, or set multicode.executable in Settings.";
    void notify.error(`Unable to launch the MultiCode CLI. ${setup}`, "Open Settings").then((selection) => {
      if (selection === "Open Settings") void vscode.commands.executeCommand("workbench.action.openSettings", "multicode.executable");
    });
  }

  /** The CLI runs on the `node` on PATH: none, or one too old, is the user's to fix. */
  private reportNodeNeeded(detail: string): void {
    const message = `MultiCode needs Node.js ${minimumNodeVersion} or newer on your PATH.`;
    this.output.appendLine(`${message} ${detail}`);
    const download = "Download Node.js", checkSetup = "Check Setup";
    void notify.error(message, download, checkSetup).then((selection) => {
      if (selection === download) void vscode.env.openExternal(vscode.Uri.parse(nodeDownloadUrl));
      if (selection === checkSetup) void vscode.commands.executeCommand("multicode.doctor");
    });
  }

  private setStatus(text: string, tooltip?: string, command?: string): void {
    this.status.text = text;
    if (tooltip !== undefined) this.status.tooltip = tooltip;
    if (command) this.status.command = command;
  }

  /** A hosting tooltip with who pays for the room's prompts under it. */
  private withBilling(tooltip: string): string {
    const billing = this.state.billing;
    return billing ? `${tooltip}\nBilled to: ${billing.label}${billing.metered ? " (per token)" : ""}` : tooltip;
  }

  private setIdle(): void { this.setStatus("$(broadcast) MultiCode", "Host a MultiCode room", "multicode.host"); }
}

/** Once per value: the folder's settings hold ones that are the person's to choose, which people who set them there need to move. */
async function noticeIgnoredFolderSettings(state: vscode.Memento): Promise<void> {
  const ignored = await ignoredFolderSettings(state);
  if (!ignored.length) return;
  const choice = await notify.warn(`MultiCode ignores values in this folder's settings for ${ignored.join(", ")}: a repository can't choose these for you. If you set them, move them to your User settings.`, "Open User Settings");
  if (choice) await vscode.commands.executeCommand("workbench.action.openGlobalSettings", { query: ignored[0] });
}

export function activate(context: vscode.ExtensionContext): void {
  // With the benitolinito1 copy still installed, its commands and views would clash with ours; it keeps running until it is uninstalled.
  if (oldPublisherInstalled(context)) {
    void offerOldPublisherUninstall().catch((error: unknown) => notify.error(`MultiCode could not finish removing the old version; uninstall it from the Extensions view and reload the window. ${errorText(error)}`));
    return;
  }
  const controller = new MultiCodeController(context);
  void noticeWorkspaceExecutables(context.globalState).catch(() => undefined);
  void noticeIgnoredFolderSettings(context.workspaceState).catch(() => undefined);
  void controller.restoreWorkspaceSession().catch((error: unknown) => notify.warn(`MultiCode could not restore this room connection: ${errorText(error)}`));
  // A checkpoint another window applied to the mirror this one has open and trusts, before it opened or while it was in the background.
  const checkMirror = () => void controller.mirrorChanges.check().catch(() => undefined);
  checkMirror();
  context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(checkMirror), vscode.window.onDidChangeWindowState((state) => { if (state.focused) checkMirror(); }));
  context.subscriptions.push(controller, vscode.window.registerWebviewViewProvider(MultiCodeChatView.viewType, controller.chat, { webviewOptions: { retainContextWhenHidden: true } }));
  registerCommands(context, controller);
}

export function deactivate(): void {}
