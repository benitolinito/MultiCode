/**
 * Runs the real `claude` and `codex` binaries through the MultiCode adapters
 * against the fake model APIs in fake-models.ts, in throwaway homes and
 * workspaces, with no credentials.
 *
 * Opt-in: binary tests wrap themselves in
 * `describe.skipIf(!binaryTestsEnabled() || !<binary>.available)`, so normal
 * `npm test` and CI skip them. Set MULTICODE_BINARY_TESTS=1 to run them;
 * MULTICODE_TEST_CLAUDE and MULTICODE_TEST_CODEX choose the executables.
 *
 * Test-only: not exported from the package index or reachable from any bundle.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import type { AgentAdapter, AgentEvent } from "@multicode/protocol";
import { ClaudeAgentAdapter, type ClaudeAgentAdapterOptions } from "../claude.js";
import { CodexAppServerAdapter, type CodexAppServerAdapterOptions } from "../codex.js";
import type { AgentDiagnostic } from "../diagnostics.js";
import type { FakeModelServer } from "./fake-models.js";

/** The opt-in switch for tests that spawn real agent binaries. */
export function binaryTestsEnabled(): boolean {
  return process.env.MULTICODE_BINARY_TESTS === "1";
}

export interface BinaryInfo {
  /** What to spawn: a path, or a command name looked up on PATH. */
  executable: string;
  /** `--version` output, or undefined when the binary could not be run. */
  version: string | undefined;
  available: boolean;
}

function probe(executable: string): BinaryInfo {
  const result = spawnSync(executable, ["--version"], { encoding: "utf8", timeout: 20_000 });
  const version = result.status === 0 ? result.stdout.trim().split("\n")[0] : undefined;
  return { executable, version, available: version !== undefined };
}

/**
 * The Claude Code binary the pinned SDK ships for this platform: the oldest
 * Claude Code MultiCode supports (the floor). Undefined when not installed.
 */
function sdkBundledClaudeExecutable(): string | undefined {
  const require = createRequire(import.meta.url);
  const variants = process.platform === "linux"
    ? [`${process.platform}-${process.arch}`, `${process.platform}-${process.arch}-musl`]
    : [`${process.platform}-${process.arch}`];
  for (const variant of variants) {
    try {
      const manifest = require.resolve(`@anthropic-ai/claude-agent-sdk-${variant}/package.json`);
      const binary = path.join(path.dirname(manifest), process.platform === "win32" ? "claude.exe" : "claude");
      if (existsSync(binary)) return binary;
    } catch { /* Not installed for this platform. */ }
  }
  return undefined;
}

let claudeCache: BinaryInfo | undefined;
let claudeFloorCache: BinaryInfo | undefined;
let claudeLatestCache: BinaryInfo | undefined;
let codexCache: BinaryInfo | undefined;

/** MULTICODE_TEST_CLAUDE, else the SDK's bundled binary (the floor), else `claude` on PATH. */
export function claudeBinary(): BinaryInfo {
  claudeCache ??= probe(process.env.MULTICODE_TEST_CLAUDE ?? sdkBundledClaudeExecutable() ?? "claude");
  return claudeCache;
}

/** The SDK-bundled floor binary only. */
export function claudeFloorBinary(): BinaryInfo {
  const bundled = sdkBundledClaudeExecutable();
  claudeFloorCache ??= bundled ? probe(bundled) : { executable: "", version: undefined, available: false };
  return claudeFloorCache;
}

/** The latest Claude Code the developer has: MULTICODE_TEST_CLAUDE, else `claude` on PATH. */
export function claudeLatestBinary(): BinaryInfo {
  claudeLatestCache ??= probe(process.env.MULTICODE_TEST_CLAUDE ?? "claude");
  return claudeLatestCache;
}

/** MULTICODE_TEST_CODEX, else `codex` on PATH. */
export function codexBinary(): BinaryInfo {
  codexCache ??= probe(process.env.MULTICODE_TEST_CODEX ?? "codex");
  return codexCache;
}

/** Removes everything a launcher created. Safe to call more than once. */
export type Cleanup = () => Promise<void>;

/** A temporary git repository with one commit, as a room workspace. */
export async function createTempWorkspace(files: Record<string, string> = { "README.md": "# Fake workspace\n" }): Promise<{ cwd: string; cleanup: Cleanup }> {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "multicode-binary-workspace-")));
  for (const [name, contents] of Object.entries(files)) await writeFile(path.join(cwd, name), contents);
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd, stdio: "ignore",
    env: { PATH: process.env.PATH ?? "", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Fake", GIT_AUTHOR_EMAIL: "fake@example.invalid", GIT_COMMITTER_NAME: "Fake", GIT_COMMITTER_EMAIL: "fake@example.invalid" },
  });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
  return { cwd, cleanup: () => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
}

async function tempHome(prefix: string): Promise<{ home: string; cleanup: Cleanup }> {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  // A binary can still be writing (caches, clones) as it shuts down, so retry.
  return { home, cleanup: () => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
}

/** The variables a binary needs from the host; everything else is set by the launcher. */
function minimalEnvironment(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
    LANG: "C.UTF-8",
    // Without TEMP and TMP, programs on Windows put their temporary files in the system's own folder.
    ...Object.fromEntries(["SystemRoot", "TEMP", "TMP"].flatMap((name) => process.env[name] ? [[name, process.env[name]]] : [])),
  };
}

interface LaunchedAgent<Adapter extends AgentAdapter> {
  adapter: Adapter;
  /** The throwaway home (CLAUDE_CONFIG_DIR / CODEX_HOME) the binary uses. */
  home: string;
  /** Host-local diagnostics (stderr and notices), for failure messages. */
  diagnostics: AgentDiagnostic[];
  /** Every event the adapter emitted so far; recording starts before start(). */
  events: EventRecorder;
  /** Stops the adapter and removes the home. */
  cleanup: Cleanup;
}

interface ClaudeLaunchOptions extends Omit<ClaudeAgentAdapterOptions, "environment" | "executablePath" | "queryFactory" | "onDiagnostic"> {
  /** Overrides claudeBinary(). */
  executable?: string;
  /** Extra variables, applied last. */
  environment?: NodeJS.ProcessEnv;
}

/** A ClaudeAgentAdapter that talks to `server`'s fake Messages API. */
export async function claudeAdapterAgainst(server: FakeModelServer, options: ClaudeLaunchOptions = {}): Promise<LaunchedAgent<ClaudeAgentAdapter>> {
  const { executable = claudeBinary().executable, environment, ...adapterOptions } = options;
  const { home, cleanup: removeHome } = await tempHome("multicode-claude-home-");
  const diagnostics: AgentDiagnostic[] = [];
  const adapter = new ClaudeAgentAdapter({
    ...adapterOptions,
    executablePath: executable,
    onDiagnostic: (entry) => { diagnostics.push(entry); },
    environment: {
      ...minimalEnvironment(home),
      ANTHROPIC_BASE_URL: server.url,
      ANTHROPIC_API_KEY: "sk-ant-fake",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CONFIG_DIR: home,
      ...environment,
    },
  });
  return launched(adapter, home, diagnostics, removeHome);
}

export interface CodexLaunchOptions extends Omit<CodexAppServerAdapterOptions, "environment" | "executable" | "spawnProcess" | "onDiagnostic"> {
  /** Overrides codexBinary(). */
  executable?: string;
  /** Extra variables, applied last. */
  environment?: NodeJS.ProcessEnv;
  /** Sets `model` in config.toml; otherwise Codex uses its built-in default. */
  model?: string;
  /** Feature flags merged over offlineCodexFeatures (use this, not extraConfig, for `[features]`). */
  features?: Record<string, boolean>;
  /** TOML appended to the generated config.toml, such as `[projects."..."]` trust entries. */
  extraConfig?: string;
}

/**
 * Codex features that reach beyond the model API (plugin marketplaces cloned
 * from GitHub, connectors, update checks). Off, so a binary test never
 * touches the network beyond the fake on loopback.
 */
const offlineCodexFeatures: Readonly<Record<string, boolean>> = {
  plugins: false,
  remote_plugin: false,
  plugin_sharing: false,
  recommended_plugins: false,
  apps: false,
  tool_suggest: false,
  in_app_updates: false,
  skill_mcp_dependency_install: false,
};

/** The config.toml that points Codex at the fake Responses API and turns off its own retries. */
export function fakeCodexConfig(server: FakeModelServer, options: Pick<CodexLaunchOptions, "model" | "features" | "extraConfig"> = {}): string {
  const features = { ...offlineCodexFeatures, ...options.features };
  return [
    ...(options.model ? [`model = ${JSON.stringify(options.model)}`] : []),
    `model_provider = "fake"`,
    `check_for_update_on_startup = false`,
    "",
    `[model_providers.fake]`,
    `name = "Fake Responses API"`,
    `base_url = ${JSON.stringify(`${server.url}/v1`)}`,
    `wire_api = "responses"`,
    `env_key = "FAKE_OPENAI_KEY"`,
    `request_max_retries = 0`,
    `stream_max_retries = 0`,
    "",
    `[analytics]`,
    `enabled = false`,
    "",
    `[feedback]`,
    `enabled = false`,
    "",
    `[features]`,
    ...Object.entries(features).map(([name, enabled]) => `${name} = ${enabled}`),
    "",
    ...(options.extraConfig ? [options.extraConfig] : []),
  ].join("\n");
}

/** The environment of a Codex that keeps everything of its own in `home`. */
export const codexHomeEnvironment = (home: string): NodeJS.ProcessEnv => ({ ...minimalEnvironment(home), CODEX_HOME: home, FAKE_OPENAI_KEY: "x" });

/** A CodexAppServerAdapter whose Codex uses a temp CODEX_HOME pointed at `server`'s fake Responses API. */
export async function codexAdapterAgainst(server: FakeModelServer, options: CodexLaunchOptions = {}): Promise<LaunchedAgent<CodexAppServerAdapter>> {
  const { executable = codexBinary().executable, environment, model, features, extraConfig, ...adapterOptions } = options;
  const { home, cleanup: removeHome } = await tempHome("multicode-codex-home-");
  await writeFile(path.join(home, "config.toml"), fakeCodexConfig(server, { ...(model ? { model } : {}), ...(features ? { features } : {}), ...(extraConfig ? { extraConfig } : {}) }));
  const diagnostics: AgentDiagnostic[] = [];
  const adapter = new CodexAppServerAdapter({
    ...adapterOptions,
    executable,
    onDiagnostic: (entry) => { diagnostics.push(entry); },
    environment: { ...codexHomeEnvironment(home), ...environment },
  });
  return launched(adapter, home, diagnostics, removeHome);
}

function launched<Adapter extends AgentAdapter>(adapter: Adapter, home: string, diagnostics: AgentDiagnostic[], removeHome: Cleanup): LaunchedAgent<Adapter> {
  const events = recordEvents(adapter);
  let cleaned: Promise<void> | undefined;
  return {
    adapter, home, diagnostics, events,
    cleanup: () => {
      cleaned ??= (async () => {
        await adapter.stop().catch(() => undefined);
        // Codex's stop() only signals the process, which can keep writing
        // (models_cache.json) into the home after it is removed. Wait for the
        // exit; the wait ends at once when the stream has already closed.
        await events.waitFor("agent.exited", undefined, 5_000).catch(() => undefined);
        await removeHome();
      })();
      return cleaned;
    },
  };
}

export interface EventRecorder {
  /** Every event so far, in order. */
  readonly all: AgentEvent[];
  /**
   * Resolves with the first event (already seen or still to come) matching
   * `predicate`. Rejects after `timeoutMs`, listing the events seen, or when
   * the stream ends first.
   */
  waitFor<Type extends AgentEvent["type"]>(type: Type, predicate?: (event: Extract<AgentEvent, { type: Type }>) => boolean, timeoutMs?: number): Promise<Extract<AgentEvent, { type: Type }>>;
}

/** Pumps an adapter's event stream into a list from now on. */
export function recordEvents(adapter: AgentAdapter): EventRecorder {
  const all: AgentEvent[] = [];
  const listeners = new Set<() => void>();
  let ended = false;
  void (async () => {
    // Read with next() rather than for-await, so a test never closes the adapter's queue.
    const iterator = adapter.events()[Symbol.asyncIterator]();
    for (;;) {
      const result = await iterator.next().catch(() => ({ done: true as const, value: undefined }));
      if (result.done) break;
      all.push(result.value);
      for (const listener of [...listeners]) listener();
    }
    ended = true;
    for (const listener of [...listeners]) listener();
  })();

  return {
    all,
    waitFor: (type, predicate, timeoutMs = 60_000) => new Promise((resolve, reject) => {
      type Wanted = Extract<AgentEvent, { type: typeof type }>;
      const find = () => all.find((event): event is Wanted => event.type === type && (!predicate || predicate(event as Wanted)));
      const summary = () => all.map((event) => event.type === "agent.error" ? `agent.error: ${event.message}` : event.type).join(", ");
      const check = () => {
        const found = find();
        if (found) { done(); resolve(found); return; }
        if (ended) { done(); reject(new Error(`Event stream ended before ${type}; saw: ${summary()}`)); }
      };
      const timer = setTimeout(() => { done(); reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${type}; saw: ${summary()}`)); }, timeoutMs);
      const done = () => { clearTimeout(timer); listeners.delete(check); };
      listeners.add(check);
      check();
    }),
  };
}
