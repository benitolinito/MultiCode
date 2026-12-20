import { unsupportedHostCommand } from "@multicode/protocol";
import { describe, expect, it } from "vitest";
import { describeHostControlError } from "./host-control.js";
import { RoomActions, type ActionResult, type HostControlLike, type RoomSessionView } from "./room-actions.js";

type Route = "bridge" | "prompt" | "owner" | "host-only";
const actions: Array<{ name: string; route: Route; bridge?: string; command?: string; run: (room: RoomActions) => ActionResult | Promise<ActionResult> }> = [
  { name: "prompt", route: "prompt", bridge: "sendPrompt", command: "prompt", run: (room) => room.prompt(" fix it ", { model: "m" }) },
  { name: "settings", route: "bridge", bridge: "updateAgentSettings", run: (room) => room.settings("m", "high") },
  { name: "queue update", route: "bridge", bridge: "updateQueuedPrompt", run: (room) => room.updateQueued("p1", "text") },
  { name: "queue remove", route: "bridge", bridge: "removeQueuedPrompt", run: (room) => room.removeQueued("p1") },
  { name: "steer", route: "bridge", bridge: "steerQueuedPrompt", run: (room) => room.steerQueued("p1") },
  { name: "approve", route: "owner", bridge: "resolveApproval", command: "approval.resolve", run: (room) => room.approve(7, "accept") },
  { name: "answer", route: "owner", bridge: "resolveInput", command: "input.resolve", run: (room) => room.answer("q1", null) },
  { name: "interrupt", route: "owner", bridge: "requestInterrupt", command: "interrupt", run: (room) => room.interrupt() },
  { name: "workspace action", route: "owner", bridge: "sendWorkspaceAction", command: "workspace.action", run: (room) => room.workspace({ action: "undo-turn", turnId: "t1" }) },
  { name: "mode", route: "host-only", command: "mode", run: (room) => room.mode("plan") },
  { name: "limit", route: "host-only", command: "limit", run: (room) => room.limit("10") },
  { name: "preview pr", route: "host-only", command: "pr-preview", run: (room) => room.previewPr("Title") },
  { name: "pr", route: "host-only", command: "pr", run: (room) => room.pr("Title", "id") },
  { name: "usage", route: "host-only", command: "usage", run: (room) => room.usage() },
  { name: "reviewer invite", route: "host-only", command: "reviewer-invite", run: (room) => room.reviewerInvite() },
  { name: "role", route: "host-only", command: "role", run: (room) => room.role(["p2"], "reviewer", true) },
  { name: "handoff", route: "host-only", command: "transfer", run: (room) => room.transfer("p2", "summary") },
  { name: "cancel handoff", route: "host-only", command: "transfer-cancel", run: (room) => room.cancelTransfer() },
];

function session(mode: "host" | "join", connected: boolean, options: { hostControl?: boolean; hostError?: Error; roleWarning?: string } = {}) {
  const bridgeCalls: string[] = [];
  const hostCommands: string[] = [];
  const bridge = new Proxy({}, { get: (_target, name: string) => () => { bridgeCalls.push(name); return connected; } }) as RoomSessionView["bridge"];
  const hostControl: HostControlLike = {
    request: (command) => {
      hostCommands.push(command.type);
      return options.hostError ? Promise.reject(options.hostError) : Promise.resolve({ token: "K7MNP-4XQ2R.s.r" } as never);
    },
    setRole: (ids) => { hostCommands.push("role"); return Promise.resolve({ failures: options.hostError ? ids.map((id) => `${id}: ${options.hostError!.message}`) : [], warnings: options.roleWarning ? [options.roleWarning] : [] }); },
  };
  const room = new RoomActions(() => ({ mode, bridge, hostControl: options.hostControl === false ? undefined : hostControl }));
  return { room, bridgeCalls, hostCommands };
}

describe("RoomActions pull requests", () => {
  it("leaves the MultiCode credit to the host's default unless turned off, in the preview and the pull request alike", async () => {
    const sent: unknown[] = [];
    const hostControl: HostControlLike = { request: (command) => { sent.push(command); return Promise.resolve({} as never); }, setRole: () => Promise.resolve({ failures: [], warnings: [] }) };
    const bridge = new Proxy({}, { get: () => () => true }) as RoomSessionView["bridge"];
    const room = new RoomActions(() => ({ mode: "host", bridge, hostControl }));
    await room.previewPr("Fix");
    await room.pr("Fix", "id");
    await room.previewPr("Fix", false);
    await room.pr("Fix", "id", false);
    expect(sent).toEqual([
      { type: "pr-preview", title: "Fix" },
      { type: "pr", previewId: "id", title: "Fix", draft: true },
      { type: "pr-preview", title: "Fix", creditMultiCode: false },
      { type: "pr", previewId: "id", title: "Fix", creditMultiCode: false, draft: true },
    ]);
  });
});

describe("RoomActions routing table", () => {
  for (const action of actions) {
    for (const mode of ["host", "join"] as const) {
      for (const connected of [true, false]) {
        it(`${action.name} · ${mode === "host" ? "host" : "participant"} · bridge ${connected ? "connected" : "reconnecting"}`, async () => {
          const { room, bridgeCalls, hostCommands } = session(mode, connected);
          const result = await action.run(room);
          const viaHost = action.route === "owner" || action.route === "host-only" ? mode === "host" : action.route === "prompt" && mode === "host" && !connected;
          const viaBridge = action.route === "prompt" || (!viaHost && action.route !== "host-only");
          expect(hostCommands).toEqual(viaHost ? [action.command] : []);
          expect(bridgeCalls).toEqual(viaBridge ? [action.bridge] : []);
          if (viaHost || (viaBridge && connected)) expect(result.ok).toBe(true);
          else if (action.route === "host-only") expect(result).toMatchObject({ ok: false, reason: "not-host" });
          else expect(result).toMatchObject({ ok: false, reason: "reconnecting", message: expect.stringMatching(/^MultiCode is reconnecting; /) });
        });
      }
    }
  }

  it("the reviewer invite resolves to the host's token", async () => {
    expect(await session("host", true).room.reviewerInvite()).toEqual({ ok: true, value: "K7MNP-4XQ2R.s.r" });
  });

  it("an empty prompt is sent nowhere", async () => {
    const { room, bridgeCalls, hostCommands } = session("host", false);
    expect(await room.prompt("  ")).toEqual({ ok: true, value: undefined });
    expect([...bridgeCalls, ...hostCommands]).toEqual([]);
  });

  it("a host without a known room refuses decisions and host-only actions", async () => {
    for (const action of actions.filter((entry) => entry.route === "owner" || entry.route === "host-only")) {
      const { room, bridgeCalls } = session("host", true, { hostControl: false });
      expect(await action.run(room)).toMatchObject({ ok: false, reason: "reconnecting" });
      expect(bridgeCalls).toEqual([]);
    }
  });

  it("a failed host request is an error carrying the host's message", async () => {
    const { room } = session("host", false, { hostError: new Error("The room is still starting.") });
    expect(await room.prompt("hi")).toEqual({ ok: false, reason: "error", message: "MultiCode could not send the prompt: The room is still starting." });
    expect(await room.approve(1, "accept")).toEqual({ ok: false, reason: "error", message: "The room is still starting." });
    expect(await room.limit("5")).toMatchObject({ reason: "error", message: "Could not change the prompt limit: The room is still starting." });
    expect(await room.role(["p2"], "prompter", false)).toMatchObject({ reason: "error", message: expect.stringContaining("p2: The room is still starting.") });
  });

  it("offers the room to one connection, and says plainly when the host's CLI predates handoffs", async () => {
    const sent: unknown[] = [];
    const hostControl: HostControlLike = { request: (command) => { sent.push(command); return Promise.resolve({ offered: true, participant: "Grace" } as never); }, setRole: () => Promise.resolve({ failures: [], warnings: [] }) };
    const room = new RoomActions(() => ({ mode: "host", bridge: {} as RoomSessionView["bridge"], hostControl }));
    expect(await room.transfer("p2", "transcript")).toEqual({ ok: true, value: { offered: true, participant: "Grace" } });
    expect(sent).toEqual([{ type: "transfer", participant: "p2", conversation: "transcript" }]);
    // HostControl rewords the refusal and keeps the host's own words as the cause.
    const refused = new Error(describeHostControlError(new Error(unsupportedHostCommand), true), { cause: new Error(unsupportedHostCommand) });
    const older = session("host", true, { hostError: refused }).room;
    for (const result of [await older.transfer("p2", "summary"), await older.cancelTransfer()]) {
      expect(result).toEqual({ ok: false, reason: "error", message: expect.stringContaining("from before handoffs (0.7.0)") });
    }
    const busy = session("host", true, { hostError: new Error("A turn is running. Wait for it to finish, or stop it, then hand the room off.") }).room;
    expect(await busy.transfer("p2", "summary")).toMatchObject({ reason: "error", message: "Could not hand the room off: A turn is running. Wait for it to finish, or stop it, then hand the room off." });
  });

  it("a role change that went through carries the host's warning", async () => {
    const { room } = session("host", true, { roleWarning: "Grace can become a reviewer again by rejoining with the invite." });
    expect(await room.role(["p2"], "reviewer", false)).toEqual({ ok: true, value: undefined, warning: "Grace can become a reviewer again by rejoining with the invite." });
  });

  it("the host's approval carries no truncation acknowledgement; a participant's does", async () => {
    const commands: unknown[] = [];
    const host = new RoomActions(() => ({ mode: "host", bridge: {} as RoomSessionView["bridge"], hostControl: { request: (command) => { commands.push(command); return Promise.resolve({} as never); }, setRole: () => Promise.resolve({ failures: [], warnings: [] }) } }));
    await host.approve("r1", "accept", { acknowledgeTruncated: true });
    expect(commands).toEqual([{ type: "approval.resolve", requestId: "r1", decision: "accept" }]);
    const sent: unknown[] = [];
    const participant = new RoomActions(() => ({ mode: "join", hostControl: undefined, bridge: { resolveApproval: (...args: unknown[]) => { sent.push(args); return true; } } as unknown as RoomSessionView["bridge"] }));
    await participant.approve("r1", "accept", { acknowledgeTruncated: true });
    expect(sent).toEqual([["r1", "accept", { acknowledgeTruncated: true }]]);
  });

  it("sends 'Allow for this session' to the host's control socket and over the bridge alike", async () => {
    const commands: unknown[] = [];
    const host = new RoomActions(() => ({ mode: "host", bridge: {} as RoomSessionView["bridge"], hostControl: { request: (command) => { commands.push(command); return Promise.resolve({} as never); }, setRole: () => Promise.resolve({ failures: [], warnings: [] }) } }));
    await host.approve("r1", "accept", { scope: "session" });
    expect(commands).toEqual([{ type: "approval.resolve", requestId: "r1", decision: "accept", scope: "session" }]);
    const sent: unknown[] = [];
    const participant = new RoomActions(() => ({ mode: "join", hostControl: undefined, bridge: { resolveApproval: (...args: unknown[]) => { sent.push(args); return true; } } as unknown as RoomSessionView["bridge"] }));
    await participant.approve("r1", "accept", { scope: "session" });
    expect(sent).toEqual([["r1", "accept", { scope: "session" }]]);
  });

  it("sends a plan's changes to the host's control socket and over the bridge alike", async () => {
    const commands: unknown[] = [];
    const host = new RoomActions(() => ({ mode: "host", bridge: {} as RoomSessionView["bridge"], hostControl: { request: (command) => { commands.push(command); return Promise.resolve({} as never); }, setRole: () => Promise.resolve({ failures: [], warnings: [] }) } }));
    await host.approve("p1", "decline", { feedback: "Use SQLite" });
    expect(commands).toEqual([{ type: "approval.resolve", requestId: "p1", decision: "decline", feedback: "Use SQLite" }]);
    const sent: unknown[] = [];
    const participant = new RoomActions(() => ({ mode: "join", hostControl: undefined, bridge: { resolveApproval: (...args: unknown[]) => { sent.push(args); return true; } } as unknown as RoomSessionView["bridge"] }));
    await participant.approve("p1", "decline", { feedback: "Use SQLite" });
    expect(sent).toEqual([["p1", "decline", { feedback: "Use SQLite" }]]);
  });
});
