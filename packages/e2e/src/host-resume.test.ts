/**
 * Process-level e2e: launch the real CLI host the way VS Code does, pause it
 * with SIGTERM or SIGHUP, crash it with SIGKILL, resume it, and check that
 * participants keep their ID and roles and see only the history they missed.
 *
 * The host runs a fake Codex (harness/fake-codex.mjs) against an in-process
 * relay. Every wait is event-driven (status lines on fd 3, room messages, or
 * polling files); the only fixed sleep is the deliberate window expiry.
 *
 * Set MULTICODE_E2E_REPEAT=<n> to run the reload scenarios n more times (the
 * acceptance check for resume-waits-for-pausing-host is 20 in a row).
 */
import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import type { RoomServerMessage } from "@multicode/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  appServerPids,
  cleanup,
  codexRequests,
  conversation,
  lastSeq,
  makeMachine,
  makeRepo,
  participant,
  readCodexLog,
  readSavedRoom,
  savedRoomFiles,
  spawnHost,
  startRelay,
  vscodeHostArgs,
  type Machine,
  type Participant,
  type TestRelay,
} from "./harness/harness.js";

const repeats = Number(process.env.MULTICODE_E2E_REPEAT ?? 0) || 0;
const poll = { interval: 50, timeout: 10_000 };

afterEach(cleanup);

type Welcome = Extract<RoomServerMessage, { type: "room.welcome" }>;
type AgentEventMessage = Extract<RoomServerMessage, { type: "agent.event" }>;

function capabilitiesOf(welcome: Welcome): string[] {
  return welcome.participants.find((entry) => entry.id === welcome.selfId)?.capabilities ?? [];
}

function agentEvent(message: RoomServerMessage): AgentEventMessage["event"] | undefined {
  return message.type === "agent.event" ? message.event : undefined;
}

/** Every checkpoint sequence a participant was told about: in welcomes and announcements. */
function checkpointSequences(messages: RoomServerMessage[]): number[] {
  return messages.flatMap((message) => {
    if (message.type === "room.welcome" && message.latestCheckpoint) return [message.latestCheckpoint.sequence];
    if (message.type === "workspace.checkpoint.available") return [message.checkpoint.sequence];
    return [];
  });
}

async function hostedRoom(options: { hostResumeWindowMs?: number } = {}) {
  const relay = await startRelay(options);
  const machine = await makeMachine();
  const repo = await makeRepo(machine);
  const host = spawnHost(vscodeHostArgs("codex", "Hana", relay.url), { machine, cwd: repo });
  const invite = await host.invite();
  return { relay, machine, repo, host, invite };
}

async function join(token: string, name: string, relay: TestRelay): Promise<{ who: Participant; welcome: Welcome }> {
  const who = participant(token, name, { relayUrl: relay.url });
  return { who, welcome: await who.welcome() };
}

/** Wait until the host has saved the room (it does once the room is fully up). */
async function savedRoomOnDisk(machine: Machine): Promise<void> {
  await expect.poll(async () => (await savedRoomFiles(machine)).states.length, poll).toBe(1);
}

async function noSavedRoom(machine: Machine): Promise<void> {
  await expect.poll(async () => savedRoomFiles(machine), poll).toEqual({ states: [], pointers: [] });
}

function submit(who: Participant, text: string): string {
  const promptId = randomUUID();
  expect(who.send({ type: "prompt.submit", promptId, text })).toBe(true);
  return promptId;
}

/**
 * Scenarios 1 and 2: VS Code reloads the window. The old host gets `signal`
 * and pauses; the extension relaunches it at once with --resume
 * --resume-room-only, without waiting for the old process to exit.
 */
async function reloadScenario(signal: "SIGTERM" | "SIGHUP"): Promise<void> {
  const { relay, machine, repo, host: oldHost, invite } = await hostedRoom();
  expect(invite.resumed).toBeUndefined();
  expect(invite.reviewerToken).toBeTruthy();

  const alice = await join(invite.token, "Alice", relay);
  const bob = await join(invite.token, "Bob", relay);
  const grace = await join(invite.reviewerToken as string, "Grace", relay);
  const everyone = [alice, bob, grace];
  expect(capabilitiesOf(grace.welcome)).toContain("reviewer");
  expect(capabilitiesOf(bob.welcome)).not.toContain("reviewer");
  const epoch = alice.welcome.epoch;
  expect(epoch).toBeTruthy();

  // Alice's turn is still running when the host pauses.
  const hanging = submit(alice.who, "hang until the host restarts");
  const started = await alice.who.messages.waitFor((message) => agentEvent(message)?.type === "turn.started", { what: "Alice's turn to start" });
  const hangingTurn = (agentEvent(started) as Extract<AgentEventMessage["event"], { type: "turn.started" }>).turnId;
  for (const { who } of everyone) await who.messages.waitFor((message) => agentEvent(message)?.type === "turn.started", { what: `${who.name} to see the turn start` });

  // Bob's prompt is queued behind it, less than 5 s before the pause, so only the final pause save holds it.
  const bobText = "say hello from Bob";
  const queued = submit(bob.who, bobText);
  for (const { who } of everyone) {
    await who.messages.waitFor((message) => message.type === "prompt.queued" && message.prompt.promptId === queued, { what: `${who.name} to see Bob's prompt queued` });
  }
  const beforePause = await readSavedRoom(machine);
  expect(beforePause?.room.queue.map((prompt) => prompt.promptId) ?? []).not.toContain(queued);
  const seenSeq = Object.fromEntries(everyone.map(({ who }) => [who.name, lastSeq(who.messages.items)]));
  const pausedAt = Object.fromEntries(everyone.map(({ who }) => [who.name, who.messages.items.length]));
  const savedCheckpoint = Math.max(beforePause?.checkpoint.sequence ?? 0, ...everyone.flatMap(({ who }) => checkpointSequences(who.messages.items)));

  // Reload: pause, and relaunch at once.
  oldHost.signal(signal);
  const newHost = spawnHost([...vscodeHostArgs("codex", "Hana", relay.url), "--resume", "--resume-room-only"], { machine, cwd: repo });
  await expect(oldHost.exited).resolves.toEqual({ code: 0, signal: null });

  const resumed = await newHost.invite();
  expect(resumed).toMatchObject({ token: invite.token, reviewerToken: invite.reviewerToken, relayUrl: relay.url, resumed: true });

  // Everyone reconnects as a routine catch-up, keeps their ID and role, and the room keeps its epoch.
  for (const { who, welcome } of everyone) {
    const again = await who.welcome(pausedAt[who.name]);
    expect(again.selfId).toBe(welcome.selfId);
    expect(again.epoch).toBe(epoch);
    expect(capabilitiesOf(again)).toEqual(capabilitiesOf(welcome));
    expect(who.fatal.items).toEqual([]);
    expect(who.notices.items.filter((notice) => notice.kind === "error")).toEqual([]);
    expect(who.statuses.items.slice(-2)).toEqual(["reconnecting", "connected"]);
  }

  // The queued prompt runs on the new Codex process, in the same thread.
  for (const { who } of everyone) {
    await who.messages.waitFor((message) => agentEvent(message)?.type === "agent.message.completed" && (agentEvent(message) as { text: string }).text === `fake reply: ${bobText}`, { from: pausedAt[who.name], what: `${who.name} to see Bob's prompt answered` });
  }
  const log = await readCodexLog(machine.codexLog);
  const [oldCodex, newCodex] = appServerPids(log);
  expect(newCodex).toBeDefined();
  expect(newCodex).not.toBe(oldCodex);
  const resumes = codexRequests(log, "thread/resume");
  expect(resumes).toHaveLength(1);
  expect(resumes[0]).toMatchObject({ pid: newCodex, message: { params: { threadId: `thr-${oldCodex}-1` } } });
  expect(codexRequests(log, "thread/start").map((entry) => entry.pid)).toEqual([oldCodex]);
  const turnStarts = codexRequests(log, "turn/start");
  expect(turnStarts.map((entry) => entry.pid)).toEqual([oldCodex, newCodex]);
  expect(JSON.stringify(turnStarts[1]?.message?.params)).toContain(bobText);
  // Alice's hanging prompt is not run again.
  expect(JSON.stringify(turnStarts[1]?.message?.params)).not.toContain("hang");

  for (const { who } of everyone) {
    const after = conversation(who.messages.items, pausedAt[who.name]);
    // Only the gap: nothing at or below the last seq this participant had seen.
    expect(after.length).toBeGreaterThan(0);
    for (const entry of after) expect(entry.seq).toBeGreaterThan(seenSeq[who.name] as number);
    // First comes the synthetic end of the turn the old host never finished.
    expect(after[0]?.message).toMatchObject({ type: "agent.event", event: { type: "turn.completed", turnId: hangingTurn, status: "interrupted" } });
    // Then Bob's prompt runs.
    expect(after.some(({ message }) => message.type === "prompt.started" && message.prompt.promptId === queued && message.prompt.participantId === bob.welcome.selfId)).toBe(true);
    expect(after.some(({ message }) => message.type === "prompt.started" && message.prompt.promptId === hanging)).toBe(false);
  }

  // A restarted host skips ahead, so no checkpoint number is reused.
  await alice.who.messages.waitFor((message) => checkpointSequences([message]).some((sequence) => sequence >= savedCheckpoint + 1_000), { from: pausedAt.Alice, what: "a checkpoint numbered past the saved one" });
  expect(Math.min(...checkpointSequences(alice.who.messages.items.slice(pausedAt.Alice)))).toBeGreaterThanOrEqual(savedCheckpoint + 1_000);
}

describe.skipIf(process.platform === "win32")("host pause and resume (process-level)", () => {
  it("1. a VS Code reload (SIGTERM) pauses the room and the relaunched host resumes it", { repeats }, async () => {
    await reloadScenario("SIGTERM");
  });

  it("2. a closed terminal (SIGHUP) pauses the room the same way", { repeats }, async () => {
    await reloadScenario("SIGHUP");
  });

  it("3. after SIGKILL, --resume carries on from the last save and participants keep their IDs", async () => {
    const { relay, machine, repo, host, invite } = await hostedRoom();
    const alice = await join(invite.token, "Alice", relay);
    const bob = await join(invite.token, "Bob", relay);
    submit(alice.who, "say before the crash");
    await alice.who.messages.waitFor((message) => agentEvent(message)?.type === "turn.completed", { what: "Alice's turn to finish" });
    // The turn's end is saved at once, with both participants' rejoin keys.
    await expect.poll(async () => {
      const saved = await readSavedRoom(machine);
      const returning = (saved?.room as { returning?: unknown[] } | undefined)?.returning ?? [];
      const ended = JSON.stringify(saved?.room.transcript ?? "").includes("\"turn.completed\"");
      return returning.length === 2 && ended;
    }, poll).toBe(true);
    const pausedAt = { alice: alice.who.messages.items.length, bob: bob.who.messages.items.length };

    host.signal("SIGKILL");
    await expect(host.exited).resolves.toEqual({ code: null, signal: "SIGKILL" });
    const restarted = spawnHost([...vscodeHostArgs("codex", "Hana", relay.url), "--resume"], { machine, cwd: repo });
    await expect(restarted.invite()).resolves.toMatchObject({ token: invite.token, reviewerToken: invite.reviewerToken, resumed: true });

    for (const [{ who, welcome }, from] of [[alice, pausedAt.alice], [bob, pausedAt.bob]] as const) {
      const again = await who.welcome(from);
      expect(again.selfId).toBe(welcome.selfId);
      expect(again.epoch).toBe(welcome.epoch);
      expect(who.fatal.items).toEqual([]);
    }
    const log = await readCodexLog(machine.codexLog);
    const [oldCodex, newCodex] = appServerPids(log);
    expect(codexRequests(log, "thread/resume")).toMatchObject([{ pid: newCodex, message: { params: { threadId: `thr-${oldCodex}-1` } } }]);
  });

  it("4. SIGINT ends the room: participants are told, and the saved state is deleted", async () => {
    const { relay, machine, host, invite } = await hostedRoom();
    const alice = await join(invite.token, "Alice", relay);
    await savedRoomOnDisk(machine);

    host.signal("SIGINT");
    await expect(alice.who.fatal.waitFor(() => true, { what: "the room to end" })).resolves.toMatch(/The host ended the room/);
    await host.exited;
    await noSavedRoom(machine);
    await expect.poll(() => relay.rooms(), poll).toBe(0);
  });

  it("5. `multicode end` ends a paused room", async () => {
    const { relay, machine, repo, host, invite } = await hostedRoom();
    const alice = await join(invite.token, "Alice", relay);
    await savedRoomOnDisk(machine);

    host.signal("SIGTERM");
    await expect(host.exited).resolves.toEqual({ code: 0, signal: null });
    await alice.who.notices.waitFor((notice) => notice.kind === "host-away", { what: "the host to be away" });
    expect((await savedRoomFiles(machine)).states).toHaveLength(1);

    const end = spawnHost(["end"], { machine, cwd: repo });
    await expect(end.exited).resolves.toEqual({ code: 0, signal: null });
    expect(end.stdout()).toContain("Ended paused room");
    await expect(alice.who.fatal.waitFor(() => true, { what: "the room to end" })).resolves.toMatch(/The host ended the room/);
    await noSavedRoom(machine);
    await expect.poll(() => relay.rooms(), poll).toBe(0);
  });

  it("6. starting a new room ends the paused one at once", async () => {
    const { relay, machine, repo, host, invite } = await hostedRoom();
    const alice = await join(invite.token, "Alice", relay);
    await savedRoomOnDisk(machine);

    // VS Code's "Start hosting" in a checkout with a paused room: no --resume, and no wait for the old host.
    host.signal("SIGTERM");
    const fresh = spawnHost(vscodeHostArgs("codex", "Hana", relay.url), { machine, cwd: repo });
    await expect(alice.who.fatal.waitFor(() => true, { what: "the paused room to end" })).resolves.toMatch(/The host ended the room/);
    await expect(host.exited).resolves.toEqual({ code: 0, signal: null });
    const next = await fresh.invite();
    expect(next.resumed).toBeUndefined();
    expect(next.token.split(".")[0]).not.toBe(invite.token.split(".")[0]);
    // The old room is gone; only the new one is open and saved.
    await expect.poll(() => relay.rooms(), poll).toBe(1);
    await expect.poll(async () => (await readSavedRoom(machine))?.code, poll).toBe(next.token.split(".")[0]);
  });

  it("7. --resume --resume-room-only with nothing paused reports resume-failed and opens no room", async () => {
    const relay = await startRelay();
    const machine = await makeMachine();
    const repo = await makeRepo(machine);
    const host = spawnHost([...vscodeHostArgs("codex", "Hana", relay.url), "--resume", "--resume-room-only"], { machine, cwd: repo });
    await expect(host.status.waitFor((event) => event.kind === "resume-failed", { what: "resume-failed" })).resolves.toMatchObject({ kind: "resume-failed", reason: "there is no paused room for this checkout" });
    await expect(host.exited).resolves.toEqual({ code: 0, signal: null });
    expect(host.status.items.map((event) => event.kind)).toEqual(["resume-failed"]);
    expect(await relay.rooms()).toBe(0);
    expect(appServerPids(await readCodexLog(machine.codexLog))).toEqual([]);
  });

  it("8. resuming after the relay's away window reports resume-failed and deletes the saved state", async () => {
    const { relay, machine, repo, host, invite } = await hostedRoom({ hostResumeWindowMs: 500 });
    const alice = await join(invite.token, "Alice", relay);
    await savedRoomOnDisk(machine);

    host.signal("SIGTERM");
    await expect(host.exited).resolves.toEqual({ code: 0, signal: null });
    await sleep(700);
    await expect(alice.who.fatal.waitFor(() => true, { what: "the relay to close the room" })).resolves.toMatch(/did not reconnect/);

    const late = spawnHost([...vscodeHostArgs("codex", "Hana", relay.url), "--resume", "--resume-room-only"], { machine, cwd: repo });
    await expect(late.status.waitFor((event) => event.kind === "resume-failed", { what: "resume-failed" })).resolves.toMatchObject({ kind: "resume-failed", reason: "the room has closed" });
    await late.exited;
    expect(late.status.items.some((event) => event.kind === "invite")).toBe(false);
    await noSavedRoom(machine);
    expect(await relay.rooms()).toBe(0);
  });

  // Owned by compat-harness:room-state-schema, which replaces this with real cases.
  it.todo("9. unreadable and newer saved states are reported, and a newer one is left alone");

  // Owned by the approvals cluster.
  it.todo("10. no approval is left pending after a resume, in ChatModel or the session model");
});
