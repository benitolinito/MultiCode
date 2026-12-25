import { randomBytes } from "node:crypto";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startTestHost, testRoomCode, testWelcome } from "../../room-client/src/test-host.js";
import { decisionDigest, hostFeature, productVersion, roleRefusal, type AgentEvent, type Capability, type RoomParticipant } from "@multicode/protocol";
import { closeCode, hostOutdatedMessage } from "@multicode/protocol/pipe";
import { createRoomView, reduceRoom } from "@multicode/protocol/room-reducer";
import { PrintedRequests, joinRoom, outdatedHint, participantCommand, promptForInvite, promptSubmit } from "./join.js";

/** What the participant types, and how they leave, without a real stdin or signals. */
const typed = vi.hoisted(() => ({ line: undefined as ((text: string) => void) | undefined, leave: undefined as (() => Promise<void>) | undefined }));
vi.mock("./room-common.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./room-common.js")>(),
  promptInput: (onLine: (text: string) => void) => { typed.line = onLine; return { close: () => undefined }; },
  installStopHandlers: (stop: () => Promise<void>) => { typed.leave = stop; return () => undefined; },
}));
/** The UI events joinRoom reports, as the terminal UI would receive them; nothing is written anywhere. */
const uiEvents = vi.hoisted(() => [] as unknown[]);
/** Whether joinRoom runs as the terminal UI's room process. */
const uiMode = vi.hoisted(() => ({ on: false }));
vi.mock("./ui-events.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./ui-events.js")>(),
  emitUiEvent: (event: unknown) => { uiEvents.push(event); },
  uiEventsEnabled: () => uiMode.on,
}));
/** The git identity joinRoom would send the host for co-author credit. */
const readGitAuthor = vi.hoisted(() => vi.fn(async () => ({ name: "Grace Hopper", email: "grace@example.com" })));
vi.mock("./pull-request.js", async (importOriginal) => ({ ...await importOriginal<typeof import("./pull-request.js")>(), readGitAuthor }));
const connections = () => uiEvents.flatMap((event) => (event as { kind: string }).kind === "connection" ? [(event as { state: string }).state] : []);
const type = (text: string): void => { if (!typed.line) throw new Error("No prompt input yet"); typed.line(text); };

const secret = randomBytes(32).toString("base64url");
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  uiEvents.length = 0;
  vi.restoreAllMocks();
});

function directInvite(url: string, inviteSecret = secret): string {
  return `${url}/v3/rooms/${testRoomCode}#token=${testRoomCode}.${inviteSecret}`;
}

describe("joinRoom", () => {
  it("leaves when the terminal UI ends its input, since on Windows a signal would kill it before it left", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const host = await startTestHost(secret);
    cleanups.push(host.close, () => { uiMode.on = false; });
    uiMode.on = true;
    let inputEnded: (() => void) | undefined;
    vi.spyOn(process.stdin, "once").mockImplementation(((event: string, listener: () => void) => { if (event === "end") inputEnded = listener; return process.stdin; }) as typeof process.stdin.once);
    const resume = vi.spyOn(process.stdin, "resume").mockImplementation(() => process.stdin);
    const pause = vi.spyOn(process.stdin, "pause").mockImplementation(() => process.stdin);

    const joining = joinRoom(directInvite(host.url), { name: "Grace", viewer: true, credit: false });
    await vi.waitFor(() => expect(host.hellos).toHaveLength(1));
    expect(resume).toHaveBeenCalled();
    inputEnded?.();
    await joining;
    // Stopped reading again, so the process can exit.
    expect(pause).toHaveBeenCalled();
  });

  it("hands the connection off once the host admits it", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const host = await startTestHost(secret);
    cleanups.push(host.close);

    await joinRoom(directInvite(host.url), { name: "Grace", bootstrapOnly: true, credit: false });
    expect(host.paths).toEqual([`/v3/rooms/${testRoomCode}`]);
    // The hello meets the host's floor and says which MultiCode this is.
    expect(host.hellos[0]).toMatchObject({ rejoin: expect.any(Object), history: {}, client: { version: productVersion, features: ["decision-digest-v1", "approval-view-v2"] } });
  });

  it("takes the invite from MULTICODE_JOIN_INVITE when none is given, and removes it from the environment", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const host = await startTestHost(secret);
    cleanups.push(host.close, () => { delete process.env.MULTICODE_JOIN_INVITE; });

    process.env.MULTICODE_JOIN_INVITE = directInvite(host.url);
    await joinRoom(undefined, { name: "Grace", bootstrapOnly: true, credit: false });
    expect(host.paths).toEqual([`/v3/rooms/${testRoomCode}`]);
    // Nothing this process starts inherits it.
    expect(process.env.MULTICODE_JOIN_INVITE).toBeUndefined();

    // With it gone and no terminal to ask at, there is no invite.
    const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    try {
      await expect(joinRoom(undefined, { name: "Grace", bootstrapOnly: true, credit: false })).rejects.toThrow(/Pass the room token/);
    } finally {
      if (tty) Object.defineProperty(process.stdin, "isTTY", tty); else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });

  it("finds the invite in a whole invite message passed in MULTICODE_JOIN_INVITE, never asking at a prompt, and removes it even when the command line has one", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const host = await startTestHost(secret);
    cleanups.push(host.close, () => { delete process.env.MULTICODE_JOIN_INVITE; });
    const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    cleanups.push(() => { if (tty) Object.defineProperty(process.stdin, "isTTY", tty); else delete (process.stdin as { isTTY?: boolean }).isTTY; });

    process.env.MULTICODE_JOIN_INVITE = `Join my MultiCode room.\nmulticode join '${directInvite(host.url)}'\n`;
    await joinRoom(undefined, { name: "Grace", bootstrapOnly: true, credit: false });
    expect(host.paths).toEqual([`/v3/rooms/${testRoomCode}`]);
    expect(process.env.MULTICODE_JOIN_INVITE).toBeUndefined();

    process.env.MULTICODE_JOIN_INVITE = "not-an-invite";
    await joinRoom(directInvite(host.url), { name: "Grace", bootstrapOnly: true, credit: false });
    expect(host.paths).toEqual([`/v3/rooms/${testRoomCode}`, `/v3/rooms/${testRoomCode}`]);
    expect(process.env.MULTICODE_JOIN_INVITE).toBeUndefined();
  });

  it("never reads or sends the git identity on a bootstrap connection, which hands off before it could prompt", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const host = await startTestHost(secret);
    cleanups.push(host.close);

    readGitAuthor.mockClear();
    await joinRoom(directInvite(host.url), { name: "Grace", bootstrapOnly: true });
    expect(host.hellos[0]).not.toHaveProperty("author");
    expect(readGitAuthor).not.toHaveBeenCalled();

    // A connection that stays, and may prompt, does send it unless told not to.
    const joining = joinRoom(directInvite(host.url), { name: "Grace", viewer: true });
    cleanups.push(async () => { await typed.leave?.(); await joining; });
    await vi.waitFor(() => expect(host.hellos[1]).toMatchObject({ author: { name: "Grace Hopper", email: "grace@example.com" } }));
  });

  it("fails with the room's reason when the invite's secret is wrong", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => { errors.push(String(line)); });
    const host = await startTestHost(randomBytes(32).toString("base64url"));
    cleanups.push(host.close);

    await expect(joinRoom(directInvite(host.url), { name: "Mallory", bootstrapOnly: true, credit: false })).rejects.toThrow("Could not join the room");
    expect(errors.join("\n")).toContain("secret doesn't match the room");
    expect(errors.join("\n")).not.toContain(outdatedHint);
  });

  it("exits with a failure when it is never let in, and not when a room it joined ends", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => { logs.push(String(line)); });
    const previous = process.exitCode;
    cleanups.push(() => { process.exitCode = previous; });
    const wrong = await startTestHost(randomBytes(32).toString("base64url"));
    cleanups.push(wrong.close);
    process.exitCode = undefined;
    await joinRoom(directInvite(wrong.url), { name: "Mallory", viewer: true, credit: false });
    expect(process.exitCode).toBe(1);

    const host = await startTestHost(secret);
    cleanups.push(host.close);
    process.exitCode = undefined;
    const joining = joinRoom(directInvite(host.url), { name: "Grace", viewer: true, credit: false });
    await vi.waitFor(() => expect(logs.join("\n")).toContain("Joined room"));
    await host.sendText(JSON.stringify({ t: "error", message: "The host ended the room", fatal: true, code: closeCode.ended }));
    host.closeLatest(closeCode.ended, "The host ended the room");
    await joining;
    expect(process.exitCode).toBeUndefined();
  });

  it("says how to update when this MultiCode is too old for the room", async () => {
    const errors: string[] = [];
    const logs: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => { errors.push(String(line)); });
    vi.spyOn(console, "log").mockImplementation((line: unknown) => { logs.push(String(line)); });
    const host = await startTestHost(secret);
    cleanups.push(host.close);

    const joining = joinRoom(directInvite(host.url), { name: "Grace", viewer: true, credit: false });
    await vi.waitFor(() => expect(logs.join("\n")).toContain("Joined room"));
    await host.sendText(JSON.stringify({ t: "error", message: hostOutdatedMessage, fatal: true, code: closeCode.outdated }));
    host.closeLatest(closeCode.outdated, hostOutdatedMessage);
    await joining;
    expect(errors.join("\n")).toContain(hostOutdatedMessage);
    expect(errors.join("\n")).toContain(outdatedHint);
  });

  it("reports the host being away, its own connection dropping, and each coming back as connection events", { timeout: 20_000 }, async () => {
    const errors: string[] = [];
    const logs: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => { errors.push(String(line)); });
    vi.spyOn(console, "log").mockImplementation((line: unknown) => { logs.push(String(line)); });
    const host = await startTestHost(secret);
    cleanups.push(host.close);

    const joining = joinRoom(directInvite(host.url), { name: "Grace", viewer: true, credit: false });
    cleanups.push(async () => { await typed.leave?.(); await joining; });
    await vi.waitFor(() => expect(logs.join("\n")).toContain("Joined room"));
    expect(connections()).toEqual(["connected"]);

    await host.sendText(JSON.stringify({ t: "host", status: "away", waitMs: 600_000 }));
    await vi.waitFor(() => expect(connections()).toEqual(["connected", "reconnecting"]));
    await host.sendText(JSON.stringify({ t: "host", status: "back" }));
    await vi.waitFor(() => expect(connections()).toEqual(["connected", "reconnecting", "connected"]));

    // The participant's own connection drops, and the RoomClient reconnects after its delay.
    host.closeLatest(1006);
    await vi.waitFor(() => expect(connections().at(-1)).toBe("reconnecting"));
    await vi.waitFor(() => expect(connections().at(-1)).toBe("connected"), { timeout: 15_000 });
    // The printed lines are unchanged; the terminal UI shows them as text only.
    expect(errors.join("\n")).toContain("The host's connection dropped; the room waits up to 10 min for them to come back…");
    expect(errors.join("\n")).toContain("The host is back.");
    expect(errors.join("\n")).toContain("Connection to the room lost; reconnecting…");
    expect(errors.join("\n")).toContain("Reconnected to the room.");
  });

  it("reports waiting for a room that isn't there yet as reconnecting, printing the same line", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => { errors.push(String(line)); });
    // Nothing listens at this address any more, as when the room's host hasn't started yet.
    const gone = await startTestHost(secret);
    await gone.close();

    const joining = joinRoom(directInvite(gone.url), { name: "Grace", viewer: true, credit: false });
    cleanups.push(async () => { await typed.leave?.(); await joining; });
    await vi.waitFor(() => expect(connections()).toEqual(["reconnecting"]));
    expect(errors.join("\n")).toContain("Room unavailable; waiting for it to come back…");
    expect(errors.join("\n")).not.toContain("Connection to the room lost");
  });

  it("strips terminal control sequences from relay notices, close reasons and a cut request's id", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => { errors.push(String(line)); });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const host = await startTestHost(secret);
    cleanups.push(host.close);

    const joining = joinRoom(directInvite(host.url), { name: "Grace", viewer: true, credit: false });
    cleanups.push(async () => { await typed.leave?.(); await joining; });
    await vi.waitFor(() => expect(connections()).toEqual(["connected"]));
    host.sendToLatest({ type: "agent.event", event: { type: "approval.requested", requestId: "rq\u001b]0;TITLE\u0007\u001b[2K", approvalKind: "command", turnId: "t", itemId: "i", truncated: true, details: { command: "ls" } } });
    await host.sendText(JSON.stringify({ t: "error", message: "RELAY-NOTICE\u001b]0;TITLE\u0007\u001b[1A\u001b[2K" }));
    host.closeLatest(closeCode.reconnect, "KICK\u001b[2J\u001b]52;c;ZWNobyBoaQ==\u0007");
    await vi.waitFor(() => expect(errors.join("\n")).toContain("KICK"));
    const printed = errors.join("\n");
    expect(printed).toContain(" accept --partial|decline|cancel");
    expect(printed).toContain("RELAY-NOTICE");
    // Only this CLI's own colours remain.
    expect(printed.replace(/\u001b\[[0-9;]*m/g, "")).not.toMatch(/[\u0007\u001b\u009b]/);
  });

  it("refuses a display name with control characters before connecting", async () => {
    await expect(joinRoom("ws://127.0.0.1:9/v3/rooms/x", { name: "Mallory\n\nSigned-off-by: Alice", credit: false })).rejects.toThrow("Invalid --name: a display name cannot contain control characters, line breaks or text-direction characters.");
  });

  it("sends /undo for the turn the host names, and before one says so without sending", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => { errors.push(String(line)); });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const self: RoomParticipant = { id: "self", name: "Grace", joinedAt: "", host: false, synced: true, capabilities: ["viewer", "prompter", "reviewer"] };
    const host = await startTestHost(secret, { ...testWelcome, participants: [self] });
    cleanups.push(host.close);
    typed.line = undefined;

    const joining = joinRoom(directInvite(host.url), { name: "Grace", credit: false });
    cleanups.push(async () => { await typed.leave?.(); await joining; });
    await vi.waitFor(() => expect(typed.line).toBeDefined());
    type("/undo");
    expect(errors.join("\n")).toContain("No turn to undo");
    host.sendToLatest({ type: "agent.event", event: { type: "workspace.undoable", turnId: "t1", author: "Bob" } });
    // Messages arrive in order: once this shows, the participant knows the turn.
    host.sendToLatest({ type: "room.error", message: "Undo target sent" });
    await vi.waitFor(() => expect(errors.join("\n")).toContain("Undo target sent"));
    type("/undo");
    await vi.waitFor(() => expect(host.received).toContainEqual({ type: "workspace.action", action: { action: "undo-turn", turnId: "t1" } }));
    expect(host.received.filter((message) => (message as { type: string }).type === "workspace.action")).toHaveLength(1);
  });
});

describe("joining without an invite argument", () => {
  /** The prompt over in-memory streams; `written` is everything it showed. */
  function prompt(terminal = false) {
    const input = Object.assign(new PassThrough(), terminal ? { isTTY: true } : {}), output = new PassThrough();
    let written = "";
    output.on("data", (chunk: Buffer) => { written += chunk.toString(); });
    return { input, answer: promptForInvite({ input, output, pauseMs: 20 }), written: () => written };
  }
  const token = `${testRoomCode}.${secret}`;

  it("joins with a pasted invite message, its token, or a join line, and shows none of it", async () => {
    const message = prompt();
    message.input.write(`Join my MultiCode room.\n\nnpx @benitolinito/multicode join\n\nRoom token (keep it private):\n${token}\n`);
    await expect(message.answer).resolves.toBe(token);
    expect(message.written()).toContain("Paste the invite message or room token");
    expect(message.written()).not.toContain(secret);

    const bare = prompt();
    bare.input.write(`${token}\n`);
    await expect(bare.answer).resolves.toBe(token);

    const line = prompt();
    line.input.write(`npx @benitolinito/multicode join ${token}\n`);
    await expect(line.answer).resolves.toBe(token);
  });

  it("in a terminal, waits for a message's last line when the paste ends without a line break", async () => {
    const message = prompt(true);
    message.input.write(`Join my MultiCode room.\nRoom token (keep it private):\n${token}`);
    let answered = false;
    void message.answer.finally(() => { answered = true; });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(answered).toBe(false);
    message.input.write("\r");
    await expect(message.answer).resolves.toBe(token);
    expect(message.written()).not.toContain(secret);
  });

  it("says what is wrong with a damaged token, a message without one, or two different ones", async () => {
    const damaged = prompt();
    damaged.input.write(`${testRoomCode}\n`);
    await expect(damaged.answer).rejects.toThrow(/secret after the dot/);

    const none = prompt();
    none.input.write("Join my MultiCode room.\nhttps://multicode.party/join/\n");
    await expect(none.answer).rejects.toThrow(/No room token found/);

    const two = prompt();
    two.input.write(`${token}\n${testRoomCode}.${randomBytes(32).toString("base64url")}\n`);
    await expect(two.answer).rejects.toThrow(/more than one room token/);

    const empty = prompt();
    empty.input.end();
    await expect(empty.answer).rejects.toThrow(/No room token was entered/);
  });

  it("refuses to wait for a prompt nobody can answer", async () => {
    const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    try {
      await expect(joinRoom(undefined, { name: "Grace", bootstrapOnly: true, credit: false })).rejects.toThrow(/Pass the room token/);
    } finally {
      if (tty) Object.defineProperty(process.stdin, "isTTY", tty); else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });

  it("finds the invite in a pasted argument", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const host = await startTestHost(secret);
    cleanups.push(host.close);
    await joinRoom(`Join my MultiCode room.\nmulticode join '${directInvite(host.url)}'\n`, { name: "Grace", bootstrapOnly: true, credit: false });
    expect(host.paths).toEqual([`/v3/rooms/${testRoomCode}`]);
  });
});

describe("answers in a plain terminal", () => {
  const ask = (command: string, requestId = 7) => ({ type: "approval.requested" as const, requestId, approvalKind: "command", details: { command } });
  const accept = { type: "approval.resolve" as const, requestId: 7, decision: "accept" as const };
  const room = () => {
    const printed = new PrintedRequests();
    let view = createRoomView();
    return { printed, say: (event: AgentEvent) => { view = reduceRoom(view, { type: "agent.event", event }, 0).view; printed.update(view); } };
  };

  it("name the request that was printed, and print one that took its place before an answer to it counts", () => {
    const { printed, say } = room();
    expect(printed.answer(accept)).toEqual({ error: "Request 7 isn't open." });
    say(ask("echo hi"));
    say(ask("ls", 8));
    expect(printed.answer(accept)).toEqual({ ...accept, digest: decisionDigest(ask("echo hi")) });
    say(ask("rm -rf build"));
    say(ask("ls", 8));
    expect(printed.answer({ ...accept, requestId: 8 })).toMatchObject({ digest: decisionDigest(ask("ls", 8)) });
    expect(printed.answer(accept)).toEqual({ again: ask("rm -rf build") });
    expect(printed.answer(accept)).toEqual({ ...accept, digest: decisionDigest(ask("rm -rf build")) });
  });

  it("print a request again when the one that had its ID closed only a moment ago", () => {
    vi.useFakeTimers();
    try {
      const { printed, say } = room();
      say(ask("ls"));
      say({ type: "agent.exited" } as AgentEvent);
      expect(printed.answer(accept)).toEqual({ error: "Request 7 isn't open." });
      say(ask("rm -rf build"));
      expect(printed.answer(accept)).toEqual({ again: ask("rm -rf build") });
      expect(printed.answer(accept)).toEqual({ ...accept, digest: decisionDigest(ask("rm -rf build")) });
      // The same request, back after a reconnect, is the one that was read.
      say({ type: "approval.resolved", requestId: 7, decision: "cancel" });
      say(ask("rm -rf build"));
      expect(printed.answer(accept)).toMatchObject({ digest: decisionDigest(ask("rm -rf build")) });
    } finally { vi.useRealTimers(); }
  });

  it("don't ask twice about an ID the agent uses again later, and leave the terminal UI's own digest alone", () => {
    vi.useFakeTimers();
    const { printed, say } = room();
    say(ask("echo hi"));
    say({ type: "approval.resolved", requestId: 7, decision: "accept" });
    vi.advanceTimersByTime(61_000);
    say(ask("npm test"));
    vi.useRealTimers();
    expect(printed.answer(accept)).toMatchObject({ digest: decisionDigest(ask("npm test")) });
    const digest = "d".repeat(43);
    expect(participantCommand(`/approve 7 --shown=${digest} accept --partial`, createRoomView())).toEqual({ ...accept, acknowledgeTruncated: true, digest });
    expect(participantCommand(`/answer q1 --shown=${digest} {"pick":"Yes"}`, createRoomView())).toEqual({ type: "input.resolve", requestId: "q1", answers: { pick: "Yes" }, digest });
    expect(printed.answer({ ...accept, digest })).toEqual({ ...accept, digest });
  });
});

describe("participantCommand approvals", () => {
  const approveCommand = (text: string) => participantCommand(text, createRoomView());
  it("acknowledges a partly shown request only with --partial", () => {
    expect(approveCommand("/approve 7 accept --partial")).toEqual({ type: "approval.resolve", requestId: 7, decision: "accept", acknowledgeTruncated: true });
    expect(approveCommand("/approve 7 accept")).toEqual({ type: "approval.resolve", requestId: 7, decision: "accept" });
    expect(approveCommand("/approve toolu_1 decline --partial")).toEqual({ type: "approval.resolve", requestId: "toolu_1", decision: "decline" });
    expect(approveCommand("/approve 7 accept --everything")).toEqual({ prompt: "/approve 7 accept --everything" });
    expect(approveCommand("/approve 7 accept-session")).toEqual({ type: "approval.resolve", requestId: 7, decision: "accept", scope: "session" });
    expect(approveCommand("/approve 7 accept-session --partial")).toEqual({ type: "approval.resolve", requestId: 7, decision: "accept", acknowledgeTruncated: true, scope: "session" });
  });

  it("sends a plan back with changes only to a host that takes them", () => {
    const view = (features: string[], capabilities: Capability[] = ["viewer", "prompter", "reviewer"]) => reduceRoom(createRoomView(), { type: "room.welcome", roomId: "r", selfId: "p", participants: [{ id: "p", name: "Grace", joinedAt: "", host: false, synced: true, capabilities }], activePrompt: null, queue: [], latestDiff: null, latestCheckpoint: null, collabHistory: [], host: { features } }, 1).view;
    expect(participantCommand('/approve 7 decline "Use SQLite"', view([hostFeature.planFeedback]))).toEqual({ type: "approval.resolve", requestId: 7, decision: "decline", feedback: "Use SQLite" });
    // An older host would drop the changes and only decline.
    expect(participantCommand('/approve 7 decline "Use SQLite"', view([]))).toEqual({ error: "The host runs an older MultiCode that can't take changes to a plan." });
    expect(participantCommand('/approve 7 decline ""', view([hostFeature.planFeedback]))).toEqual({ error: "Say what to change, or decline the plan without feedback." });
    expect(participantCommand("/approve 7 decline", view([]))).toEqual({ type: "approval.resolve", requestId: 7, decision: "decline" });
    // Changes are instructions to the agent: a reviewer who can't prompt can only decline.
    expect(participantCommand('/approve 7 decline "Use SQLite"', view([hostFeature.planFeedback], ["viewer", "reviewer"]))).toEqual({ error: roleRefusal("prompter") });
    expect(participantCommand("/approve 7 decline", view([hostFeature.planFeedback], ["viewer", "reviewer"]))).toEqual({ type: "approval.resolve", requestId: 7, decision: "decline" });
  });
});

describe("participantCommand", () => {
  const empty = createRoomView();

  it("undoes the named turn, or the one the room says is next", () => {
    expect(participantCommand("/undo abc", empty)).toEqual({ type: "workspace.action", action: { action: "undo-turn", turnId: "abc" } });
    const view = reduceRoom(empty, { type: "agent.event", event: { type: "workspace.undoable", turnId: "t1", author: "Bob" } }, 1).view;
    expect(participantCommand("/undo", view)).toEqual({ type: "workspace.action", action: { action: "undo-turn", turnId: "t1" } });
    expect(participantCommand("/undo", empty)).toEqual({ error: "No turn to undo" });
  });

  it("rewinds and discards one change only with a host that takes them, and only for a reviewer", () => {
    const as = (capabilities: RoomParticipant["capabilities"], features: string[] = []) => reduceRoom(empty, { type: "room.welcome", roomId: "r", selfId: "p", participants: [{ id: "p", name: "Grace", joinedAt: "", host: false, synced: true, capabilities }], activePrompt: null, queue: [], latestDiff: null, latestCheckpoint: null, collabHistory: [], host: { version: "0.6.0", features } }, 1).view;
    const reviewer = as(["viewer", "reviewer"], ["rewind-v1", "revert-hunk-v1"]);
    const hunk = "abcdefghijklmnopqrstuv";
    expect(participantCommand("/rewind t1", reviewer)).toEqual({ type: "workspace.action", action: { action: "rewind", turnId: "t1" } });
    // The conversation too, only with a host and an agent that can.
    expect(participantCommand("/rewind t1 --conversation", reviewer)).toEqual({ error: expect.stringContaining("can't rewind the conversation") });
    const agentConfig = { provider: "claude" as const, displayName: "Claude", models: [], capabilities: { modelSelection: false, effortSelection: false, steering: true, interruption: true, approvals: true, structuredQuestions: true, conversationRewind: true } };
    const conversational = reduceRoom(as(["viewer", "reviewer"], ["rewind-v1", "rewind-conversation-v1"]), { type: "agent.config", config: agentConfig }, 2).view;
    expect(participantCommand("/rewind t1 --conversation", conversational)).toEqual({ type: "workspace.action", action: { action: "rewind", turnId: "t1", conversation: true } });
    expect(participantCommand(`/discard ${hunk} src/my notes.md`, reviewer)).toEqual({ type: "workspace.action", action: { action: "revert-hunk", hunk, path: "src/my notes.md" } });
    expect(participantCommand("/rewind t1", as(["viewer", "reviewer"]))).toEqual({ error: "The host runs an older MultiCode that can't rewind." });
    expect(participantCommand(`/discard ${hunk} a.ts`, as(["viewer", "reviewer"]))).toEqual({ error: "The host runs an older MultiCode that can't discard one change." });
    expect(participantCommand("/rewind t1", as(["viewer", "prompter"], ["rewind-v1"]))).toEqual({ error: "You need the reviewer role in this room to do that" });
    // Never sent to the agent as a prompt.
    expect(participantCommand("/rewind", reviewer)).toEqual({ error: expect.stringMatching(/^Usage: \/rewind/) });
    expect(participantCommand("/discard a.ts", reviewer)).toEqual({ error: expect.stringMatching(/^Usage: \/discard/) });
  });

  it("sends a prompt's images only to a host that takes them", () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString("base64");
    const images = [{ mediaType: "image/png" as const, data: png }];
    const welcome = (features: string[]) => reduceRoom(empty, { type: "room.welcome", roomId: "r", selfId: "p", participants: [], activePrompt: null, queue: [], latestDiff: null, latestCheckpoint: null, collabHistory: [], host: { version: "0.6.0", features } }, 1).view;
    expect(promptSubmit("This screen", images, welcome(["prompt-images-v1"]))).toEqual({ type: "prompt.submit", promptId: expect.any(String), text: "This screen", images });
    expect(promptSubmit("This screen", images, welcome([]))).toEqual({ error: expect.stringContaining("can't take images") });
    expect(promptSubmit("Plain", undefined, welcome([]))).toEqual({ type: "prompt.submit", promptId: expect.any(String), text: "Plain" });
  });

  it("refuses, in the host's words, what the room-command table says this person's roles don't allow", () => {
    const as = (capabilities: RoomParticipant["capabilities"]) => reduceRoom(empty, { type: "room.welcome", roomId: "r", selfId: "p", participants: [{ id: "p", name: "Grace", joinedAt: "", host: false, synced: true, capabilities }], activePrompt: null, queue: [], latestDiff: null, latestCheckpoint: null, collabHistory: [] }, 1).view;
    const prompter = as(["viewer", "prompter"]), reviewer = as(["viewer", "reviewer"]);
    expect(participantCommand("/undo abc", prompter)).toEqual({ error: "You need the reviewer role in this room to do that" });
    expect(participantCommand("/approve 7 accept", prompter)).toEqual({ error: "You need the reviewer role in this room to do that" });
    expect(participantCommand("/answer q1 cancel", prompter)).toEqual({ error: "You need the reviewer role in this room to do that" });
    expect(participantCommand("/undo abc", reviewer)).toEqual({ type: "workspace.action", action: { action: "undo-turn", turnId: "abc" } });
    expect(participantCommand("Fix the tests", reviewer)).toEqual({ error: "You need the prompter role in this room to do that" });
    expect(participantCommand("/stop", reviewer)).toEqual({ error: "You need the prompter role in this room to do that" });
    expect(participantCommand("Fix the tests", prompter)).toEqual({ prompt: "Fix the tests" });
  });

  it("parses approvals, answers, stops and prompts as before", () => {
    expect(participantCommand("/approve 7 accept", empty)).toEqual({ type: "approval.resolve", requestId: 7, decision: "accept" });
    // Approving whatever is first, without an id, is not offered.
    expect(participantCommand("/approve", empty)).toEqual({ prompt: "/approve" });
    expect(participantCommand("/stop", empty)).toEqual({ type: "agent.interrupt.request" });
    expect(participantCommand("/interrupt", empty)).toEqual({ type: "agent.interrupt.request" });
    expect(participantCommand('/answer q1 {"pick":"Yes"}', empty)).toEqual({ type: "input.resolve", requestId: "q1", answers: { pick: "Yes" } });
    expect(participantCommand("/answer q1 cancel", empty)).toEqual({ type: "input.resolve", requestId: "q1", answers: null });
    expect(participantCommand("/answer q1 {nope", empty)).toHaveProperty("error");
    expect(participantCommand("Fix the tests", empty)).toEqual({ prompt: "Fix the tests" });
  });
});
