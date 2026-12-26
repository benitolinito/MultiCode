import { randomUUID } from "node:crypto";
import path from "node:path";
import { type Interface } from "node:readline";
import type { HostCommandResult } from "@multicode/protocol";
import { foldersLeftOut } from "@multicode/protocol/search-path";
import { HostControlClient, sanitizeSessionId } from "@multicode/session-core";
import { closeDirectHostedWorkspace, gitProcessesExited, listForMessage, runningGitProcesses } from "@multicode/workspace";
import { type AgentLaunchOptions, adapterFor, agentProvider, chooseHostAgent, preflightAgentAuthentication, resolveAgentMode, startAgentVersionWarning } from "./agent.js";
import { err, out, partialRefusal, printAgentEvent } from "./output.js";
import { type HostRoomOptions, ignoreBrokenPipes, installStopHandlers, prepareHostedWorkspace, prepareRoom, promptInput } from "./room-common.js";
import { hostReporter } from "./room/host-reporter.js";
import { HostedRoom, startAgent, type HostedRoomOptions } from "./room/hosted-room.js";
import { endPausedRoom, envelopeOf, launchOptions, loadAfterPausingHost, planResume } from "./room/resume.js";
import { RoomStateStore } from "./room/room-state.js";
import { uiEventsEnabled } from "./ui-events.js";
import { parseSlashCommand, renderForTerminal } from "./host-commands.js";

/** Run an agent in the current workspace without a shared room. */
export async function createRoom(requested: AgentLaunchOptions & { prompt?: string; model?: string; effort?: string; dryRun?: boolean; includeSensitive?: boolean }): Promise<void> {
  const provider = agentProvider(requested.agent);
  resolveAgentMode({ ...requested, agent: provider });
  const claudeAuth = requested.dryRun ? undefined : await preflightAgentAuthentication(provider, requested.agentExecutable, requested.claudeAuth, undefined, undefined, requested.claudeProjectSettings);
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
    const eventTask = (async () => { for await (const event of adapter.events()) printAgentEvent(event); })();
    await startAgent(adapter, hosted.workspacePath, options, hostReporter);
    if (options.prompt) await adapter.sendPrompt({ promptId: randomUUID(), text: options.prompt });
    else console.log(`${out.muted("Room is running locally. Pass")} ${out.command("--prompt")} ${out.muted("to begin a turn.")}`);
    // The agent is stopped below either way.
    try { await eventTask; } finally { stop(); }
  } finally {
    await adapter.stop().catch(() => undefined);
    await closeDirectHostedWorkspace(hosted);
  }
}

/** `multicode end`: end the room hosted from this checkout, whether it is running or paused. */
export async function endRoom(options: { session?: string }): Promise<void> {
  let answer: HostCommandResult<"end"> | undefined;
  let refused: unknown;
  try {
    answer = await HostControlClient.forSession(options.session).request({ type: "end" });
  } catch (error) {
    refused = error;
  }
  // Only a host still taking a resumed room back on the relay says whether the relay ended it.
  if (answer?.ended === false) throw new Error("The host could not end the room on the relay, so its saved state is kept. Run multicode end to try again.");
  // The client has checked that the answer comes from the room's host; it still has to say the room is ending to count as ended.
  // Anything else leaves the room to the paused-room path below, which ends it on the relay or says why it can't.
  if (answer?.ending === true || answer?.ended === true) {
    console.log(out.success("Room ended"));
    return;
  }
  const store = new RoomStateStore();
  if (options.session) {
    // Only this checkout's paused room can be ended from here. Checked before the wait below, which is for this checkout's own host.
    const saved = await store.load(process.cwd()).catch(() => undefined);
    const savedId = saved?.status === "unreadable" ? saved.roomId : saved && envelopeOf(saved)?.roomId;
    if (!savedId || sanitizeSessionId(savedId) !== sanitizeSessionId(options.session)) throw refused ?? new Error("The room's host did not say it is ending the room. Stop it with Ctrl+C in its terminal.");
  }
  const found = await loadAfterPausingHost(() => store.load(process.cwd()));
  if (found.status === "unreadable" && !found.envelope) {
    await store.delete(process.cwd(), found.roomId);
    console.log(out.success(`Deleted the unreadable paused room ${found.roomId} (${found.reason})`));
    return;
  }
  const envelope = envelopeOf(found);
  if (!envelope) { console.log(out.muted("No running or paused room for this checkout.")); return; }
  const ended = await endPausedRoom(store, envelope).catch((error: unknown) => {
    throw new Error(`${error instanceof Error ? error.message : String(error)}. Its saved state is kept; run multicode end to try again.`);
  });
  if (ended === "running") throw new Error(`Room ${envelope.code} is still running (process ${String(envelope.pid)}), but did not answer. Stop it with Ctrl+C in its terminal.`);
  console.log(ended === "ended" ? out.success(`Ended paused room ${envelope.code}`) : out.success(`Room ${envelope.code} had already closed, or someone else hosts it now; it is no longer paused here`));
}

/** How long a host that is done waits for the git it started to exit before it exits anyway. */
const gitExitWaitMs = 10_000;

/**
 * `process.exit`, once no git the host started is still running. Work the room began before it stopped (a
 * checkpoint, a preview's status and diff) can still have git running in the checkout, which would outlive the
 * host: on Windows a running process keeps the folder it runs in from being removed or renamed, so the checkout
 * stayed busy for a moment after the host had exited. The last check and the exit are one synchronous step, so no
 * git starts between them. Exported for tests, which pass their own `exit`.
 */
export async function exitOnceGitHasExited(code: number, exit: (code: number) => void = (status) => process.exit(status), waitMs = gitExitWaitMs): Promise<void> {
  const deadline = Date.now() + waitMs;
  while (runningGitProcesses() > 0 && Date.now() < deadline) await gitProcessesExited(deadline - Date.now());
  exit(code);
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
export async function hostRoom(requested: HostRoomOptions & Pick<HostedRoomOptions, "legacyReviewerInvite">): Promise<void> {
  if (requested.local && requested.relay) throw new Error("Use either --local or --relay, not both");
  // Bad mode flags fail before a paused room is looked at; the check runs again once a resumed room's agent is known.
  if (requested.agent) resolveAgentMode({ ...requested, agent: requested.agent });
  ignoreBrokenPipes();
  const reporter = hostReporter;
  const store = new RoomStateStore();
  await store.prune().catch(() => undefined);
  const plan = await planResume(store, requested, reporter.warn);
  if (plan.kind === "refuse") {
    reporter.status({ kind: "resume-failed", reason: plan.reason });
    if (!requested.resumeRoomOnly) throw new Error(`Could not resume the room: ${plan.reason}.`);
    reporter.warn(`Not resuming a room: ${plan.reason}.`);
    return;
  }
  const saved = plan.kind === "resume" ? plan.saved : undefined;
  const notResumed = plan.kind === "new" ? plan.notResumed : undefined;

  const provider = await chooseHostAgent({ ...requested, agent: requested.agent ?? saved?.agent.provider });
  if (provider === "claude" && !requested.agent && !saved) reporter.info(out.muted("Hosting with Claude Code, as Codex isn't installed."));
  resolveAgentMode({ ...requested, agent: provider });
  const reportAgentVersion = startAgentVersionWarning(provider, requested.agentExecutable);
  const claudeAuth = await preflightAgentAuthentication(provider, requested.agentExecutable, requested.claudeAuth, undefined, undefined, requested.claudeProjectSettings);
  const options = launchOptions(claudeAuth ? { ...requested, claudeAuth } : requested, provider, saved);
  if (saved) reporter.info(out.success(`${out.label("Resuming room")} ${out.value(saved.code)}`));
  else {
    const prepared = await prepareRoom(false, options.includeSensitive).catch((error: unknown) => {
      if (notResumed) throw new Error(`Could not resume the room (${notResumed}), and could not start a new one: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    });
    if (!prepared.workspacePath || !prepared.baseCommit) return;
    if (notResumed && !uiEventsEnabled()) console.error(err.info("◆", `Starting a new room: ${notResumed}.`));
  }

  // npx and npm add node_modules/.bin themselves; another folder is one the person put there, a virtual environment say.
  const leftOut = foldersLeftOut().filter((folder) => path.basename(folder) !== ".bin");
  if (leftOut.length) console.error(err.info("◆", `Left ${listForMessage(leftOut)} out of PATH for this room: people in it can have files in the project changed. The agent can still run a program there by its path.`));

  // The start and stop invariants are written down on HostedRoom.
  const room = await HostedRoom.open(saved, options, { store, reporter });
  let input: Interface | undefined;
  let interrupted = false;
  let cleanupSignals: () => void = () => undefined;
  try {
    await room.start();
    // The room is up: warn about an outdated agent CLI without holding up prompts.
    void reportAgentVersion().catch(() => undefined);
    const reportError = (error: unknown) => reporter.error(error instanceof Error ? error.message : String(error));
    input = promptInput((text, images) => {
      const slash = parseSlashCommand(text);
      if ("prompt" in slash) { room.room.submitHostPrompt(slash.prompt, {}, images); return; }
      if ("error" in slash) { reportError(slash.error); return; }
      const refusal = slash.command.type === "approval.resolve" && slash.command.decision === "accept" && !slash.partial ? partialRefusal(slash.command.requestId) : undefined;
      if (refusal) { console.error(err.warning(refusal)); return; }
      if (slash.command.type === "pr") console.error(err.info("◆", "Opening a pull request…"));
      void room.execute(slash.command).then((result) => { for (const line of renderForTerminal(slash.command, result, slash.view)) console.error(line); }).catch(reportError);
    });
    // Ctrl+C ends the room and returns; SIGTERM or SIGHUP pauses it, then exits.
    cleanupSignals = installStopHandlers(async () => {
      interrupted = true;
      console.error(`\n${err.info("■", "Stopping room…")}`);
      await room.stop();
    }, async () => {
      console.error(`\n${err.info("■", `Pausing room; run ${room.status().mode === "remote" ? "multicode host --resume" : "multicode host --resume --local"} here within 10 minutes to carry it on.`)}`);
      await room.pause();
      await exitOnceGitHasExited(0);
    });
    if (options.prompt) room.room.submitHostPrompt(options.prompt);
    // `end` from IPC or stdin exits once the room is ended; a lost room returns.
    const outcome = await room.done;
    // Handed off: the room carries on from the new host's machine, so this one has nothing left to do.
    if ((outcome === "ended" && !interrupted) || outcome === "handed-off") await exitOnceGitHasExited(0);
  } finally {
    input?.close();
    cleanupSignals();
    await room.stop();
  }
}
