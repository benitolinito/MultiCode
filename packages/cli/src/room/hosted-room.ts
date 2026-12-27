import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { LocalIpcServer, endpointAt, writeSessionToken } from "@multicode/session-core";
import { agentStatus, canonicalRoomCode, generateRoomCode, HostIdentity, hostUiEnv, invitedHostKey, isRoomGoneClose, sessionStatusFdEnv, newHostIdentity, newReviewerInvite, newReviewerSecret, parseHostCommand, parsePromptLimit, parseSpendLimit, productVersion, promptAuthorText, roomContentKeys, sessionKey, workspaceActionSchema } from "@multicode/protocol";
import { workspaceActionText } from "@multicode/protocol/room-reducer";
import type { WorkspaceActionAppliedEvent, AgentAdapter, AgentInputAnswers, ConversationRewind, AgentProvider, ApprovalDecision, ApprovalScope, HostCommand, HostCommandResults, HostStatus, PromptImage, QueuedPrompt, ReviewerPublicKey, ReviewerVerifier, TransferOffer } from "@multicode/protocol";
import { closeDirectHostedWorkspace, createHandoffBundle, resumeDirectHostedWorkspace, WorkspaceSnapshotter, type DirectHostedWorkspace } from "@multicode/workspace";
import { AgentPolicy } from "@multicode/agent-adapters";
import { adapterFor, agentConfigChanged, agentPolicyOptions, changeAgentMode, denyUnsupportedStructuredInput, launchedClaudeSandbox, legacyModeNotice, markAgentConfigPublished, rememberAgentSession } from "../agent.js";
import { activeAgentDisplayName, out, setActiveAgentDisplayName } from "../output.js";
import { type HostRoomOptions, defaultRelayUrl, inviteUrl, joinInstructions, type JoinInstructions, parsePort, prepareHostedWorkspace, remoteUrl } from "../room-common.js";
import { AgentPreviewWatcher, HostGitSafety, HostWorkspaceWatcher, RoomAuthority, WorkspaceWatch, commitsSince, readTurnStart, readWorkspaceDiff, type TurnStart } from "../room-workspace.js";
import { FileChangedError, PartialRewindError, TurnHistory, expandFileMentionsWithReport, withLastTurn } from "../workspace-actions.js";
import { openPullRequest, previewPullRequest } from "../pull-request.js";
import { executeHostCommand, type HostEngine } from "../host-commands.js";
import { SessionGrants } from "../session-grants.js";
import { BrowserShare } from "./browser-share.js";
import { CheckpointPublisher } from "./checkpoint-publisher.js";
import type { HostReporter } from "./host-reporter.js";
import { MirrorPublisher } from "./mirror-publisher.js";
import { restoringPausedRoom } from "./resume.js";
import { buildShareDocument } from "./share-document.js";
import { renderShareHtml, writeShareFile } from "./share-html.js";
import { PromptStoppedError, RoomHost } from "./room-host.js";
import { RoomSaver } from "./room-saver.js";
import { resumableForMs, savedAgentModeFields, savedClaudeSandbox, savedConversation, type RoomStateStore, type SavedRoom } from "./room-state.js";
import { currentRoomStateVersion } from "./room-state-schema.js";
import { CompositeTransport, DirectTransport, RelayRefusal, RelayTransport, RoomSuperseded } from "./transports.js";
import { clearHandoffNote, conversationLine, conversationSummary, encodeCommit, encodePackage, handoffNote, installedAgent, readHandoffNote, stateToHandOver, type CommitHeader, type HandoffNote } from "./transfer-package.js";
import { TransferSender, type TransferOutcome } from "./transfer-sender.js";

/** Start the agent in `cwd`, remember its session and show its thread; returns the thread. */
export async function startAgent(adapter: AgentAdapter, cwd: string, options: { model?: string; effort?: string }, reporter: Pick<HostReporter, "info">): Promise<string> {
  const { threadId } = await adapter.start({ cwd, ...(options.model ? { model: options.model } : {}), ...(options.effort ? { effort: options.effort } : {}) });
  await rememberAgentSession(adapter, threadId);
  markAgentConfigPublished(adapter);
  setActiveAgentDisplayName(adapter.configuration().displayName);
  reporter.info(out.success(`${out.label(`${activeAgentDisplayName} thread`)} ${out.muted(threadId)}`));
  return threadId;
}

/**
 * What stopping a hosted room does, from whether it is pausing, was restored
 * from saved state, is running, and holds its relay connection. `keep`: save
 * it and leave it open on the transport. `forget`: delete its saved state
 * first. A room that can't be kept is ended; a resumed room that fails before
 * it is running and before the relay took it back keeps its state, to try again.
 * (A resumed room ended while its reopen is still trying is the exception:
 * `shutdown` ends it on the relay, then forgets it.)
 */
export function stopPlan(pausing: boolean, restored: boolean, running: boolean, relayConnected: boolean): { keep: boolean; forget: boolean } {
  const keep = pausing && (restored || running);
  return { keep, forget: !keep && (!restored || running || relayConnected) };
}

/** `handed-off`: the room went to another participant's machine (see `transfer`). */
type HostedRoomOutcome = "ended" | "paused" | "lost" | "superseded" | "handed-off";
export type HostedRoomOptions = HostRoomOptions & {
  agent: AgentProvider;
  /** --legacy-reviewer-invite: mint v1 reviewer invites, which clients that predate v2 understand, for this room. */
  legacyReviewerInvite?: boolean;
};

/** v2 reviewer keys a room keeps; minting one more drops the oldest. Each restart that shows an invite mints one. */
const maxReviewerKeys = 32;

interface HostedRoomDeps {
  store: RoomStateStore;
  reporter: HostReporter;
  /** Creates the agent; `adapterFor` unless a test scripts one. */
  createAdapter?: (options: HostedRoomOptions, roomId: string) => Promise<AgentAdapter>;
}

/**
 * A shared room hosted from this checkout: its transport, workspace, agent,
 * RoomHost, control socket, watchers and saved state, from `open()` through
 * `start()` to `end()`, `pause()` or another host taking it over.
 *
 * Start and stop invariants:
 * - The agent event pump and the relay's onResumed/onLost hooks are in place (in `open`) before relay.reopen and adapter.start, so no event is missed.
 * - The RoomHost holds every prompt (a restored queue's and one sent over IPC during `start`) until adapter.start has finished.
 * - Saving on change starts once stopping could keep the room: at once for a resumed room (its state is on disk), once a new room is running.
 * - Stopping runs once (see `stopPlan`). Forgetting comes before anything slow, so a cut-short stop never comes back paused.
 * - The room outlives an exited agent: `done` settles only on `end()`, `pause()`, or a lost or superseded relay room.
 *
 * Started by VS Code (`MULTICODE_HOST_UI=loopback` with the status fd), the
 * room is also served on a gated 127.0.0.1 listener for the host's own UI,
 * which so keeps seeing the agent while the relay is down. Its address is per
 * process and never saved or logged; it grants nothing (host commands stay on IPC).
 */
export class HostedRoom implements HostEngine {
  state: "opening" | "running" | "stopping" | "closed" = "opening";
  /** Settles once the room is ended, paused, lost or superseded; never because the agent's event stream ended. Rejects if the agent's events fail. */
  readonly done: Promise<HostedRoomOutcome>;
  room!: RoomHost;
  private settle!: (outcome: HostedRoomOutcome) => void;
  private fail!: (error: unknown) => void;
  private stopping: Promise<void> | undefined;
  private readonly roomId: string;
  private readonly direct: DirectTransport | undefined;
  private loopback: DirectTransport | undefined;
  private composite: CompositeTransport | undefined;
  private readonly listenHost: string;
  private readonly publicUrl: string | undefined;
  private boundPort: number;
  private threadId: string | undefined;
  /** A conversation rewind under way: a second one waits for no one, it is refused. */
  private rewindingConversation = false;
  private reconnecting = 0;
  /** Set while `start` saves a resumed room and takes it back on the relay. */
  private reopening = false;
  /** That save, which ending the room waits for before it forgets the room. */
  private reopenSave: Promise<void> | undefined;
  /** Set when the room is ended while reopening: whether the relay ended it (see `shutdown`). */
  private pausedRoomEnd: Promise<boolean> | undefined;
  private hosted: DirectHostedWorkspace | undefined;
  private safety: HostGitSafety | undefined;
  private saver: RoomSaver | undefined;
  private release: (keep: boolean) => Promise<void> = async () => undefined;
  private secret!: string;
  /** Signs what this host sends, and the handoff that gives the room away. Undefined for a room from before host signing. */
  private identity: HostIdentity | undefined;
  private browserShare: BrowserShare | undefined;
  /** The reviewer invites the room accepts: a v1 secret (saved by an older host, or --legacy-reviewer-invite) and v2 public keys. Saved. */
  private reviewer: { secret?: string; keys: ReviewerPublicKey[] } = { keys: [] };
  /** The v2 invite this process minted. Never saved, so only this process can print it again. */
  private reviewerSegment: string | undefined;
  private adapter!: AgentAdapter;
  /** Held in memory only: a resumed room, like a restarted agent, starts with none. */
  private grants!: SessionGrants;
  private turns!: TurnHistory;
  /** What room members did to the files since the agent's last prompt, told to it with the next one. */
  private workspaceChanges: string[] = [];
  private checkpoints!: CheckpointPublisher;
  private mirror: MirrorPublisher | undefined;
  private previewWatcher!: AgentPreviewWatcher;
  private workspaceWatcher!: HostWorkspaceWatcher;
  private authority!: RoomAuthority;
  private snapshotter!: WorkspaceSnapshotter;
  /** The checkout when the latest prompt went to the agent; a paused room's next host doesn't know it. */
  private turnStart: TurnStart | undefined;
  /** What the `newcomers` status event last said. */
  private newcomersViewing = false;
  /** The handoff under way, and whom it goes to. */
  private handoff: { sender: TransferSender; participantId: string; name: string } | undefined;
  /** A room handed to this machine: what its agent is told with the first prompt (see transfer-package.ts). */
  private arrival: HandoffNote | undefined;
  /** See SavedRoom.handedTo. */
  private handedTo: string | undefined;

  private constructor(private readonly saved: SavedRoom | undefined, private readonly options: HostedRoomOptions, private readonly deps: HostedRoomDeps, private readonly relayUrl: string, private readonly relay: RelayTransport | undefined, private readonly code: string) {
    this.done = new Promise((resolve, reject) => { this.settle = resolve; this.fail = reject; });
    this.done.catch(() => undefined);
    this.roomId = code.replace("-", "");
    this.direct = relay ? undefined : new DirectTransport(canonicalRoomCode(code) as string);
    const local = saved?.transport.kind === "local" ? saved.transport : undefined;
    this.boundPort = local ? local.port : parsePort(options.port);
    this.listenHost = local ? local.listen : options.listen;
    this.publicUrl = local ? local.publicUrl : options.publicUrl;
    this.handedTo = saved?.handedTo;
  }

  /** Open the room (`saved` to carry on a paused one) without starting the agent; on failure, what was opened is released. */
  static async open(saved: SavedRoom | undefined, options: HostedRoomOptions, deps: HostedRoomDeps): Promise<HostedRoom> {
    const local = saved ? saved.transport.kind === "local" : Boolean(options.local);
    const relayUrl = saved?.transport.kind === "relay" ? saved.transport.url : options.relay ?? defaultRelayUrl;
    // Content is end-to-end encrypted regardless; TLS still keeps the room code and traffic off the network.
    if (!local) remoteUrl(relayUrl, "");
    const relay = local ? undefined : new RelayTransport(relayUrl, deps.reporter.warn);
    // Waiting for the relay before the room exists reads as reconnecting, as a participant's wait for the room does.
    // Nothing else reports the end of that wait before the room is hosting, so say it here.
    let waited = false;
    const code = saved ? saved.code : relay ? (await relay.open(() => {
      waited = true;
      deps.reporter.connection("reconnecting");
      deps.reporter.status({ kind: "relay", state: "reconnecting", relayUrl });
    })).code : generateRoomCode();
    if (waited) {
      deps.reporter.connection("connected");
      deps.reporter.status({ kind: "relay", state: "connected" });
    }
    const room = new HostedRoom(saved, options, deps, relayUrl, relay, code);
    try {
      await room.build();
    } catch (error) {
      await room.shutdown("ended");
      throw error;
    }
    return room;
  }

  get restored(): boolean { return Boolean(this.saved); }
  private get transport(): RelayTransport | DirectTransport { return this.relay ?? (this.direct as DirectTransport); }
  private get workspacePath(): string { return (this.hosted as DirectHostedWorkspace).workspacePath; }

  private async build(): Promise<void> {
    const { saved, options, deps: { store, reporter }, roomId, code } = this;
    const hosted = this.hosted = saved ? await resumeDirectHostedWorkspace({ cwd: process.cwd(), roomId, baseCommit: saved.baseCommit }) : await prepareHostedWorkspace(roomId);
    if (saved) reporter.status({ kind: "workspace", path: hosted.workspacePath, sessionId: hosted.roomId });
    const { workspacePath, baseCommit } = hosted;
    const safety = this.safety = await HostGitSafety.start(workspacePath, baseCommit, { confirmed: !saved || options.includeSensitive === true, ...(saved ? { sharedIn: saved.checkpoint.parent } : {}), handedOver: hosted.handedOver === true });
    // Mentions and file actions follow the agents' file policy, so a symlink cannot reach outside the workspace.
    const filePolicy = agentPolicyOptions(workspacePath).then((policy) => AgentPolicy.create({ workspace: workspacePath, ...policy }));
    filePolicy.catch(() => undefined);
    const minted = saved ? undefined : newHostIdentity();
    const secret = this.secret = saved?.secret ?? (minted as NonNullable<typeof minted>).secret;
    const identity = this.identity = HostIdentity.restore(code, secret, saved ? saved.hostIdentity : minted?.saved);
    if (!identity && invitedHostKey(secret)) reporter.warn("This room's host key is gone (an older MultiCode ran the room, or its saved state was damaged), so people on a current MultiCode can't join it. Start a new room to invite them again.");
    // A resumed room keeps its invites: a v1 secret until the first `--new`, v2 keys whose seeds died with the old process.
    this.reviewer = { ...(saved?.reviewerSecret ? { secret: saved.reviewerSecret } : {}), keys: [...(saved?.reviewerKeys ?? [])] };
    if (!saved) this.mintReviewerInvite(true);
    const authority = this.authority = await RoomAuthority.create({ roomId, code, secret, workspacePath, sessionDirectory: hosted.sessionDirectory });
    const adapter = this.adapter = await (this.deps.createAdapter ?? ((launch, id) => adapterFor(launch, { roomId: id })))(options, roomId);
    const grants = this.grants = new SessionGrants({ resolveApproval: (requestId, decision, resolve) => adapter.resolveApproval(requestId, decision, resolve), isReviewer: (participantId) => this.room.isReviewer(participantId), announce: (text) => this.announce(text), warn: reporter.warn });
    // One persistent private index (a disposable cache, removed with the session) for checkpoints and undo snapshots alike.
    const snapshotter = this.snapshotter = await WorkspaceSnapshotter.open({ root: workspacePath, indexPath: path.join(hosted.sessionDirectory, "snapshot.index") });
    const turns = this.turns = new TurnHistory(workspacePath, (operation) => authority.withWorkspaceLock(operation), filePolicy, async () => (await snapshotter.capture()).tree);
    if (saved) await restoringPausedRoom(store, saved, () => turns.restore(saved.turns));
    this.threadId = saved?.agent.threadId;
    this.saver = new RoomSaver({
      save: async (room) => {
        await store.save(room);
        if (room.transport.kind === "relay") this.relay?.tokenSaved(room.transport.resumeToken);
      },
      touch: (workspace, id) => store.touch(workspace, id),
    }, () => this.snapshot(), reporter.warn);
    const pathSecret = process.env[hostUiEnv] === "loopback" && process.env[sessionStatusFdEnv] ? randomBytes(32).toString("base64url") : undefined;
    if (pathSecret) {
      this.loopback = new DirectTransport(canonicalRoomCode(code) as string, { pathSecret, loopbackOnly: true });
      this.composite = new CompositeTransport([{ origin: this.relay ? "relay" : "direct", transport: this.transport }, { origin: "loopback", transport: this.loopback }]);
    }

    const room = this.room = await restoringPausedRoom(store, saved, () => new RoomHost({
      roomId,
      hostName: options.name,
      key: sessionKey(secret, code),
      ...(identity ? { identity } : {}),
      transport: this.composite ?? this.transport,
      // Only the program that started this host was told the listener's secret path.
      isOwnWindow: (conn) => this.composite?.origin(conn) === "loopback",
      promptLimit: parsePromptLimit(options.promptLimit),
      spendLimitUsd: parseSpendLimit(options.spendLimit),
      reviewer: this.reviewerVerifier,
      hostVersion: productVersion,
      holdDispatch: true,
      ...(saved ? { restore: saved.room } : {}),
      // Through the field, not this closure's saver: whatever saver the room has when it changes saves it.
      onChange: (message) => {
        this.saver?.saveSoon(message);
        this.tellNewcomers();
        // Once this change is out, so what the room is told about it comes after.
        if (!message || message.type.startsWith("participant.")) queueMicrotask(() => grants.rolesChanged());
      },
      onPrompt: async (prompt, images, stopped) => {
        await this.publishUnlessPaused();
        const composed = await agentPromptText(adapter, prompt, images, async (expanded) => this.withMentions(workspacePath, expanded, await filePolicy.catch(() => undefined)), (text) => text);
        await turns.beforePrompt(promptAuthorText(prompt, (person) => this.room.labelOf(person)));
        this.turnStart = await readTurnStart(workspacePath);
        // Last, as the agent has nothing to interrupt before this; then the notes, which only a prompt that goes out uses up.
        if (stopped()) throw new PromptStoppedError();
        const { arrival, workspaceChanges } = this;
        const text = this.withArrivalNote(this.withWorkspaceNote(composed));
        const usedChanges = this.workspaceChanges === workspaceChanges ? [] : workspaceChanges;
        await adapter.sendPrompt({ promptId: prompt.promptId, text, ...(prompt.model ? { model: prompt.model } : {}), ...(prompt.effort ? { effort: prompt.effort } : {}), ...(images?.length ? { images } : {}) }).catch((error: unknown) => {
          // The agent got none of it, so the next prompt takes the notes.
          this.arrival = arrival;
          this.workspaceChanges = [...usedChanges, ...this.workspaceChanges].slice(-10);
          throw error;
        });
        // Names the conversation (its first prompt does) and moves it to the top of `multicode conversations`.
        if (this.threadId) void rememberAgentSession(adapter, this.threadId, prompt.text);
      },
      onSteer: async (prompt, images) => {
        const text = await agentPromptText(adapter, prompt, images, async (expanded) => this.withMentions(workspacePath, expanded, await filePolicy.catch(() => undefined)), (composed) => this.withWorkspaceNote(composed));
        await adapter.steer({ promptId: prompt.promptId, text, ...(images?.length ? { images } : {}) });
      },
      onInterrupt: async () => adapter.interrupt(),
      onStopBackground: () => adapter.stopBackground?.() ?? false,
      onWorkspaceAction: async (participant, action) => {
        try { await this.applyAction(action, this.room.labelOf(participant)); } catch (error) {
          reporter.error(`Workspace action from ${this.room.labelOf(participant)} failed: ${error instanceof Error ? error.message : String(error)}`);
          throw error;
        }
      },
      // The adapter stamps the name only if this call is the one that settles the request. RoomHost checked a scope's offer.
      onApproval: async (participant, requestId, decision, { scope, feedback }) => grants.resolve(requestId, decision, { name: this.room.labelOf(participant), participantId: participant.id }, scope, feedback),
      onInput: async (participant, requestId, answers) => adapter.resolveInput(requestId, answers, { actorName: this.room.labelOf(participant) }),
      onCheckpointRequest: async (participantId, sequence, { windowed, have }) => this.mirror?.bundleFor(participantId, sequence, { windowed, ...(have ? { have } : {}) }),
      onMirrorParticipant: () => this.mirror?.demand(),
      onTransfer: (participantId, message) => { if (this.handoff?.participantId === participantId) this.handoff.sender.receive(message); },
      onRoomEvent: (message) => {
        if (message.type === "participant.left" && message.participantId === this.handoff?.participantId) this.handoff.sender.targetLeft();
        this.browserShare?.observe(message);
        reporter.roomEvent?.(message);
      },
      onWarning: reporter.warn,
    }));
    this.tellNewcomers();
    // Announced before `invite`, so the host's UI knows to join here first. Without it the UI joins through the relay, so a failed bind is only a warning.
    if (this.loopback) {
      try {
        reporter.status({ kind: "loopback", url: `ws://127.0.0.1:${(await this.loopback.listen()).port}/host-ui/${pathSecret}` });
      } catch (error) {
        reporter.warn(`The local listener for this window's room view could not start (${error instanceof Error ? error.message : String(error)}); it joins through the relay instead.`);
      }
    }
    // Mirror failures (an oversized workspace, say) are the host's to hear about, never a prompt's.
    const warnMirror = (error: unknown) => { if (!safety.pausedBy(error)) reporter.warn(`Could not share the workspace with mirrors: ${error instanceof Error ? error.message : String(error)}`); };
    const mirror = this.mirror = new MirrorPublisher({ root: workspacePath, roomId, baseCommit, checkpointKey: roomContentKeys(secret, code).checkpoint, room, hasMirrorDemand: () => room.hasMirrorParticipants(), warn: (message, error) => { if (error === undefined || !safety.pausedBy(error)) reporter.warn(message); } });
    this.checkpoints = new CheckpointPublisher({ authority, safety, snapshotter, roomId, baseCommit, mirror, warn: warnMirror, ...(saved ? { start: saved.checkpoint } : {}) });
    if (saved) this.saver.enable();

    // The host passes its upper-case room code: pipe names are case-insensitive, so clients' lower-case ids reach it.
    const control = endpointAt(roomId, hosted.sessionDirectory);
    const ipc = new LocalIpcServer(await writeSessionToken(control.tokenPath), async (payload) => {
      const parsed = parseHostCommand(payload);
      if (!parsed.ok) throw new Error(parsed.error);
      return this.execute(parsed.command);
    });
    await ipc.listen(control.socketPath);

    // One fs.watch of the workspace serves both the preview and the checkpoint watcher.
    const workspaceWatch = new WorkspaceWatch(workspacePath);
    const previewWatcher = this.previewWatcher = new AgentPreviewWatcher(workspacePath, async (turnId, revision, diff) => {
      room.publishCollaborationEvent(authority.previewEvent(turnId, revision, diff));
    }, { consent: safety.consent, handled: (error) => safety.pausedBy(error), watch: workspaceWatch });
    const workspaceWatcher = this.workspaceWatcher = new HostWorkspaceWatcher(workspacePath, () => this.publishUnlessPaused(), workspaceWatch);
    this.release = async (keep) => {
      previewWatcher.close();
      workspaceWatcher.close();
      // Pausing leaves the room open on the relay; only ending tells everyone it is over.
      if (!keep) room.close();
      await ipc.close();
      await adapter.stop();
      await authority.close();
      await this.saver?.close();
    };

    this.pump().catch((error: unknown) => this.fail(error));
    // A loopback client never lost anything, so only the relay's are asked to catch up.
    this.relay?.onResumed(() => {
      room.resync((conn) => this.composite?.origin(conn) !== "loopback");
      this.browserShare?.flush(true);
    });
    this.relay?.onConnectionChange((state) => { reporter.status({ kind: "relay", state }); reporter.connection(state); });
    this.relay?.onLost((error) => {
      if (error instanceof RoomSuperseded && this.handoff?.sender.committed) {
        this.handoff.sender.takenOver();
        this.reportHandoff("handed-off");
        reporter.info(out.success(`${this.handoff.name} is now hosting room ${code}. This checkout keeps the room's changes; the room carries on from their machine.`));
        reporter.status({ kind: "resume-failed", reason: `the room was handed to ${this.handoff.name}` });
        return void this.shutdown("handed-off").catch(() => undefined);
      }
      if (error instanceof RoomSuperseded) {
        reporter.warn(`Another MultiCode host took over room ${code}; this one is stopping. Its changes stay in the checkout.`);
        reporter.status({ kind: "resume-failed", reason: "another host took over" });
        // A failure here reaches whoever stops the room next (hostRoom always does), as the same promise.
        return void this.shutdown("superseded").catch(() => undefined);
      }
      reporter.error(`The room could not be resumed: ${error.message}`);
      this.settle("lost");
    });
  }

  /** Take a resumed room back on the relay, start the agent, publish, listen, then let prompts run. */
  async start(): Promise<void> {
    const { saved, relay, room, deps: { store, reporter } } = this;
    const { sessionDirectory } = this.hosted as DirectHostedWorkspace;
    const arrival = saved ? await readHandoffNote(sessionDirectory) : undefined;
    // Whose machine a handoff left another copy of the room's credentials on.
    const otherHost = arrival?.from ?? this.handedTo;
    let renewed = true;
    if (saved && relay) {
      this.reopening = true;
      try {
        // Save the restored numbering before anyone sees it, so a second restart can't reuse it.
        await (this.reopenSave = store.save(this.snapshot()));
        // Ended or paused meanwhile: don't take the room back (see `shutdown`).
        if (this.stopping) return;
        ({ reconnecting: this.reconnecting, renewed } = await relay.reopen(saved.code, saved.transport.kind === "relay" ? saved.transport.resumeToken : ""));
        // Kept where the other copy still works.
        this.handedTo = renewed ? undefined : otherHost;
      } catch (error) {
        // Ended or paused meanwhile, which stopping has dealt with (see `shutdown`).
        if (this.stopping) return;
        const message = error instanceof Error ? error.message : String(error);
        if (isRoomGoneClose(error instanceof RelayRefusal ? error.code : undefined, message)) {
          await this.forget();
          if (otherHost) {
            const why = arrival ? `${otherHost} most likely took the room back, or it was ended` : `${otherHost} most likely took the room over, or it has closed`;
            reporter.status({ kind: "resume-failed", reason: why });
            throw new Error(`Room ${saved.code} can't be hosted from here anymore: ${why}. Its changes are still in your checkout; commit or stash them to start a new room.`);
          }
          reporter.status({ kind: "resume-failed", reason: "the room has closed" });
          throw new Error(`Room ${saved.code} has closed (the relay waits ${Math.round(resumableForMs / 60_000) - 1} minutes for its host). Its changes are still in your checkout; commit or stash them to start a new room.`);
        }
        throw error;
      } finally {
        this.reopening = false;
      }
      // With the new resume token, if the relay gave one: any other copy, such as the one a handoff sent, then stops
      // working. A save that fails is only reported, as the old token works until one succeeds.
      await this.saver?.saveNow();
    }
    this.arrival = arrival;
    this.threadId = await startAgent(this.adapter, this.workspacePath, this.options, reporter);
    // Stopped meanwhile (another host took the room over, say): the agent may have started after stopping stopped it.
    if (this.stopping) { await this.adapter.stop(); return; }
    this.publishConfig();
    const { displayName, permissionMode } = this.adapter.configuration();
    if (this.options.announceMode && permissionMode) room.publishAgentEvent(legacyModeNotice(this.threadId, displayName, permissionMode));
    if (saved) this.publishUndoTarget();
    if (arrival) { this.announceArrival(arrival); await clearHandoffNote(sessionDirectory); }
    // Said in the room, which is what a host in VS Code reads.
    if (otherHost && !renewed) this.announce(`This relay can't cancel the copy of the room's credentials that ${otherHost} has, so they can take the room ${arrival ? "back" : "over"} at any time. If you don't want that, start a new room, and ask whoever runs the relay to update it.`, "handoff");
    this.previewWatcher.start();
    await this.publishUnlessPaused(true);
    this.workspaceWatcher.start();
    if (this.direct) this.boundPort = (await this.direct.listen({ host: this.listenHost, port: this.boundPort })).port;
    this.state = "running";
    this.saver?.enable();
    await this.saver?.saveNow();
    const { code, listenHost, boundPort: port, publicUrl } = this;
    reporter.ready({
      hostName: this.options.name, code, token: this.token, reviewerToken: () => this.reviewerToken(), join: (invite) => this.join(invite), agentConfig: this.adapter.configuration(),
      transport: relay ? { relayUrl: this.relayUrl } : { listenHost, port, ...(publicUrl ? { publicUrl } : {}) },
      ...(saved ? { resumed: { reconnecting: this.reconnecting } } : {}),
    });
    room.startDispatch();
  }

  execute(command: HostCommand): ReturnType<typeof executeHostCommand> { return executeHostCommand(this, command); }

  status(): HostStatus {
    const { relay } = this, away = this.room.awayParticipants();
    return { roomId: this.roomId, mode: relay ? "remote" : "local", workspacePath: this.workspacePath, participants: this.room.participants(), ...(away.length ? { away } : {}), ...(relay ? { relayConnected: relay.connected } : {}), sessionGrants: this.grants.list() };
  }

  async interrupt(): Promise<void> { this.room.noteHostInterrupt(); await this.adapter.interrupt(); }
  applyWorkspaceAction(action: Parameters<HostEngine["applyWorkspaceAction"]>[0]): ReturnType<HostEngine["applyWorkspaceAction"]> { return this.applyAction(withLastTurn(action, this.turns.undoTarget()?.turnId), this.options.name); }
  changeMode(mode: string): Promise<{ mode: string }> { return changeAgentMode(this.adapter, mode, () => this.publishConfig()); }
  /** `feedback`: the host sends a plan back with changes, counted as their prompt as a participant's is (RoomHost.recordPlanFeedback). */
  async resolveApproval(requestId: string | number, decision: ApprovalDecision, scope?: ApprovalScope, feedback?: string): Promise<void> {
    if (feedback !== undefined && decision !== "decline") throw new Error("Only a plan that is declined can be sent back with changes.");
    const refusal = feedback !== undefined && this.room.spendRefusal();
    if (refusal) throw new Error(refusal);
    await this.grants.resolve(requestId, decision, { name: this.options.name }, scope, feedback);
    if (feedback !== undefined) this.room.recordPlanFeedback(undefined, feedback);
  }
  revokeGrants(): number { return this.grants.revokeAll(`${this.options.name} revoked them`); }
  resolveInput(requestId: string, answers: AgentInputAnswers | null): Promise<void> { return this.adapter.resolveInput(requestId, answers, { actorName: this.options.name }); }
  previewPullRequest(options: Parameters<HostEngine["previewPullRequest"]>[0]): ReturnType<HostEngine["previewPullRequest"]> {
    return previewPullRequest({ cwd: this.workspacePath, prompts: this.room.promptHistory(), ...options });
  }

  openPullRequest(options: Parameters<HostEngine["openPullRequest"]>[0]): ReturnType<HostEngine["openPullRequest"]> {
    return openPullRequest({ cwd: this.workspacePath, prompts: this.room.promptHistory(), ...options });
  }

  viewerInvite(action: Parameters<HostEngine["viewerInvite"]>[0]): HostCommandResults["viewer-invite"] {
    if (action === "stop") {
      const wasSharing = this.browserShare?.active;
      this.browserShare?.stop();
      this.browserShare = undefined;
      if (wasSharing && this.state === "running") this.announce("Browser sharing stopped.", "browser-sharing");
      return { active: false };
    }
    if (action === "status") return this.browserShare?.active ? { active: true, expires: this.browserShare.expires } : { active: false };
    if (this.state !== "running" || !this.relay?.connected) throw new Error("Browser guests need an active room on a relay.");
    const relay = this.relay;
    if (!relay.canWatch) throw new Error("This relay does not support read-only browser links. The regular invite allows prompting.");
    this.browserShare?.stop();
    const share = this.browserShare = new BrowserShare({
      code: this.code, relayUrl: this.relayUrl, host: this.options.name,
      agent: this.adapter.configuration().displayName, patches: action === "share-patches",
      people: () => [...new Set([this.options.name, ...this.room.participants().filter(person => !person.hostWindow).map(person => this.room.labelOf(person))])],
      label: person => this.room.labelOf(person),
      send: frame => relay.publishViewer(frame),
      onExpire: () => this.announce("The browser link expired. Sharing stopped.", "browser-sharing"),
    });
    const scope = action === "share-patches" ? "new messages and code changes" : "new messages";
    this.announce("The host is sharing " + scope + " with anyone who has the read-only browser link for up to an hour.", "browser-sharing");
    return { active: true, url: share.url, expires: share.expires };
  }

  /** Saves the conversation the room has kept as a redacted, read-only HTML file; see share-document.ts for what it holds. */
  async exportShare(options: Parameters<HostEngine["exportShare"]>[0]): ReturnType<HostEngine["exportShare"]> {
    if (!this.room || this.state === "closed") throw new Error("The room has ended, and its conversation with it.");
    const document = buildShareDocument(this.room.snapshot().transcript, {
      host: this.options.name, agent: this.adapter.configuration().displayName, names: this.room.names(), hostIds: this.room.ownWindowIds(),
      ...(this.hosted ? { workspacePath: this.hosted.workspacePath } : {}), home: homedir(),
      ...(options.patches ? { patches: true } : {}), ...(options.anonymize ? { anonymize: true } : {}),
    });
    const html = renderShareHtml(document);
    const file = await writeShareFile(html, { code: canonicalRoomCode(this.code) ?? this.code, ...(options.path !== undefined ? { requested: options.path } : {}) });
    return { path: file, bytes: Buffer.byteLength(html, "utf8"), entries: document.rows.length, truncated: document.truncated };
  }

  /** Print the reviewer invite; `rotate` (`--new`) replaces every earlier one, the saved v1 secret included. */
  reviewerInvite(rotate: boolean): { token: string; command: string; invite: string } {
    if (rotate) {
      this.mintReviewerInvite(true);
      this.room.setReviewerInvite(this.reviewerVerifier);
      void this.saver?.saveNow();
      // The host's own client was a reviewer by the old invite: it reconnects with the new one.
      this.deps.reporter.status({ kind: "reviewer-invite", reviewerToken: this.reviewerToken() });
    }
    const token = this.reviewerToken();
    return { token, ...this.join(token) };
  }

  private get reviewerVerifier(): ReviewerVerifier { return { code: this.code, ...this.reviewer }; }

  /** A new reviewer invite: v2 unless --legacy-reviewer-invite. `replace` drops every earlier one; otherwise they keep working. */
  private mintReviewerInvite(replace: boolean): void {
    if (this.options.legacyReviewerInvite) {
      this.reviewerSegment = undefined;
      this.reviewer = { secret: newReviewerSecret(), keys: replace ? [] : this.reviewer.keys };
      return;
    }
    const { segment, key } = newReviewerInvite();
    this.reviewerSegment = segment;
    this.reviewer = replace ? { keys: [key] } : { ...this.reviewer, keys: [...this.reviewer.keys, key].slice(-maxReviewerKeys) };
  }

  /**
   * The reviewer invite to hand out: this process's v2 invite, else the saved
   * v1 secret. A resumed v2 room has neither (no seed is ever saved), so it
   * mints one more, and the invites printed before the restart keep working.
   */
  private reviewerToken(): string {
    if (!this.reviewerSegment && !this.reviewer.secret) {
      this.mintReviewerInvite(false);
      this.room.setReviewerInvite(this.reviewerVerifier, false);
      void this.saver?.saveNow();
    }
    return `${this.token}.${this.reviewerSegment ?? this.reviewer.secret}`;
  }

  /**
   * `end` from IPC or stdin: wait 50 ms, so the reply flushes, then end the
   * room. A resumed room still being taken back on the relay is ended there
   * first, and the reply says whether the relay ended it.
   */
  async end(): Promise<HostCommandResults["end"]> {
    const ending = () => void this.stop().catch((error: unknown) => this.deps.reporter.error(error instanceof Error ? error.message : String(error)));
    if (this.reopening) ending();
    if (this.pausedRoomEnd) return { ending: true, ended: await this.pausedRoomEnd };
    setTimeout(ending, 50).unref();
    return { ending: true };
  }

  /**
   * End the room now: forget its saved state (see `stopPlan`), release everything and close it on the transport.
   * Once any of a handoff's commit is out, the room is never ended from here: it is paused (see `pauseAfterHandoff`).
   */
  stop(): Promise<void> { return this.handoffOut() ? this.pauseAfterHandoff() : this.shutdown("ended"); }

  /** Save the room and leave it open on the transport for a restarted host, or end it if it can't be kept yet. */
  pause(): Promise<void> { return this.handoffOut() ? this.pauseAfterHandoff() : this.shutdown("paused"); }

  /** Whether a handoff's commit (the room's credentials) went out; a handoff not yet that far is cancelled. */
  private handoffOut(): boolean {
    const sender = this.handoff?.sender;
    if (!sender) return false;
    if (sender.committed) return true;
    if (!sender.finished) sender.cancel("The host stopped the room");
    return false;
  }

  /**
   * Once the room's credentials went out, the new host may hold the room, so this one must never carry it on alone or
   * end it: it pauses, keeping its saved state and leaving the room open on the relay, and the host decides. The two
   * can't end up both resuming it: whoever does first gets a new resume token, and the other's stops working.
   */
  private pauseAfterHandoff(reason?: string): Promise<void> {
    const name = this.handoff?.name ?? "The new host";
    if (this.state === "running") {
      // Before the room stops, so the parent hears it before the process exits, whatever its own client still hears.
      this.reportHandoff("paused", reason);
      this.announce(`The handoff to ${name} didn't finish${reason ? ` (${reason})` : ""}, so ${this.options.name} paused the room here.`, "handoff");
    }
    this.deps.reporter.warn(`${reason ? `The handoff didn't finish (${reason}). ` : ""}${name} may have taken the room over; if they didn't, run multicode host --resume to take it back.`);
    return this.shutdown("paused");
  }

  /**
   * Offer the room to a participant (`/handoff`, `multicode handoff`). Answers once the offer is out; how it ends is
   * told in the room. Until it ends no prompt starts and no one changes the files or settings. Once any of the commit
   * (the room's credentials) is out, this host never carries the room on alone: it waits for the new host to take it
   * over, and pauses the room if that doesn't happen or this host is stopped.
   */
  async transfer(query: string, conversation: "transcript" | "summary"): Promise<HostCommandResults["transfer"]> {
    const { room, relay, options } = this;
    if (this.state !== "running") throw new Error("The room isn't running");
    if (!relay) throw new Error("Only a room on a relay can be handed off: a --local room's address is this machine");
    if (this.handoff && !this.handoff.sender.finished) throw new Error(`The room is already being handed to ${this.handoff.name}. /handoff cancel stops that.`);
    const peer = room.transferPeer(query);
    const blocker = room.handoffBlocker();
    if (blocker) throw new Error(blocker);
    room.holdForHandoff(`The room is being handed to ${peer.name}. Prompts wait in the queue and travel with the room; file changes wait until it's done.`);
    try {
      const { workspacePath, baseCommit } = this.hosted as DirectHostedWorkspace;
      const safety = this.safety as HostGitSafety;
      const bundle = await this.authority.withWorkspaceLock(async () => createHandoffBundle({ root: workspacePath, roomId: this.roomId, baseCommit, tree: (await this.snapshotter.capture()).tree, consent: safety.consent }));
      const wantsTranscript = conversation === "transcript" && options.agent === "claude" && Boolean(this.threadId);
      const packed = await encodePackage({
        baseCommit,
        handoff: bundle,
        summary: conversationSummary(room.snapshot().transcript.entries),
        ...(wantsTranscript ? { transcriptOf: { sessionId: this.threadId as string, cwd: workspacePath } } : {}),
      });
      if (conversation === "transcript" && options.agent !== "claude") this.announce("Codex conversations can't move to another machine yet, so the new host's agent gets a summary of this one.", "handoff");
      else if (conversation === "transcript" && packed.conversation === "summary") this.announce(`The full conversation couldn't be packed (${packed.transcriptError ?? "it has no transcript yet"}), so the new host's agent gets a summary.`, "handoff");
      const config = this.adapter.configuration();
      const sandbox = savedClaudeSandbox(options.agent, launchedClaudeSandbox(this.adapter, options)).claudeSandbox;
      const { promptLimit, spendLimitUsd } = room.snapshot();
      // What the person accepts is what they get: the commit carries these settings, even if one changes here meanwhile.
      const agent: TransferOffer["agent"] = { provider: options.agent, ...room.agentSettings(), ...(config.permissionMode ? { permissionMode: config.permissionMode } : {}), ...(sandbox ? { sandboxed: true, sandboxDomains: sandbox.allowedDomains } : {}) };
      const limits = { prompts: promptLimit, spendUsd: spendLimitUsd ?? null };
      const sender = new TransferSender({
        code: this.code,
        rejoinKey: peer.rejoinKey,
        offer: {
          from: { name: options.name },
          agent,
          limits,
          conversation: packed.conversation,
          workspace: { baseCommit, changedFiles: bundle.changed.length, withheld: bundle.withheld, held: bundle.held },
        },
        package: packed.plaintext,
        commit: () => this.handoffCommit(bundle.commit, peer.rejoinKey, { agent, limits }),
        // On disk at once: whatever happens to this host next, a resume here can say who most likely has the room.
        onCommitted: () => { this.handedTo = peer.name; void this.saver?.saveNow(); },
        // Only on the participant's own channel: their client takes a handoff from nowhere else (see ParticipantSession).
        send: (message) => room.sendToParticipant(peer.participantId, message),
      });
      this.handoff = { sender, participantId: peer.participantId, name: peer.name };
      void sender.done.then((outcome) => this.handoffEnded(outcome, peer.name, sender));
      sender.start();
      this.reportHandoff("offered");
      this.announce(`${options.name} offered to hand the room to ${peer.name}. Prompts wait in the queue until it's done.`, "handoff");
      return { offered: true, participant: peer.name, participantId: peer.participantId };
    } catch (error) {
      room.holdForHandoff(undefined);
      throw error;
    }
  }

  /** Stop the handoff under way, if its commit isn't out yet. */
  cancelTransfer(): HostCommandResults["transfer-cancel"] {
    return { cancelled: this.handoff?.sender.cancel() ?? false };
  }

  /** The commit's plaintext: what changed since the package, and the room itself. */
  private async handoffCommit(previous: string, targetKey: string, offered: Pick<TransferOffer, "agent" | "limits">): Promise<Buffer> {
    const { workspacePath, baseCommit } = this.hosted as DirectHostedWorkspace;
    const safety = this.safety as HostGitSafety;
    const relay = this.relay as RelayTransport;
    const latest = await this.authority.withWorkspaceLock(async () => createHandoffBundle({ root: workspacePath, roomId: this.roomId, baseCommit, tree: (await this.snapshotter.capture()).tree, consent: safety.consent, previous }));
    const resumeToken = relay.credentials.resumeToken;
    if (!resumeToken) throw new Error("the relay hasn't given this room a resume token yet");
    this.room.sealForHandoff();
    const header: CommitHeader = {
      kind: "multicode-handoff-commit",
      version: 1,
      from: this.options.name,
      room: {
        code: canonicalRoomCode(this.code) ?? this.code,
        secret: this.secret,
        ...(this.identity ? { hostDelegations: this.identity.delegate(targetKey) } : {}),
        relay: { url: this.relayUrl, resumeToken },
      },
      agent: installedAgent(offered.agent),
      checkpointSequence: this.checkpoints.state.sequence,
      handoff: { commit: latest.commit, ref: latest.ref },
      room_state: stateToHandOver(this.room.snapshot(), offered.limits, this.room.ownWindowIds()),
    };
    return encodeCommit(header, latest.bundle);
  }

  /**
   * A handoff that ended without the new host taking over. Before its commit went out the room carries on here; after,
   * it pauses (see `pauseAfterHandoff`).
   */
  private handoffEnded(outcome: TransferOutcome, name: string, sender: TransferSender): void {
    if (outcome.outcome === "taken-over" || this.handoff?.sender !== sender || this.state !== "running") return;
    if (sender.committed) { void this.pauseAfterHandoff("reason" in outcome ? outcome.reason : undefined).catch((error: unknown) => this.deps.reporter.error(error instanceof Error ? error.message : String(error))); return; }
    const why = outcome.outcome === "declined" ? `${name} declined: ${outcome.reason}` : outcome.outcome === "cancelled" ? "it was cancelled" : `it ${outcome.outcome === "timed-out" ? "timed out" : "failed"}: ${outcome.reason}`;
    this.reportHandoff("carried-on", why);
    this.handoff = undefined;
    this.room.holdForHandoff(undefined);
    this.announce(`The room wasn't handed to ${name} (${why}). It carries on here.`, "handoff");
  }

  /** Tell the program that started this host whether newcomers start as viewers: see the `newcomers` status event. */
  private tellNewcomers(): void {
    const viewing = this.room?.newcomersView() ?? false;
    if (viewing === this.newcomersViewing) return;
    this.newcomersViewing = viewing;
    this.deps.reporter.status({ kind: "newcomers", viewing });
  }

  /** Tell the program that started this host (VS Code) where the handoff under way stands: see the `handoff` status event. */
  private reportHandoff(state: "offered" | "carried-on" | "paused" | "handed-off", reason?: string): void {
    const handoff = this.handoff;
    if (!handoff) return;
    this.deps.reporter.status({ kind: "handoff", state, participant: { id: handoff.participantId, name: handoff.name }, transferId: handoff.sender.transferId, ...(reason ? { reason } : {}) });
  }

  /** Tell the room it has a new host, and what did and didn't come along. */
  private announceArrival(note: HandoffNote): void {
    const parts = [`${note.from} handed the room to ${this.options.name}, who is hosting it now.`];
    parts.push(conversationLine(note.conversation, note.transcript));
    parts.push(`Reviewer roles and reviewer invites from before the handoff ended with it: ${this.options.name} decides who may approve what the agent does, and can give someone the role again (/grant, People in VS Code, or a new reviewer invite).`);
    if (note.droppedDomains?.length) parts.push(`The Claude sandbox allows no domains here: ${note.from}'s MultiCode didn't say in its offer that it allowed ${note.droppedDomains.slice(0, 5).join(", ")}${note.droppedDomains.length > 5 ? ", …" : ""}.`);
    if (note.held.length) parts.push(`Kept as they were here (agent and editor settings, hooks and CI aren't taken from another machine): ${note.held.slice(0, 5).join(", ")}${note.held.length > 5 ? ", …" : ""}.`);
    if (note.withheld.length) parts.push(`Sensitive files that stayed on ${note.from}'s machine: ${note.withheld.slice(0, 5).join(", ")}${note.withheld.length > 5 ? ", …" : ""}.`);
    parts.push(`The room's changes are uncommitted on branch ${note.branch}.`);
    this.announce(parts.join(" "), "handoff");
  }

  /** The first prompt on a room handed to this machine carries the handoff note; later ones don't. */
  private withArrivalNote(text: string): string {
    const note = this.arrival;
    // Kept for the next prompt when this is a /compact, which a note in front would make plain text.
    if (!note || text.trim() === "/compact") return text;
    this.arrival = undefined;
    return `${handoffNote(note)}\n\n${text}`;
  }

  /** Runs once, in the mode asked first, which `done` settles with. Superseded: another host owns the room and its saved state, so neither is touched. */
  private shutdown(mode: "ended" | "paused" | "superseded" | "handed-off"): Promise<void> {
    this.stopping ??= (async () => {
      // Handed off: the new host owns the room, as when superseded, and this checkout's saved state must not resume it.
      const superseded = mode === "superseded" || mode === "handed-off";
      const { keep, forget } = superseded ? { keep: true, forget: false } : stopPlan(mode === "paused", this.restored, this.state === "running", Boolean(this.relay?.connected));
      // Ended (`multicode end`, say) while a resumed room's reopen was still trying: the room is paused on the relay, so end it there too.
      const endPaused = mode === "ended" && !keep && !forget && this.reopening;
      this.state = "stopping";
      this.viewerInvite("stop");
      const saving = this.saver?.close(keep && !superseded);
      // Handed off: forgotten after any save still running, so a late one can't write the state back.
      if (mode === "handed-off") { await saving; await this.forget(); }
      // Before `release` closes the IPC server, so an IPC `end` can answer whether the relay ended the room.
      this.pausedRoomEnd = endPaused ? (async () => {
        await Promise.all([saving, this.reopenSave?.catch(() => undefined)]);
        await this.transport.close();
        return this.endPausedRoom();
      })() : undefined;
      // Forgotten only after any save still running, so a late one can't write the state back.
      if (keep) await saving;
      else if (forget) { await saving; await this.forget(); }
      await this.pausedRoomEnd;
      await this.release(keep);
      if (!superseded && !endPaused) await (keep ? this.transport.pause() : this.transport.close());
      await (keep ? this.loopback?.pause() : this.loopback?.close());
      // Releasing the checkout must not be blocked by the git config tripwire.
      this.safety?.close();
      // A host that took over this checkout holds a lease with its own nonce, which releasing refuses to touch.
      if (this.hosted) await closeDirectHostedWorkspace(this.hosted).catch((error: unknown) => { if (!superseded) throw error; });
      this.state = "closed";
    })().finally(() => this.settle(mode));
    return this.stopping;
  }

  /** End the paused room on the relay with its saved token, then forget it; if the relay can't, say so and keep it, so ending can be tried again. Returns whether it ended. */
  private async endPausedRoom(): Promise<boolean> {
    const { saved, relay, code } = this;
    if (saved?.transport.kind !== "relay" || !relay) return true;
    try {
      await relay.endPausedRoom(code, saved.transport.resumeToken);
      await this.forget();
      return true;
    } catch (error) {
      this.deps.reporter.error(`Could not end room ${code} on the relay (${error instanceof Error ? error.message : String(error)}); its saved state is kept. Run multicode end to try again.`);
      return false;
    }
  }

  private async forget(): Promise<void> { await this.deps.store.delete(this.hosted?.workspacePath ?? process.cwd(), this.roomId).catch(() => undefined); }

  /** The saved state a restarted host carries the room on with; the store picks the version it is written as. */
  private snapshot(): SavedRoom {
    const { relay, saved, room, options, publicUrl } = this;
    const provider = options.agent;
    return {
      version: currentRoomStateVersion,
      roomId: this.roomId,
      code: canonicalRoomCode(this.code) ?? this.code,
      secret: this.secret,
      ...(this.reviewer.secret ? { reviewerSecret: this.reviewer.secret } : {}),
      // Only public keys: the seeds are never saved (see `reviewerSegment`).
      ...(this.reviewer.keys.length ? { reviewerKeys: this.reviewer.keys.map((key) => ({ ...key })) } : {}),
      ...(this.identity ? { hostIdentity: this.identity.saved } : {}),
      // Until the relay takes the room back, keep the saved token, so a failed reopen leaves the room resumable.
      transport: relay
        ? { kind: "relay", url: this.relayUrl, resumeToken: relay.credentials.resumeToken || (saved?.transport.kind === "relay" ? saved.transport.resumeToken : "") }
        : { kind: "local", listen: this.listenHost, port: this.boundPort, ...(publicUrl ? { publicUrl } : {}) },
      workspace: this.workspacePath,
      baseCommit: (this.hosted as DirectHostedWorkspace).baseCommit,
      // The sandbox the agent runs in, one adapterFor kept from the conversation --resume continued included.
      agent: { provider, ...(this.threadId ? { threadId: this.threadId } : {}), ...room.agentSettings(), ...savedAgentModeFields(provider, this.adapter.configuration().permissionMode), ...savedClaudeSandbox(provider, launchedClaudeSandbox(this.adapter, options)), ...savedConversation(this.adapter) },
      hostName: options.name,
      ...(this.handedTo ? { handedTo: this.handedTo } : {}),
      pid: process.pid,
      checkpoint: this.checkpoints.state,
      room: room.snapshot(),
      turns: this.turns.snapshot(),
    };
  }

  private async pump(): Promise<void> {
    const { adapter, room, turns, previewWatcher, workspaceWatcher, deps: { reporter } } = this;
    const safety = this.safety as HostGitSafety;
    for await (const raw of adapter.events()) {
      // A request a session grant answers never reaches the room; a grantable one offers the grant.
      const event = this.grants.agentEvent(raw);
      if (!event) continue;
      reporter.agentEvent(event);
      // Stopping the room stops the agent, and stop() waits for it to exit. That exit is no news to a room that is
      // ending, and a paused room's next host starts the agent again, so the room is not told the agent died.
      if (event.type === "agent.exited" && this.state === "stopping") continue;
      if (event.type === "input.requested") denyUnsupportedStructuredInput(event, () => room.participants(), (requestId, answers) => adapter.resolveInput(requestId, answers), adapter.configuration().displayName);
      if (event.type === "turn.started") { turns.turnStarted(event.turnId); previewWatcher.beginTurn(event.turnId); }
      // An approved plan can change the mode; a refusal fallback, the model.
      if ((event.type === "approval.resolved" || event.type === "agent.status") && agentConfigChanged(adapter)) this.publishConfig();
      if (event.type === "turn.completed") {
        previewWatcher.endTurn();
        // A checkpoint that can't be made (too large, say) must not end the room or swallow the turn's end.
        const warnTurn = (error: unknown) => { if (!safety.pausedBy(error)) reporter.warn(`Could not record the finished turn: ${error instanceof Error ? error.message : String(error)}`); };
        // The new version is announced before the turn's diff, as mirroring clients expect.
        await turns.turnCompleted(event.turnId).then(() => this.checkpoints.publish()).then(() => this.checkpoints.mirrored()).catch(warnTurn);
        await turns.withVersions(() => readWorkspaceDiff(this.workspacePath, event.turnId, safety.consent)).then(async (diff) => {
          const commits = this.turnStart && await commitsSince(this.workspacePath, this.turnStart);
          room.publishWorkspaceDiff({ ...diff, ...(commits ? { commits } : {}) });
        }).catch(warnTurn);
      } else if (event.type === "command.exited") { previewWatcher.reconcileNow(); workspaceWatcher.nudge(); }
      else if (event.type === "tool.completed") workspaceWatcher.nudge();
      room.publishAgentEvent(event);
      if (event.type === "turn.completed") this.publishUndoTarget();
    }
  }

  private get token(): string { return `${this.code}.${this.secret}`; }
  private join(token: string): JoinInstructions {
    const { relayUrl, publicUrl } = this;
    if (!this.relay) return joinInstructions(inviteUrl({ ...(publicUrl ? { publicUrl } : {}), listenHost: this.listenHost, port: this.boundPort, code: this.code, token }));
    return joinInstructions(token, relayUrl);
  }

  /** Shows the room the last turn's changes as they are now. A running turn shows its own once it ends. */
  private async refreshDiff(): Promise<void> {
    const shown = this.room.shownDiff;
    if (!shown || this.turns.running) return;
    try {
      const diff = await this.turns.withVersions(() => readWorkspaceDiff(this.workspacePath, shown.revision, this.safety?.consent));
      if (this.room.shownDiff === shown && !this.turns.running) this.room.publishWorkspaceDiff({ ...diff, ...(shown.commits ? { commits: shown.commits } : {}) });
    } catch (error) {
      if (!this.safety?.pausedBy(error)) this.deps.reporter.warn(`Could not show the latest changes: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private publishConfig(): void {
    const config = this.adapter.configuration();
    this.grants.modeChanged(config.permissionMode);
    this.room.publishAgentConfig(config);
  }
  /** The prompt with the files it mentions attached; the room is told which mentions the agent won't see, and why. */
  private async withMentions(workspacePath: string, prompt: QueuedPrompt, policy: AgentPolicy | undefined): Promise<string> {
    const { text, skipped } = await expandFileMentionsWithReport(workspacePath, prompt.text, policy);
    if (skipped.length) this.announce(`Not attached to ${this.room.labelOf({ id: prompt.participantId, name: prompt.participantName })}'s prompt: ${skipped.join("; ")}.`, "mentions");
    return text;
  }

  /** A change to session grants or browser sharing: a system line for the whole room and the host's terminal. */
  private announce(text: string, kind = "session-grant"): void {
    const event = agentStatus(this.threadId ?? "", kind, text, { tone: "warning" });
    this.deps.reporter.agentEvent(event);
    this.room.publishAgentEvent(event);
  }
  /** Publish, except while the git config tripwire pauses sharing (the host is told once). */
  private publishUnlessPaused(force = false): Promise<void> {
    return this.checkpoints.publish(force).catch((error: unknown) => { if (!this.safety?.pausedBy(error)) throw error; });
  }
  private withWorkspaceNote(text: string): string {
    const noted = withWorkspaceChanges(text, this.workspaceChanges);
    // Kept for the next prompt when nothing took it (a /compact).
    if (noted !== text) this.workspaceChanges = [];
    return noted;
  }
  private publishUndoTarget(): void {
    const target = this.turns.undoTarget();
    this.room.publishAgentEvent({ type: "workspace.undoable", turnId: target?.turnId ?? null, ...(target?.author ? { author: target.author } : {}) });
  }
  private async applyAction(action: unknown, actorName: string): ReturnType<HostEngine["applyWorkspaceAction"]> {
    const parsed = workspaceActionSchema.parse(action);
    // An agent that can't forget turns gets the files-only rewind a client that never asked would get.
    const conversation = parsed.action === "rewind" && parsed.conversation === true && this.adapter.rewindConversation !== undefined && this.adapter.configuration().capabilities.conversationRewind === true;
    // Refused before any file moves, so the files never go back without the conversation for it. (turns.apply refuses
    // a rewind during a turn; one that starts after the files went back is the adapter's refusal, reported as kept.)
    if (conversation && this.rewindingConversation) throw new Error("The agent's conversation is already being rewound.");
    if (conversation) this.rewindingConversation = true;
    try {
      return await this.applyParsed(parsed, conversation, actorName);
    } finally {
      if (conversation) this.rewindingConversation = false;
    }
  }

  private async applyParsed(parsed: ReturnType<typeof workspaceActionSchema.parse>, conversation: boolean, actorName: string): ReturnType<HostEngine["applyWorkspaceAction"]> {
    let event: WorkspaceActionAppliedEvent;
    try {
      event = await this.turns.apply(parsed.action === "rewind" && !conversation ? { action: "rewind", turnId: parsed.turnId } : parsed, actorName);
    } catch (error) {
      // A rewind that stopped partway: the turns it did undo are reported, so everyone's undo state stays true.
      if (error instanceof PartialRewindError) this.applied(error.applied);
      // What to look at before accepting it after all.
      if (error instanceof FileChangedError) await this.refreshDiff();
      throw error;
    }
    // The files first, so a rewind that fails leaves the agent remembering the turns whose files are still there.
    if (conversation && parsed.action === "rewind") event = { ...event, ...await this.rewindConversation(parsed.turnId) };
    this.applied(event);
    // The rest of that file can then be accepted, and the change that is gone is no longer shown.
    if (event.hunk) await this.refreshDiff();
    return event;
  }

  /** Takes the agent's conversation back to before `turnId`, for the applied event: which turns it forgot, or why it kept them. */
  private async rewindConversation(turnId: string): Promise<Pick<WorkspaceActionAppliedEvent, "conversation" | "conversationKept">> {
    const forgettable = this.turns.turnsFrom(turnId);
    let result: ConversationRewind;
    try {
      result = await (this.adapter.rewindConversation as (turnId: string) => Promise<ConversationRewind>).call(this.adapter, turnId);
    } catch (error) {
      // The adapter has told the room the agent exited.
      return { conversationKept: `the agent stopped while restarting: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) };
    }
    if (!result.rewound) return { conversationKept: result.reason };
    if (result.threadId !== this.threadId) {
      this.threadId = result.threadId;
      await rememberAgentSession(this.adapter, result.threadId);
    }
    // The host's record and the agent's together: either may know turns the other has forgotten.
    const turnIds = [...new Set([...forgettable, ...result.turnIds])];
    return { conversation: { turnIds } };
  }
  private applied(event: WorkspaceActionAppliedEvent): void {
    this.room.publishAgentEvent(event);
    // Staging changes no file's contents; the rest change files under the agent, which may hold the old text in mind.
    if (event.action !== "accept-file" && (event.paths.length || event.skipped.length)) this.workspaceChanges = [...this.workspaceChanges, workspaceChangeNote(event)].slice(-10);
    if (event.action === "undo-turn") this.publishUndoTarget();
    this.deps.reporter.agentEvent(event);
    void this.checkpoints.publish().catch(() => undefined);
  }
}

/**
 * One applied action for the agent's note. The names and paths are quoted as JSON strings, so neither a participant's
 * name nor a path (which may hold a line break) can read as instructions of its own.
 */
export function workspaceChangeNote(event: WorkspaceActionAppliedEvent): string {
  const quote = (value: string) => JSON.stringify(value.slice(0, 256));
  return workspaceActionText({ ...event, actorName: quote(event.actorName), paths: event.paths.map(quote), skipped: event.skipped.map(quote) });
}

/** `text` with a note of the file changes room members made since the agent's last prompt, which it is told once. */
export function withWorkspaceChanges(text: string, changes: readonly string[]): string {
  // A note in front of /compact would make it plain text, so the conversation wouldn't compact; the next prompt gets it.
  if (!changes.length || text.trim() === "/compact") return text;
  return `(Since your last turn, room members changed files in the workspace: ${changes.join("; ")}. Read a file again before you edit it.)\n\n${text}`;
}

/**
 * The prompt text, with a note for the agent when the prompt came with images the host no longer has (they are kept
 * in memory only, so a host restart loses them), so the agent doesn't answer as if it could see them.
 */
/**
 * The prompt with a project command it runs expanded (see AgentAdapter.expandCommand), before its mentions are
 * attached: `@path` in the command's text or its arguments is then attached under the room's file policy, like any
 * prompt's. Throws the agent's refusal for a command the room can't run.
 */
/**
 * What the agent gets for a room prompt. The project command is expanded first, so every `@` in it (its body, its
 * arguments) is attached by `attach` under the room's file policy; then the image and workspace notes go on.
 */
export async function agentPromptText(adapter: Pick<AgentAdapter, "expandCommand">, prompt: QueuedPrompt, images: readonly PromptImage[] | undefined, attach: (prompt: QueuedPrompt) => Promise<string>, note: (text: string) => string): Promise<string> {
  return note(withImageNote(await attach(withCommand(adapter, prompt)), prompt, images));
}

export function withCommand(adapter: Pick<AgentAdapter, "expandCommand">, prompt: QueuedPrompt): QueuedPrompt {
  const text = adapter.expandCommand?.(prompt.text) ?? prompt.text;
  return text === prompt.text ? prompt : { ...prompt, text };
}

export function withImageNote(text: string, prompt: Pick<QueuedPrompt, "attachments">, images: readonly PromptImage[] | undefined): string {
  const missing = (prompt.attachments?.length ?? 0) - (images?.length ?? 0);
  if (missing <= 0) return text;
  return `${text}\n\n(${missing === 1 ? "An image" : `${missing} images`} attached to this prompt could not be passed on: the MultiCode host restarted after it was sent. Ask for ${missing === 1 ? "it" : "them"} again if you need ${missing === 1 ? "it" : "them"}.)`;
}
