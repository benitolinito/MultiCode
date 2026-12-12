import { readdirSync } from "node:fs";
import path from "node:path";
import type { AgentAdapter } from "@multicode/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeAgentAdapter } from "./claude.js";
import { CodexAppServerAdapter } from "./codex.js";
import { playClaude } from "./testing/claude-player.js";
import { playCodex } from "./testing/codex-player.js";
import { assertEventInvariants } from "./testing/invariants.js";
import { fixturesRoot } from "./testing/record.js";
import { runScenario, type Scenario, scenarios } from "./testing/scenarios.js";
import {
  type ClaudeTimeline,
  type CodexTimeline,
  normalizeEvents,
  readTimeline,
  type ReplayDirectories,
  replayDirectories,
  type ReplayPlayer,
  type Timeline,
} from "./testing/timeline.js";

/**
 * Replays every committed fixture (fixtures/<provider>/<version>/<scenario>.jsonl)
 * through the real adapter: the scenario must run to the end, the player
 * must play every entry, the provider-neutral invariants must hold, and the
 * normalized events must match <scenario>.events.json beside the fixture.
 * After a re-recording, `npx vitest run packages/agent-adapters -u` rewrites
 * those snapshots; their diff is the upgrade checklist.
 */

function fixtureFiles(): string[] {
  const files: string[] = [];
  const list = (directory: string): string[] => {
    try { return readdirSync(directory); } catch { return []; }
  };
  for (const provider of list(fixturesRoot)) {
    for (const version of list(path.join(fixturesRoot, provider))) {
      for (const file of list(path.join(fixturesRoot, provider, version))) {
        if (file.endsWith(".jsonl")) files.push(path.join(fixturesRoot, provider, version, file));
      }
    }
  }
  return files.sort();
}

const quiet = () => undefined;
const directories: ReplayDirectories[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((created) => created.cleanup()));
});

/** The thread a resuming fixture continues: Codex's thread/resume request, or Claude's session id. */
function resumedThread(timeline: Timeline): string | undefined {
  for (const entry of timeline.entries) {
    if (entry.k === "in" && entry.msg.method === "thread/resume") {
      const threadId = (entry.msg.params as { threadId?: unknown } | undefined)?.threadId;
      return typeof threadId === "string" ? threadId : undefined;
    }
    if (entry.k === "frame") {
      const sessionId = (entry.frame as { session_id?: unknown } | null)?.session_id;
      if (typeof sessionId === "string") return sessionId;
    }
  }
  return undefined;
}

function replay(timeline: Timeline, scenario: Scenario, workspace: string): { adapter: AgentAdapter; player: ReplayPlayer } {
  const resume = scenario.resumesFrom ? resumedThread(timeline) : undefined;
  if (timeline.meta.provider === "codex") {
    const player = playCodex(timeline as CodexTimeline, { workspace });
    return { adapter: new CodexAppServerAdapter({ spawnProcess: player.spawn, onDiagnostic: quiet, ...(resume ? { resumeThreadId: resume } : {}) }), player };
  }
  const player = playClaude(timeline as ClaudeTimeline, { workspace });
  return { adapter: new ClaudeAgentAdapter({ queryFactory: player.queryFactory, onDiagnostic: quiet, environment: {}, ...(resume ? { resumeSessionId: resume } : {}) }), player };
}

/** The events as snapshot text, with the replay's own directories turned back into placeholders. */
function snapshotText(events: unknown, created: ReplayDirectories): string {
  let text = `${JSON.stringify(events, null, 2)}\n`;
  for (const [value, token] of [[created.workspace, "{{workspace}}"], [created.home, "{{home}}"], [created.root, "{{tmp}}"]] as const) {
    text = text.split(JSON.stringify(value).slice(1, -1)).join(token);
  }
  return text;
}

const files = fixtureFiles();

describe("recorded fixtures replay", () => {
  if (!files.length) {
    it.skip("has no fixtures yet (run fixtures:record)", () => undefined);
    return;
  }
  for (const file of files) {
    it(path.relative(fixturesRoot, file), async () => {
      const timeline = await readTimeline(file);
      const scenario = (scenarios as Record<string, Scenario | undefined>)[timeline.meta.scenario];
      if (!scenario) throw new Error(`${file} records scenario ${timeline.meta.scenario}, which scenarios.ts does not define`);
      const created = await replayDirectories();
      directories.push(created);
      const { adapter, player } = replay(timeline, scenario, created.workspace);
      const events = await runScenario(adapter, scenario, { provider: timeline.meta.provider, cwd: created.workspace, player });
      // The player counts an unordered call (getContextUsage after a turn) as played once it answers, a turn later.
      await new Promise((resolve) => setImmediate(resolve));
      player.assertConsumed();
      assertEventInvariants(events, { stderrErrors: player.stderrTexts() });
      scenario.expect(events);
      await expect(snapshotText(normalizeEvents(events), created)).toMatchFileSnapshot(file.replace(/\.jsonl$/, ".events.json"));
    });
  }
});
