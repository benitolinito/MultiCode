import { randomUUID } from "node:crypto";
import type { AgentAdapter, AgentCapabilities, AgentEvent, AgentProvider, AgentStartOptions, ApprovalDecision } from "@multicode/protocol";
import type { ReplayPlayer } from "./timeline.js";

/**
 * One definition drives recording, replay and contract cases: the same
 * steps run against a live agent, a recorded timeline or a synthetic one.
 */
export type Step = (
  | { step: "start" }
  /** Sends the scenario's next prompt. */
  | { step: "prompt" }
  /** Steers the active turn with the scenario's next prompt. */
  | { step: "steer" }
  | { step: "interrupt" }
  /** Resolves the oldest approval this run has not answered, waiting for one if there is none yet. */
  | { step: "approve"; decision: ApprovalDecision }
  /** Answers the oldest open question with each question's first option, or cancels it with null. */
  | { step: "answer"; answer: "firstOption" | null }
  /** Waits for the next matching event after the previous waitFor's match. */
  | { step: "waitFor"; type: AgentEvent["type"]; predicate?: (event: AgentEvent) => boolean }
  /** Stops the adapter and waits for its event stream to end. */
  | { step: "stop" }
) & {
  /** Run this step only for one provider (for example, Claude asks before every shell command and Codex does not). */
  only?: AgentProvider;
};

export interface Scenario {
  name: string;
  providers: readonly AgentProvider[];
  /** Capabilities the adapter must report; checked after start. */
  requires?: Array<keyof AgentCapabilities>;
  /** Texts for the prompt and steer steps, used in order. */
  prompts: readonly string[];
  steps: readonly Step[];
  /** This scenario runs in an adapter resuming the thread a run of the named scenario recorded. */
  resumesFrom?: string;
  /** Throws if the events do not show what the scenario is for. runScenario does not call it. */
  expect(events: readonly AgentEvent[]): void;
}

export const step = {
  start: (): Step => ({ step: "start" }),
  prompt: (): Step => ({ step: "prompt" }),
  steer: (): Step => ({ step: "steer" }),
  interrupt: (): Step => ({ step: "interrupt" }),
  approve: (decision: ApprovalDecision, only?: AgentProvider): Step => ({ step: "approve", decision, ...(only ? { only } : {}) }),
  answer: (answer: "firstOption" | null): Step => ({ step: "answer", answer }),
  waitFor: <T extends AgentEvent["type"]>(type: T, predicate?: (event: Extract<AgentEvent, { type: T }>) => boolean): Step => ({
    step: "waitFor",
    type,
    ...(predicate ? { predicate: (event: AgentEvent) => predicate(event as Extract<AgentEvent, { type: T }>) } : {}),
  }),
  stop: (): Step => ({ step: "stop" }),
};

export function describeStep(value: Step): string {
  switch (value.step) {
    case "approve": return `approve(${value.decision})`;
    case "answer": return `answer(${value.answer ?? "null"})`;
    case "waitFor": return `waitFor(${value.type}${value.predicate ? ", predicate" : ""})`;
    default: return value.step;
  }
}

export interface RunScenarioOptions {
  provider: AgentProvider;
  /** The workspace the adapter starts in. */
  cwd: string;
  /** How long any one step may take. Defaults to 5 s; a live recording wants about 120 s. */
  waitTimeoutMs?: number;
  /** The replay player, so a mismatch fails the run at once and a timeout names its cursor. */
  player?: ReplayPlayer;
  startOptions?: Omit<AgentStartOptions, "cwd">;
}

/**
 * Runs a scenario's steps against an adapter and returns every event it
 * emitted. It is the only reader of adapter.events(). A step that throws,
 * times out, or meets a player mismatch fails the run with the step, the
 * player's cursor and the last 10 events.
 */
export async function runScenario(adapter: AgentAdapter, scenario: Scenario, options: RunScenarioOptions): Promise<AgentEvent[]> {
  if (!scenario.providers.includes(options.provider)) throw new Error(`Scenario ${scenario.name} does not run on ${options.provider}`);
  const timeoutMs = options.waitTimeoutMs ?? 5_000;
  const events: AgentEvent[] = [];
  const listeners = new Set<() => void>();
  let streamEnded = false;
  let streamError: Error | undefined;
  const changed = () => { for (const listener of [...listeners]) listener(); };
  const pump = (async () => {
    try { for await (const event of adapter.events()) { events.push(event); changed(); } }
    catch (error) { streamError = error instanceof Error ? error : new Error(String(error)); }
    finally { streamEnded = true; changed(); }
  })();

  /** Resolves once `check` returns a value; rejects if the stream ends first. */
  const until = <T>(check: () => T | undefined, what: string): Promise<T> => new Promise((resolve, reject) => {
    const test = () => {
      const value = check();
      if (value !== undefined) { listeners.delete(test); resolve(value); return; }
      if (streamEnded) { listeners.delete(test); reject(streamError ?? new Error(`The event stream ended before ${what}`)); }
    };
    listeners.add(test);
    test();
  });

  let waitCursor = 0;
  let promptIndex = 0;
  const answeredApprovals = new Set<string>();
  const answeredInputs = new Set<string>();
  const nextPrompt = (): string => {
    const text = scenario.prompts[promptIndex];
    if (text === undefined) throw new Error(`Scenario ${scenario.name} has no prompt ${promptIndex + 1}`);
    promptIndex += 1;
    return text;
  };

  const runStep = async (current: Step): Promise<void> => {
    switch (current.step) {
      case "start": {
        await adapter.start({ ...options.startOptions, cwd: options.cwd });
        const capabilities = adapter.configuration().capabilities;
        const missing = (scenario.requires ?? []).filter((capability) => !capabilities[capability]);
        if (missing.length) throw new Error(`Scenario ${scenario.name} requires ${missing.join(", ")}`);
        return;
      }
      case "prompt": await adapter.sendPrompt({ promptId: randomUUID(), text: nextPrompt() }); return;
      case "steer": await adapter.steer({ promptId: randomUUID(), text: nextPrompt() }); return;
      case "interrupt": await adapter.interrupt(); return;
      case "approve": {
        const request = await until(() => {
          const resolved = new Set(events.flatMap((event) => event.type === "approval.resolved" ? [String(event.requestId)] : []));
          for (const event of events) {
            if (event.type !== "approval.requested") continue;
            const id = String(event.requestId);
            if (!answeredApprovals.has(id) && !resolved.has(id)) return event;
          }
          return undefined;
        }, "an approval was requested");
        answeredApprovals.add(String(request.requestId));
        await adapter.resolveApproval(request.requestId, current.decision);
        return;
      }
      case "answer": {
        const request = await until(() => {
          const settled = new Set(events.flatMap((event) => event.type === "input.answered" || event.type === "input.cancelled" ? [event.requestId] : []));
          return events.find((event): event is Extract<AgentEvent, { type: "input.requested" }> =>
            event.type === "input.requested" && !answeredInputs.has(event.requestId) && !settled.has(event.requestId));
        }, "a question was asked");
        answeredInputs.add(request.requestId);
        const answers = current.answer === null ? null : Object.fromEntries(request.questions.map((question) => [question.id, question.options[0]?.label ?? ""]));
        await adapter.resolveInput(request.requestId, answers);
        return;
      }
      case "waitFor": {
        const index = await until(() => {
          for (let candidate = waitCursor; candidate < events.length; candidate += 1) {
            const event = events[candidate];
            if (event?.type === current.type && (!current.predicate || current.predicate(event))) return candidate;
          }
          return undefined;
        }, `${current.type} arrived`);
        waitCursor = index + 1;
        return;
      }
      case "stop":
        await adapter.stop();
        await until(() => streamEnded ? true : undefined, "it ended");
        return;
    }
  };

  const context = (index: number, current: Step): string => {
    const player = options.player;
    const cursor = player ? `; player at entry ${player.cursor()} of ${player.entryCount}` : "";
    const recent = events.slice(-10).map((event) => `  ${JSON.stringify(event)}`);
    return `Scenario ${scenario.name} (${options.provider}) step ${index + 1} ${describeStep(current)}${cursor}; last events:\n${recent.join("\n") || "  (none)"}`;
  };

  try {
    for (const [index, current] of scenario.steps.entries()) {
      if (current.only && current.only !== options.provider) continue;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        runStep(current).then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error : new Error(String(error)) })),
        new Promise<{ ok: false; error: Error }>((resolve) => { timer = setTimeout(() => resolve({ ok: false, error: new Error(`timed out after ${timeoutMs} ms`) }), timeoutMs); }),
        ...(options.player ? [options.player.whenFailed().then((error) => ({ ok: false as const, error }))] : []),
      ]);
      clearTimeout(timer);
      if (!outcome.ok) throw new Error(`${context(index, current)}\n${outcome.error.message}`, { cause: outcome.error });
    }
    const failure = options.player?.failure();
    if (failure) throw failure;
    return [...events];
  } finally {
    listeners.clear();
    if (streamEnded) await pump;
  }
}

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function completions(events: readonly AgentEvent[]): Array<Extract<AgentEvent, { type: "turn.completed" }>> {
  return events.filter((event): event is Extract<AgentEvent, { type: "turn.completed" }> => event.type === "turn.completed");
}

function replyText(events: readonly AgentEvent[]): string {
  return events.flatMap((event) => event.type === "agent.message.completed" ? [event.text] : []).join("\n");
}

function decisions(events: readonly AgentEvent[]): ApprovalDecision[] {
  return events.flatMap((event) => event.type === "approval.resolved" ? [event.decision] : []);
}

/** Codex runs workspace commands in its sandbox without asking, so approval scenarios write outside the workspace. */
const outsideCommand = "mkdir -p ../multicode-fixture-outside && touch ../multicode-fixture-outside/approved.txt";

export const scenarios = {
  reply: {
    name: "reply",
    providers: ["codex", "claude"],
    prompts: ["Reply with exactly the word pong and nothing else."],
    steps: [step.start(), step.prompt(), step.waitFor("turn.completed"), step.stop()],
    expect(events) {
      check(/pong/i.test(replyText(events)), "the reply should say pong");
      check(completions(events).length === 1 && completions(events)[0]?.status === "completed", "exactly one turn should complete");
    },
  },
  "command-approved": {
    name: "command-approved",
    providers: ["codex", "claude"],
    requires: ["approvals"],
    prompts: [`Run exactly this shell command and nothing else, then reply with the word done: ${outsideCommand}`],
    steps: [step.start(), step.prompt(), step.approve("accept"), step.waitFor("turn.completed"), step.stop()],
    expect(events) {
      check(decisions(events).includes("accept"), "the approval should be accepted");
      check(events.some((event) => event.type === "command.exited" || event.type === "tool.completed"), "the command should run");
      check(completions(events).length === 1, "exactly one turn should complete");
    },
  },
  "command-declined": {
    name: "command-declined",
    providers: ["codex", "claude"],
    requires: ["approvals"],
    prompts: [`Run exactly this shell command and nothing else. If it is declined, do not retry it; reply with the word declined: ${outsideCommand}`],
    steps: [step.start(), step.prompt(), step.approve("decline"), step.waitFor("turn.completed"), step.stop()],
    expect(events) {
      check(decisions(events)[0] === "decline", "the first approval should be declined");
      check(completions(events).length === 1, "exactly one turn should complete");
    },
  },
  "interrupt-running-command": {
    name: "interrupt-running-command",
    providers: ["codex", "claude"],
    requires: ["interruption"],
    prompts: ["Run exactly this shell command and nothing else: sleep 30"],
    steps: [step.start(), step.prompt(), step.approve("accept", "claude"), step.waitFor("command.started"), step.interrupt(), step.waitFor("turn.completed"), step.stop()],
    expect(events) {
      check(completions(events)[0]?.status === "interrupted", "the turn should end interrupted");
    },
  },
  steer: {
    name: "steer",
    providers: ["codex", "claude"],
    requires: ["steering"],
    prompts: ["Count slowly from 1 to 200, one number per line.", "Stop counting and reply with only the word steered."],
    steps: [step.start(), step.prompt(), step.waitFor("agent.message.delta"), step.steer(), step.waitFor("turn.completed"), step.stop()],
    expect(events) {
      check(completions(events).length === 1, "a steered turn should complete exactly once");
      check(/steered/i.test(replyText(events)), "the reply should follow the steer");
    },
  },
  "approval-then-interrupt": {
    name: "approval-then-interrupt",
    providers: ["codex", "claude"],
    requires: ["approvals", "interruption"],
    prompts: [`Run exactly this shell command and nothing else: ${outsideCommand}`],
    steps: [step.start(), step.prompt(), step.waitFor("approval.requested"), step.interrupt(), step.waitFor("turn.completed"), step.stop()],
    expect(events) {
      check(events.some((event) => event.type === "approval.requested"), "an approval should be requested");
      check(completions(events)[0]?.status === "interrupted", "the turn should end interrupted");
    },
  },
  compact: {
    name: "compact",
    providers: ["codex", "claude"],
    requires: ["compaction"],
    prompts: ["Reply with exactly the word pong and nothing else.", "/compact"],
    steps: [step.start(), step.prompt(), step.waitFor("turn.completed"), step.prompt(), step.waitFor("turn.completed"), step.stop()],
    expect(events) {
      check(completions(events).length === 2, "the reply and the compaction should each complete a turn");
    },
  },
  question: {
    name: "question",
    providers: ["claude"],
    requires: ["structuredQuestions"],
    prompts: ["Use the AskUserQuestion tool to ask me whether I prefer tabs or spaces, with exactly the options Tabs and Spaces. Then reply with only my choice."],
    steps: [step.start(), step.prompt(), step.answer("firstOption"), step.waitFor("turn.completed"), step.stop()],
    expect(events) {
      check(events.some((event) => event.type === "input.answered"), "the question should be answered");
      check(/tabs/i.test(replyText(events)), "the reply should give the chosen option");
    },
  },
  resume: {
    name: "resume",
    providers: ["codex", "claude"],
    resumesFrom: "reply",
    prompts: ["Which single word did you reply with in your previous message? Reply with only that word."],
    steps: [step.start(), step.prompt(), step.waitFor("turn.completed"), step.stop()],
    expect(events) {
      check(/pong/i.test(replyText(events)), "the resumed thread should remember its earlier reply");
    },
  },
} satisfies Record<string, Scenario>;

export type ScenarioName = keyof typeof scenarios;
