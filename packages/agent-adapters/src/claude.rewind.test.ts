import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEvent } from "@multicode/protocol";
import { describe, expect, it } from "vitest";
import { ClaudeAgentAdapter, type ClaudeQueryFactory } from "./claude.js";
import { FakeQuery } from "./testing/fake-claude.js";

/** A factory that starts a fresh FakeQuery for each launch, as the SDK starts a fresh Claude Code. */
function launches(configure?: (query: FakeQuery, index: number) => void) {
  const started: Array<{ query: FakeQuery; options: Options; prompts: AsyncIterator<SDKUserMessage> }> = [];
  const factory: ClaudeQueryFactory = (params) => {
    const query = new FakeQuery();
    query.startedIn = params.options.permissionMode;
    configure?.(query, started.length);
    started.push({ query, options: params.options, prompts: params.prompt[Symbol.asyncIterator]() });
    return query;
  };
  return { factory, started, latest: () => started.at(-1) as (typeof started)[number] };
}

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** Runs one turn: the prompt, an assistant message with `entry` as its chain UUID (and a subagent's, which is not on the chain), and the result. */
async function turn(adapter: ClaudeAgentAdapter, query: () => FakeQuery, prompts: () => AsyncIterator<SDKUserMessage>, events: AsyncIterator<AgentEvent>, promptId: string, entry: string, steer?: string): Promise<string> {
  const { turnId } = await adapter.sendPrompt({ promptId, text: `prompt ${promptId}` });
  await prompts().next();
  if (steer) {
    // An interrupt-and-resend steer: the interrupted run's result continues the turn with the steer.
    await adapter.steer({ promptId: steer, text: "and also" });
    query().push({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["interrupted"], session_id: "s" });
    await prompts().next();
  }
  query().push({ type: "assistant", uuid: uuid(900), parent_tool_use_id: "toolu_sub", message: { id: "sub", content: [{ type: "text", text: "subagent" }] } });
  query().push({ type: "assistant", uuid: entry, parent_tool_use_id: null, message: { id: `m-${entry}`, content: [{ type: "text", text: "done" }] } });
  query().push({ type: "result", subtype: "success", is_error: false, session_id: "s" });
  for (;;) {
    const { value } = await events.next();
    if (value?.type === "turn.completed" && value.turnId === turnId) return turnId;
  }
}

async function started(adapter: ClaudeAgentAdapter): Promise<AsyncIterator<AgentEvent>> {
  await adapter.start({ cwd: await mkdtemp(path.join(tmpdir(), "multicode-claude-rewind-")) });
  const events = adapter.events()[Symbol.asyncIterator]();
  await events.next(); // agent.started
  return events;
}

/** The events the adapter has queued so far, without waiting for more. */
async function drain(events: AsyncIterator<AgentEvent>): Promise<AgentEvent[]> {
  const seen: AgentEvent[] = [];
  for (;;) {
    const next = await Promise.race([events.next(), new Promise<"idle">((resolve) => setTimeout(() => resolve("idle"), 20))]);
    if (next === "idle" || next.done) return seen;
    seen.push(next.value);
  }
}

describe("ClaudeAgentAdapter.rewindConversation", () => {
  it("resumes the session at the kept turn's last chain entry, dropping one plain turn under Claude Code's check", async () => {
    const run = launches();
    const adapter = new ClaudeAgentAdapter({ queryFactory: run.factory });
    const events = await started(adapter);
    const threadId = run.started[0]?.options.sessionId as string;
    expect(adapter.configuration().capabilities.conversationRewind).toBe(true);
    const first = await turn(adapter, () => run.latest().query, () => run.latest().prompts, events, uuid(1), uuid(101));
    const second = await turn(adapter, () => run.latest().query, () => run.latest().prompts, events, uuid(2), uuid(102));
    expect(adapter.conversationTurns()).toEqual([
      { turnId: first, start: uuid(1), end: uuid(101), first: true },
      { turnId: second, start: uuid(2), end: uuid(102) },
    ]);

    await expect(adapter.rewindConversation(second)).resolves.toEqual({ rewound: true, threadId, turnIds: [second] });
    expect(run.started).toHaveLength(2);
    expect(run.started[0]?.query.closed).toBe(true);
    expect(run.latest().options).toMatchObject({ resume: threadId, resumeSessionAt: uuid(101), resumeDropsTurn: uuid(2) });
    expect(run.latest().options.sessionId).toBeUndefined();
    expect(adapter.conversationTurns()).toEqual([{ turnId: first, start: uuid(1), end: uuid(101), first: true }]);
    // The room hears nothing of the restart: no exit, no second start.
    expect((await drain(events)).map((event) => event.type)).toEqual([]);

    // The next prompt goes to the new Claude Code, and continues the record from the fork point.
    const third = await turn(adapter, () => run.latest().query, () => run.latest().prompts, events, uuid(3), uuid(103));
    expect(adapter.conversationTurns().at(-1)).toEqual({ turnId: third, start: uuid(3), end: uuid(103) });
    await adapter.stop();
  });

  it("checks nothing when more than one turn, or a steered one, goes", async () => {
    const run = launches();
    const adapter = new ClaudeAgentAdapter({ queryFactory: run.factory });
    const events = await started(adapter);
    const ask = () => run.latest();
    const first = await turn(adapter, () => ask().query, () => ask().prompts, events, uuid(1), uuid(101));
    const second = await turn(adapter, () => ask().query, () => ask().prompts, events, uuid(2), uuid(102));
    await turn(adapter, () => ask().query, () => ask().prompts, events, uuid(3), uuid(103));
    const rewound = await adapter.rewindConversation(second);
    expect(rewound).toMatchObject({ rewound: true, turnIds: [second, expect.any(String)] });
    expect(ask().options).toMatchObject({ resumeSessionAt: uuid(101) });
    expect(ask().options.resumeDropsTurn).toBeUndefined();

    const steered = await turn(adapter, () => ask().query, () => ask().prompts, events, uuid(4), uuid(104), uuid(5));
    expect(adapter.conversationTurns().at(-1)).toMatchObject({ turnId: steered, steered: true });
    await adapter.rewindConversation(steered);
    expect(ask().options).toMatchObject({ resumeSessionAt: uuid(101) });
    expect(ask().options.resumeDropsTurn).toBeUndefined();
    expect(adapter.conversationTurns().map((record) => record.turnId)).toEqual([first]);
    await adapter.stop();
  });

  it("starts a new session when the rewind goes back past the session's first turn", async () => {
    const run = launches();
    const adapter = new ClaudeAgentAdapter({ queryFactory: run.factory });
    const events = await started(adapter);
    const threadId = run.started[0]?.options.sessionId as string;
    const first = await turn(adapter, () => run.latest().query, () => run.latest().prompts, events, uuid(1), uuid(101));
    const result = await adapter.rewindConversation(first);
    expect(result).toMatchObject({ rewound: true, turnIds: [first] });
    const fresh = (result as { threadId: string }).threadId;
    expect(fresh).not.toBe(threadId);
    expect(run.latest().options).toMatchObject({ sessionId: fresh });
    expect(run.latest().options.resume).toBeUndefined();
    expect(adapter.conversationTurns()).toEqual([]);
    // The new session's first turn opens it again.
    const next = await turn(adapter, () => run.latest().query, () => run.latest().prompts, events, uuid(2), uuid(102));
    expect(adapter.conversationTurns()).toEqual([{ turnId: next, start: uuid(2), end: uuid(102), first: true }]);
    await adapter.stop();
  });

  /** Runs a turn whose result names `total` as the session's cost so far, and returns what the room is charged. */
  async function charged(adapter: ClaudeAgentAdapter, query: FakeQuery, events: AsyncIterator<AgentEvent>, prompt: number, total: number): Promise<number | undefined> {
    await adapter.sendPrompt({ promptId: uuid(prompt), text: "go" });
    query.push({ type: "assistant", uuid: uuid(100 + prompt), parent_tool_use_id: null, message: { id: `m-${prompt}`, content: [{ type: "text", text: "done" }] } });
    query.push({ type: "result", subtype: "success", is_error: false, session_id: "s", usage: { input_tokens: 1 }, total_cost_usd: total });
    let cost: number | undefined;
    for (;;) {
      const { value } = await events.next();
      if (value?.type === "turn.usage") cost = value.costUsd;
      if (value?.type === "turn.completed") return cost;
    }
  }

  it("charges the first turn after a rewind to a new session in full", async () => {
    const run = launches();
    const adapter = new ClaudeAgentAdapter({ queryFactory: run.factory });
    const events = await started(adapter);
    expect(await charged(adapter, run.latest().query, events, 1, 0.5)).toBeCloseTo(0.5);
    expect(await adapter.rewindConversation(adapter.conversationTurns()[0]!.turnId)).toMatchObject({ rewound: true });
    // The new session's total starts at zero, here above what the last one had reached.
    expect(await charged(adapter, run.latest().query, events, 2, 0.6)).toBeCloseTo(0.6);
    expect(await charged(adapter, run.latest().query, events, 3, 0.7)).toBeCloseTo(0.1);
    await adapter.stop();
  });

  it("keeps the running total when the conversation goes on, and when a rewind fails", async () => {
    const run = launches((query, index) => {
      if (index === 2) query.supportedModels = async () => { throw new Error("no"); };
    });
    const adapter = new ClaudeAgentAdapter({ queryFactory: run.factory });
    const events = await started(adapter);
    await charged(adapter, run.latest().query, events, 1, 0.5);
    await charged(adapter, run.latest().query, events, 2, 0.8);
    expect(await adapter.rewindConversation(adapter.conversationTurns()[1]!.turnId)).toMatchObject({ rewound: true });
    expect(await charged(adapter, run.latest().query, events, 3, 0.9)).toBeCloseTo(0.1);
    expect(await adapter.rewindConversation(adapter.conversationTurns()[0]!.turnId)).toMatchObject({ rewound: false });
    expect(await charged(adapter, run.latest().query, events, 4, 1)).toBeCloseTo(0.1);
    await adapter.stop();
  });

  it("doesn't charge a resumed session's earlier turns again", async () => {
    const run = launches((query) => {
      query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = async () => ({ session: { total_cost_usd: 2 } });
    });
    const adapter = new ClaudeAgentAdapter({ queryFactory: run.factory, resumeSessionId: uuid(9) });
    const events = await started(adapter);
    expect(await charged(adapter, run.latest().query, events, 1, 2.25)).toBeCloseTo(0.25);
    await adapter.stop();
  });

  it("keeps a mode the host sets while Claude Code is launched again", async () => {
    let answer: (() => void) | undefined;
    const run = launches((query, index) => {
      if (index === 0) return;
      // Claude Code starts in default, whatever mode it was given.
      query.startedIn = "default";
      const models = query.supportedModels;
      query.supportedModels = async () => {
        // The host's change arrives before startup ends, and is answered after it.
        void adapter.setPermissionMode("plan");
        return models();
      };
      query.answerPermissionMode = async (mode) => {
        if (mode === "plan") await new Promise<void>((resolve) => { answer = resolve; });
        return { mode };
      };
    });
    const adapter: ClaudeAgentAdapter = new ClaudeAgentAdapter({ queryFactory: run.factory, permissionMode: "auto-edit" });
    const events = await started(adapter);
    const first = await turn(adapter, () => run.latest().query, () => run.latest().prompts, events, uuid(1), uuid(101));
    const rewinding = adapter.rewindConversation(first);
    await new Promise((resolve) => setTimeout(resolve, 50));
    answer?.();
    expect(await rewinding).toMatchObject({ rewound: true });
    expect(run.latest().query.permissionModes).toEqual(["plan"]);
    expect(adapter.configuration().permissionMode).toBe("plan");
    await adapter.stop();
  });

  it("resumes the whole conversation when Claude Code refuses the shortened one, and keeps the record", async () => {
    const run = launches((query, index) => {
      if (index === 1) query.supportedModels = async () => { throw new Error("Claude Code returned an error result: Resume rejected by --resume-drops-turn: resuming at x would discard entries not attributable to turn y"); };
    });
    const adapter = new ClaudeAgentAdapter({ queryFactory: run.factory });
    const events = await started(adapter);
    const threadId = run.started[0]?.options.sessionId as string;
    await turn(adapter, () => run.latest().query, () => run.latest().prompts, events, uuid(1), uuid(101));
    const second = await turn(adapter, () => run.latest().query, () => run.latest().prompts, events, uuid(2), uuid(102));
    const before = adapter.conversationTurns();

    const result = await adapter.rewindConversation(second);
    expect(result).toEqual({ rewound: false, reason: "Claude Code found entries in that part of its conversation that the room hasn't seen" });
    expect(run.started).toHaveLength(3);
    expect(run.latest().options).toMatchObject({ resume: threadId });
    expect(run.latest().options.resumeSessionAt).toBeUndefined();
    expect(adapter.conversationTurns()).toEqual(before);
    expect((await drain(events)).map((event) => event.type)).toEqual([]);
    await adapter.stop();
  });

  it("tells the room Claude exited when it can't be resumed at all", async () => {
    const run = launches((query, index) => {
      if (index > 0) query.supportedModels = async () => { throw new Error("spawn claude ENOENT"); };
    });
    const adapter = new ClaudeAgentAdapter({ queryFactory: run.factory });
    const events = await started(adapter);
    await turn(adapter, () => run.latest().query, () => run.latest().prompts, events, uuid(1), uuid(101));
    const second = await turn(adapter, () => run.latest().query, () => run.latest().prompts, events, uuid(2), uuid(102));
    await expect(adapter.rewindConversation(second)).rejects.toThrow(/ENOENT/);
    expect((await drain(events)).map((event) => event.type)).toEqual(["agent.exited"]);
    await expect(adapter.sendPrompt({ promptId: uuid(3), text: "still there?" })).rejects.toThrow(/not started/);
    await adapter.stop();
  });

  it("reaches the turns a resumed room saved, and only well-formed ones", async () => {
    const run = launches();
    const resumeSessionId = uuid(50);
    const adapter = new ClaudeAgentAdapter({ queryFactory: run.factory, resumeSessionId, conversationTurns: [
      { turnId: "t1", start: uuid(1), end: uuid(101), first: true },
      { turnId: "t2", start: uuid(2), end: uuid(102) },
      { turnId: "bad", start: "../../etc", end: uuid(103) },
    ] });
    await started(adapter);
    expect(adapter.conversationTurns().map((record) => record.turnId)).toEqual(["t1", "t2"]);
    await expect(adapter.rewindConversation("t2")).resolves.toEqual({ rewound: true, threadId: resumeSessionId, turnIds: ["t2"] });
    expect(run.latest().options).toMatchObject({ resume: resumeSessionId, resumeSessionAt: uuid(101), resumeDropsTurn: uuid(2) });
    await expect(adapter.rewindConversation("unknown")).resolves.toMatchObject({ rewound: false, reason: expect.stringContaining("no record of that turn") });
    await adapter.stop();
  });

  it("refuses while a turn runs, and holds a prompt sent during the restart until Claude Code is back", async () => {
    let release: (() => void) | undefined;
    const run = launches((query, index) => {
      if (index === 1) {
        const models = query.models;
        query.supportedModels = () => new Promise((resolve) => { release = () => resolve(models); });
      }
    });
    const adapter = new ClaudeAgentAdapter({ queryFactory: run.factory });
    const events = await started(adapter);
    await turn(adapter, () => run.latest().query, () => run.latest().prompts, events, uuid(1), uuid(101));
    const second = await turn(adapter, () => run.latest().query, () => run.latest().prompts, events, uuid(2), uuid(102));
    const { turnId } = await adapter.sendPrompt({ promptId: uuid(3), text: "busy" });
    await expect(adapter.rewindConversation(second)).resolves.toEqual({ rewound: false, reason: "a turn started before Claude's conversation could be rewound" });
    run.latest().query.push({ type: "result", subtype: "success", is_error: false, session_id: "s" });
    for (;;) { const { value } = await events.next(); if (value?.type === "turn.completed" && value.turnId === turnId) break; }

    const rewinding = adapter.rewindConversation(second);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const sending = adapter.sendPrompt({ promptId: uuid(4), text: "after" });
    await expect(adapter.rewindConversation(second)).resolves.toEqual({ rewound: false, reason: "Claude's conversation was already being rewound" });
    release?.();
    await expect(rewinding).resolves.toMatchObject({ rewound: true });
    await expect(sending).resolves.toEqual({ turnId: expect.any(String) });
    expect((await run.latest().prompts.next()).value?.message).toMatchObject({ content: "after" });
    await adapter.stop();
  });
});
