import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  hostCommandSchema,
  hostCommandTimeoutMs,
  isApprovalDecision,
  parseHostCommand,
  roleChange,
  unsupportedHostCommand,
  usageReportSchema,
  type HostCommand,
  type HostCommandResult,
  type HostCommandType,
  type HostStatus,
  type PullRequestResult,
  type RoomParticipant,
  type UsageReport,
  type WorkspaceActionAppliedEvent,
} from "./index.js";

const fixture = JSON.parse(readFileSync(path.join(import.meta.dirname, "fixtures", "host-commands-v1.json"), "utf8")) as { commands: Array<{ source: string; payload: Record<string, unknown> }> };

describe("host commands", () => {
  it.each(fixture.commands.map((entry) => [entry.source, entry.payload] as const))("parses %s without dropping anything", (_source, payload) => {
    const parsed = parseHostCommand(payload);
    expect(parsed).toEqual({ ok: true, command: payload });
  });

  it("covers every command type today's hosts accept", () => {
    const covered = new Set(fixture.commands.map((entry) => entry.payload.type));
    // The v1 fixture is frozen. Commands introduced later have their own parsing tests.
    for (const type of ["role", "revoke-grants", "pr-preview", "viewer-invite", "resume-queue", "spend-limit", "transfer", "transfer-cancel", "share.export", "own-window", "allow-newcomers"]) covered.add(type);
    const known = hostCommandSchema.options.map((option) => option.shape.type.value);
    expect([...covered].sort()).toEqual([...known].sort());
  });

  it("parses spend-limit with an amount, a number or nothing, which removes the cap", () => {
    for (const command of [{ type: "spend-limit", limit: "2.50" }, { type: "spend-limit", limit: 5 }, { type: "spend-limit", limit: null }, { type: "spend-limit" }] as const) {
      expect(parseHostCommand(command)).toEqual({ ok: true, command });
    }
    expect(parseHostCommand({ type: "spend-limit", limit: true }).ok).toBe(false);
  });

  it("parses own-window with the key a connection proves itself with, and nothing shorter", () => {
    const command = { type: "own-window", rejoinKey: "k".repeat(43) };
    expect(parseHostCommand(command)).toEqual({ ok: true, command });
    for (const rejoinKey of ["", "p_7f3a", "k".repeat(44), undefined]) expect(parseHostCommand({ ...command, rejoinKey }).ok).toBe(false);
  });

  it("parses resume-queue, which takes nothing", () => {
    expect(parseHostCommand({ type: "resume-queue" })).toEqual({ ok: true, command: { type: "resume-queue" } });
  });

  it("requires a conversation choice for a handoff, with no default", () => {
    for (const conversation of ["transcript", "summary"]) {
      const command = { type: "transfer", participant: "Grace", conversation };
      expect(parseHostCommand(command)).toEqual({ ok: true, command });
    }
    expect(parseHostCommand({ type: "transfer", participant: "Grace" }).ok).toBe(false);
    expect(parseHostCommand({ type: "transfer", participant: "Grace", conversation: "full" }).ok).toBe(false);
    expect(parseHostCommand({ type: "transfer", participant: "", conversation: "summary" }).ok).toBe(false);
    expect(parseHostCommand({ type: "transfer-cancel" })).toEqual({ ok: true, command: { type: "transfer-cancel" } });
    expect(hostCommandTimeoutMs("transfer")).toBe(60_000);
  });

  it("parses share.export with its optional path and choices, and refuses wrong types", () => {
    for (const command of [{ type: "share.export" }, { type: "share.export", path: "/tmp/room.html", patches: true, anonymize: false }]) {
      expect(parseHostCommand(command)).toEqual({ ok: true, command });
    }
    expect(parseHostCommand({ type: "share.export", path: "" }).ok).toBe(false);
    expect(parseHostCommand({ type: "share.export", patches: "yes" }).ok).toBe(false);
    expect(hostCommandTimeoutMs("share.export")).toBe(30_000);
  });

  it("requires an explicit action for browser links and accepts no guest controls", () => {
    for (const action of ["share", "share-patches", "status", "stop"]) {
      const command = { type: "viewer-invite", action };
      expect(parseHostCommand(command)).toEqual({ ok: true, command });
    }
    for (const action of [undefined, "prompt", "approve", "steer"]) {
      expect(parseHostCommand({ type: "viewer-invite", action }).ok).toBe(false);
    }
  });

  it("keeps preview distinct from publishing and validates opt-in credit", () => {
    const preview = { type: "pr-preview", title: "Fix the parser", creditMultiCode: true };
    const publish = { type: "pr", previewId: "approved", creditMultiCode: true };
    expect(parseHostCommand(preview)).toEqual({ ok: true, command: preview });
    expect(parseHostCommand(publish)).toEqual({ ok: true, command: publish });
    expect(parseHostCommand({ ...preview, creditMultiCode: "false" }).ok).toBe(false);
    expect(hostCommandTimeoutMs("pr-preview")).toBe(120_000);
  });

  it("strips unknown fields instead of rejecting them", () => {
    expect(parseHostCommand({ type: "status", verbose: true })).toEqual({ ok: true, command: { type: "status" } });
    expect(parseHostCommand({ type: "pr", draft: false, labels: ["x"] })).toEqual({ ok: true, command: { type: "pr", draft: false } });
    expect(parseHostCommand({ type: "workspace.action", action: { action: "revert-file", path: "a.ts", force: true } })).toEqual({ ok: true, command: { type: "workspace.action", action: { action: "revert-file", path: "a.ts" } } });
  });

  it("answers an unknown or missing type exactly as old hosts do", () => {
    for (const payload of [{ type: "teleport" }, {}, { text: "hi" }, null, "status", 3, { type: 7 }]) {
      expect(parseHostCommand(payload)).toEqual({ ok: false, error: unsupportedHostCommand });
    }
    expect(unsupportedHostCommand).toBe("Unsupported session command");
  });

  it("names the command and the first problem for a malformed known command", () => {
    const prompt = parseHostCommand({ type: "prompt", text: "" });
    expect(prompt.ok).toBe(false);
    expect(!prompt.ok && prompt.error).toMatch(/^Invalid prompt command: text: /);
    const approval = parseHostCommand({ type: "approval.resolve", requestId: 1, decision: "maybe" });
    expect(!approval.ok && approval.error).toMatch(/^Invalid approval\.resolve command: decision: /);
  });

  it("takes a session scope on approvals, and revoke-grants", () => {
    expect(parseHostCommand({ type: "approval.resolve", requestId: 7, decision: "accept", scope: "session" })).toEqual({ ok: true, command: { type: "approval.resolve", requestId: 7, decision: "accept", scope: "session" } });
    expect(parseHostCommand({ type: "approval.resolve", requestId: 7, decision: "accept", scope: "forever" }).ok).toBe(false);
    expect(parseHostCommand({ type: "revoke-grants" })).toEqual({ ok: true, command: { type: "revoke-grants" } });
  });

  it("accepts role grants and revokes but never the host capability", () => {
    expect(parseHostCommand({ type: "role", participant: "Grace", capability: "reviewer", grant: true })).toEqual({ ok: true, command: { type: "role", participant: "Grace", capability: "reviewer", grant: true } });
    expect(parseHostCommand({ type: "role", participant: "p_1", capability: "prompter", grant: false }).ok).toBe(true);
    const host = parseHostCommand({ type: "role", participant: "Grace", capability: "host", grant: true });
    expect(!host.ok && host.error).toMatch(/^Invalid role command: capability: /);
    expect(parseHostCommand({ type: "role", participant: "", capability: "viewer", grant: true }).ok).toBe(false);
  });

  it("keeps today's client timeouts", () => {
    expect(hostCommandTimeoutMs("status")).toBe(5_000);
    expect(hostCommandTimeoutMs("approval.resolve")).toBe(5_000);
    expect(hostCommandTimeoutMs("workspace.action")).toBe(30_000);
    expect(hostCommandTimeoutMs("end")).toBe(15_000);
    expect(hostCommandTimeoutMs("pr")).toBe(120_000);
  });

  it("reads results from hosts leniently", () => {
    const report = { usage: [{ name: "Grace", prompts: 2, tokens: 1_500, costUsd: 0.02 }, { name: "Ada", prompts: 1, tokens: 0 }], promptLimit: null };
    expect(usageReportSchema.parse(report)).toEqual(report);
    expectTypeOf(usageReportSchema.parse(report)).toEqualTypeOf<UsageReport>();
  });

  it("types each command's result", () => {
    expectTypeOf<HostCommandType>().toEqualTypeOf<HostCommand["type"]>();
    expectTypeOf<HostCommandResult<"status">>().toEqualTypeOf<HostStatus>();
    expectTypeOf<HostCommandResult<"role">>().toEqualTypeOf<{ participant: Pick<RoomParticipant, "id" | "name" | "capabilities">; warning?: string }>();
    expectTypeOf<HostCommandResult<"usage">>().toEqualTypeOf<UsageReport>();
    expectTypeOf<HostCommandResult<"limit">>().toEqualTypeOf<UsageReport>();
    expectTypeOf<HostCommandResult<"pr">>().toEqualTypeOf<PullRequestResult>();
    expectTypeOf<HostCommandResult<"workspace.action">>().toEqualTypeOf<WorkspaceActionAppliedEvent>();
    expectTypeOf<HostCommandResult<"reviewer-invite">>().toEqualTypeOf<{ token: string; command: string; invite?: string }>();
    expectTypeOf<Extract<HostCommand, { type: "role" }>["capability"]>().toEqualTypeOf<"viewer" | "prompter" | "reviewer">();
    expectTypeOf<Extract<HostCommand, { type: "workspace.action" }>["action"]>().toEqualTypeOf<{ action: "undo-turn"; turnId?: string } | { action: "revert-file"; path: string } | { action: "accept-file"; path: string; turnId?: string; version?: string } | { action: "revert-hunk"; path: string; hunk: string } | { action: "rewind"; turnId: string; conversation?: true }>();
  });
});

describe("roleChange", () => {
  const ana = { id: "p1", name: "Ana", capabilities: ["viewer"] } as RoomParticipant;
  const anaToo = { id: "p2", name: "Ana", capabilities: ["viewer", "prompter"] } as RoomParticipant;
  const bo = { id: "p3", name: "Bo", capabilities: ["viewer", "reviewer"] } as RoomParticipant;

  it("grants or revokes one capability of the person named by id or the start of one", () => {
    expect(roleChange([ana, bo], { participant: "p1", capability: "reviewer", grant: true })).toEqual({ ...ana, capabilities: ["viewer", "reviewer"] });
    expect(roleChange([ana, bo], { participant: "p3", capability: "reviewer", grant: false })).toEqual({ ...bo, capabilities: ["viewer"] });
    const long = { ...ana, id: "0123abcd-4567" }, other = { ...bo, id: "0123abff-4567" };
    expect(roleChange([long, other], { participant: "0123ABCD", capability: "prompter", grant: true }).id).toBe(long.id);
    expect(() => roleChange([long, other], { participant: "0123ab", capability: "prompter", grant: true })).toThrow("Participant not found");
    // An id wins even where a name is shared.
    expect(roleChange([ana, anaToo], { participant: "p2", capability: "prompter", grant: false }).id).toBe("p2");
  });

  it("gives nobody a role by name, which anyone can choose, and says which ids use it", () => {
    const long = { ...ana, id: "0123abcd-4567" };
    expect(() => roleChange([long, bo], { participant: "Ana", capability: "reviewer", grant: true })).toThrow(/by id\. The one the room knows is:\n {2}0123abcd {2}Ana {2}\[viewer\]\nThen: grant 0123abcd reviewer$/);
    // Someone who calls themselves by an absent person's id gets nothing by it either.
    expect(() => roleChange([{ ...bo, name: "89abcdef-0000" }], { participant: "89abcdef-0000", capability: "reviewer", grant: true })).toThrow("by id");
    expect(roleChange([anaToo, bo], { participant: "Ana", capability: "prompter", grant: false }).id).toBe("p2");
  });

  it("refuses a name that matches nobody or several people", () => {
    expect(() => roleChange([ana], { participant: "Cy", capability: "prompter", grant: true })).toThrow("Participant not found");
    expect(() => roleChange([ana, anaToo], { participant: "Ana", capability: "prompter", grant: false })).toThrow("The ones the room knows are");
    expect(() => roleChange([ana, { ...anaToo, name: "a\u200bna" }], { participant: "Ana", capability: "prompter", grant: false })).toThrow("The ones the room knows are");
  });
});

it("isApprovalDecision accepts exactly the three decisions", () => {
  for (const value of ["accept", "decline", "cancel"]) expect(isApprovalDecision(value)).toBe(true);
  for (const value of ["accept-session", "Accept", "", undefined, 1]) expect(isApprovalDecision(value)).toBe(false);
});
