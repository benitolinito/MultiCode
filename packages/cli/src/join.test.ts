import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startTestHost, testRoomCode } from "../../room-client/src/test-host.js";
import { productVersion } from "@multicode/protocol";
import { closeCode, hostOutdatedMessage } from "@multicode/protocol/pipe";
import { createRoomView, reduceRoom } from "@multicode/protocol/room-reducer";
import { joinRoom, outdatedHint, participantCommand } from "./join.js";

const secret = randomBytes(32).toString("base64url");
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
});

function directInvite(url: string, inviteSecret = secret): string {
  return `${url}/v3/rooms/${testRoomCode}#token=${testRoomCode}.${inviteSecret}`;
}

describe("joinRoom", () => {
  it("hands the connection off once the host admits it", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const host = await startTestHost(secret);
    cleanups.push(host.close);

    await joinRoom(directInvite(host.url), { name: "Grace", bootstrapOnly: true, credit: false });
    expect(host.paths).toEqual([`/v3/rooms/${testRoomCode}`]);
    // The hello meets the host's floor and says which MultiCode this is.
    expect(host.hellos[0]).toMatchObject({ rejoin: expect.any(Object), history: {}, client: { version: productVersion, features: ["decision-digest-v1"] } });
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
});

describe("participantCommand approvals", () => {
  const approveCommand = (text: string) => participantCommand(text, createRoomView());
  it("acknowledges a partly shown request only with --partial", () => {
    expect(approveCommand("/approve 7 accept --partial")).toEqual({ type: "approval.resolve", requestId: 7, decision: "accept", acknowledgeTruncated: true });
    expect(approveCommand("/approve 7 accept")).toEqual({ type: "approval.resolve", requestId: 7, decision: "accept" });
    expect(approveCommand("/approve toolu_1 decline --partial")).toEqual({ type: "approval.resolve", requestId: "toolu_1", decision: "decline" });
    expect(approveCommand("/approve 7 accept --everything")).toEqual({ prompt: "/approve 7 accept --everything" });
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
