import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseHostCommand, pullRequestHiddenCharactersWarning, reservedCommandNames, unsupportedHostCommand, type HostCommand, type RolePerson, type RoomParticipant } from "@multicode/protocol";
import { HostControlClient, LocalIpcServer, sessionEndpoint, writeSessionToken } from "@multicode/session-core";
import { afterEach, describe, expect, it } from "vitest";
import { discardUsage, executeHostCommand, handoffUsage, parseSlashCommand, planFeedbackUsage, renderForTerminal, rewindUsage, shareUsage, usageLines, type HostEngine } from "./host-commands.js";

const participant = (id: string, name: string, capabilities: RoomParticipant["capabilities"] = ["viewer"]) => ({ id, name, capabilities }) as RoomParticipant;
const usage = { usage: [], promptLimit: null };

/** The digest of the request the fake engine has open. */
const open = "o".repeat(43);

/** A fake engine that records every call it gets. */
function fakeEngine(people: RoomParticipant[] = [], away: RolePerson[] = []) {
  const calls: Array<[string, ...unknown[]]> = [];
  const record = <T>(name: string, result: T) => (...args: unknown[]) => { calls.push([name, ...args]); return result; };
  const engine: HostEngine = {
    room: {
      submitHostPrompt: record("submitHostPrompt", "prompt-1"),
      setParticipantCapabilities: record("setParticipantCapabilities", {}),
      participants: record("participants", people),
      awayParticipants: record("awayParticipants", away),
      setSpendLimit: record("setSpendLimit", undefined),
      usageReport: record("usageReport", usage),
      setPromptLimit: record("setPromptLimit", undefined),
      resumeQueue: record("resumeQueue", { resumed: true }),
      allowNewcomers: record("allowNewcomers", { allowed: true }),
      grantOwnWindow: record("grantOwnWindow", undefined),
      // Not recorded as a call: it only refuses, here any answer but one to `open`.
      requireShown: ({ digest }) => { if (digest !== undefined && digest !== open) throw new Error("isn't the one"); },
    },
    status: record("status", { roomId: "R", mode: "local", workspacePath: "/w", participants: people }),
    interrupt: record("interrupt", Promise.resolve()),
    applyWorkspaceAction: record("applyWorkspaceAction", Promise.resolve({ type: "workspace.action.applied", action: "undo-turn", actorName: "Ada", paths: [], skipped: [] } as never)),
    changeMode: record("changeMode", Promise.resolve({ mode: "plan" })),
    resolveApproval: record("resolveApproval", Promise.resolve()),
    revokeGrants: record("revokeGrants", 2),
    resolveInput: record("resolveInput", Promise.resolve()),
    viewerInvite: record("viewerInvite", { active: false }),
    reviewerInvite: record("reviewerInvite", { token: "t", command: "npx @benitolinito/multicode join", invite: "t" }),
    end: record("end", Promise.resolve({ ending: true as const })),
    previewPullRequest: record("previewPullRequest", Promise.resolve({ title: "T", base: "main", body: "B", commitMessage: "C", previewId: "id" })),
    openPullRequest: record("openPullRequest", Promise.resolve({ branch: "b", base: "main", files: 1, additions: 2, deletions: 0 })),
    transfer: record("transfer", Promise.resolve({ offered: true as const, participant: "Grace" })),
    cancelTransfer: record("cancelTransfer", { cancelled: true }),
    exportShare: record("exportShare", Promise.resolve({ path: "/home/ada/.multicode/shares/K7MNP-4XQ2R.html", bytes: 10, entries: 3, truncated: false })),
  };
  return { engine, calls };
}

describe("parseSlashCommand", () => {
  it.each<[string, ReturnType<typeof parseSlashCommand>]>([
    ["/interrupt", { command: { type: "interrupt" } }],
    ["/stop", { command: { type: "interrupt" } }],
    ["/undo", { command: { type: "workspace.action", action: { action: "undo-turn" } } }],
    ["/undo t1", { command: { type: "workspace.action", action: { action: "undo-turn", turnId: "t1" } } }],
    ["/undo is a word", { prompt: "/undo is a word" }],
    ["/rewind t1", { command: { type: "workspace.action", action: { action: "rewind", turnId: "t1" } } }],
    ["/rewind t1 --conversation", { command: { type: "workspace.action", action: { action: "rewind", turnId: "t1", conversation: true } } }],
    ["/rewind", { error: rewindUsage }],
    ["/rewind two words", { error: rewindUsage }],
    ["/discard abcdefghijklmnopqrstuv src/my notes.md", { command: { type: "workspace.action", action: { action: "revert-hunk", hunk: "abcdefghijklmnopqrstuv", path: "src/my notes.md" } } }],
    ["/discard src/a.ts", { error: discardUsage }],
    ["/discard", { error: discardUsage }],
    ['/approve 7 decline "Use SQLite,\\nnot JSON"', { command: { type: "approval.resolve", requestId: 7, decision: "decline", feedback: "Use SQLite,\nnot JSON" } }],
    ['/approve toolu_1 decline " Fewer steps "', { command: { type: "approval.resolve", requestId: "toolu_1", decision: "decline", feedback: "Fewer steps" } }],
    ['/approve 7 decline "  "', { error: "Say what to change, or decline the plan without feedback." }],
    [`/approve 7 decline ${JSON.stringify("x".repeat(4_001))}`, { error: "Say what to change in at most 4000 characters." }],
    ['/approve 7 decline "unterminated', { prompt: '/approve 7 decline "unterminated' }],
    ['/approve 7 decline "a" "b"', { error: planFeedbackUsage }],
    ["/discarded is a word", { prompt: "/discarded is a word" }],
    ["/end", { command: { type: "end" } }],
    ["/handoff 0123abcd full", { command: { type: "transfer", participant: "0123abcd", conversation: "transcript" } }],
    ["/handoff Grace Hopper summary", { command: { type: "transfer", participant: "Grace Hopper", conversation: "summary" } }],
    ["/handoff cancel", { command: { type: "transfer-cancel" } }],
    ["/handoff Grace", { error: handoffUsage }],
    ["/handoff", { error: handoffUsage }],
    ["/handoffs are fun", { prompt: "/handoffs are fun" }],
    ["/viewer-invite", { command: { type: "viewer-invite", action: "share" } }],
    ["/viewer-invite patches", { command: { type: "viewer-invite", action: "share-patches" } }],
    ["/viewer-invite stop", { command: { type: "viewer-invite", action: "stop" } }],
    ["/reviewer-invite", { command: { type: "reviewer-invite", rotate: false } }],
    ["/reviewer-invite new", { command: { type: "reviewer-invite", rotate: true } }],
    ["/share", { command: { type: "share.export" } }],
    ["/share patches", { command: { type: "share.export", patches: true } }],
    ["/share anonymous", { command: { type: "share.export", anonymize: true } }],
    ["/share anonymous patches", { command: { type: "share.export", patches: true, anonymize: true } }],
    ["/share  patches   anonymous", { command: { type: "share.export", patches: true, anonymize: true } }],
    ["/share ~/notes.html", { error: shareUsage }],
    ["/share patch", { error: shareUsage }],
    ["/shared is a word", { prompt: "/shared is a word" }],
    ["/mode plan", { command: { type: "mode", mode: "plan" } }],
    ["/approve 12 accept", { command: { type: "approval.resolve", requestId: 12, decision: "accept" } }],
    ["/approve 12 accept --partial", { command: { type: "approval.resolve", requestId: 12, decision: "accept", acknowledgeTruncated: true } }],
    ["/approve toolu_01 decline", { command: { type: "approval.resolve", requestId: "toolu_01", decision: "decline" } }],
    ["/approve 12 accept-session", { command: { type: "approval.resolve", requestId: 12, decision: "accept", scope: "session" } }],
    ["/revoke-grants", { command: { type: "revoke-grants" } }],
    ["/resume-queue", { command: { type: "resume-queue" } }],
    ["/allow-newcomers", { command: { type: "allow-newcomers" } }],
    [`/approve 12 --shown=${open} accept-session`, { command: { type: "approval.resolve", requestId: 12, decision: "accept", scope: "session", digest: open } }],
    [`/approve 12 --shown=${open} decline "Fewer steps"`, { command: { type: "approval.resolve", requestId: 12, decision: "decline", feedback: "Fewer steps", digest: open } }],
    [`/answer q1 --shown=${open} cancel`, { command: { type: "input.resolve", requestId: "q1", answers: null, digest: open } }],
    ["/answer q1 cancel", { command: { type: "input.resolve", requestId: "q1", answers: null } }],
    ['/answer q1 {"color":"blue"}', { command: { type: "input.resolve", requestId: "q1", answers: { color: "blue" } } }],
    ["/usage", { command: { type: "usage" } }],
    ["/limit 3", { command: { type: "limit", limit: "3" } }],
    ["/limit off", { command: { type: "limit", limit: "off" } }],
    ["/limit", { command: { type: "usage" }, view: "limit" }],
    ["/spend 5", { command: { type: "spend-limit", limit: "5" } }],
    ["/spend off", { command: { type: "spend-limit", limit: "off" } }],
    ["/spend", { command: { type: "usage" }, view: "spend" }],
    ["/pr --preview", { command: { type: "pr-preview" } }],
    ["/pr --preview Fix it", { command: { type: "pr-preview", title: "Fix it" } }],
    ["/pr --no-credit", { command: { type: "pr", creditMultiCode: false } }],
    ["/pr --preview --no-credit Fix it", { command: { type: "pr-preview", title: "Fix it", creditMultiCode: false } }],
    ["/pr --no-credit --preview", { command: { type: "pr-preview", creditMultiCode: false } }],
    ["/pr Title --preview", { error: "Usage: /pr [--preview] [--no-credit] [title]" }],
    ["/pr --prevew", { error: "Usage: /pr [--preview] [--no-credit] [title]" }],
    ["/pr", { command: { type: "pr" } }],
    ["/pr Fix the parser\n\nAnd its tests", { command: { type: "pr", title: "Fix the parser\n\nAnd its tests" } }],
    ["/participants", { command: { type: "status" }, view: "participants" }],
    ["/grant bob reviewer", { command: { type: "role", participant: "bob", capability: "reviewer", grant: true } }],
    ["/revoke p1 prompter", { command: { type: "role", participant: "p1", capability: "prompter", grant: false } }],
    ["/grant bob host", { prompt: "/grant bob host" }],
    ["/compact", { prompt: "/compact" }],
    ["/unknown words", { prompt: "/unknown words" }],
    ["/mode", { prompt: "/mode" }],
    ["/approve 12 maybe", { prompt: "/approve 12 maybe" }],
    ["Fix the parser", { prompt: "Fix the parser" }],
  ])("reads %j", (text, expected) => {
    expect(parseSlashCommand(text)).toEqual(expected);
  });

  it("turns a bad /answer into an error instead of a prompt", () => {
    expect(parseSlashCommand("/answer q1 {bad json")).toEqual({ error: expect.any(String) });
    expect(parseSlashCommand("/answer q1")).toEqual({ error: expect.stringMatching(/^Usage: \/answer/) });
  });

  it("reserves every name the host terminal runs itself, so a project command can't be shadowed there", () => {
    // Every `/name` this file's source mentions; one parseSlashCommand doesn't turn into a prompt is the terminal's own.
    const source = readFileSync(path.join(import.meta.dirname, "host-commands.ts"), "utf8");
    const names = new Set([...source.matchAll(/\\?\/([a-z][a-z-]*)/g)].map((match) => match[1] as string));
    const handled = [...names].filter((name) => [`/${name}`, `/${name} x`, `/${name} x y`].some((text) => !("prompt" in parseSlashCommand(text))));
    expect(handled).toEqual(expect.arrayContaining(["resume-queue", "spend", "limit", "usage", "end"]));
    for (const name of handled) expect(reservedCommandNames, name).toContain(name);
  });

  it("parses only commands the IPC schema accepts", () => {
    for (const text of ["/stop", "/undo", "/approve 12 accept", "/approve 12 accept-session", "/revoke-grants", "/allow-newcomers", "/limit 3", "/spend 2.50", "/pr title", "/grant bob viewer", "/reviewer-invite new", "/share", "/share patches anonymous"]) {
      const parsed = parseSlashCommand(text);
      if (!("command" in parsed)) throw new Error(text);
      expect(parseHostCommand(parsed.command)).toEqual({ ok: true, command: parsed.command });
    }
  });
});

describe("executeHostCommand", () => {
  it.each<HostCommand>([
    { type: "approval.resolve", requestId: 7, decision: "accept", digest: "x".repeat(43) },
    { type: "input.resolve", requestId: "q1", answers: { color: "blue" }, digest: "x".repeat(43) },
  ])("answers nothing when $type is for a request other than the one shown", async (command) => {
    const { engine, calls } = fakeEngine();
    await expect(executeHostCommand(engine, command)).rejects.toThrow("isn't the one");
    expect(calls).toEqual([]);
  });

  it.each<[HostCommand, string, unknown[]]>([
    [{ type: "status" }, "status", []],
    [{ type: "prompt", text: "hi", model: "m1" }, "submitHostPrompt", ["hi", { model: "m1" }]],
    [{ type: "interrupt" }, "interrupt", []],
    [{ type: "workspace.action", action: { action: "undo-turn" } }, "applyWorkspaceAction", [{ action: "undo-turn" }]],
    [{ type: "mode", mode: "plan" }, "changeMode", ["plan"]],
    [{ type: "approval.resolve", requestId: 7, decision: "accept" }, "resolveApproval", [7, "accept"]],
    [{ type: "approval.resolve", requestId: 7, decision: "accept", scope: "session" }, "resolveApproval", [7, "accept", "session"]],
    [{ type: "approval.resolve", requestId: 7, decision: "decline", feedback: "Use SQLite" }, "resolveApproval", [7, "decline", undefined, "Use SQLite"]],
    [{ type: "approval.resolve", requestId: 7, decision: "accept", digest: open }, "resolveApproval", [7, "accept"]],
    [{ type: "input.resolve", requestId: "q1", digest: open }, "resolveInput", ["q1", null]],
    [{ type: "revoke-grants" }, "revokeGrants", []],
    [{ type: "input.resolve", requestId: "q1" }, "resolveInput", ["q1", null]],
    [{ type: "capabilities", participantId: "p1", capabilities: ["viewer"] }, "setParticipantCapabilities", ["p1", ["viewer"]]],
    [{ type: "own-window", rejoinKey: open }, "grantOwnWindow", [open]],
    [{ type: "usage" }, "usageReport", []],
    [{ type: "viewer-invite", action: "stop" }, "viewerInvite", ["stop"]],
    [{ type: "reviewer-invite" }, "reviewerInvite", [false]],
    [{ type: "pr-preview", title: "T", creditMultiCode: true }, "previewPullRequest", [{ title: "T", creditMultiCode: true }]],
    [{ type: "pr", previewId: "id" }, "openPullRequest", [{ draft: true, previewId: "id" }]],
    [{ type: "pr", title: "T" }, "openPullRequest", [{ title: "T", draft: true }]],
    [{ type: "pr", draft: false }, "openPullRequest", [{ draft: false }]],
    [{ type: "end" }, "end", []],
    [{ type: "transfer", participant: "Grace", conversation: "summary" }, "transfer", ["Grace", "summary"]],
    [{ type: "transfer-cancel" }, "cancelTransfer", []],
    [{ type: "share.export" }, "exportShare", [{}]],
    [{ type: "share.export", path: "/tmp/room.html", patches: true, anonymize: true }, "exportShare", [{ path: "/tmp/room.html", patches: true, anonymize: true }]],
  ])("runs %j with one engine call", async (command, name, args) => {
    const { engine, calls } = fakeEngine();
    await executeHostCommand(engine, command);
    expect(calls).toEqual([[name, ...args]]);
  });

  it("sets a limit, then reports usage", async () => {
    const { engine, calls } = fakeEngine();
    await expect(executeHostCommand(engine, { type: "limit", limit: "off" })).resolves.toEqual(usage);
    await executeHostCommand(engine, { type: "limit", limit: 3 });
    expect(calls).toEqual([["setPromptLimit", null], ["usageReport"], ["setPromptLimit", 3], ["usageReport"]]);
    await expect(executeHostCommand(engine, { type: "limit", limit: "lots" })).rejects.toThrow(/whole number/);
  });

  it("grants a role by id only, and takes one away by a name nobody shares", async () => {
    const people = [participant("p1", "ada"), participant("ada", "bob", ["viewer", "prompter"]), participant("p3", "cy"), participant("p4", "cy")];
    const { engine, calls } = fakeEngine(people);
    await expect(executeHostCommand(engine, { type: "role", participant: "ada", capability: "reviewer", grant: true }))
      .resolves.toEqual({ participant: participant("ada", "bob", ["viewer", "prompter", "reviewer"]) });
    await expect(executeHostCommand(engine, { type: "role", participant: "bob", capability: "prompter", grant: false }))
      .resolves.toEqual({ participant: participant("ada", "bob", ["viewer"]) });
    expect(calls.filter(([name]) => name === "setParticipantCapabilities")).toEqual([["setParticipantCapabilities", "ada", ["viewer", "prompter", "reviewer"]], ["setParticipantCapabilities", "ada", ["viewer"]]]);
    await expect(executeHostCommand(engine, { type: "role", participant: "bob", capability: "reviewer", grant: true })).rejects.toThrow("say who you mean by id");
    await expect(executeHostCommand(engine, { type: "role", participant: "cy", capability: "viewer", grant: false })).rejects.toThrow("say who you mean by id");
    await expect(executeHostCommand(engine, { type: "role", participant: "p4", capability: "reviewer", grant: true })).resolves.toMatchObject({ participant: { id: "p4" } });
    await expect(executeHostCommand(engine, { type: "role", participant: "nobody", capability: "viewer", grant: true })).rejects.toThrow("Participant not found");
  });

  it("changes the roles of someone who isn't here, and lists them", async () => {
    const gone = { id: "0123abcd-0000", name: "Lin", capabilities: ["viewer" as const, "reviewer" as const] };
    const { engine, calls } = fakeEngine([participant("p1", "Grace")], [gone]);
    await expect(executeHostCommand(engine, { type: "role", participant: "0123abcd", capability: "reviewer", grant: false })).resolves.toEqual({ participant: { ...gone, capabilities: ["viewer"] } });
    expect(calls.at(-1)).toEqual(["setParticipantCapabilities", "0123abcd-0000", ["viewer"]]);
    const lines = renderForTerminal({ type: "status" }, { roomId: "R", mode: "local", workspacePath: "/w", participants: [participant("p1", "Grace")], away: [gone] }, "participants");
    expect(lines.map((line) => line.endsWith("away"))).toEqual([false, true]);
  });

  it("never lets a role command grant host", () => {
    expect(parseHostCommand({ type: "role", participant: "p1", capability: "host", grant: true })).toMatchObject({ ok: false, error: expect.stringContaining("Invalid role command") });
  });
});

describe("renderForTerminal", () => {
  it("says when there were no session grants to revoke, and leaves a real revoke to the room's announcement", () => {
    expect(renderForTerminal({ type: "revoke-grants" }, { revoked: 0 }).join("")).toContain("no session grants");
    expect(renderForTerminal({ type: "revoke-grants" }, { revoked: 2 })).toEqual([]);
    expect(renderForTerminal({ type: "resume-queue" }, { resumed: false, reason: "The queue isn't paused." }).join("")).toContain("isn't paused");
    expect(renderForTerminal({ type: "resume-queue" }, { resumed: true })).toEqual([]);
    const transfer = { type: "transfer", participant: "0123abcd", conversation: "summary" } as const;
    expect(renderForTerminal(transfer, { offered: true, participant: "Grace", participantId: "0123abcd-4567" }).join("")).toContain("Offered the room to Grace (0123abcd).");
    // An older host names no id.
    expect(renderForTerminal(transfer, { offered: true, participant: "Grace" }).join("")).toContain("Offered the room to Grace.");
  });

  it("passes on the room's warning about a role change, and prints it on the host's terminal", async () => {
    const warning = "Grace joined with the reviewer invite and can become a reviewer again by rejoining with it.";
    const { engine } = fakeEngine([participant("p1", "Grace", ["viewer", "prompter", "reviewer"])]);
    engine.room.setParticipantCapabilities = () => ({ warning });
    const command = { type: "role", participant: "Grace", capability: "reviewer", grant: false } as const;
    const result = await executeHostCommand(engine, command);
    expect(result).toEqual({ participant: participant("p1", "Grace", ["viewer", "prompter"]), warning });
    await expect(executeHostCommand(engine, { type: "capabilities", participantId: "p1", capabilities: ["viewer"] })).resolves.toEqual({ updated: true, warning });
    expect(renderForTerminal(command, result).join("")).toContain(warning);
    expect(renderForTerminal(command, { participant: result.participant })).toEqual([]);
  });

  it("says where a saved transcript went, whether it is missing earlier activity, and what to check before sharing it", () => {
    const saved = { path: "/home/ada/.multicode/shares/K7MNP-4XQ2R.html", bytes: 10, entries: 1, truncated: false };
    const lines = renderForTerminal({ type: "share.export" }, saved);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("Saved a read-only transcript (1 entry) to /home/ada/.multicode/shares/K7MNP-4XQ2R.html");
    expect(lines[1]).toContain("can't be revoked");
    const truncated = renderForTerminal({ type: "share.export" }, { ...saved, entries: 40, truncated: true });
    expect(truncated[0]).toContain("40 entries");
    expect(truncated[1]).toContain("Earlier activity is not included");
  });

  it("prints the lines the host's terminal always printed", () => {
    const people = [participant("p1", "Grace", ["viewer", "prompter"])];
    expect(renderForTerminal({ type: "status" }, { participants: people }, "participants")).toEqual(["p1  Grace  [viewer, prompter]"]);
    expect(renderForTerminal({ type: "usage" }, usage, "limit")).toEqual(["No prompt limit. Set one with /limit <number>."]);
    expect(renderForTerminal({ type: "usage" }, usage, "spend")).toEqual(["No spending cap. Set one with /spend <dollars>."]);
    const capped = { usage: [{ name: "Ada", prompts: 1, tokens: 5, costUsd: 1.2 }], promptLimit: null, spendLimitUsd: 5 };
    expect(renderForTerminal({ type: "spend-limit", limit: "5" }, capped)).toEqual(["Spending cap: ≈$1.20 of $5.00; the queue pauses when the room reaches it"]);
    expect(renderForTerminal({ type: "spend-limit", limit: "off" }, usage)).toEqual(["No spending cap."]);
    expect(usageLines(capped).at(-1)).toBe("Spending cap: ≈$1.20 of $5.00; the queue pauses when the room reaches it");
    expect(renderForTerminal({ type: "usage" }, { usage: [], promptLimit: 3 }, "limit")).toEqual(["Limit: 3 prompts per participant"]);
    expect(renderForTerminal({ type: "usage" }, usage)).toEqual(["No prompts have run yet."]);
    const shared = usageLines({ usage: [{ name: "Ada", prompts: 5, tokens: 0, participants: [{ id: "host", prompts: 1, tokens: 0 }, { id: "aaaaaaaa-1", prompts: 4, tokens: 0 }] }], promptLimit: null });
    expect(shared.slice(0, 2)).toEqual([expect.stringMatching(/^Ada +1 prompt$/), "Ada (aaaaaaaa)  4 prompts"]);
    const invite = { token: "t", command: "npx @benitolinito/multicode join", invite: "K7MNP-4XQ2R.secret.reviewer" };
    expect(renderForTerminal({ type: "reviewer-invite", rotate: true }, invite)).toHaveLength(5);
    const lines = renderForTerminal({ type: "reviewer-invite", rotate: false }, invite);
    // The command holds no secret; the invite goes on its own line for the hidden prompt.
    expect(lines[1]).toContain("npx @benitolinito/multicode join");
    expect(lines[1]).not.toContain("K7MNP-4XQ2R");
    expect(lines[3]).toContain("K7MNP-4XQ2R.secret.reviewer");
    // A host from before `invite` put the token in the command.
    expect(renderForTerminal({ type: "reviewer-invite", rotate: false }, { token: "t", command: "multicode join t" })[1]).toContain("multicode join t");
    expect(renderForTerminal({ type: "pr" }, { branch: "b", base: "main", files: 1, additions: 2, deletions: 0, url: "https://x/pr/1" })[0]).toContain("Opened a draft pull request (1 file, +2 −0): https://x/pr/1");
    expect(renderForTerminal({ type: "limit", limit: "3" }, usage)).toEqual([]);
  });

  it("spells out hidden characters in a pull request preview, under a warning", () => {
    const preview = { title: "Fix \u202eparser", body: "Prompts", commitMessage: "Fix\n\nCo-authored-by: Gr\u200bace <g@example.com>", base: "main", previewId: "p" };
    expect(renderForTerminal({ type: "pr-preview" }, preview)).toEqual([`Preview for main (nothing pushed)\n\n${pullRequestHiddenCharactersWarning}\n\nFix <U+202E>parser\n\nPrompts\n\nCommit message\n\nFix\n\nCo-authored-by: Gr<U+200B>ace <g@example.com>`]);
    expect(renderForTerminal({ type: "pr-preview" }, { ...preview, title: "Fix parser", commitMessage: "Fix" })).toEqual(["Preview for main (nothing pushed)\n\nFix parser\n\nPrompts\n\nCommit message\n\nFix"]);
  });
});

describe("the host's IPC socket", () => {
  const cleanups: Array<() => Promise<unknown>> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  async function serve(engine: HostEngine): Promise<HostControlClient> {
    const root = await mkdtemp(path.join(tmpdir(), "multicode-hx-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const at = sessionEndpoint(`r${randomUUID().slice(0, 8)}`, { root });
    const server = new LocalIpcServer(await writeSessionToken(at.tokenPath), async (payload) => {
      const parsed = parseHostCommand(payload);
      if (!parsed.ok) throw new Error(parsed.error);
      return executeHostCommand(engine, parsed.command);
    });
    await server.listen(at.socketPath);
    cleanups.push(() => server.close());
    return new HostControlClient(at);
  }

  const fixture = JSON.parse(readFileSync(path.join(import.meta.dirname, "../../protocol/src/fixtures/host-commands-v1.json"), "utf8")) as { commands: Array<{ source: string; payload: HostCommand }> };

  it("accepts every payload earlier clients sent, with one engine call each", async () => {
    const { engine, calls } = fakeEngine([participant("p_7f3a", "Grace")]);
    const client = await serve(engine);
    for (const { source, payload } of fixture.commands) {
      calls.length = 0;
      await expect(client.request(payload), source).resolves.toBeDefined();
      expect(calls.length, source).toBe(payload.type === "limit" ? 2 : 1);
    }
  });

  it("answers an unknown command as before, a malformed known one specifically, and resolves roles", async () => {
    const { engine } = fakeEngine([participant("p1", "Grace")]);
    const client = await serve(engine);
    await expect(client.request({ type: "nope" } as unknown as HostCommand)).rejects.toThrow(unsupportedHostCommand);
    await expect(client.request({ type: "approval.resolve", requestId: 7, decision: "maybe" } as unknown as HostCommand)).rejects.toThrow(/^Invalid approval.resolve command: decision/);
    await expect(client.setRole("p1", "prompter", true)).resolves.toEqual({ participant: participant("p1", "Grace", ["viewer", "prompter"]) });
  });
});
