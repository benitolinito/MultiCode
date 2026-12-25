import { describe, expect, it } from "vitest";
import { describeSpend, describeUsage, formatCost, formatTokens, mentions, parsePromptLimit, parseSpendLimit, reasoningHeadline, roomAlert, usageTotals, type AlertContext, type QueuedPrompt } from "./index.js";

const prompt = (participantId: string, text: string, submittedAt = "2026-12-07T12:00:00.000Z"): QueuedPrompt => ({ promptId: text, participantId, participantName: participantId === "me" ? "Grace" : "Ada", text, submittedAt });
const now = Date.parse("2026-12-07T12:01:00.000Z");
const context = (overrides: Partial<AlertContext> = {}): AlertContext => ({ selfId: "me", selfName: "Grace", canReview: false, activePrompt: null, ...overrides });

describe("mentions", () => {
  it("matches @name but not file paths or longer names", () => {
    expect(mentions("@grace can you check this?", "Grace")).toBe(true);
    expect(mentions("Thanks, @Grace.", "Grace")).toBe(true);
    expect(mentions("ask @Grace Hopper", "Grace Hopper")).toBe(true);
    expect(mentions("look at @Grace/notes.md", "Grace")).toBe(false);
    expect(mentions("@Graceful exit", "Grace")).toBe(false);
    expect(mentions("email grace@Grace.dev", "Grace")).toBe(false);
    expect(mentions("@Grace", undefined)).toBe(false);
  });
});

describe("room alerts", () => {
  it("alerts about a decision still open in replayed history, and nothing else in it", () => {
    const approval = (requestId: number) => ({ type: "agent.event" as const, event: { type: "approval.requested" as const, requestId, approvalKind: "command", details: { command: `step ${requestId}` } } });
    const history = (entries: object[]) => ({ type: "room.history" as const, epoch: "e", done: true, entries: entries.map((message, index) => ({ seq: index + 1, at: now, message })) }) as never;
    const resolved = { type: "agent.event" as const, event: { type: "approval.resolved" as const, requestId: 1, decision: "accept" as const } };
    expect(roomAlert(history([{ type: "prompt.started", prompt: prompt("me", "Fix it") }, approval(1), resolved]), context({ canReview: true }), now)).toBeUndefined();
    expect(roomAlert(history([approval(1), resolved, approval(2)]), context({ canReview: true }), now)).toEqual({ kind: "approval", text: "Approval needed to run: step 2" });
    expect(roomAlert(history([approval(2)]), context(), now)).toBeUndefined();
    // Stopping a turn cancels what it was waiting on, without a resolution of its own.
    expect(roomAlert(history([approval(3), { type: "agent.event", event: { type: "turn.completed", threadId: "t", turnId: "u", status: "interrupted" } }]), context({ canReview: true }), now)).toBeUndefined();
  });

  it("alerts reviewers about approvals and the author about their prompt", () => {
    const approval = { type: "agent.event" as const, event: { type: "approval.requested" as const, requestId: 1, approvalKind: "claude.tool.Bash", details: { toolName: "Bash", input: { command: "npm test" } } } };
    expect(roomAlert(approval, context())).toBeUndefined();
    expect(roomAlert(approval, context({ canReview: true }))).toEqual({ kind: "approval", text: "Approval needed to run: npm test" });
    expect(roomAlert({ ...approval, event: { ...approval.event, truncated: true, omittedBytes: 900_000 } }, context({ canReview: true }))).toEqual({ kind: "approval", text: "Approval needed to run: npm test (too large to show in full)" });
    expect(roomAlert({ ...approval, event: { ...approval.event, request: { kind: "command", title: "Run?", toolName: "Bash", command: "npm test", outsideSandbox: true } } }, context({ canReview: true }))).toEqual({ kind: "approval", text: "Approval needed to run outside the sandbox: npm test" });
    expect(roomAlert({ type: "agent.event", event: { type: "approval.requested", requestId: 2, approvalKind: "claude.tool", details: { toolName: "Write" }, truncated: true } }, context({ canReview: true }))).toEqual({ kind: "approval", text: "The agent is waiting for an approval (not all of it can be shown)" });
    expect(roomAlert({ type: "agent.event", event: { type: "approval.requested", requestId: 3, approvalKind: "x", details: {}, request: { kind: "network", title: "Allow Codex to reach x.dev?", command: "curl x" } } }, context({ canReview: true }))?.text).toBe("Approval needed: Allow Codex to reach x.dev? curl x");
    // Codex's legacy array command reads the same as everywhere else (approvalView).
    const arrayCommand = { type: "agent.event" as const, event: { type: "approval.requested" as const, requestId: 2, approvalKind: "execCommandApproval", details: { command: ["npm", "test"] } } };
    expect(roomAlert(arrayCommand, context({ canReview: true }))).toEqual({ kind: "approval", text: "Approval needed to run: npm test" });

    expect(roomAlert({ type: "prompt.started", prompt: prompt("me", "Fix it") }, context(), now)).toMatchObject({ kind: "prompt-started" });
    expect(roomAlert({ type: "prompt.started", prompt: prompt("me", "Fix it", "2026-12-07T12:00:59.000Z") }, context(), now)).toBeUndefined();
    expect(roomAlert({ type: "prompt.started", prompt: prompt("ada", "Theirs") }, context(), now)).toBeUndefined();

    const done = { type: "agent.event" as const, event: { type: "turn.completed" as const, threadId: "t", turnId: "u", status: "completed" } };
    expect(roomAlert(done, context({ activePrompt: prompt("me", "Fix it"), activeStartedAt: now - 30_000 }), now)).toEqual({ kind: "prompt-finished", text: "Done: Fix it" });
    expect(roomAlert(done, context({ activePrompt: prompt("me", "Fix it"), activeStartedAt: now - 2_000 }), now)).toBeUndefined();
    expect(roomAlert(done, context({ activePrompt: prompt("ada", "Theirs"), activeStartedAt: now - 30_000 }), now)).toBeUndefined();
    const stopped = { type: "agent.event" as const, event: { type: "turn.completed" as const, threadId: "t", turnId: "u", status: "interrupted" } };
    expect(roomAlert(stopped, context({ activePrompt: prompt("me", "Fix it"), activeStartedAt: now - 30_000 }), now)?.text).toBe("Stopped: Fix it");

    expect(roomAlert({ type: "prompt.queued", prompt: prompt("ada", "@Grace please review"), position: 1 }, context())).toEqual({ kind: "mention", text: "Ada mentioned you: @Grace please review" });
    expect(roomAlert({ type: "prompt.queued", prompt: prompt("me", "note to @Grace"), position: 1 }, context())).toBeUndefined();
  });
});

describe("usage", () => {
  it("formats and totals usage", () => {
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(1_250)).toBe("1.3k");
    expect(formatTokens(120_400)).toBe("120k");
    expect(formatTokens(2_000_000)).toBe("2M");
    expect(formatCost(0.004)).toBe("<$0.01");
    expect(formatCost(1.234)).toBe("≈$1.23");
    expect(describeUsage({ prompts: 1, tokens: 0 })).toBe("1 prompt");
    expect(describeUsage({ prompts: 3, tokens: 120_400, costUsd: 0.31 }, 10)).toBe("3/10 prompts · 120k tokens · ≈$0.31");
    expect(usageTotals([{ name: "A", prompts: 1, tokens: 10 }, { name: "B", prompts: 2, tokens: 5, costUsd: 0.5 }])).toEqual({ prompts: 3, tokens: 15, costUsd: 0.5 });
    expect(usageTotals([{ name: "A", prompts: 1, tokens: 10 }])).toEqual({ prompts: 1, tokens: 10 });
  });

  it("formats tokens at the unit boundaries", () => {
    expect(formatTokens(999.4)).toBe("999");
    expect(formatTokens(999.6)).toBe("1k");
    expect(formatTokens(1_500)).toBe("1.5k");
    expect(formatTokens(9_960)).toBe("10k");
    expect(formatTokens(999_499)).toBe("999k");
    expect(formatTokens(999_999)).toBe("1M");
    expect(formatTokens(12_500_000)).toBe("12.5M");
  });

  it("parses prompt limits", () => {
    expect(parsePromptLimit("10")).toBe(10);
    expect(parsePromptLimit("off")).toBeNull();
    expect(parsePromptLimit("0")).toBeNull();
    expect(parsePromptLimit(undefined)).toBeNull();
    expect(() => parsePromptLimit("2.5")).toThrow(/whole number/);
    expect(() => parsePromptLimit("lots")).toThrow(/whole number/);
  });

  it("parses spending caps in dollars and cents", () => {
    expect(parseSpendLimit("5")).toBe(5);
    expect(parseSpendLimit("$2.50")).toBe(2.5);
    expect(parseSpendLimit(" $ 0.75 ")).toBe(0.75);
    expect(parseSpendLimit(12)).toBe(12);
    for (const off of ["off", "none", "0", "0.00", "", undefined, null]) expect(parseSpendLimit(off), String(off)).toBeNull();
    for (const bad of ["2.505", "-1", "five", "1e3", "100001", "$"]) expect(() => parseSpendLimit(bad), bad).toThrow(/amount in dollars/);
    expect(describeSpend(1.2, 5)).toBe("≈$1.20 of $5.00");
  });
});

describe("reasoning headlines", () => {
  // Eight times the text may take eight times as long, and far more than that before this fails; quadratic takes 64.
  it.each([["line breaks", "\n"], ["indented lines", "\n  "], ["open brackets", "["], ["half links", "[a]("], ["open titles", "\n**a"], ["backticks", "` "]])("takes time in step with the length of a run of %s", (_, run) => {
    const time = (length: number) => {
      const text = `a${run.repeat(length / run.length)}a`;
      return Math.min(...[1, 2, 3].map(() => { const from = performance.now(); reasoningHeadline(text); return performance.now() - from; }));
    };
    time(2_000);
    expect(time(32_000)).toBeLessThan(32 * Math.max(time(4_000), 1));
  });

  it("uses the newest bold title of a Codex reasoning summary", () => {
    expect(reasoningHeadline("**Inspecting the repository**\n\nI'll look around.\n\n**Planning the fix**\n\nThe lease is stale.")).toBe("Planning the fix");
  });

  it("uses the first sentence of the newest paragraph of Claude's thinking", () => {
    expect(reasoningHeadline("The user wants a fix.\n\nLet me check `direct-host.ts` first. Then the tests.")).toBe("Let me check direct-host.ts first");
    expect(reasoningHeadline("I need to look at how the host releases its checkout lease when the terminal closes and the process gets SIGHUP"))
      .toBe("I need to look at how the host releases its checkout lease…");
    expect(reasoningHeadline("  ")).toBeUndefined();
    expect(reasoningHeadline("**Reading**\r\n\r\nSee [the docs](https://example.com/a), then go on.\r\n")).toBe("Reading");
    expect(reasoningHeadline("See [the docs](https://example.com/a), then go on. Next.")).toBe("See the docs, then go on");
  });

  it("skips a sentence that is still being written", () => {
    expect(reasoningHeadline("Reading the tests.\n\nNow let me che", true)).toBe("Reading the tests");
    expect(reasoningHeadline("Now let me che", true)).toBeUndefined();
    expect(reasoningHeadline("Now let me check the lease.", true)).toBe("Now let me check the lease");
  });
});
