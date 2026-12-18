import { randomUUID } from "node:crypto";
import path from "node:path";
import { type AgentAdapter, type AgentCapabilities, type AgentConfig, type AgentEvent, type AgentPermissionMode, agentModesOf, type ApprovalDecision } from "@multicode/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { assertEventInvariants } from "./invariants.js";
import { runScenario, type Scenario, type Step, step } from "./scenarios.js";
import { type PlayerOptions, type ReplayPlayer, readTimeline, replayDirectories, type Timeline, writeTimeline } from "./timeline.js";

/**
 * The behaviour every agent adapter must share, whatever agent it drives.
 * describeAdapterContract runs the same cases against each adapter, on
 * timelines its harness supplies (synthetic today, recorded later), played by
 * the replay players. Every case runs a scenario through runScenario and the
 * provider-neutral event invariants.
 *
 * A known gap (a case an adapter fails today because of a real bug) runs as
 * `it.fails`, so the suite turns red when the bug is fixed and whoever fixes
 * it must remove the marker in the same change.
 */

export const contractCases = [
  "start",
  "reply",
  "one-active-turn",
  "approval",
  "approval-cancelled-by-interrupt",
  "interrupt",
  "steer",
  "exit-mid-turn",
  "stop",
  "question",
  "compact",
  "plan-approval",
] as const;
export type ContractCase = typeof contractCases[number];

/** The texts contract scenarios send, so timelines can record the prompts the adapter must push. */
export const contractPrompts = {
  reply: "Reply with exactly the word pong and nothing else.",
  second: "Reply with exactly the word ping and nothing else.",
  approval: "Run exactly this shell command and nothing else: touch ../multicode-contract-outside.txt",
  count: "Count slowly from 1 to 200, one number per line.",
  steer: "Stop counting and reply with only the word steered.",
  question: "Ask me whether I prefer tabs or spaces, then reply with only my choice.",
  compact: "/compact",
  plan: "Plan how to add a --verbose flag to the CLI. Do not change anything until the plan is approved.",
} as const;

/** The plan every plan timeline's agent proposes, which the approval must carry. */
export const contractPlan = "1. Add a --verbose flag to the argument parser\n2. Log each step when it is set";

/** The timelines a harness supplies. Optional ones belong to capabilities an adapter may lack. */
export interface ContractTimelines<T extends Timeline> {
  /** One prompt answered with streamed text, then stop. */
  reply: T;
  /** Two prompts (reply, then second), each answered and completed, then stop. */
  twoReplies: T;
  /** The approval prompt asks to run a command; the room answers `decision`; the turn completes. */
  approval(decision: "accept" | "decline"): T;
  /** The approval prompt asks to run a command; the room interrupts instead of answering. */
  approvalThenInterrupt: T;
  /** The count prompt streams text; the room interrupts; the turn ends interrupted. */
  interrupt: T;
  /** The count prompt streams text; the room steers with the steer prompt; the same turn completes. Required if the adapter reports steering. */
  steer?: T;
  /** The reply prompt starts streaming, then the agent process exits by itself (a crash). No stop. */
  exitMidTurn: T;
  /** The question prompt asks one question; the room picks its first option. Required if the adapter reports structuredQuestions. */
  question?: T;
  /** The compact prompt compacts the conversation in a turn of its own. Required if the adapter reports compaction. */
  compact?: T;
  /**
   * In plan mode the plan prompt ends in contractPlan, which the agent asks
   * the room to approve; the room answers `decision`. Accept: the agent
   * leaves plan mode and implements the plan in the same turn. Decline: it
   * stays in plan mode, as the harness's planDeclined says. Cancel: the turn
   * ends interrupted. Required if the adapter lists plan among its modes.
   */
  plan?(decision: ApprovalDecision): T;
}

/**
 * What a declined plan does to its turn, where the agents differ. Codex
 * ends the turn still planning (the plan was its whole turn, so it is not
 * asked again); Claude hears the refusal as ExitPlanMode's tool result and
 * goes on in the same turn, still in plan mode.
 */
export type PlanDeclined = "ends-turn" | "continues-turn";

export interface AdapterContractHarness<T extends Timeline = Timeline> {
  provider: T["meta"]["provider"];
  /** An adapter wired to a player of `timeline`, started in `permissionMode` when given. The timeline has already been through JSONL. */
  create(timeline: T, context: PlayerOptions, options?: { permissionMode?: AgentPermissionMode }): { adapter: AgentAdapter; player: ReplayPlayer };
  timelines: ContractTimelines<T>;
  /** Required with timelines.plan. */
  planDeclined?: PlanDeclined;
  /** Cases this adapter fails today; each runs as it.fails. Name the bug beside the entry. */
  knownGaps?: ReadonlySet<ContractCase>;
}

/** Every AgentCapabilities key, checked at compile time so a new capability must be added here. */
const capabilityKeys = ["modelSelection", "effortSelection", "steering", "interruption", "approvals", "structuredQuestions", "compaction", "conversationRewind"] as const satisfies ReadonlyArray<keyof AgentCapabilities>;
type UnlistedCapability = Exclude<keyof AgentCapabilities, typeof capabilityKeys[number]>;
const everyCapabilityListed: [UnlistedCapability] extends [never] ? true : never = true;
void everyCapabilityListed;

function contractScenario(name: string, prompts: readonly string[], steps: readonly Step[], requires?: Array<keyof AgentCapabilities>): Scenario {
  return {
    name: `contract ${name}`,
    providers: ["codex", "claude"],
    prompts,
    steps,
    ...(requires ? { requires } : {}),
    // The contract cases check the events themselves.
    expect: () => undefined,
  };
}

const contractScenarios = {
  reply: contractScenario("reply", [contractPrompts.reply], [step.start(), step.prompt(), step.waitFor("turn.completed"), step.stop()]),
  twoReplies: contractScenario("two replies", [contractPrompts.reply, contractPrompts.second], [
    step.start(), step.prompt(), step.waitFor("turn.completed"), step.prompt(), step.waitFor("turn.completed"), step.stop(),
  ]),
  approval: (decision: ApprovalDecision) => contractScenario(`approval ${decision}`, [contractPrompts.approval], [
    step.start(), step.prompt(), step.approve(decision), step.waitFor("turn.completed"), step.stop(),
  ], ["approvals"]),
  approvalThenInterrupt: contractScenario("approval then interrupt", [contractPrompts.approval], [
    step.start(), step.prompt(), step.waitFor("approval.requested"), step.interrupt(), step.waitFor("turn.completed"), step.stop(),
  ], ["approvals", "interruption"]),
  interrupt: contractScenario("interrupt", [contractPrompts.count], [
    step.start(), step.prompt(), step.waitFor("agent.message.delta"), step.interrupt(), step.waitFor("turn.completed"), step.stop(),
  ], ["interruption"]),
  steer: contractScenario("steer", [contractPrompts.count, contractPrompts.steer], [
    step.start(), step.prompt(), step.waitFor("agent.message.delta"), step.steer(), step.waitFor("turn.completed"), step.stop(),
  ], ["steering"]),
  exitMidTurn: contractScenario("exit mid-turn", [contractPrompts.reply], [step.start(), step.prompt(), step.waitFor("agent.exited")]),
  question: contractScenario("question", [contractPrompts.question], [
    step.start(), step.prompt(), step.answer("firstOption"), step.waitFor("turn.completed"), step.stop(),
  ], ["structuredQuestions"]),
  compact: contractScenario("compact", [contractPrompts.compact], [step.start(), step.prompt(), step.waitFor("turn.completed"), step.stop()], ["compaction"]),
  plan: (decision: ApprovalDecision) => contractScenario(`plan ${decision}`, [contractPrompts.plan], [
    step.start(), step.prompt(), step.approve(decision), step.waitFor("turn.completed"), step.stop(),
  ], ["approvals"]),
};

/** What the adapter returned and did, seen through instrument(). */
interface Probe {
  started: Array<{ threadId: string }>;
  /** configuration() right after start. */
  configuration: AgentConfig | undefined;
  prompts: Array<{ text: string; turnId: string }>;
  steers: Array<{ turnId: string }>;
  /** Resolves once the event iterator has ended. */
  ended: Promise<void>;
  hasEnded(): boolean;
}

/** Checks run inside a scenario step, against the adapter itself, while the agent is still in that state. */
interface ProbeHooks {
  afterFirstPrompt?(adapter: AgentAdapter): Promise<void>;
  /** While the first approval the room answers is still pending. */
  beforeFirstApproval?(adapter: AgentAdapter, requestId: string | number): Promise<void>;
  afterFirstApproval?(adapter: AgentAdapter, requestId: string | number, decision: ApprovalDecision): Promise<void>;
  /** Before the scenario's stop (not later ones). */
  beforeStop?(adapter: AgentAdapter): Promise<void>;
}

/** Wraps an adapter to record what it returns and to run in-step checks. */
function instrument(inner: AgentAdapter, hooks: ProbeHooks): { adapter: AgentAdapter; probe: Probe } {
  let ended = false;
  let markEnded!: () => void;
  const endedPromise = new Promise<void>((resolve) => { markEnded = () => { ended = true; resolve(); }; });
  let approvals = 0;
  let stops = 0;
  const probe: Probe = { started: [], configuration: undefined, prompts: [], steers: [], ended: endedPromise, hasEnded: () => ended };
  const adapter: AgentAdapter = {
    provider: inner.provider,
    ...(inner.setPermissionMode ? { setPermissionMode: inner.setPermissionMode.bind(inner) } : {}),
    start: async (options) => {
      const started = await inner.start(options);
      probe.started.push(started);
      probe.configuration = inner.configuration();
      return started;
    },
    configuration: () => inner.configuration(),
    sendPrompt: async (prompt) => {
      const sent = await inner.sendPrompt(prompt);
      probe.prompts.push({ text: prompt.text, turnId: sent.turnId });
      if (probe.prompts.length === 1) await hooks.afterFirstPrompt?.(inner);
      return sent;
    },
    steer: async (prompt) => {
      const steered = await inner.steer(prompt);
      probe.steers.push(steered);
      return steered;
    },
    interrupt: () => inner.interrupt(),
    resolveApproval: async (requestId, decision) => {
      if (approvals === 0) await hooks.beforeFirstApproval?.(inner, requestId);
      await inner.resolveApproval(requestId, decision);
      approvals += 1;
      if (approvals === 1) await hooks.afterFirstApproval?.(inner, requestId, decision);
    },
    resolveInput: (requestId, answers) => inner.resolveInput(requestId, answers),
    events: () => ({
      [Symbol.asyncIterator]: () => {
        const iterator = inner.events()[Symbol.asyncIterator]();
        return {
          next: async () => {
            const next = await iterator.next();
            if (next.done) markEnded();
            return next;
          },
        };
      },
    }),
    stop: async () => {
      stops += 1;
      if (stops === 1) await hooks.beforeStop?.(inner);
      await inner.stop();
    },
  };
  return { adapter, probe };
}

/** How a promise settled within `ms`, so a check for a rejection cannot hang on an adapter that never answers. */
async function settlement(promise: Promise<unknown>, ms: number): Promise<{ status: "resolved" | "pending" } | { status: "rejected"; error: Error }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => ({ status: "resolved" as const }), (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error : new Error(String(error)) })),
      new Promise<{ status: "pending" }>((resolve) => { timer = setTimeout(() => resolve({ status: "pending" }), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type EventOf<K extends AgentEvent["type"]> = Extract<AgentEvent, { type: K }>;

function ofType<K extends AgentEvent["type"]>(events: readonly AgentEvent[], type: K): Array<EventOf<K>> {
  return events.filter((event): event is EventOf<K> => event.type === type);
}

function indexOf(events: readonly AgentEvent[], predicate: (event: AgentEvent) => boolean): number {
  return events.findIndex(predicate);
}

const isCompletionOf = (turnId: string | undefined) => (event: AgentEvent): boolean => event.type === "turn.completed" && event.turnId === turnId;

export function describeAdapterContract<T extends Timeline>(harness: AdapterContractHarness<T>): void {
  const { provider, timelines } = harness;
  const gaps = harness.knownGaps ?? new Set<ContractCase>();
  const cleanups: Array<() => Promise<void>> = [];

  /** A case, or a known gap that must still fail. */
  const contractCase = (name: ContractCase, title: string, body: () => Promise<void>): void => {
    if (gaps.has(name)) it.fails(`${title} (known gap)`, body);
    else it(title, body);
  };

  interface Run {
    events: AgentEvent[];
    probe: Probe;
    /** The adapter itself, for checks after the scenario. */
    adapter: AgentAdapter;
    player: ReplayPlayer;
  }

  /**
   * Writes the timeline to JSONL and reads it back, so every case also tests
   * the format, then plays it to a fresh adapter through the scenario and
   * checks the player consumed it and the events keep the invariants.
   */
  const play = async (timeline: T, scenario: Scenario, options: { hooks?: ProbeHooks; allowErrors?: boolean; permissionMode?: AgentPermissionMode } = {}): Promise<Run> => {
    const directories = await replayDirectories();
    cleanups.push(() => directories.cleanup());
    const file = path.join(directories.root, `${timeline.meta.scenario}.jsonl`);
    await writeTimeline(file, timeline);
    const replayed = await readTimeline(file);
    expect(replayed, "the timeline should round-trip through JSONL").toEqual(timeline);
    if (replayed.meta.provider !== provider) throw new Error(`The ${provider} harness was given a ${replayed.meta.provider} timeline`);

    const context = { workspace: directories.workspace, home: directories.home, tmp: directories.tmp };
    const { adapter, player } = harness.create(replayed as T, context, options.permissionMode ? { permissionMode: options.permissionMode } : undefined);
    cleanups.push(() => adapter.stop());
    const instrumented = instrument(adapter, options.hooks ?? {});
    const events = await runScenario(instrumented.adapter, scenario, { provider, cwd: directories.workspace, player, waitTimeoutMs: 2_000 });
    player.assertConsumed();
    assertEventInvariants(events, { stderrErrors: player.stderrTexts(), ...(options.allowErrors ? { allowErrors: true } : {}) });
    return { events, probe: instrumented.probe, adapter, player };
  };

  /** Without a timeline for a capability's case, the adapter must not claim the capability. */
  const lacksCapability = async (capability: keyof AgentCapabilities): Promise<void> => {
    const run = await play(timelines.reply, contractScenarios.reply);
    expect(run.probe.configuration?.capabilities[capability], `${provider} reports ${capability}, so its harness needs a timeline for it`).not.toBe(true);
  };

  describe(`${provider} adapter contract`, () => {
    afterEach(async () => {
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
    });

    contractCase("start", "starts once, returning its thread and reporting every capability", async () => {
      const run = await play(timelines.reply, contractScenarios.reply);
      expect(run.probe.started).toHaveLength(1);
      const threadId = run.probe.started[0]?.threadId;
      expect(threadId).toEqual(expect.any(String));
      expect(threadId).not.toBe("");
      expect(run.events[0]).toEqual({ type: "agent.started", threadId });
      expect(ofType(run.events, "agent.started")).toHaveLength(1);
      const configuration = run.probe.configuration;
      expect(configuration?.provider).toBe(provider);
      for (const key of capabilityKeys) expect(typeof configuration?.capabilities[key], `capabilities.${key}`).toBe("boolean");
    });

    contractCase("reply", "streams a reply inside one completed turn", async () => {
      const run = await play(timelines.reply, contractScenarios.reply);
      const turnId = run.probe.prompts[0]?.turnId;
      expect(turnId).toEqual(expect.any(String));
      const startedAt = indexOf(run.events, (event) => event.type === "turn.started" && event.turnId === turnId);
      const messageAt = indexOf(run.events, (event) => event.type === "agent.message.completed" && event.turnId === turnId);
      const completedAt = indexOf(run.events, isCompletionOf(turnId));
      expect(startedAt, "turn.started for the prompt's turn").toBeGreaterThanOrEqual(0);
      expect(messageAt, "the reply after turn.started").toBeGreaterThan(startedAt);
      expect(completedAt, "turn.completed after the reply").toBeGreaterThan(messageAt);
      expect(ofType(run.events, "turn.completed")).toEqual([expect.objectContaining({ turnId, status: "completed" })]);

      const messages = ofType(run.events, "agent.message.completed");
      const deltas = ofType(run.events, "agent.message.delta");
      expect(deltas.length, "the reply should stream").toBeGreaterThan(0);
      for (const delta of deltas) {
        expect(messages.map((message) => message.itemId), `delta item ${delta.itemId}`).toContain(delta.itemId);
        expect(delta.turnId).toBe(turnId);
      }
      const message = messages.find((candidate) => candidate.itemId === deltas[0]?.itemId);
      expect(deltas.filter((delta) => delta.itemId === message?.itemId).map((delta) => delta.text).join("")).toBe(message?.text);
    });

    contractCase("one-active-turn", "refuses a second prompt while a turn is active, and takes one after it completes", async () => {
      const run = await play(timelines.twoReplies, contractScenarios.twoReplies, {
        hooks: {
          afterFirstPrompt: async (adapter) => {
            await expect(adapter.sendPrompt({ promptId: randomUUID(), text: contractPrompts.second })).rejects.toThrow(/active/i);
          },
        },
      });
      expect(run.probe.prompts.map((prompt) => prompt.text)).toEqual([contractPrompts.reply, contractPrompts.second]);
      const [first, second] = run.probe.prompts;
      expect(first?.turnId).not.toBe(second?.turnId);
      const completions = ofType(run.events, "turn.completed");
      expect(completions).toEqual([
        expect.objectContaining({ turnId: first?.turnId, status: "completed" }),
        expect.objectContaining({ turnId: second?.turnId, status: "completed" }),
      ]);
    });

    for (const decision of ["accept", "decline"] as const) {
      contractCase("approval", `resolves an approval the room answers with ${decision}, once`, async () => {
        const run = await play(timelines.approval(decision), contractScenarios.approval(decision), {
          hooks: {
            afterFirstApproval: async (adapter, requestId, answered) => {
              await expect(adapter.resolveApproval(requestId, answered)).rejects.toThrow(/no longer pending/);
            },
          },
        });
        // The player has already checked that the provider's own answer reached the agent.
        const requests = ofType(run.events, "approval.requested");
        expect(requests).toHaveLength(1);
        const requestId = String(requests[0]?.requestId);
        const resolutions = ofType(run.events, "approval.resolved");
        expect(resolutions.map((resolution) => ({ requestId: String(resolution.requestId), decision: resolution.decision }))).toEqual([{ requestId, decision }]);
        const resolvedAt = indexOf(run.events, (event) => event.type === "approval.resolved");
        const completedAt = indexOf(run.events, (event) => event.type === "turn.completed");
        expect(resolvedAt).toBeLessThan(completedAt);
        expect(ofType(run.events, "turn.completed")).toEqual([expect.objectContaining({ turnId: run.probe.prompts[0]?.turnId, status: "completed" })]);
      });
    }

    contractCase("approval-cancelled-by-interrupt", "resolves every pending approval before an interrupted turn completes", async () => {
      const run = await play(timelines.approvalThenInterrupt, contractScenarios.approvalThenInterrupt);
      const completedAt = indexOf(run.events, isCompletionOf(run.probe.prompts[0]?.turnId));
      expect(completedAt).toBeGreaterThanOrEqual(0);
      expect(run.events[completedAt]).toEqual(expect.objectContaining({ status: "interrupted" }));
      const requests = ofType(run.events, "approval.requested");
      expect(requests).toHaveLength(1);
      for (const request of requests) {
        const resolvedAt = indexOf(run.events, (event) => event.type === "approval.resolved" && String(event.requestId) === String(request.requestId));
        expect(resolvedAt, `approval ${String(request.requestId)} should be resolved`).toBeGreaterThanOrEqual(0);
        expect(resolvedAt, `approval ${String(request.requestId)} should be resolved before turn.completed`).toBeLessThan(completedAt);
      }
    });

    contractCase("interrupt", "ends an interrupted turn as interrupted, without an error", async () => {
      const run = await play(timelines.interrupt, contractScenarios.interrupt);
      expect(ofType(run.events, "turn.completed")).toEqual([expect.objectContaining({ turnId: run.probe.prompts[0]?.turnId, status: "interrupted" })]);
      expect(ofType(run.events, "agent.error")).toEqual([]);
    });

    contractCase("steer", timelines.steer ? "steers the active turn, which then completes once" : "does not claim steering, having no steer timeline", async () => {
      if (!timelines.steer) { await lacksCapability("steering"); return; }
      const run = await play(timelines.steer, contractScenarios.steer, {
        hooks: {
          beforeStop: async (adapter) => {
            await expect(adapter.steer({ promptId: randomUUID(), text: contractPrompts.steer })).rejects.toThrow();
          },
        },
      });
      const turnId = run.probe.prompts[0]?.turnId;
      expect(run.probe.steers).toEqual([{ turnId }]);
      expect(ofType(run.events, "turn.completed")).toEqual([expect.objectContaining({ turnId, status: "completed" })]);
    });

    contractCase("exit-mid-turn", "completes the open turn when the agent exits mid-turn, then ends and refuses prompts", async () => {
      // A crash is an error the room should hear about, so agent.error is allowed here.
      const run = await play(timelines.exitMidTurn, contractScenarios.exitMidTurn, { allowErrors: true });
      expect(await settlement(run.probe.ended, 1_000), "the event stream should end after agent.exited").toEqual({ status: "resolved" });
      const later = await settlement(run.adapter.sendPrompt({ promptId: randomUUID(), text: contractPrompts.second }), 1_000);
      expect(later.status, "a prompt after the agent exited should be refused").toBe("rejected");
      const exitedAt = indexOf(run.events, (event) => event.type === "agent.exited");
      expect(exitedAt).toBe(run.events.length - 1);
      const completedAt = indexOf(run.events, isCompletionOf(run.probe.prompts[0]?.turnId));
      expect(completedAt, "the open turn should complete").toBeGreaterThanOrEqual(0);
      expect(completedAt, "the open turn should complete before agent.exited").toBeLessThan(exitedAt);
    });

    contractCase("stop", "stops, ending the event stream, and stops again harmlessly", async () => {
      const run = await play(timelines.reply, contractScenarios.reply);
      // The scenario's stop step resolved and waited for the stream to end.
      expect(run.probe.hasEnded()).toBe(true);
      await expect(run.adapter.stop()).resolves.toBeUndefined();
      await expect(Promise.all([run.adapter.stop(), run.adapter.stop()])).resolves.toEqual([undefined, undefined]);
    });

    contractCase("question", timelines.question ? "asks a structured question and takes the room's answer" : "does not claim structuredQuestions, having no question timeline", async () => {
      if (!timelines.question) { await lacksCapability("structuredQuestions"); return; }
      const run = await play(timelines.question, contractScenarios.question);
      const requests = ofType(run.events, "input.requested");
      expect(requests).toHaveLength(1);
      const request = requests[0];
      const first = request?.questions[0];
      expect(first?.options.length, "the question should offer options").toBeGreaterThan(0);
      const answers = Object.fromEntries((request?.questions ?? []).map((question) => [question.id, question.options[0]?.label ?? ""]));
      const answeredAt = indexOf(run.events, (event) => event.type === "input.answered" && event.requestId === request?.requestId);
      expect(run.events[answeredAt]).toEqual({ type: "input.answered", requestId: request?.requestId, answers });
      const completedAt = indexOf(run.events, isCompletionOf(run.probe.prompts[0]?.turnId));
      expect(answeredAt).toBeLessThan(completedAt);
      expect(run.events[completedAt]).toEqual(expect.objectContaining({ status: "completed" }));
    });

    contractCase("compact", timelines.compact ? "compacts on /compact in a turn that completes" : "does not claim compaction, having no compact timeline", async () => {
      if (!timelines.compact) { await lacksCapability("compaction"); return; }
      const run = await play(timelines.compact, contractScenarios.compact);
      const turnId = run.probe.prompts[0]?.turnId;
      expect(turnId).toEqual(expect.any(String));
      expect(ofType(run.events, "turn.completed")).toEqual([expect.objectContaining({ turnId, status: "completed" })]);
    });

    for (const decision of ["accept", "decline", "cancel"] as const) {
      const titles = {
        accept: "asks the room to approve a plan, then leaves plan mode and implements it in the same turn",
        decline: "stays in plan mode when the room declines a plan",
        cancel: "ends the turn interrupted when the room stops it at the plan",
      };
      contractCase("plan-approval", timelines.plan ? titles[decision] : `does not list plan among its modes, having no plan timeline (${decision})`, async () => {
        if (!timelines.plan) {
          const run = await play(timelines.reply, contractScenarios.reply);
          expect(agentModesOf(run.probe.configuration), `${provider} lists plan, so its harness needs a plan timeline`).not.toContain("plan");
          return;
        }
        const declined = harness.planDeclined;
        if (!declined) throw new Error(`The ${provider} harness has a plan timeline but no planDeclined`);
        const run = await play(timelines.plan(decision), contractScenarios.plan(decision), {
          permissionMode: "plan",
          hooks: {
            beforeFirstApproval: async (adapter) => {
              expect(adapter.configuration().permissionMode, "plan mode until the plan is answered").toBe("plan");
              // The room's turn is still running while its plan waits.
              await expect(adapter.sendPrompt({ promptId: randomUUID(), text: contractPrompts.second })).rejects.toThrow(/active/i);
            },
            afterFirstApproval: async (adapter, requestId, answered) => {
              expect(adapter.configuration().permissionMode, "an approved plan leaves plan mode; any other answer keeps it").toBe(answered === "accept" ? "ask" : "plan");
              await expect(adapter.resolveApproval(requestId, answered)).rejects.toThrow(/no longer pending/);
            },
          },
        });
        expect(run.probe.configuration?.permissionMode).toBe("plan");
        const turnId = run.probe.prompts[0]?.turnId;
        const requests = ofType(run.events, "approval.requested");
        expect(requests).toHaveLength(1);
        expect(requests[0]?.request, "the approval should carry the plan").toEqual(expect.objectContaining({ kind: "plan", plan: contractPlan }));
        const requestId = String(requests[0]?.requestId);
        const startedAt = indexOf(run.events, (event) => event.type === "turn.started" && event.turnId === turnId);
        const requestedAt = indexOf(run.events, (event) => event.type === "approval.requested");
        const resolvedAt = indexOf(run.events, (event) => event.type === "approval.resolved");
        const completedAt = indexOf(run.events, isCompletionOf(turnId));
        expect(startedAt, "turn.started for the prompt's turn").toBeGreaterThanOrEqual(0);
        expect(requestedAt, "the plan approval inside the turn").toBeGreaterThan(startedAt);
        expect(ofType(run.events, "approval.resolved").map((resolution) => ({ requestId: String(resolution.requestId), decision: resolution.decision }))).toEqual([{ requestId, decision }]);
        expect(resolvedAt, "the answer before the turn completes").toBeLessThan(completedAt);
        // Whatever the answer, it is one room turn: started and completed once.
        expect(ofType(run.events, "turn.started").map((event) => event.turnId)).toEqual([turnId]);
        expect(ofType(run.events, "turn.completed")).toEqual([expect.objectContaining({ turnId, status: decision === "cancel" ? "interrupted" : "completed" })]);
        expect(ofType(run.events, "agent.error")).toEqual([]);
        expect(run.adapter.configuration().permissionMode).toBe(decision === "accept" ? "ask" : "plan");

        const repliesAfterAnswer = run.events.slice(resolvedAt + 1, completedAt).filter((event) => event.type === "agent.message.completed" && event.turnId === turnId);
        if (decision === "accept") expect(repliesAfterAnswer.length, "the agent should implement the plan in the same turn").toBeGreaterThan(0);
        if (decision === "decline") {
          if (declined === "continues-turn") expect(repliesAfterAnswer.length, "the agent should go on planning in the same turn").toBeGreaterThan(0);
          else expect(repliesAfterAnswer, "a declined plan should end the turn").toEqual([]);
        }
      });
    }
  });
}
