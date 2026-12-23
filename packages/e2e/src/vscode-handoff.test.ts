/**
 * Process-level e2e of a room handoff between two VS Code windows, the check releases used to wait on by hand.
 *
 * Window A hosts a room: the real CLI host, launched as the extension launches it, driven through the extension's
 * RoomActions and HostControl (MultiCode: Hand Off Room…, Cancel Handoff, roles). Window B is a participant: the
 * extension's CollaborationBridge holds its room connection, and its IncomingHandoff carries the handoff to the real
 * `multicode receive-handoff`, started in a clean clone as the extension starts it. What B's window then does (the
 * record it keeps in HandoffStore, `hostedResume`'s decision, the `--resume --resume-room-only` host it starts) is
 * the extension's own code too, joined here by the few lines of glue extension.ts has around it, which import vscode.
 * Each machine has its own HOME, git config and fake Codex; the relay runs in process.
 *
 * Every wait is on an event: a status line, a room message, a line from receive-handoff, a process exit. Each test
 * then removes the checkouts and homes without retrying, so a process still writing there fails it on Windows with
 * EBUSY, as the handoff bugs Windows CI caught did.
 */
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { parseInvite, type RoomClientMessage, type RoomServerMessage, type SessionStatusEvent, type TransferOffer, type TransferPhase } from "@multicode/protocol";
import { HostControlClient, sessionsRoot } from "@multicode/session-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CollaborationBridge } from "../../../apps/vscode/src/collaboration.js";
import { HostControl } from "../../../apps/vscode/src/host-control.js";
import { handoffExit, hostedResume, hostHandoffEvent, type HostHandoff } from "../../../apps/vscode/src/host-handoff.js";
import { IncomingHandoff, type IncomingOutcome } from "../../../apps/vscode/src/incoming-handoff.js";
import { RoomActions } from "../../../apps/vscode/src/room-actions.js";
import { HandoffStore } from "../../../apps/vscode/src/workspace-handoff.js";
import {
  cleanup,
  cliPath,
  codexRequests,
  EventLog,
  fakeCodexRunning,
  holdersOf,
  makeMachine,
  makeRepo,
  participant,
  readCodexLog,
  savedRoomFiles,
  spawnHost,
  startRelay,
  vscodeHostArgs,
  type HostProcess,
  type Machine,
  type TestRelay,
} from "./harness/harness.js";

const execFileAsync = promisify(execFile);

/** What the bridge shows through vscode.window: a test fails if anything is shown it did not expect. */
const shown = vi.hoisted(() => [] as string[]);

/** As much of vscode as CollaborationBridge touches while it carries a room connection. */
vi.mock("vscode", () => {
  class EventEmitter<T> {
    private listeners: Array<(value: T) => void> = [];
    readonly event = (listener: (value: T) => void) => {
      this.listeners.push(listener);
      return { dispose: () => { this.listeners = this.listeners.filter((entry) => entry !== listener); } };
    };
    fire(value: T): void { for (const listener of this.listeners) listener(value); }
    dispose(): void { this.listeners = []; }
  }
  const show = (text: string) => { shown.push(text); return Promise.resolve(undefined); };
  const file = (value: string) => ({ fsPath: value, scheme: "file", toString: () => value });
  return {
    EventEmitter,
    Uri: { parse: (value: string) => ({ toString: () => value }), file },
    ViewColumn: { Beside: -2 },
    window: { showErrorMessage: show, showWarningMessage: show, showInformationMessage: show, showTextDocument: () => Promise.resolve(undefined) },
    workspace: { registerTextDocumentContentProvider: () => ({ dispose: () => undefined }), isTrusted: true, workspaceFolders: [] },
    commands: { executeCommand: () => Promise.resolve(undefined) },
  };
});

afterEach(async () => {
  await cleanup();
  shown.length = 0;
});

type Welcome = Extract<RoomServerMessage, { type: "room.welcome" }>;
type HandoffEvent = Extract<SessionStatusEvent, { kind: "handoff" }>;

// ---------------------------------------------------------------------------
// Machines, checkouts and the room's changes

/** Paths that differ from the base in the host's checkout, and what each holds. */
interface Changes { [file: string]: string }

const git = async (machine: Machine, cwd: string, ...args: string[]) => (await execFileAsync("git", ["-C", cwd, ...args], { env: machine.env, maxBuffer: 16 * 1024 * 1024 })).stdout;

/**
 * The room's uncommitted work in A's checkout: an edit, a new file and about 1.5 MiB that doesn't compress, so the
 * package is more chunks than the sender's window and the target must acknowledge as they arrive.
 */
async function makeChanges(machine: Machine, repo: string): Promise<Changes> {
  const changes: Changes = {
    "README.md": "# e2e\n\nEdited in the room before the handoff.\n",
    "src/feature.ts": "export const feature = \"made in the room\";\n",
  };
  for (let index = 0; index < 4; index += 1) changes[`data/blob-${index}.txt`] = `${randomBytes(288 * 1024).toString("base64")}\n`;
  for (const [file, text] of Object.entries(changes)) {
    await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await writeFile(path.join(repo, file), text);
  }
  expect(await git(machine, repo, "status", "--porcelain")).not.toBe("");
  return changes;
}

/** B's clean clone of A's repository, as someone taking a room over would have. */
async function cleanClone(machine: Machine, from: string, into: string): Promise<string> {
  await execFileAsync("git", ["clone", "--quiet", from, into], { env: machine.env });
  return into;
}

/** Every file and folder under `root` with its size and modification time: what changed between two looks. */
function fingerprint(root: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      const stat = lstatSync(full);
      entries[path.relative(root, full)] = `${stat.size}:${stat.mtimeMs}`;
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(root);
  return entries;
}

/**
 * Removes `directory` at once, without retrying: on Windows a process still using it fails this with EBUSY, and the
 * error then lists the processes running (see holdersOf). Every process this test starts has exited by then, and so
 * have theirs: a host waits for its git to exit before it does.
 */
async function removeNow(directory: string): Promise<void> {
  try {
    await rm(directory, { recursive: true, force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
    throw new Error(`${(error as Error).message}\n${await holdersOf(directory)}`, { cause: error });
  }
}

/**
 * Waits until every fake Codex a machine started has exited. A host stops its Codex as it exits, but on Windows the
 * process may outlive the host for a moment, holding the checkout it runs in.
 */
async function codexStopped(machine: Machine): Promise<void> {
  await expect.poll(() => fakeCodexRunning(machine.codexLog), { interval: 50, timeout: 15_000 }).toEqual([]);
}

// ---------------------------------------------------------------------------
// Window A: the host's window

/** The host window's side: the extension's RoomActions over the host's control socket, and how it reads `handoff` events. */
async function hostWindow(machine: Machine, host: HostProcess) {
  const workspace = await host.status.waitFor((event) => event.kind === "workspace", { what: "the host's workspace event" }) as Extract<SessionStatusEvent, { kind: "workspace" }>;
  await host.invite();
  const control = new HostControl(workspace.sessionId, HostControlClient.forSession(workspace.sessionId, undefined, { root: sessionsRoot(machine.home) }));
  control.markReady();
  // Only host-only actions are used here, which never touch the bridge.
  const actions = new RoomActions(() => ({ mode: "host", hostControl: control, bridge: {} as never }));
  return {
    control,
    actions,
    /** What MultiCode: Hand Off Room… does once the person picked whom and confirmed. */
    async handOff(participantId: string): Promise<void> {
      const result = await actions.transfer(participantId, "summary");
      expect(result).toMatchObject({ ok: true, value: { offered: true } });
    },
    /** The window's handoff state after each `handoff` event so far, as MultiCodeController.hostHandoffStatus folds them. */
    handoff(name: string): HostHandoff | undefined {
      let handoff: HostHandoff | undefined = { name, state: "offered" };
      for (const event of host.status.items) if (event.kind === "handoff") handoff = hostHandoffEvent(handoff, event).handoff;
      return handoff;
    },
    async handoffEvent(state: HandoffEvent["state"]): Promise<HandoffEvent> {
      return await host.status.waitFor((event) => event.kind === "handoff" && event.state === state, { timeoutMs: 30_000, what: `the host's ${state} handoff event (stderr: ${host.stderr().slice(-800)})` }) as HandoffEvent;
    },
  };
}

// ---------------------------------------------------------------------------
// Window B: a participant's window that takes the room over

interface ReceiveRun { child: ChildProcess; checkout: string; closed: Promise<number | null> }

/** The checkout fingerprinted the moment receive-handoff said how the handoff ended. */
interface Ended { outcome: IncomingOutcome; checkout: string | undefined; atEnd: Record<string, string> | undefined }

/**
 * A participant's window: the extension's CollaborationBridge and IncomingHandoff, wired as MultiCodeController wires
 * them, with an in-memory globalState and SecretStorage for its HandoffStore.
 */
function takeoverWindow(options: { machine: Machine; relay: TestRelay; invite: string; name: string }) {
  const { machine, name } = options;
  const values = new Map<string, unknown>();
  const secrets = new Map<string, string>();
  const store = new HandoffStore(
    { get: (key) => values.get(key), update: async (key, value) => { values.set(key, value); } },
    { get: async (key) => secrets.get(key), store: async (key, value) => { secrets.set(key, value); }, delete: async (key) => { secrets.delete(key); } },
  );
  const messages = new EventLog<RoomServerMessage>();
  const offers = new EventLog<TransferOffer>();
  const refusals = new EventLog<string>();
  const progress = new EventLog<{ phase: TransferPhase; received: number; total: number }>();
  const ended = new EventLog<Ended>();
  const records: Array<Promise<void>> = [];
  const runs: ReceiveRun[] = [];
  let cliOutput = "";
  /** Runs before a message the child answers with goes to the host; the message waits for it. */
  let beforeSend: ((message: RoomClientMessage) => Promise<void> | void) | undefined;
  let current: ReceiveRun | undefined;

  const bridge: CollaborationBridge = new CollaborationBridge(
    (message) => messages.push(message),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (message) => incoming.receive(message),
  );
  const send = (message: RoomClientMessage): boolean => {
    const waiting = beforeSend?.(message);
    if (!waiting) return bridge.sendTransfer(message);
    void waiting.then(() => bridge.sendTransfer(message));
    return true;
  };
  /** MultiCodeController.recordIncoming: where the room is arriving, or arrived. */
  const recordIncoming = (offer: TransferOffer, checkout: string, arrived: boolean) => store.persist({
    workspace: checkout,
    connection: { relay: options.relay.url, name, role: "participant" },
    mode: "host",
    provider: offer.agent.provider,
    roomLabel: parseInvite(options.invite, options.relay.url).code,
    roomId: undefined,
    now: Date.now(),
    handedOver: { from: offer.from.name, arrived },
  });
  const incoming: IncomingHandoff = new IncomingHandoff({
    send,
    // MultiCodeController's spawn: the CLI's receive-handoff in the checkout, with the CLI's environment.
    spawn: (checkout) => {
      const child = spawn(process.execPath, [cliPath(), "receive-handoff"], { cwd: checkout, env: machine.env, stdio: "pipe" });
      const closed = new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code)));
      current = { child, checkout, closed };
      runs.push(current);
      return child;
    },
    log: (text) => { cliOutput += text; },
    onOffer: (offer) => offers.push(offer),
    onWithdrawn: (_offer, reason) => refusals.push(`withdrawn: ${reason}`),
    onRefused: (_offer, reason) => refusals.push(reason),
    onProgress: (phase, received, total) => progress.push({ phase, received, total }),
    onCommitting: (offer, checkout) => { records.push(recordIncoming(offer, checkout, false)); },
    onEnd: (outcome) => {
      // At once, before anything else can run: nothing may change in the checkout after this line.
      const checkout = current?.checkout;
      ended.push({ outcome, checkout, atEnd: checkout ? fingerprint(checkout) : undefined });
    },
  });

  return {
    bridge,
    incoming,
    store,
    messages,
    offers,
    refusals,
    progress,
    ended,
    runs,
    cliOutput: () => cliOutput,
    set beforeSend(hook: typeof beforeSend) { beforeSend = hook; },
    /** Joins as the extension joins: a participant that says it can take the room over. */
    async join(): Promise<Welcome> {
      bridge.connect(options.relay.url, options.invite, name, { role: "participant", mirrorWorkspace: true, hostTransfer: true });
      return await messages.waitFor((message) => message.type === "room.welcome", { what: `${name}'s welcome` }) as Welcome;
    },
    /** Accept…, then the folder and Take Over Room (MultiCodeController.acceptHandoff past its dialogs). */
    accept(checkout: string): void {
      const connection = bridge.transferIdentity;
      if (!connection) throw new Error(`${name}'s window can't take the room over`);
      expect(incoming.accept(checkout, { code: connection.code, name, identity: connection.identity })).toBe(true);
    },
    /** The records written as the room's state arrived. */
    async recorded(): Promise<void> { await Promise.all(records); },
    /** Stop in a joined window (MultiCodeController.stop with no CLI running): clearRoom. */
    stop(): void {
      incoming.dispose();
      bridge.disconnect();
    },
    /**
     * MultiCodeController.takeOverRoom then restoreWorkspaceSession: note the room arrived, leave the room as a
     * participant, and decide from the checkout's record how to carry it on.
     */
    async takeOver(outcome: Extract<IncomingOutcome, { outcome: "hosting" }>) {
      await recordIncoming(outcome.offer, outcome.checkout, true);
      incoming.dispose();
      bridge.disconnect();
      return await resumePlan(outcome.checkout);
    },
    resumePlan,
    dispose(): void { bridge.dispose(); },
  };

  /** What the window that opens `checkout` does with its record (MultiCodeController.resumeHostedRoom). */
  async function resumePlan(checkout: string) {
    const saved = await store.get(checkout);
    if (!saved) throw new Error(`No record of a room in ${checkout}`);
    return { record: saved.handoff, plan: hostedResume(saved.handoff, Date.now()) };
  }
}

/** The host a window starts for a room handed to it: hostArguments with handedOver (no mode, no relay), then resume. */
function handedOverHostArgs(name: string): string[] {
  return ["host", "--agent", "codex", "--name", name, "--resume", "--resume-room-only"];
}

/** The receive-handoff run behind an outcome has exited, cleanly, and wrote nothing to the checkout after its end. */
async function receiverFinished(run: ReceiveRun | undefined, end: Ended): Promise<void> {
  if (!run) throw new Error("receive-handoff never started");
  await expect(run.closed).resolves.toBe(0);
  expect(end.checkout).toBe(run.checkout);
  expect(fingerprint(run.checkout)).toEqual(end.atEnd);
}

// ---------------------------------------------------------------------------
// The room both windows are in

function capabilitiesOf(welcome: Welcome): string[] {
  return welcome.participants.find((entry) => entry.id === welcome.selfId)?.capabilities ?? [];
}

async function roomOfThree() {
  const relay = await startRelay();
  const machineA = await makeMachine();
  const machineB = await makeMachine();
  const repoA = await makeRepo(machineA);
  const cloneB = await cleanClone(machineB, repoA, path.join(machineB.home, "checkout"));
  const base = (await git(machineA, repoA, "rev-parse", "HEAD")).trim();

  const hostA = spawnHost(vscodeHostArgs("codex", "Alice", relay.url), { machine: machineA, cwd: repoA });
  const windowA = await hostWindow(machineA, hostA);
  const invite = await hostA.invite();
  // A room starts from a clean checkout; its changes are made while it runs.
  const changes = await makeChanges(machineA, repoA);
  const roomId = parseInvite(invite.token, relay.url).code.replace("-", "").toLowerCase();

  const windowB = takeoverWindow({ machine: machineB, relay, invite: invite.token, name: "Bob" });
  const bob = await windowB.join();
  const carol = participant(invite.token, "Carol", { relayUrl: relay.url });
  const carolWelcome = await carol.welcome();

  // A role changed in the room, from window A: it must travel with the room.
  expect(await windowA.actions.role([carolWelcome.selfId], "reviewer", true)).toMatchObject({ ok: true });
  await carol.messages.waitFor((message) => message.type === "participant.capabilities" && message.participantId === carolWelcome.selfId && message.capabilities.includes("reviewer"), { what: "Carol to become a reviewer" });

  return { relay, machineA, machineB, repoA, cloneB, base, changes, hostA, windowA, invite, roomId, windowB, bobId: bob.selfId, carol, carolId: carolWelcome.selfId };
}

type Room = Awaited<ReturnType<typeof roomOfThree>>;

/** Offer the room to Bob, then queue Carol's prompt while the offer is open: it waits, and travels with the room. */
async function offerWithQueuedPrompt(room: Room): Promise<{ offer: TransferOffer; promptId: string; text: string }> {
  await room.windowA.handOff(room.bobId);
  await room.windowA.handoffEvent("offered");
  const offer = await room.windowB.offers.waitFor(() => true, { what: "the offer in Bob's window" });
  expect(offer).toMatchObject({ from: { name: "Alice" }, agent: { provider: "codex" }, conversation: "summary", workspace: { baseCommit: room.base, changedFiles: Object.keys(room.changes).length, withheld: [], held: [] } });
  const promptId = randomUUID();
  const text = "say this prompt waited out the handoff";
  expect(room.carol.send({ type: "prompt.submit", promptId, text })).toBe(true);
  await room.carol.messages.waitFor((message) => message.type === "prompt.queued" && message.prompt.promptId === promptId, { what: "Carol's prompt to queue" });
  return { offer, promptId, text };
}

/** The new host has the room: same invite, Carol kept her place and role, the queued prompt ran on Bob's Codex. */
async function roomCarriesOnAtB(room: Room, hostB: HostProcess, queued: { promptId: string; text: string }, carolFrom: number): Promise<void> {
  const invite = await hostB.invite({ timeoutMs: 30_000 });
  expect(invite.token).toBe(room.invite.token);
  expect(invite.resumed).toBe(true);

  // Window A: the room went to Bob, and its host stops.
  await room.windowA.handoffEvent("handed-off");
  await expect(room.hostA.exited).resolves.toEqual({ code: 0, signal: null });
  expect(handoffExit(room.windowA.handoff("Bob"))).toMatchObject({ outcome: "handed-off", text: expect.stringContaining("Bob is hosting the room now") });

  // Carol reconnects to the new host as herself, with the role she had.
  const again = await room.carol.welcome(carolFrom);
  expect(again.selfId).toBe(room.carolId);
  expect(capabilitiesOf(again)).toContain("reviewer");
  expect(room.carol.fatal.items).toEqual([]);

  // Her prompt, queued while the room moved, runs on Bob's machine, after the note about the handoff.
  const answered = (message: RoomServerMessage) => message.type === "agent.event" && message.event.type === "agent.message.completed" && message.event.text.includes(queued.text);
  await room.carol.messages.waitFor((message) => answered(message) || (message.type === "room.history" && message.entries.some((entry) => answered(entry.message))), { from: carolFrom, timeoutMs: 30_000, what: "Carol's queued prompt to be answered by the new host" })
    .catch(async (error: unknown) => {
      const codex = await readFile(room.machineB.codexLog, "utf8").catch(() => "");
      throw new Error(`${error instanceof Error ? error.message : String(error)}\nNew host stderr:\n${hostB.stderr().slice(-3000)}\nFake Codex log (tail):\n${codex.split("\n").slice(-30).join("\n")}`, { cause: error });
    });
  const turns = codexRequests(await readCodexLog(room.machineB.codexLog), "turn/start");
  expect(turns).toHaveLength(1);
  expect(JSON.stringify(turns[0]?.message?.params)).toContain(queued.text);
  expect(JSON.stringify(turns[0]?.message?.params)).toContain("handed over from \\\"Alice\\\"'s machine");
  // Alice's Codex never ran it.
  expect(codexRequests(await readCodexLog(room.machineA.codexLog), "turn/start")).toEqual([]);
}

/** The checkout holds the room's changes, uncommitted, on the handoff branch from the base. */
async function changesArrived(room: Room, expected: Changes): Promise<void> {
  const { machineB, cloneB } = room;
  expect((await git(machineB, cloneB, "rev-parse", "--abbrev-ref", "HEAD")).trim()).toBe(`multicode/handoff-${room.roomId}`);
  expect((await git(machineB, cloneB, "rev-parse", "HEAD")).trim()).toBe(room.base);
  const status = (await git(machineB, cloneB, "status", "--porcelain", "--untracked-files=all")).split("\n").filter(Boolean).map((line) => line.slice(3)).sort();
  expect(status).toEqual(Object.keys(expected).sort());
  for (const [file, text] of Object.entries(expected)) expect(await readFile(path.join(cloneB, file), "utf8")).toBe(text);
}

/** End the room from the new host's window, wait for every process to go, and remove each folder without retrying. */
async function endAndRemove(room: Room, hostB: HostProcess | undefined): Promise<void> {
  if (hostB && hostB.child.exitCode === null) {
    const workspace = await hostB.status.waitFor((event) => event.kind === "workspace") as Extract<SessionStatusEvent, { kind: "workspace" }>;
    const control = HostControlClient.forSession(workspace.sessionId, undefined, { root: sessionsRoot(room.machineB.home) });
    await control.request({ type: "end" });
    await expect(hostB.exited).resolves.toEqual({ code: 0, signal: null });
  }
  if (room.hostA.child.exitCode === null) {
    await room.windowA.control.request({ type: "end" });
    await room.hostA.exited;
  }
  room.windowB.dispose();
  await codexStopped(room.machineA);
  await codexStopped(room.machineB);
  for (const directory of [room.cloneB, room.repoA, room.machineB.home, room.machineA.home]) await removeNow(directory);
}

// ---------------------------------------------------------------------------

describe("handing a room from one VS Code window to another (process-level)", () => {
  it("moves the room, its changes, invite, roles and queue to the window that accepts, which hosts it on the handoff branch", async () => {
    const room = await roomOfThree();
    const { windowB, cloneB, repoA } = room;
    const queued = await offerWithQueuedPrompt(room);

    // A file changes in A's checkout after the package went, before the room's state: it arrives with the commit.
    const late = { "src/late.ts": "export const late = \"changed while the package was on its way\";\n" };
    windowB.beforeSend = async (message) => {
      if (message.type !== "room.transfer.ready") return;
      for (const [file, text] of Object.entries(late)) await writeFile(path.join(repoA, file), text);
    };

    const carolFrom = room.carol.messages.items.length;
    windowB.accept(cloneB);
    const end = await windowB.ended.waitFor(() => true, { timeoutMs: 60_000, what: `the handoff to end (receive-handoff stderr: ${windowB.cliOutput().slice(-1000)})` });
    expect(end.outcome).toMatchObject({ outcome: "hosting", checkout: cloneB, branch: `multicode/handoff-${room.roomId}`, conversation: expect.stringContaining("summary") });
    await receiverFinished(windowB.runs[0], end);
    expect(windowB.refusals.items).toEqual([]);
    // The package came in more chunks than the sender sends before an acknowledgement.
    expect(Math.max(...windowB.progress.items.filter((entry) => entry.phase === "package").map((entry) => entry.total))).toBeGreaterThan(12);

    // The room is saved here, paused, until this window carries it on.
    await changesArrived(room, { ...room.changes, ...late });
    expect((await savedRoomFiles(room.machineB)).states).toHaveLength(1);
    const { record, plan } = await windowB.takeOver(end.outcome as Extract<IncomingOutcome, { outcome: "hosting" }>);
    expect(record).toMatchObject({ mode: "host", provider: "codex", handedOver: { from: "Alice", arrived: true } });
    expect(plan).toEqual({ action: "resume" });

    const hostB = spawnHost(handedOverHostArgs("Bob"), { machine: room.machineB, cwd: cloneB });
    await roomCarriesOnAtB(room, hostB, queued, carolFrom);
    // A's checkout keeps the room's changes.
    for (const [file, text] of Object.entries({ ...room.changes, ...late })) expect(await readFile(path.join(repoA, file), "utf8")).toBe(text);
    expect(shown).toEqual([]);
    await endAndRemove(room, hostB);
  });

  it("leaves the room paused in the checkout when the window stops during the takeover, and resumes it from there", async () => {
    const room = await roomOfThree();
    const { windowB, cloneB } = room;
    const queued = await offerWithQueuedPrompt(room);

    const carolFrom = room.carol.messages.items.length;
    windowB.accept(cloneB);
    // The room's state starts arriving; the window notes where, then the person presses Stop.
    await windowB.progress.waitFor((entry) => entry.phase === "commit", { timeoutMs: 60_000, what: `the room's state to start arriving (receive-handoff stderr: ${windowB.cliOutput().slice(-1000)})` });
    await windowB.recorded();
    windowB.stop();

    // receive-handoff finishes putting the room down, then exits; the window heard nothing more once it stopped.
    const run = windowB.runs[0];
    await expect(run?.closed).resolves.toBe(0);
    expect(windowB.ended.items).toEqual([]);
    expect((await savedRoomFiles(room.machineB)).states).toHaveLength(1);
    await changesArrived(room, room.changes);

    // A sent the room's credentials, so it neither ends the room nor carries it on: it waits for the new host.
    expect(room.hostA.child.exitCode).toBeNull();
    expect(room.windowA.handoff("Bob")).toMatchObject({ state: "offered" });

    // The window that opens the checkout says the room may be there, and asks.
    const { record, plan } = await windowB.resumePlan(cloneB);
    expect(record).toMatchObject({ mode: "host", handedOver: { from: "Alice", arrived: false } });
    expect(plan).toMatchObject({ action: "ask", resume: "Resume Room", other: "Leave It", text: expect.stringContaining("may be saved here, paused") });

    // Resume Room.
    const hostB = spawnHost(handedOverHostArgs("Bob"), { machine: room.machineB, cwd: cloneB });
    await roomCarriesOnAtB(room, hostB, queued, carolFrom);
    expect(shown).toEqual([]);
    await endAndRemove(room, hostB);
  });

  it("ends a handoff the host cancels while the package is put down only once nothing writes to the checkout, and the room carries on", async () => {
    const room = await roomOfThree();
    const { windowB, cloneB, windowA } = room;
    const queued = await offerWithQueuedPrompt(room);

    // Cancel Handoff in A's window as the last of the package reaches Bob, so it arrives while the package is put down.
    let cancelled: Promise<unknown> | undefined;
    windowB.beforeSend = (message) => {
      if (message.type !== "room.transfer.progress" || message.phase !== "package") return;
      const last = windowB.progress.items.at(-1);
      if (last && last.received === last.total) cancelled ??= windowA.actions.cancelTransfer();
    };
    windowB.accept(cloneB);
    const end = await windowB.ended.waitFor(() => true, { timeoutMs: 60_000, what: `the handoff to end (receive-handoff stderr: ${windowB.cliOutput().slice(-1000)})` });
    await expect(cancelled).resolves.toMatchObject({ ok: true, value: { cancelled: true } });
    expect(end.outcome).toMatchObject({ outcome: "cancelled", reason: "The host cancelled the handoff" });
    // The room's state never started arriving, so the window doesn't send anyone looking for it.
    expect(end.outcome).not.toHaveProperty("mayBeIn");
    await receiverFinished(windowB.runs[0], end);
    expect((await savedRoomFiles(room.machineB)).states).toEqual([]);
    expect(await windowB.store.get(cloneB)).toBeUndefined();
    expect((await git(room.machineB, cloneB, "rev-parse", "--abbrev-ref", "HEAD")).trim()).toBe("main");
    expect(await git(room.machineB, cloneB, "status", "--porcelain", "--untracked-files=all")).toBe("");

    // A's window hears the room carries on there, and Carol's queued prompt runs on Alice's Codex.
    await windowA.handoffEvent("carried-on");
    expect(windowA.handoff("Bob")).toBeUndefined();
    await room.carol.messages.waitFor((message) => message.type === "agent.event" && message.event.type === "agent.message.completed" && message.event.text === `fake reply: ${queued.text}`, { timeoutMs: 30_000, what: "Carol's prompt to run on Alice's machine" });

    // Nothing holds the checkout: it can go at once.
    await removeNow(cloneB);
    expect(shown).toEqual([]);
    await endAndRemove(room, undefined);
  });

  it("lets go of the checkout when the window stops while receive-handoff is still checking it", async () => {
    const room = await roomOfThree();
    const { windowB, cloneB, windowA } = room;
    await offerWithQueuedPrompt(room);

    windowB.accept(cloneB);
    // Stop before the folder check answered the offer: the fail line reaches receive-handoff while git runs there.
    windowB.stop();
    const run = windowB.runs[0];
    await expect(run?.closed).resolves.toBe(0);
    // Its process gone, nothing else may hold the checkout.
    await removeNow(cloneB);
    expect(windowB.ended.items).toEqual([]);

    // Bob left before any of the room went, so it carries on at A.
    await windowA.handoffEvent("carried-on");
    expect(room.hostA.child.exitCode).toBeNull();
    expect(shown).toEqual([]);
    await endAndRemove(room, undefined);
  });
});
