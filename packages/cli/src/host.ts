import { randomUUID } from "node:crypto";
import path from "node:path";
import { type Interface } from "node:readline";
import { HostControlClient, LocalIpcServer, endpointAt, roomSecret, writeSessionToken } from "@multicode/session-core";
import {
  canonicalRoomCode,
  generateRoomCode,
  isRoomGoneClose,
  newReviewerSecret,
  parseHostCommand,
  parsePromptLimit,
  productVersion,
  roomContentKeys,
  sessionKey,
  workspaceActionSchema,
  type AgentAdapter,
} from "@multicode/protocol";
import { closeDirectHostedWorkspace, resumeDirectHostedWorkspace, WorkspaceSnapshotter, type DirectHostedWorkspace } from "@multicode/workspace";
import { AgentPolicy } from "@multicode/agent-adapters";
import { type AgentLaunchOptions, adapterFor, agentConfigChanged, agentPolicyOptions, agentProvider, changeAgentMode, denyUnsupportedStructuredInput, preflightAgentAuthentication, markAgentConfigPublished, rememberAgentSession, resolveAgentMode, startAgentVersionWarning } from "./agent.js";
import { activeAgentDisplayName, err, out, printAgentEvent, printRoomMessage, setActiveAgentDisplayName } from "./output.js";
import { type HostRoomOptions, defaultRelayUrl, ignoreBrokenPipes, installStopHandlers, inviteUrl, parsePort, prepareHostedWorkspace, prepareRoom, promptInput, remoteUrl } from "./room-common.js";
import { CheckpointPublisher } from "./room/checkpoint-publisher.js";
import { reportReady } from "./room/host-reporter.js";
import { endPausedRoom, envelopeOf, launchOptions, loadAfterPausingHost, planResume, restoringPausedRoom } from "./room/resume.js";
import { RoomHost } from "./room/room-host.js";
import { RoomSaver } from "./room/room-saver.js";
import { RoomStateStore, resumableForMs, savedAgentModeFields, type SavedRoom } from "./room/room-state.js";
import { DirectTransport, RelayRefusal, RelayTransport } from "./room/transports.js";
import { AgentPreviewWatcher, HostGitSafety, HostWorkspaceWatcher, RoomAuthority, WorkspaceWatch, readWorkspaceDiff } from "./room-workspace.js";
import { TurnHistory, expandFileMentions, withLastTurn } from "./workspace-actions.js";
import { emitSessionStatus, uiEventsEnabled } from "./ui-events.js";
import { openPullRequest } from "./pull-request.js";
import { executeHostCommand, parseSlashCommand, renderForTerminal, type HostEngine } from "./host-commands.js";

/** Start the agent in `cwd`, remember its session and show its thread; returns the thread. */
async function startAgent(adapter: AgentAdapter, cwd: string, options: { model?: string; effort?: string }): Promise<string> {
  const { threadId } = await adapter.start({ cwd, ...(options.model ? { model: options.model } : {}), ...(options.effort ? { effort: options.effort } : {}) });
  await rememberAgentSession(adapter, threadId);
  markAgentConfigPublished(adapter);
  setActiveAgentDisplayName(adapter.configuration().displayName);
  if (!uiEventsEnabled()) console.log(out.success(`${out.label(`${activeAgentDisplayName} thread`)} ${out.muted(threadId)}`));
  return threadId;
}

/** Run an agent in the current workspace without a shared room. */
export async function createRoom(requested: AgentLaunchOptions & { prompt?: string; model?: string; effort?: string; dryRun?: boolean; includeSensitive?: boolean }): Promise<void> {
  const provider = agentProvider(requested.agent);
  resolveAgentMode({ ...requested, agent: provider });
  const claudeAuth = requested.dryRun ? undefined : await preflightAgentAuthentication(provider, requested.agentExecutable, requested.claudeAuth);
  const options = { ...requested, ...(claudeAuth ? { claudeAuth } : {}) };
  const room = await prepareRoom(options.dryRun, options.includeSensitive);
  if (options.dryRun || !room.workspacePath) return;
  const hosted = await prepareHostedWorkspace(room.roomId);

  const adapter = await adapterFor(options, { roomId: room.roomId });
  try {
    const stop = installStopHandlers(async () => {
      console.error(`\n${err.info("■", "Stopping local room…")}`);
      await adapter.stop();
    });
    const eventTask = (async () => {
      for await (const event of adapter.events()) printAgentEvent(event);
    })();
    await startAgent(adapter, hosted.workspacePath, options);
    if (options.prompt) await adapter.sendPrompt({ promptId: randomUUID(), text: options.prompt });
    else console.log(`${out.muted("Room is running locally. Pass")} ${out.command("--prompt")} ${out.muted("to begin a turn.")}`);
    try {
      await eventTask;
    } finally {
      stop();
      await adapter.stop();
    }
  } finally {
    await adapter.stop().catch(() => undefined);
    await closeDirectHostedWorkspace(hosted);
  }
}

const reportError = (error: unknown) => console.error(err.error(error instanceof Error ? error.message : String(error)));
const warn = (message: string) => console.error(err.warning(message));

/** `multicode end`: end the room hosted from this checkout, whether it is running or paused. */
export async function endRoom(options: { session?: string }): Promise<void> {
  try {
    await HostControlClient.forSession(options.session).request({ type: "end" });
    console.log(out.success("Room ended"));
    return;
  } catch (error) {
    if (options.session) throw error;
  }
  const store = new RoomStateStore();
  const found = await loadAfterPausingHost(() => store.load(process.cwd()));
  if (found.status === "unreadable" && !found.envelope) {
    await store.delete(process.cwd(), found.roomId);
    console.log(out.success(`Deleted the unreadable paused room ${found.roomId} (${found.reason})`));
    return;
  }
  const envelope = envelopeOf(found);
  if (!envelope) { console.log(out.muted("No running or paused room for this checkout.")); return; }
  if (!await endPausedRoom(store, envelope)) throw new Error(`Room ${envelope.code} is still running (process ${String(envelope.pid)}), but did not answer. Stop it with Ctrl+C in its terminal.`);
  console.log(out.success(`Ended paused room ${envelope.code}`));
}

/**
 * Host a shared room. The room (who may do what, the queue, approvals) runs
 * here; participants reach it through the relay, or directly with `--local`.
 * Either way they talk to this process over an end-to-end encrypted session.
 *
 * Ctrl+C ends the room. SIGTERM and SIGHUP pause it instead: its state is
 * saved, the relay keeps it open for its away window, and `multicode host
 * --resume` in the same checkout carries it on with the same invite,
 * conversation, roles, and queue.
 */
export async function hostRoom(requested: HostRoomOptions): Promise<void> {
  if (requested.local && requested.relay) throw new Error("Use either --local or --relay, not both");
  // Bad mode flags fail before a paused room is looked at; the check runs again once a resumed room's agent is known.
  if (requested.agent) resolveAgentMode({ ...requested, agent: requested.agent });
  ignoreBrokenPipes();
  const store = new RoomStateStore();
  await store.prune().catch(() => undefined);
  const plan = await planResume(store, requested, warn);
  if (plan.kind === "refuse") {
    emitSessionStatus({ kind: "resume-failed", reason: plan.reason });
    if (!requested.resumeRoomOnly) throw new Error(`Could not resume the room: ${plan.reason}.`);
    warn(`Not resuming a room: ${plan.reason}.`);
    return;
  }
  const saved = plan.kind === "resume" ? plan.saved : undefined;
  const notResumed = plan.kind === "new" ? plan.notResumed : undefined;

  const provider = agentProvider(requested.agent ?? saved?.agent.provider ?? "codex");
  resolveAgentMode({ ...requested, agent: provider });
  const reportAgentVersion = startAgentVersionWarning(provider, requested.agentExecutable);
  const claudeAuth = await preflightAgentAuthentication(provider, requested.agentExecutable, requested.claudeAuth);
  const options = launchOptions(claudeAuth ? { ...requested, claudeAuth } : requested, provider, saved);
  if (saved) {
    if (!uiEventsEnabled()) console.log(out.success(`${out.label("Resuming room")} ${out.value(saved.code)}`));
  } else {
    const prepared = await prepareRoom(false, options.includeSensitive).catch((error: unknown) => {
      if (notResumed) throw new Error(`Could not resume the room (${notResumed}), and could not start a new one: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    });
    if (!prepared.workspacePath || !prepared.baseCommit) return;
    if (notResumed && !uiEventsEnabled()) console.error(err.info("◆", `Starting a new room: ${notResumed}.`));
  }

  const local = saved ? saved.transport.kind === "local" : Boolean(options.local);
  const relayUrl = saved?.transport.kind === "relay" ? saved.transport.url : options.relay ?? defaultRelayUrl;
  // Content is end-to-end encrypted regardless; TLS still keeps the room code and traffic off the network.
  if (!local) remoteUrl(relayUrl, "");
  const relay = local ? undefined : new RelayTransport(relayUrl, warn);
  /** The relay credential a paused room was saved with; the transport only holds it once `reopen` succeeds. */
  const savedResumeToken = saved?.transport.kind === "relay" ? saved.transport.resumeToken : "";
  const code = saved ? saved.code : relay ? (await relay.open()).code : generateRoomCode();
  const direct = relay ? undefined : new DirectTransport(canonicalRoomCode(code) as string);
  const transport = relay ?? (direct as DirectTransport);
  const roomId = code.replace("-", "");

  /*
   * Start and stop invariants (the HostedRoom split must keep them):
   * - The agent event pump and the relay's onResumed/onLost hooks are in place before relay.reopen and adapter.start, so no event is missed.
   * - A restored room's queue waits for room.resumeQueue(), called once adapter.start has finished.
   * - Saving on change starts once stopping could keep the room: at once for a resumed room (its state is on disk), once a new room is running.
   * - Stopping runs once. Pausing a room that can be kept saves it, releases everything and leaves it open on the relay. Anything else forgets
   *   the saved state first, before anything slow, so a cut-short stop never comes back paused; a resumed room that fails before it is running
   *   and before the relay took it back stays paused, to try again.
   * - The room outlives an exited agent: only a lost relay room, a signal or `end` stops it. SIGINT ends it and returns; SIGTERM or SIGHUP
   *   pauses it, then exits 0; `end` from IPC or stdin waits 50 ms (so the reply flushes), ends it, then exits 0.
   */
  let hosted: DirectHostedWorkspace | undefined;
  let gitSafety: HostGitSafety | undefined;
  let saver: RoomSaver | undefined;
  let shutdownTask: Promise<void> | undefined;
  let input: Interface | undefined;
  let cleanupSignals: () => void = () => undefined;
  let release: (pausing: boolean) => Promise<void> = async () => undefined;
  /** True once the room is fully up. */
  let running = false;
  const forget = async () => { await store.delete(hosted?.workspacePath ?? process.cwd(), roomId).catch(() => undefined); };
  const shutdown = (pausing = false): Promise<void> => {
    shutdownTask ??= (async () => {
      input?.close();
      void saver?.close();
      const keep = pausing && (Boolean(saved) || running);
      if (keep) await saver?.saveNow();
      else if (!saved || running || relay?.connected) await forget();
      await release(keep);
      if (keep) await (relay ?? direct)?.pause();
      else await (relay ?? direct)?.close();
      // Releasing the checkout must not be blocked by the git config tripwire.
      gitSafety?.close();
      if (hosted) await closeDirectHostedWorkspace(hosted);
    })();
    return shutdownTask;
  };

  try {
    const hostedWorkspace = saved
      ? await resumeDirectHostedWorkspace({ cwd: process.cwd(), roomId, baseCommit: saved.baseCommit })
      : await prepareHostedWorkspace(roomId);
    hosted = hostedWorkspace;
    if (saved) emitSessionStatus({ kind: "workspace", path: hostedWorkspace.workspacePath, sessionId: hostedWorkspace.roomId });
    const workspacePath = hostedWorkspace.workspacePath;
    const baseCommit = hostedWorkspace.baseCommit;
    const safety = gitSafety = await HostGitSafety.start(workspacePath, baseCommit);
    // Mentions and file actions follow the agents' file policy, so a symlink cannot reach outside the workspace.
    const filePolicy = agentPolicyOptions(workspacePath).then((policy) => AgentPolicy.create({ workspace: workspacePath, ...policy }));
    filePolicy.catch(() => undefined);
    const secret = saved?.secret ?? roomSecret();
    let reviewerSecret = saved?.reviewerSecret ?? newReviewerSecret();
    const authority = await RoomAuthority.create({ roomId, code, secret, workspacePath, sessionDirectory: hostedWorkspace.sessionDirectory });
    const adapter = await adapterFor(options, { roomId });
    // One persistent private index (a disposable cache, removed with the session) for checkpoints and undo snapshots alike.
    const snapshotter = await WorkspaceSnapshotter.open({ root: workspacePath, indexPath: path.join(hostedWorkspace.sessionDirectory, "snapshot.index") });
    const turns = new TurnHistory(workspacePath, (operation) => authority.withWorkspaceLock(operation), filePolicy, async () => (await snapshotter.capture()).tree);
    if (saved) await restoringPausedRoom(store, saved, () => turns.restore(saved.turns));
    /** Publish, except while the git config tripwire pauses sharing (the host is told once). */
    const publishUnlessPaused = (force = false) => checkpoints.publish(force).catch((error: unknown) => { if (!safety.pausedBy(error)) throw error; });
    let threadId = saved?.agent.threadId;
    let boundPort = saved?.transport.kind === "local" ? saved.transport.port : parsePort(options.port);
    const listenHost = saved?.transport.kind === "local" ? saved.transport.listen : options.listen;
    const publicUrl = saved?.transport.kind === "local" ? saved.transport.publicUrl : options.publicUrl;
    const token = `${code}.${secret}`;
    const reviewerToken = () => `${token}.${reviewerSecret}`;
    const joinCommand = (invite: string) => {
      if (!relay) return `multicode join '${inviteUrl({ ...(publicUrl ? { publicUrl } : {}), listenHost, port: boundPort, code, token: invite })}'`;
      return `multicode join ${invite}${relayUrl === defaultRelayUrl ? "" : ` --relay '${relayUrl}'`}`;
    };

    const publishUndoTarget = () => {
      const target = turns.undoTarget();
      room.publishAgentEvent({ type: "workspace.undoable", turnId: target?.turnId ?? null, ...(target?.author ? { author: target.author } : {}) });
    };
    const applyWorkspaceAction = async (action: unknown, actorName: string) => {
      const event = await turns.apply(workspaceActionSchema.parse(action), actorName);
      room.publishAgentEvent(event);
      if (event.action === "undo-turn") publishUndoTarget();
      printAgentEvent(event);
      void checkpoints.publish().catch(() => undefined);
      return event;
    };

    const snapshot = (): SavedRoom => ({
      version: 1,
      roomId,
      code: canonicalRoomCode(code) ?? code,
      secret,
      reviewerSecret,
      // Until the relay takes the room back, keep the saved token, so a failed reopen leaves the room resumable.
      transport: relay ? { kind: "relay", url: relayUrl, resumeToken: relay.credentials.resumeToken || savedResumeToken } : { kind: "local", listen: listenHost, port: boundPort, ...(publicUrl ? { publicUrl } : {}) },
      workspace: workspacePath,
      baseCommit,
      agent: {
        provider,
        ...(threadId ? { threadId } : {}),
        ...room.agentSettings(),
        ...savedAgentModeFields(provider, adapter.configuration().permissionMode),
      },
      hostName: options.name,
      pid: process.pid,
      checkpoint: checkpoints.state,
      room: room.snapshot(),
      turns: turns.snapshot(),
    });
    const roomSaver = saver = new RoomSaver(store, snapshot, warn);

    const room = await restoringPausedRoom(store, saved, () => new RoomHost({
      roomId,
      hostName: options.name,
      key: sessionKey(secret, code),
      transport,
      promptLimit: parsePromptLimit(options.promptLimit),
      reviewer: { secret: reviewerSecret, code },
      hostVersion: productVersion,
      ...(saved ? { restore: saved.room } : {}),
      onChange: (message) => roomSaver.saveSoon(message),
      onPrompt: async (prompt) => {
        await publishUnlessPaused();
        const text = await expandFileMentions(workspacePath, prompt.text, await filePolicy.catch(() => undefined));
        await turns.beforePrompt(prompt.participantName);
        await adapter.sendPrompt({ promptId: prompt.promptId, text, ...(prompt.model ? { model: prompt.model } : {}), ...(prompt.effort ? { effort: prompt.effort } : {}) });
      },
      onSteer: async (prompt) => { await adapter.steer({ promptId: prompt.promptId, text: await expandFileMentions(workspacePath, prompt.text, await filePolicy.catch(() => undefined)) }); },
      onInterrupt: async () => adapter.interrupt(),
      onWorkspaceAction: async (participant, action) => {
        try { await applyWorkspaceAction(action, participant.name); } catch (error) {
          console.error(err.error(`Workspace action from ${participant.name} failed: ${error instanceof Error ? error.message : String(error)}`));
          throw error;
        }
      },
      // The adapter stamps the name only if this call is the one that settles the request.
      onApproval: async (participant, requestId, decision) => adapter.resolveApproval(requestId, decision, { actorName: participant.name }),
      onInput: async (participant, requestId, answers) => adapter.resolveInput(requestId, answers, { actorName: participant.name }),
      onCheckpointRequest: (participantId) => checkpoints.sendLatestTo(participantId),
      onRoomEvent: (message) => printRoomMessage(message, false),
      onWarning: warn,
    }));
    const checkpoints = new CheckpointPublisher({ authority, room, safety, snapshotter, workspacePath, roomId, baseCommit, key: roomContentKeys(secret, code).checkpoint, ...(saved ? { start: saved.checkpoint } : {}) });
    if (saved) roomSaver.enable();
    const publishConfig = () => room.publishAgentConfig(adapter.configuration());
    const engine: HostEngine = {
      room,
      status: () => ({ roomId, mode: relay ? "remote" : "local", workspacePath, participants: room.participants(), ...(relay ? { relayConnected: relay.connected } : {}) }),
      interrupt: async () => { room.noteHostInterrupt(); await adapter.interrupt(); },
      applyWorkspaceAction: (action) => applyWorkspaceAction(withLastTurn(action, turns.lastTurnId), options.name),
      changeMode: (mode) => changeAgentMode(adapter, mode, publishConfig),
      resolveApproval: (requestId, decision) => adapter.resolveApproval(requestId, decision, { actorName: options.name }),
      resolveInput: (requestId, answers) => adapter.resolveInput(requestId, answers, { actorName: options.name }),
      reviewerInvite: (rotate) => {
        if (rotate) { reviewerSecret = newReviewerSecret(); room.setReviewerInvite({ secret: reviewerSecret, code }); void roomSaver.saveNow(); }
        return { token: reviewerToken(), command: joinCommand(reviewerToken()) };
      },
      end: () => { setTimeout(() => void shutdown(false).then(() => process.exit(0)), 50).unref(); },
      openPullRequest: ({ title, draft }) => openPullRequest({ cwd: workspacePath, prompts: room.promptHistory(), ...(title !== undefined ? { title } : {}), draft }),
    };

    // The host passes its upper-case room code: pipe names are case-insensitive, so clients' lower-case ids reach it.
    const control = endpointAt(roomId, hostedWorkspace.sessionDirectory);
    const ipc = new LocalIpcServer(await writeSessionToken(control.tokenPath), async (payload) => {
      const parsed = parseHostCommand(payload);
      if (!parsed.ok) throw new Error(parsed.error);
      return executeHostCommand(engine, parsed.command);
    });
    await ipc.listen(control.socketPath);

    // One fs.watch of the workspace serves both the preview and the checkpoint watcher.
    const workspaceWatch = new WorkspaceWatch(workspacePath);
    const previewWatcher = new AgentPreviewWatcher(workspacePath, async (turnId, revision, diff) => {
      room.publishCollaborationEvent(authority.previewEvent(turnId, revision, diff));
    }, { consent: safety.consent, handled: (error) => safety.pausedBy(error), watch: workspaceWatch });
    const workspaceWatcher = new HostWorkspaceWatcher(workspacePath, () => publishUnlessPaused(), workspaceWatch);
    release = async (pausing) => {
      previewWatcher.close();
      workspaceWatcher.close();
      // Pausing leaves the room open on the relay; only ending tells everyone it is over.
      if (!pausing) room.close();
      await ipc.close();
      await adapter.stop();
      await authority.close();
      await roomSaver.close();
    };

    const eventTask = (async () => {
      for await (const event of adapter.events()) {
        printAgentEvent(event);
        if (event.type === "input.requested") denyUnsupportedStructuredInput(event, new Map(room.participants().map((participant) => [participant.id, participant] as const)), (requestId, answers) => adapter.resolveInput(requestId, answers));
        if (event.type === "turn.started") { turns.turnStarted(event.turnId); previewWatcher.beginTurn(event.turnId); }
        // An approved plan can change the mode; a refusal fallback, the model.
        if ((event.type === "approval.resolved" || event.type === "agent.status") && agentConfigChanged(adapter)) publishConfig();
        if (event.type === "turn.completed") {
          previewWatcher.endTurn();
          // A checkpoint that can't be made (too large, say) must not end the room or swallow the turn's end.
          const warnTurn = (error: unknown) => { if (!safety.pausedBy(error)) warn(`Could not record the finished turn: ${error instanceof Error ? error.message : String(error)}`); };
          await turns.turnCompleted(event.turnId).then(() => checkpoints.publish()).catch(warnTurn);
          await readWorkspaceDiff(workspacePath, event.turnId, safety.consent).then((diff) => room.publishWorkspaceDiff(diff)).catch(warnTurn);
        } else if (event.type === "command.exited") { previewWatcher.reconcileNow(); workspaceWatcher.nudge(); }
        else if (event.type === "tool.completed") workspaceWatcher.nudge();
        room.publishAgentEvent(event);
        if (event.type === "turn.completed") publishUndoTarget();
      }
      await new Promise<void>(() => undefined);
    })();
    relay?.onResumed(() => room.resync());
    const roomLost = new Promise<void>((resolve) => relay?.onLost((error) => {
      console.error(err.error(`The room could not be resumed: ${error.message}`));
      resolve();
    }));

    let reconnecting = 0;
    if (saved && relay) {
      // Save the restored numbering before anyone sees it, so a second restart can't reuse it.
      await store.save(snapshot());
      try {
        reconnecting = (await relay.reopen(saved.code, savedResumeToken)).reconnecting;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (isRoomGoneClose(error instanceof RelayRefusal ? error.code : undefined, message)) {
          await forget();
          emitSessionStatus({ kind: "resume-failed", reason: "the room has closed" });
          throw new Error(`Room ${saved.code} has closed (the relay waits ${Math.round(resumableForMs / 60_000) - 1} minutes for its host). Its changes are still in your checkout; commit or stash them to start a new room.`);
        }
        throw error;
      }
    }

    threadId = await startAgent(adapter, workspacePath, options);
    publishConfig();
    if (saved) publishUndoTarget();
    previewWatcher.start();
    await publishUnlessPaused(true);
    workspaceWatcher.start();

    if (direct) boundPort = (await direct.listen({ host: listenHost, port: boundPort })).port;
    running = true;
    roomSaver.enable();
    await roomSaver.saveNow();
    reportReady({
      hostName: options.name, code, token, reviewerToken: reviewerToken(), joinCommand, agentConfig: adapter.configuration(),
      transport: relay ? { relayUrl } : { listenHost, port: boundPort, ...(publicUrl ? { publicUrl } : {}) },
      ...(saved ? { resumed: { reconnecting } } : {}),
    });
    // The room is up: warn about an outdated agent CLI without holding up prompts.
    void reportAgentVersion().catch(() => undefined);
    if (saved) room.resumeQueue();

    input = promptInput((text) => {
      const slash = parseSlashCommand(text);
      if ("prompt" in slash) { room.submitHostPrompt(slash.prompt); return; }
      if ("error" in slash) { reportError(slash.error); return; }
      if (slash.command.type === "pr") console.error(err.info("◆", "Opening a pull request…"));
      void executeHostCommand(engine, slash.command).then((result) => { for (const line of renderForTerminal(slash.command, result, slash.view)) console.error(line); }).catch(reportError);
    });
    cleanupSignals = installStopHandlers(async () => {
      console.error(`\n${err.info("■", "Stopping room…")}`);
      await shutdown(false);
    }, async () => {
      console.error(`\n${err.info("■", `Pausing room; run ${relay ? "multicode host --resume" : "multicode host --resume --local"} here within 10 minutes to carry it on.`)}`);
      await shutdown(true);
      process.exit(0);
    });
    if (options.prompt) room.submitHostPrompt(options.prompt);
    await Promise.race([eventTask, roomLost]);
  } finally {
    cleanupSignals();
    await shutdown(false);
  }
}
