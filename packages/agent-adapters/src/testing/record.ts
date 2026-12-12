import { execFile, spawn } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { parseArgs } from "node:util";
import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import type { AgentAdapter, AgentEvent, AgentProvider, AgentStartOptions } from "@multicode/protocol";
import { ClaudeAgentAdapter, type ClaudeAgentAdapterOptions, type ClaudeQueryFactory } from "../claude.js";
import { CodexAppServerAdapter, type CodexAppServerAdapterOptions, type CodexSpawn, defaultCodexSpawn } from "../codex.js";
import { playClaude } from "./claude-player.js";
import { playCodex } from "./codex-player.js";
import { teeClaudeQueryFactory, teeCodexSpawn } from "./recorders.js";
import { runScenario, type Scenario, type ScenarioName, scenarios } from "./scenarios.js";
import { createScrubContext, isObject, type ScrubContext, scrubberVersion, scrubTimeline } from "./scrub.js";
import { syntheticFixtures } from "./synthetic/scenario-fixtures.js";
import {
  type ClaudeEntry,
  type ClaudeTimeline,
  type CodexEntry,
  type CodexTimeline,
  replayDirectories,
  type ReplayPlayer,
  serializeTimeline,
  type Timeline,
  type TimelineEntry,
  type TimelineMeta,
} from "./timeline.js";

/**
 * The fixture recorder. It runs the scenarios against a live agent through
 * the recorder tees, scrubs what they captured and writes one timeline per
 * scenario under packages/agent-adapters/fixtures/<provider>/<agentVersion>/:
 *
 *   npm run fixtures:record -w @multicode/agent-adapters -- --provider codex|claude
 *     [--scenario name|all] [--executable p] [--model m] [--effort e]
 *     [--max-budget-usd 0.50] [--attempts 3] [--force]
 *
 * It runs only on the owner's machine, with their credentials; nothing in CI
 * invokes it. `--synthetic` instead rewrites the hand-built stand-ins from
 * synthetic/scenario-fixtures.ts, through the same tees and scrubber.
 */

/** The transport a recording runs on: the real agent, or a player for synthetic fixtures and tests. */
export type RecordTransport =
  | { provider: "codex"; spawn: CodexSpawn; options?: Omit<CodexAppServerAdapterOptions, "spawnProcess" | "resumeThreadId"> }
  | { provider: "claude"; queryFactory: ClaudeQueryFactory; options?: Omit<ClaudeAgentAdapterOptions, "queryFactory" | "resumeSessionId"> };

export interface RecordScenarioOptions {
  transport: RecordTransport;
  scenario: Scenario;
  /** The workspace the adapter starts in. */
  workspace: string;
  scrub: ScrubContext;
  /** How long any one step may take; live recordings want about 120 s. */
  waitTimeoutMs?: number;
  startOptions?: Omit<AgentStartOptions, "cwd">;
  /** The thread a `resumesFrom` scenario continues. */
  resumeThreadId?: string;
  /** Written to meta.sdkVersion for Claude. */
  sdkVersion?: string;
  /** Defaults to now. */
  recordedAt?: string;
}

export interface Recording {
  timeline: Timeline;
  events: AgentEvent[];
  /** The thread the run started, for a later `resumesFrom` scenario. */
  threadId?: string;
}

const versionPattern = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/;

/** The agent version the handshake reported: Codex's initialize userAgent, or Claude's system/init claude_code_version. */
export function agentVersionOf(entries: readonly TimelineEntry[]): string | undefined {
  for (const entry of entries) {
    if (entry.k === "out" && entry.msg.method === undefined && isObject(entry.msg.result) && typeof entry.msg.result.userAgent === "string") {
      return versionPattern.exec(entry.msg.result.userAgent)?.[0];
    }
    if (entry.k === "frame" && isObject(entry.frame) && entry.frame.type === "system" && entry.frame.subtype === "init" && typeof entry.frame.claude_code_version === "string") {
      return entry.frame.claude_code_version;
    }
  }
  return undefined;
}

/**
 * Runs one scenario through the recorder tees, checks `scenario.expect`, and
 * returns the scrubbed timeline. Throws if the run or its expectations fail,
 * so the caller can retry on model variance.
 */
export async function recordScenario(options: RecordScenarioOptions): Promise<Recording> {
  const { transport, scenario } = options;
  const entries: TimelineEntry[] = [];
  let exited: (() => void) | undefined;
  const exit = new Promise<void>((resolve) => { exited = resolve; });
  const sink = (entry: TimelineEntry) => {
    entries.push(entry);
    if (entry.k === "exit") exited?.();
  };
  const adapter: AgentAdapter = transport.provider === "codex"
    ? new CodexAppServerAdapter({
      ...transport.options,
      spawnProcess: teeCodexSpawn(transport.spawn, sink),
      ...(options.resumeThreadId ? { resumeThreadId: options.resumeThreadId } : {}),
    })
    : new ClaudeAgentAdapter({
      ...transport.options,
      queryFactory: teeClaudeQueryFactory(transport.queryFactory, sink),
      ...(options.resumeThreadId ? { resumeSessionId: options.resumeThreadId } : {}),
    });
  let events: AgentEvent[];
  try {
    events = await runScenario(adapter, scenario, {
      provider: transport.provider,
      cwd: options.workspace,
      waitTimeoutMs: options.waitTimeoutMs ?? 120_000,
      ...(options.startOptions ? { startOptions: options.startOptions } : {}),
    });
  } catch (error) {
    await adapter.stop().catch(() => undefined);
    throw error;
  }
  // Codex's exit is recorded once its output has drained, just after stop() resolves; calls the adapter made
  // without waiting (getContextUsage after a turn) settle just after stop() too.
  if (transport.provider === "codex") await Promise.race([exit, new Promise((resolve) => setTimeout(resolve, 5_000).unref())]);
  else await new Promise((resolve) => setTimeout(resolve, 50));
  scenario.expect(events);
  const agentVersion = agentVersionOf(entries);
  if (!agentVersion) throw new Error(`The ${transport.provider} handshake reported no agent version`);
  const meta: TimelineMeta = {
    k: "meta",
    provider: transport.provider,
    agentVersion,
    ...(transport.provider === "claude" && options.sdkVersion ? { sdkVersion: options.sdkVersion } : {}),
    scenario: scenario.name,
    recordedAt: options.recordedAt ?? new Date().toISOString(),
    model: adapter.configuration().model ?? options.startOptions?.model ?? "default",
    scrubbed: true,
    scrubberVersion,
  };
  const raw = transport.provider === "codex"
    ? { meta: { ...meta, provider: "codex" as const }, entries: entries as CodexEntry[] }
    : { meta: { ...meta, provider: "claude" as const }, entries: entries as ClaudeEntry[] };
  const started = events.find((event) => event.type === "agent.started");
  return { timeline: scrubTimeline(raw, options.scrub), events, ...(started ? { threadId: started.threadId } : {}) };
}

/** packages/agent-adapters/fixtures, from src/testing or dist/testing alike. */
export const fixturesRoot = fileURLToPath(new URL("../../fixtures/", import.meta.url));

export function fixturePath(meta: Pick<TimelineMeta, "provider" | "agentVersion" | "scenario">): string {
  return path.join(fixturesRoot, meta.provider, meta.agentVersion, `${meta.scenario}.jsonl`);
}

const largeFixtureBytes = 256 * 1024;

async function writeFixture(timeline: Timeline, force: boolean, extraMeta: Record<string, unknown> = {}): Promise<string> {
  const file = fixturePath(timeline.meta);
  if (!force && await stat(file).then(() => true, () => false)) throw new Error(`${file} exists; pass --force to overwrite it`);
  await mkdir(path.dirname(file), { recursive: true });
  const text = serializeTimeline({ ...timeline, meta: { ...timeline.meta, ...extraMeta } } as Timeline);
  await writeFile(file, text, "utf8");
  const size = Buffer.byteLength(text);
  if (size > largeFixtureBytes) console.warn(`warning: ${path.relative(process.cwd(), file)} is ${Math.round(size / 1024)} KB; consider a shorter scenario`);
  console.log(`wrote ${path.relative(process.cwd(), file)}`);
  return file;
}

/** Rewrites the synthetic stand-in fixtures, each played through the tees and scrubbed back to placeholders. */
async function writeSyntheticFixtures(force: boolean): Promise<void> {
  for (const fixture of syntheticFixtures()) {
    const directories = await replayDirectories();
    try {
      const { timeline } = fixture;
      let player: ReplayPlayer;
      let transport: RecordTransport;
      if (timeline.meta.provider === "codex") {
        const codex = playCodex(timeline as CodexTimeline, directories);
        player = codex;
        transport = { provider: "codex", spawn: codex.spawn, options: { onDiagnostic: () => undefined } };
      } else {
        const claude = playClaude(timeline as ClaudeTimeline, directories);
        player = claude;
        transport = { provider: "claude", queryFactory: claude.queryFactory, options: { onDiagnostic: () => undefined, environment: {} } };
      }
      const recording = await recordScenario({
        transport,
        scenario: scenarios[fixture.scenario],
        workspace: directories.workspace,
        // Fixed names, so the output is the same on every machine.
        scrub: createScrubContext({ workspace: directories.workspace, home: directories.home, tmp: directories.root, username: "user", hostname: "host" }),
        waitTimeoutMs: 5_000,
        recordedAt: timeline.meta.recordedAt,
        ...(timeline.meta.sdkVersion ? { sdkVersion: timeline.meta.sdkVersion } : {}),
        ...(fixture.resumeThreadId ? { resumeThreadId: fixture.resumeThreadId } : {}),
      });
      player.assertConsumed();
      await writeFixture({ ...recording.timeline, meta: { ...recording.timeline.meta, model: timeline.meta.model } } as Timeline, force, { synthetic: true });
    } finally {
      await directories.cleanup();
    }
  }
}

const run = promisify(execFile);

/** `<root>/workspace` as a git repository with a commit of seed files. */
async function seedWorkspace(root: string): Promise<string> {
  const workspace = path.join(root, "workspace");
  await mkdir(workspace);
  await writeFile(path.join(workspace, "README.md"), "# Fixture workspace\n\nA scratch repository for MultiCode adapter recordings.\n");
  await writeFile(path.join(workspace, "a.txt"), "a\n");
  const git = (...args: string[]) => run("git", ["-c", "user.name=MultiCode Fixture", "-c", "user.email=fixture@example.com", ...args], { cwd: workspace });
  await git("init", "-q");
  await git("add", ".");
  await git("commit", "-q", "-m", "Seed");
  return workspace;
}

/**
 * A private CODEX_HOME holding only credentials, so the user's config.toml,
 * MCP servers and AGENTS.md cannot reach a recording. The tees never read it.
 */
async function codexHome(executable: string): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "multicode-codex-home-"));
  try {
    await chmod(home, 0o700);
    const apiKey = process.env.OPENAI_API_KEY;
    if (apiKey) {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(executable, ["login", "--with-api-key"], { env: { ...process.env, CODEX_HOME: home }, stdio: ["pipe", "ignore", "inherit"] });
        child.on("error", reject);
        child.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`codex login --with-api-key exited with ${String(code)}`)));
        child.stdin.end(`${apiKey}\n`);
      });
      return home;
    }
    const source = path.join(process.env.CODEX_HOME ?? path.join(homedir(), ".codex"), "auth.json");
    try {
      await copyFile(source, path.join(home, "auth.json"));
      await chmod(path.join(home, "auth.json"), 0o600);
    } catch (error) {
      throw new Error(`Set OPENAI_API_KEY, or sign in to Codex so ${source} exists (${error instanceof Error ? error.message : String(error)})`, { cause: error });
    }
    return home;
  } catch (error) {
    // The caller only removes a home it was given, so a failed setup removes its own.
    await rm(home, { recursive: true, force: true });
    throw error;
  }
}

/** Adds maxBudgetUsd to every query, so a runaway recording stops spending. */
function budgeted(factory: ClaudeQueryFactory, maxBudgetUsd: number): ClaudeQueryFactory {
  return (params) => factory({ ...params, options: { ...params.options, maxBudgetUsd } });
}

async function sdkPackageVersion(): Promise<string | undefined> {
  // The SDK's exports map has no ./package.json, so read the one beside its entry.
  const entry = createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk");
  const manifest = JSON.parse(await readFile(path.join(path.dirname(entry), "package.json"), "utf8")) as { version?: string };
  return manifest.version;
}

/** The scenarios to run, each after the scenario it resumes. */
function scenarioPlan(provider: AgentProvider, requested: string): Scenario[] {
  const all = Object.values(scenarios) as Scenario[];
  const chosen: Array<Scenario | undefined> = requested === "all" ? all.filter((scenario) => scenario.providers.includes(provider)) : [scenarios[requested as ScenarioName]];
  const known = chosen.filter((scenario): scenario is Scenario => scenario !== undefined);
  if (known.length !== chosen.length) throw new Error(`Unknown scenario ${requested}; choose one of ${Object.keys(scenarios).join(", ")} or all`);
  for (const scenario of known) if (!scenario.providers.includes(provider)) throw new Error(`Scenario ${scenario.name} does not run on ${provider}`);
  const plan: Scenario[] = [];
  for (const scenario of known) {
    const source = scenario.resumesFrom ? scenarios[scenario.resumesFrom as ScenarioName] as Scenario | undefined : undefined;
    if (source && !plan.includes(source)) plan.push(source);
    if (!plan.includes(scenario)) plan.push(scenario);
  }
  return plan;
}

async function recordLive(values: Record<string, string | boolean | undefined>): Promise<void> {
  const provider = values.provider;
  if (provider !== "codex" && provider !== "claude") throw new Error("--provider codex|claude is required");
  const requested = typeof values.scenario === "string" ? values.scenario : "all";
  const plan = scenarioPlan(provider, requested);
  const attempts = Math.max(1, Number(values.attempts ?? 3));
  const maxBudgetUsd = Number(values["max-budget-usd"] ?? 0.5);
  const executable = typeof values.executable === "string" ? values.executable : undefined;
  const startOptions = {
    ...(typeof values.model === "string" ? { model: values.model } : {}),
    ...(typeof values.effort === "string" ? { effort: values.effort } : {}),
  };
  // The workspace is given to the agent as its realpath; the scrubber also gets the form mkdtemp returned
  // (/var/... rather than /private/var/... on macOS), so either spelling becomes {{workspace}}.
  const created = await mkdtemp(path.join(tmpdir(), "multicode-record-"));
  const root = await realpath(created);
  let home: string | undefined;
  const threads = new Map<string, string>();
  let failed = false;
  try {
    const workspace = await seedWorkspace(root);
    const scrub = createScrubContext({ workspace: path.join(created, path.basename(workspace)) });
    let transport: RecordTransport;
    if (provider === "codex") {
      home = await codexHome(executable ?? "codex");
      transport = { provider, spawn: defaultCodexSpawn, options: { ...(executable ? { executable } : {}), environment: { ...process.env, CODEX_HOME: home } } };
    } else {
      transport = { provider, queryFactory: budgeted(sdkQuery, maxBudgetUsd), options: executable ? { executablePath: executable } : {} };
    }
    const sdkVersion = provider === "claude" ? await sdkPackageVersion() : undefined;
    for (const scenario of plan) {
      const resumeThreadId = scenario.resumesFrom ? threads.get(scenario.resumesFrom) : undefined;
      if (scenario.resumesFrom && !resumeThreadId) {
        console.error(`skipped ${scenario.name}: ${scenario.resumesFrom} was not recorded`);
        failed = true;
        continue;
      }
      let recording: Recording | undefined;
      for (let attempt = 1; attempt <= attempts && !recording; attempt += 1) {
        try {
          recording = await recordScenario({
            transport,
            scenario,
            workspace,
            scrub,
            startOptions,
            ...(sdkVersion ? { sdkVersion } : {}),
            ...(resumeThreadId ? { resumeThreadId } : {}),
          });
        } catch (error) {
          console.error(`${scenario.name}, attempt ${attempt} of ${attempts}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (!recording) { failed = true; continue; }
      if (recording.threadId) threads.set(scenario.name, recording.threadId);
      if (requested === "all" || scenario.name === requested) await writeFixture(recording.timeline, values.force === true);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    if (home) await rm(home, { recursive: true, force: true });
  }
  console.log([
    "",
    "Next steps:",
    "  npx vitest run packages/agent-adapters -u   (writes the .events.json snapshots)",
    "  then read every new .jsonl and .events.json in the git diff before committing them.",
  ].join("\n"));
  if (failed) process.exitCode = 1;
}

async function main(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      provider: { type: "string" },
      scenario: { type: "string", default: "all" },
      executable: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
      "max-budget-usd": { type: "string", default: "0.50" },
      attempts: { type: "string", default: "3" },
      force: { type: "boolean", default: false },
      synthetic: { type: "boolean", default: false },
    },
  });
  if (values.synthetic) await writeSyntheticFixtures(values.force);
  else await recordLive(values);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
