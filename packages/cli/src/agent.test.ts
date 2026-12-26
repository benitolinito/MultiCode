import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentAdapter, AgentConfig, RoomParticipant, SessionStatusEvent } from "@multicode/protocol";
import { createAgentAdapter } from "@multicode/agent-adapters";
import { type AgentLaunchOptions, type LaunchNotices, adapterFor, installedAgents, agentConfigChanged, launchedClaudeSandbox, agentPolicyOptions, changeAgentMode, claudeSteering, claudeSteeringVariable, defaultAgentMode, denyUnsupportedStructuredInput, chooseHostAgent, preflightAgentAuthentication, legacyModeNotice, mcpServerCommand, rememberAgentSession, resolveAgentMode, resolveExecutable, startAgentVersionWarning } from "./agent.js";
import { type LastAgentSession, readLastAgentConversation } from "./agent-session.js";
import { agentLogPath } from "./agent-log.js";
import { codexSandboxCheck } from "./doctor.js";
import { launchOptions } from "./room/resume.js";
import type { SavedRoom } from "./room/room-state.js";

const previousHome = process.env.HOME;
afterEach(() => {
  vi.unstubAllEnvs();
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
});

async function eventually(read: () => Promise<string>, done: (contents: string) => boolean): Promise<string> {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    const contents = await read().catch(() => "");
    if (done(contents)) return contents;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return read();
}

describe.skipIf(process.platform === "win32")("adapterFor", () => {
  it("sends the agent's stderr to the host's agent log, labelled with the room, and keeps it out of the room", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "multicode-agent-home-"));
    process.env.HOME = home;
    const executable = path.join(home, "codex");
    await writeFile(executable, "#!/bin/sh\necho 'error: failed to load config.toml' >&2\nexit 1\n");
    await chmod(executable, 0o755);

    const adapter = await adapterFor({ agent: "codex", agentExecutable: executable }, { roomId: "room42" });
    const events: string[] = [];
    const reading = (async () => { for await (const event of adapter.events()) events.push(event.type); })();
    await expect(adapter.start({ cwd: home })).rejects.toThrow(/Codex exited with code 1\nCodex output:\nerror: failed to load config.toml/);
    await reading;
    expect(events).toEqual(["agent.exited"]);

    // Codex exited before initialize with MultiCode's permission profile, so it ran once more without it.
    const log = await eventually(
      () => readFile(agentLogPath(path.join(home, ".multicode")), "utf8"),
      (contents) => contents.includes("Sandbox partial") && contents.split("error: failed to load config.toml").length > 2,
    );
    const lines = log.trimEnd().split("\n");
    expect(lines.every((line) => /^\S+Z \[codex room42\] /.test(line))).toBe(true);
    expect(lines.filter((line) => line.endsWith("] error: failed to load config.toml"))).toHaveLength(2);
    expect(lines.some((line) => line.includes("Sandbox partial: Codex did not start with MultiCode's permission profile"))).toBe(true);
    await adapter.stop();
  });
});

describe("agentConfigChanged", () => {
  it("is true once per change of the agent's mode or model", () => {
    const config = { provider: "claude", displayName: "Claude", models: [], capabilities: {}, permissionMode: "plan", model: "claude-a" } as unknown as AgentConfig;
    const adapter = { configuration: () => config } as unknown as AgentAdapter;
    expect(agentConfigChanged(adapter)).toBe(true);
    expect(agentConfigChanged(adapter)).toBe(false);
    config.permissionMode = "ask";
    expect(agentConfigChanged(adapter)).toBe(true);
    config.model = "claude-b";
    expect(agentConfigChanged(adapter)).toBe(true);
    expect(agentConfigChanged(adapter)).toBe(false);
  });

  it("is true when policy enforcement drops to partial, as when Claude's sandbox turns out unavailable", () => {
    const config = { provider: "claude", displayName: "Claude", models: [], capabilities: {}, permissionMode: "ask", policy: { version: 1, enforcement: "full", withoutApproval: [], alwaysAsks: [], neverAllowed: [] } } as unknown as AgentConfig;
    const adapter = { configuration: () => config } as unknown as AgentAdapter;
    expect(agentConfigChanged(adapter)).toBe(true);
    expect(agentConfigChanged(adapter)).toBe(false);
    config.policy = { ...config.policy!, enforcement: "partial" };
    expect(agentConfigChanged(adapter)).toBe(true);
    expect(agentConfigChanged(adapter)).toBe(false);
  });
});

function fakeAdapter(provider: "claude" | "codex", modes: boolean): AgentAdapter & { modes: string[] } {
  const config = { provider, displayName: provider === "claude" ? "Claude" : "Codex", models: [], capabilities: {}, ...(modes ? { permissionMode: "ask" } : {}) } as unknown as AgentConfig;
  const modesSet: string[] = [];
  return {
    provider,
    modes: modesSet,
    configuration: () => config,
    ...(modes ? { setPermissionMode: async (mode: NonNullable<AgentConfig["permissionMode"]>) => { modesSet.push(mode); config.permissionMode = mode; } } : {}),
  } as unknown as AgentAdapter & { modes: string[] };
}

describe("changeAgentMode", () => {
  it("refuses an agent without runtime approval modes", async () => {
    const publish = vi.fn();
    await expect(changeAgentMode(fakeAdapter("codex", false), "plan", publish)).rejects.toThrow("Codex does not support approval modes");
    expect(publish).not.toHaveBeenCalled();
  });

  it("sets the mode through the adapter, records it as published and republishes", async () => {
    const adapter = fakeAdapter("claude", true);
    agentConfigChanged(adapter);
    const publish = vi.fn();
    await expect(changeAgentMode(adapter, "bogus", publish)).rejects.toThrow("Mode must be ask, auto-edit, or plan");
    await expect(changeAgentMode(adapter, "plan", publish)).resolves.toEqual({ mode: "plan" });
    expect(adapter.modes).toEqual(["plan"]);
    expect(publish).toHaveBeenCalledOnce();
    expect(agentConfigChanged(adapter)).toBe(false);
    // An agent that lists no modes takes ask, auto-edit and plan only.
    await expect(changeAgentMode(adapter, "sandboxed", publish)).rejects.toThrow("Claude has no sandboxed mode; use ask, auto-edit, plan");
    expect(adapter.modes).toEqual(["plan"]);
  });

  it("reports the mode the agent says is in effect, not the one asked for", async () => {
    const adapter = fakeAdapter("claude", true);
    // As when Claude Code keeps plan mode after auto-edit is asked for.
    adapter.setPermissionMode = async (mode) => { adapter.modes.push(mode); };
    const config = adapter.configuration();
    adapter.configuration = () => ({ ...config, permissionMode: "plan" });
    await expect(changeAgentMode(adapter, "auto-edit", vi.fn())).resolves.toEqual({ mode: "plan" });
    expect(adapter.modes).toEqual(["auto-edit"]);
  });

  it("changes a Codex room's mode, sandboxed included", async () => {
    const adapter = createAgentAdapter({ provider: "codex" });
    const publish = vi.fn();
    expect(adapter.configuration().permissionMode).toBe("sandboxed");
    await expect(changeAgentMode(adapter, "auto-edit", publish)).resolves.toEqual({ mode: "auto-edit" });
    expect(adapter.configuration().permissionMode).toBe("auto-edit");
    await expect(changeAgentMode(adapter, "sandboxed", publish)).resolves.toEqual({ mode: "sandboxed" });
    expect(adapter.configuration()).toMatchObject({ permissionMode: "sandboxed", permissionModes: ["sandboxed", "ask", "auto-edit", "plan"] });
    expect(publish).toHaveBeenCalledTimes(2);
  });
});

describe("defaultAgentMode", () => {
  it("is ask for Claude and sandboxed for Codex, as each adapter and the extension's setting start", () => {
    expect(defaultAgentMode("claude")).toBe("ask");
    expect(defaultAgentMode("codex")).toBe("sandboxed");
    expect(createAgentAdapter({ provider: "codex" }).configuration().permissionMode).toBe(defaultAgentMode("codex"));
    expect(createAgentAdapter({ provider: "codex", permissionMode: "plan" }).configuration().permissionMode).toBe("plan");
    expect(() => createAgentAdapter({ provider: "claude", permissionMode: "sandboxed" })).toThrow("Claude has no sandboxed mode");
  });

  it("matches the multicode.codexMode and multicode.claudeMode defaults in the VS Code extension", async () => {
    const manifest = JSON.parse(await readFile(path.resolve(import.meta.dirname, "../../../apps/vscode/package.json"), "utf8")) as { contributes: { configuration: { properties: Record<string, { default?: unknown }> } } };
    expect(manifest.contributes.configuration.properties["multicode.codexMode"]?.default).toBe(defaultAgentMode("codex"));
    expect(manifest.contributes.configuration.properties["multicode.claudeMode"]?.default).toBe(defaultAgentMode("claude"));
  });

  it("names the mode a resumed room now runs in, once, as a persistent notice", () => {
    expect(legacyModeNotice("thr_1", "Codex", "sandboxed")).toEqual({ type: "agent.status", threadId: "thr_1", kind: "mode", text: "Codex now uses sandboxed mode; the host can change it with /mode" });
  });
});

describe("rememberAgentSession", () => {
  it("records the conversation under the adapter's provider", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "multicode-remember-"));
    // os.homedir() reads USERPROFILE on Windows and HOME elsewhere.
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    await rememberAgentSession(fakeAdapter("codex", false), "thr_remembered");
    expect((await readLastAgentConversation("codex", process.cwd(), path.join(home, ".multicode")))?.sessionId).toBe("thr_remembered");
    expect((await readLastAgentConversation("claude", process.cwd(), path.join(home, ".multicode")))?.sessionId).toBeUndefined();
  });
});

describe("resolveAgentMode", () => {
  it("takes --agent-mode or its Claude alias, and agrees when both say the same", () => {
    expect(resolveAgentMode({ agent: "claude" })).toBeUndefined();
    expect(resolveAgentMode({ agent: "claude", agentMode: "plan" })).toBe("plan");
    expect(resolveAgentMode({ agent: "claude", claudeMode: "auto-edit" })).toBe("auto-edit");
    expect(resolveAgentMode({ agent: "claude", agentMode: "plan", claudeMode: "plan" })).toBe("plan");
    expect(resolveAgentMode({ agent: "codex" })).toBeUndefined();
  });

  it("shares MCP servers in Claude and Codex rooms, by plain names", () => {
    expect(resolveAgentMode({ agent: "claude", mcpServer: ["docs"] })).toBeUndefined();
    expect(resolveAgentMode({ agent: "codex", mcpServer: ["docs"] })).toBeUndefined();
    expect(() => resolveAgentMode({ agent: "claude", mcpServer: ["not a name"] })).toThrow(/isn't an MCP server name/);
    expect(() => resolveAgentMode({ agent: "codex", mcpServer: ["not a name"] })).toThrow(/isn't an MCP server name/);
  });

  it("starts a Codex room's shared MCP servers through this CLI's mcp-filter command", () => {
    // Never this process's Node flags: a loader they name would resolve from the room's workspace, where Codex starts the filter.
    expect(mcpServerCommand("mcp-filter", "/usr/bin/node", "/opt/multicode/cli.mjs")).toEqual({ command: "/usr/bin/node", args: ["/opt/multicode/cli.mjs", "mcp-filter", "--"] });
    // Run from source (tsx), the filter is the build beside it, and there must be one.
    const built = path.resolve("/src/multicode/packages/cli/dist/index.js");
    expect(mcpServerCommand("mcp-filter", "/usr/bin/node", path.resolve("/src/multicode/packages/cli/src/index.ts"), (file) => file === built)).toEqual({ command: "/usr/bin/node", args: [built, "mcp-filter", "--"] });
    expect(() => mcpServerCommand("mcp-filter", "/usr/bin/node", path.resolve("/src/multicode/packages/cli/src/index.ts"), () => false)).toThrow(/build the CLI first/);
    expect(() => mcpServerCommand("mcp-filter", "/usr/bin/node", "")).toThrow(/can't tell where its own CLI is/);
    expect(() => mcpServerCommand("mcp-filter", "/usr/bin/node", "cli.mjs")).toThrow(/can't tell where its own CLI is/);
  });

  it("lets only Claude rooms run project commands, by plain names", () => {
    expect(resolveAgentMode({ agent: "claude", claudeCommand: ["review", "release"] })).toBeUndefined();
    expect(() => resolveAgentMode({ agent: "codex", claudeCommand: ["review"] })).toThrow(/--claude-command requires --agent claude/);
    expect(() => resolveAgentMode({ agent: "claude", claudeCommand: ["../review"] })).toThrow(/isn't a command name/);
    expect(() => resolveAgentMode({ agent: "claude", claudeCommand: ["compact"] })).toThrow(/one of MultiCode's own room commands/);
  });

  it("rejects conflicting, unknown and unsupported modes", () => {
    expect(() => resolveAgentMode({ agent: "claude", agentMode: "plan", claudeMode: "ask" })).toThrow(/disagree/);
    expect(() => resolveAgentMode({ agent: "claude", agentMode: "bypass" })).toThrow("Mode must be ask, auto-edit, or plan");
    expect(() => resolveAgentMode({ agent: "codex", claudeMode: "ask" })).toThrow("--claude-mode, --claude-project-settings, --claude-sandbox and --claude-sandbox-allow-domain require --agent claude");
    expect(() => resolveAgentMode({ agent: "codex", claudeProjectSettings: true })).toThrow(/require --agent claude/);
    expect(() => resolveAgentMode({ agent: "codex", claudeSandbox: true })).toThrow(/require --agent claude/);
    expect(resolveAgentMode({ agent: "claude", claudeSandbox: true })).toBeUndefined();
    expect(() => resolveAgentMode({ agent: "codex", claudeSandboxAllowDomain: ["example.com"] })).toThrow(/require --agent claude/);
    expect(() => resolveAgentMode({ agent: "claude", claudeSandboxAllowDomain: ["example.com"] })).toThrow("--claude-sandbox-allow-domain requires --claude-sandbox");
    // --no-claude-sandbox is not asking for the sandbox, so any agent takes it, but never with an allowlist.
    expect(resolveAgentMode({ agent: "codex", claudeSandbox: false })).toBeUndefined();
    expect(resolveAgentMode({ agent: "claude", claudeSandbox: false })).toBeUndefined();
    expect(() => resolveAgentMode({ agent: "claude", claudeSandbox: false, claudeSandboxAllowDomain: ["example.com"] })).toThrow("--no-claude-sandbox turns the sandbox off, so it can't take --claude-sandbox-allow-domain; pass one or the other");
    expect(() => resolveAgentMode({ agent: "claude", claudeSandbox: true, claudeSandboxAllowDomain: ["https://example.com"] })).toThrow(/Invalid sandbox domain "https:\/\/example\.com": give the host name, not a URL/);
    expect(resolveAgentMode({ agent: "claude", claudeSandbox: true, claudeSandboxAllowDomain: ["example.com"] })).toBeUndefined();
    // An empty list (commander's default for a repeatable flag) is no flag.
    expect(resolveAgentMode({ agent: "codex", claudeSandboxAllowDomain: [] })).toBeUndefined();
    expect(() => resolveAgentMode({ agent: "claude", agentMode: "sandboxed" })).toThrow("Only Codex rooms have a sandboxed mode");
    expect(() => resolveAgentMode({ agent: "claude", claudeMode: "sandboxed" })).toThrow("Only Codex rooms have a sandboxed mode");
  });

  it("takes every Codex mode, sandboxed included", () => {
    for (const mode of ["sandboxed", "ask", "auto-edit", "plan"]) expect(resolveAgentMode({ agent: "codex", agentMode: mode })).toBe(mode);
  });
});

describe("claudeSteering", () => {
  it("injects only when the host opts in, and otherwise interrupts and resends", () => {
    expect(claudeSteering({})).toBe("interrupt");
    expect(claudeSteering({ [claudeSteeringVariable]: "inject" })).toBe("inject");
    expect(claudeSteering({ [claudeSteeringVariable]: " Inject " })).toBe("inject");
    expect(claudeSteering({ [claudeSteeringVariable]: "interrupt" })).toBe("interrupt");
    expect(claudeSteering({ [claudeSteeringVariable]: "yes" })).toBe("interrupt");
  });

  describe.skipIf(process.platform === "win32")("adapterFor", () => {
    const previous = process.env[claudeSteeringVariable];
    afterEach(() => {
      if (previous === undefined) delete process.env[claudeSteeringVariable];
      else process.env[claudeSteeringVariable] = previous;
    });

    /**
     * Starts Claude through a stand-in binary that records its arguments and
     * the initialize request it reads, then exits; returns them, the adapter's configuration after the start, and
     * the sandbox notices. `record` is this workspace's conversation record
     * beforehand, as written; `remember` records a conversation with the
     * adapter afterwards, returned as `recorded`.
     */
    async function claudeStart(launch: Partial<AgentLaunchOptions> = {}, setup: { record?: unknown; remember?: string } = {}): Promise<{ args: string; config: AgentConfig; notices: { info: string[]; warn: string[] }; launched: Pick<AgentLaunchOptions, "claudeSandbox" | "claudeSandboxAllowDomain">; recorded?: LastAgentSession }> {
      const home = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-claude-steering-")));
      process.env.HOME = home;
      const data = path.join(home, ".multicode");
      if (setup.record !== undefined) {
        const directory = path.join(data, "claude-sessions");
        await mkdir(directory, { recursive: true });
        await writeFile(path.join(directory, `${createHash("sha256").update(await realpath(process.cwd())).digest("hex")}.json`), JSON.stringify(setup.record));
      }
      const executable = path.join(home, "claude");
      // Its settings come over stdin, in the SDK's initialize request (settingsDelivery), so that is recorded too.
      await writeFile(executable, `#!/bin/sh\necho "$@" > "${path.join(home, "arguments")}"\nhead -n 1 >> "${path.join(home, "arguments")}"\nexit 1\n`);
      await chmod(executable, 0o755);
      // On Linux the adapter first tries bubblewrap, and leaves the sandbox settings out where it can't nest (stock
      // Ubuntu 26.04, as on CI's runners): a stand-in that always works keeps these tests about a host where it can.
      await writeFile(path.join(home, "bwrap"), "#!/bin/sh\nexit 0\n");
      await chmod(path.join(home, "bwrap"), 0o755);
      vi.stubEnv("PATH", `${home}${path.delimiter}${process.env.PATH ?? ""}`);
      const notices = { info: [] as string[], warn: [] as string[] };
      const sink: LaunchNotices = { info: (line) => notices.info.push(line), warn: (line) => notices.warn.push(line) };
      const adapter = await adapterFor({ ...launch, agent: "claude", agentExecutable: executable, claudeAuth: "api-key" }, {}, sink);
      await expect(adapter.start({ cwd: home })).rejects.toThrow();
      const config = adapter.configuration();
      let recorded: LastAgentSession | undefined;
      if (setup.remember) {
        await rememberAgentSession(adapter, setup.remember);
        recorded = await readLastAgentConversation("claude", process.cwd(), data);
      }
      await adapter.stop();
      // What a paused room saves; `launch` is what a stand-in adapter would fall back to.
      const launched = launchedClaudeSandbox(adapter, { claudeSandbox: true, claudeSandboxAllowDomain: ["stand-in.example"] });
      return { args: await readFile(path.join(home, "arguments"), "utf8"), config, notices, launched, ...(recorded ? { recorded } : {}) };
    }

    const resumedId = "00000000-0000-4000-8000-0000000000aa";
    const pausedId = "00000000-0000-4000-8000-0000000000bb";
    const claudeArguments = async (launch: Partial<AgentLaunchOptions> = {}) => (await claudeStart(launch)).args;

    it("passes MULTICODE_CLAUDE_STEERING=inject to the Claude adapter", async () => {
      process.env[claudeSteeringVariable] = "inject";
      expect(await claudeArguments()).toContain("--replay-user-messages");
    });

    it("leaves Claude's arguments as before by default", async () => {
      delete process.env[claudeSteeringVariable];
      const args = await claudeArguments();
      expect(args).not.toContain("--replay-user-messages");
      expect(args).not.toContain("sandbox");
    });

    it("passes --claude-sandbox to Claude Code as its sandbox settings, denying reads of ~/.multicode", async () => {
      delete process.env[claudeSteeringVariable];
      const args = await claudeArguments({ claudeSandbox: true });
      expect(args).toContain("\"sandbox\"");
      expect(args).toContain("\"autoAllowBashIfSandboxed\":false");
      expect(args).toMatch(/"denyRead":\[[^\]]*\.multicode/);
      expect(args).toContain("\"network\":{\"allowedDomains\":[],\"strictAllowlist\":true");
    });

    it("passes --claude-sandbox-allow-domain to Claude Code as the sandbox's only allowed domains", async () => {
      delete process.env[claudeSteeringVariable];
      const args = await claudeArguments({ claudeSandbox: true, claudeSandboxAllowDomain: ["Registry.npmjs.org", "*.example.com"] });
      expect(args).toContain("\"network\":{\"allowedDomains\":[\"registry.npmjs.org\",\"*.example.com\"],\"strictAllowlist\":true");
    });

    it("runs a resumed room in its saved sandbox, and the room's policy statement says so", async () => {
      delete process.env[claudeSteeringVariable];
      const saved = { agent: { provider: "claude", claudeSandbox: { allowedDomains: ["registry.npmjs.org"] } } } as unknown as SavedRoom;
      // The resume command line names no sandbox flag, as VS Code's does with multicode.claudeSandbox off.
      const options = launchOptions({ name: "Ada", listen: "127.0.0.1", port: "0" }, "claude", saved, { info: () => undefined, warn: () => undefined });
      const { args, config, recorded } = await claudeStart(options, { remember: resumedId });
      expect(args).toContain("\"network\":{\"allowedDomains\":[\"registry.npmjs.org\"],\"strictAllowlist\":true");
      // The conversation record keeps it too, for a --resume after the paused room is gone.
      expect(recorded).toEqual({ sessionId: resumedId, claudeSandbox: { allowedDomains: ["registry.npmjs.org"] } });
      // Where Claude Code's sandbox can't run (Linux without bubblewrap), the statement warns of partial enforcement instead.
      if (config.policy?.enforcement === "partial") { expect(config.policy.warnings?.join("\n")).toContain("sandbox is not available"); return; }
      expect(config.policy?.neverAllowed).toContain("Sandboxed commands reaching domains other than registry.npmjs.org");
      expect(config.policy?.alwaysAsks.join("\n")).not.toContain("without a sandbox");
    });

    describe("--resume in a new room", () => {
      const sandboxedRecord = { sessionId: resumedId, updatedAt: 1, claudeSandbox: { allowedDomains: ["registry.npmjs.org"] } };
      const network = (domains: string) => `"network":{"allowedDomains":[${domains}],"strictAllowlist":true`;
      beforeEach(() => { delete process.env[claudeSteeringVariable]; });

      it("continues the recorded conversation in its sandbox, says so, and the room's policy statement has it", async () => {
        const { args, config, notices, recorded, launched } = await claudeStart({ resume: true }, { record: sandboxedRecord, remember: resumedId });
        expect(args).toContain(`--resume=${resumedId}`);
        expect(args).toContain(network("\"registry.npmjs.org\""));
        expect(notices).toEqual({ info: ["Kept the Claude sandbox from the previous conversation (allowed domains: registry.npmjs.org). To turn it off, start a new conversation (without --resume) or pass --no-claude-sandbox."], warn: [] });
        // It follows the conversation on: into the room's saved state if it pauses, and to the next --resume.
        expect(launched).toEqual({ claudeSandbox: true, claudeSandboxAllowDomain: ["registry.npmjs.org"] });
        expect(recorded).toEqual({ sessionId: resumedId, claudeSandbox: { allowedDomains: ["registry.npmjs.org"] } });
        if (config.policy?.enforcement === "partial") { expect(config.policy.warnings?.join("\n")).toContain("sandbox is not available"); return; }
        expect(config.policy?.neverAllowed).toContain("Sandboxed commands reaching domains other than registry.npmjs.org");
      });

      it("keeps a sandbox with no domains through the older --resume-claude spelling", async () => {
        const { args, notices } = await claudeStart({ resumeClaude: true }, { record: { ...sandboxedRecord, claudeSandbox: { allowedDomains: [] } } });
        expect(args).toContain(network(""));
        expect(notices.info).toEqual(["Kept the Claude sandbox from the previous conversation. To turn it off, start a new conversation (without --resume) or pass --no-claude-sandbox."]);
      });

      it("takes --claude-sandbox's domains instead of the recorded ones", async () => {
        const { args, notices, recorded } = await claudeStart({ resume: true, claudeSandbox: true, claudeSandboxAllowDomain: ["example.com"] }, { record: sandboxedRecord, remember: resumedId });
        expect(args).toContain(network("\"example.com\""));
        expect(notices).toEqual({ info: [], warn: [] });
        expect(recorded?.claudeSandbox).toEqual({ allowedDomains: ["example.com"] });
      });

      it("drops the recorded sandbox with --no-claude-sandbox, warns, and records none", async () => {
        const { args, notices, recorded } = await claudeStart({ resume: true, claudeSandbox: false }, { record: sandboxedRecord, remember: resumedId });
        expect(args).toContain(`--resume=${resumedId}`);
        expect(args).not.toContain("sandbox");
        expect(notices).toEqual({ info: [], warn: ["Turned off the Claude sandbox the previous conversation was started with (--no-claude-sandbox): approved shell commands run without it."] });
        expect(recorded).toEqual({ sessionId: resumedId });
      });

      it("keeps a damaged recorded sandbox on with no domains, and warns", async () => {
        const { args, notices } = await claudeStart({ resume: true }, { record: { ...sandboxedRecord, claudeSandbox: { allowedDomains: ["*.com"] } } });
        expect(args).toContain(network(""));
        expect(notices).toEqual({ info: [], warn: ["Kept the Claude sandbox from the previous conversation with no allowed domains: its recorded settings were damaged. To turn it off, start a new conversation (without --resume) or pass --no-claude-sandbox."] });
      });

      it("never takes the recorded sandbox without --resume, or when a paused room carries on its own conversation", async () => {
        const plain = await claudeStart({}, { record: sandboxedRecord, remember: resumedId });
        expect(plain.args).not.toContain("--resume");
        expect(plain.args).not.toContain("sandbox");
        expect(plain.notices).toEqual({ info: [], warn: [] });
        expect(plain.recorded).toEqual({ sessionId: resumedId });
        expect(plain.launched).toEqual({});

        // A paused room saved without a sandbox: launchOptions decided, and the record is not read.
        const paused = await claudeStart({ resume: true, resumeSessionId: pausedId }, { record: sandboxedRecord });
        expect(paused.args).toContain(`--resume=${pausedId}`);
        expect(paused.args).not.toContain("sandbox");
        expect(paused.notices).toEqual({ info: [], warn: [] });
      });
    });

    describe("--resume-conversation", () => {
      const earlierId = "00000000-0000-4000-8000-0000000000cc";
      const record = { sessionId: resumedId, updatedAt: 2, recent: [{ sessionId: resumedId, updatedAt: 2 }, { sessionId: earlierId, updatedAt: 1, title: "Earlier", claudeSandbox: { allowedDomains: ["example.com"] } }] };
      beforeEach(() => { delete process.env[claudeSteeringVariable]; });

      it("continues an earlier recorded conversation in the sandbox it ran in, and makes it the last one", async () => {
        const { args, recorded } = await claudeStart({ resumeConversation: earlierId, resume: true }, { record, remember: earlierId });
        expect(args).toContain(`--resume=${earlierId}`);
        expect(args).toContain("\"network\":{\"allowedDomains\":[\"example.com\"],\"strictAllowlist\":true");
        expect(recorded).toEqual({ sessionId: earlierId, claudeSandbox: { allowedDomains: ["example.com"] } });
      });

      it("refuses a conversation this workspace never hosted", async () => {
        const home = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-claude-unknown-")));
        process.env.HOME = home;
        await expect(adapterFor({ agent: "claude", agentExecutable: "/bin/false", claudeAuth: "api-key", resumeConversation: earlierId })).rejects.toThrow(/hosted no Claude conversation .*multicode conversations --agent claude/);
      });
    });

    it("prints a warning after the Claude sandbox line for a wildcard over shared hosting", async () => {
      delete process.env[claudeSteeringVariable];
      const printed: string[] = [];
      const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => { printed.push(`log ${String(line)}`); });
      const error = vi.spyOn(console, "error").mockImplementation((line: unknown) => { printed.push(`error ${String(line)}`); });
      try {
        await claudeArguments({ claudeSandbox: true, claudeSandboxAllowDomain: ["*.github.io", "registry.npmjs.org"] });
      } finally {
        log.mockRestore();
        error.mockRestore();
      }
      const sandboxLine = printed.findIndex((line) => line.startsWith("log ") && line.includes("Claude sandbox:"));
      const warningLine = printed.findIndex((line) => line.startsWith("error ") && line.includes("Sandbox domain *.github.io: anyone can publish a site under github.io"));
      expect(sandboxLine).toBeGreaterThanOrEqual(0);
      expect(warningLine).toBe(sandboxLine + 1);
      expect(printed.filter((line) => line.includes("Sandbox domain"))).toHaveLength(1);
    });
  });
});

describe("agentPolicyOptions", () => {
  const run = promisify(execFile);

  it("reads host-control paths from the environment and the repository's git inputs", async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-agent-policy-")));
    await run("git", ["init", "-q"], { cwd: root });
    await writeFile(path.join(root, "shared.gitconfig"), "");
    await run("git", ["config", "include.path", "../shared.gitconfig"], { cwd: root });
    await run("git", ["config", "core.hooksPath", ".githooks"], { cwd: root });
    const storage = path.join(root, "..", "storage");
    const options = await agentPolicyOptions(root, { MULTICODE_HOST_CONTROL_PATHS: [storage, "relative", ""].join(path.delimiter) });
    expect(options).toEqual({
      hostControlPaths: [storage],
      gitDirectories: [path.join(root, ".git")],
      extraProtected: [".githooks", "shared.gitconfig"],
      gitConfigFiles: expect.arrayContaining([path.join(root, ".git", "config"), path.join(root, "shared.gitconfig")]),
    });
  });

  it("falls back to the built-in rules outside a repository", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-agent-policy-plain-"));
    expect(await agentPolicyOptions(directory, {})).toEqual({});
  });
});

describe.skipIf(process.platform === "win32")("codexSandboxCheck", () => {
  /** A stand-in app-server: `profiles` decides how permissionProfile/list answers; command/exec starts and is refused. */
  async function fakeCodex(home: string, profiles: "listed" | "missing"): Promise<string> {
    const executable = path.join(home, `codex-${profiles}`);
    await writeFile(executable, `#!/usr/bin/env node
const lines = require("node:readline").createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
lines.on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "permissionProfile/list") {
    if (${JSON.stringify(profiles)} === "missing") return send({ id, error: { code: -32601, message: "Method not found" } });
    return send({ id, result: { data: [{ id: "multicode-room", description: null, allowed: true }], nextCursor: null } });
  }
  if (method === "command/exec") return send({ id, result: { exitCode: 1, stdout: "started\\n", stderr: "Operation not permitted" } });
  if (method === "thread/start") return send({ id, error: { message: "doctor must not start a thread" } });
  send({ id, result: {} });
});
`);
    await chmod(executable, 0o755);
    return executable;
  }

  it("reports an enforced profile, or an older Codex without one", async () => {
    const home = await realpath(await mkdtemp(path.join(tmpdir(), "multicode-doctor-sandbox-")));
    process.env.HOME = home;
    await expect(codexSandboxCheck(await fakeCodex(home, "listed"), "codex-cli 9.9.9", home)).resolves.toEqual({ name: "Codex sandbox", ok: true, detail: "MultiCode profile enforced" });
    await expect(codexSandboxCheck(await fakeCodex(home, "missing"), "codex-cli 0.1.0", home)).resolves.toEqual({ name: "Codex sandbox", ok: true, warn: true, detail: expect.stringMatching(/^not available \(codex-cli 0\.1\.0\): Codex does not offer MultiCode's permission profile.*\(this Codex has no permission profiles: update Codex to restore the read sandbox\)$/) });
  });
});

async function fakeAgent(script: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "multicode-agent-version-"));
  const executable = path.join(directory, "codex");
  await writeFile(executable, `#!/bin/sh\n${script}\n`);
  await chmod(executable, 0o755);
  return executable;
}

describe.skipIf(process.platform === "win32")("startAgentVersionWarning", () => {
  const recorder = () => {
    const lines: string[] = [];
    const events: SessionStatusEvent[] = [];
    return { lines, events, report: { warn: (line: string) => lines.push(line), emit: (event: SessionStatusEvent) => events.push(event) } };
  };

  it("warns once, on stderr and as a status event, about an agent older than the minimum", async () => {
    const executable = await fakeAgent("echo 'codex-cli 0.1.0'");
    const { lines, events, report } = recorder();
    await startAgentVersionWarning("codex", executable, report)();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Codex 0.1.0");
    expect(lines[0]).toContain(executable);
    expect(events).toEqual([{ kind: "agent-version", provider: "codex", version: "0.1.0", status: "older", message: expect.stringContaining("older than MultiCode supports") }]);
  });

  it("says nothing about a newer, unreadable or missing agent", async () => {
    for (const executable of [await fakeAgent("echo 'codex-cli 99.0.0'"), await fakeAgent("echo garbage"), path.join(tmpdir(), "no-such-codex")]) {
      const { lines, events, report } = recorder();
      await startAgentVersionWarning("codex", executable, report)();
      expect({ executable, lines, events }).toEqual({ executable, lines: [], events: [] });
    }
  });

  it("gives up after the cap instead of holding up the room", async () => {
    const executable = await fakeAgent("sleep 3; echo 'codex-cli 0.1.0'");
    const { lines, events, report } = recorder();
    const started = Date.now();
    await startAgentVersionWarning("codex", executable, report, 50)();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(lines).toEqual([]);
    expect(events).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("resolveExecutable", () => {
  it("finds a bare command on PATH and keeps a path as given", async () => {
    const executable = await fakeAgent("exit 0");
    expect(await resolveExecutable("codex", { PATH: `/no/such/dir${path.delimiter}${path.dirname(executable)}` })).toBe(executable);
    expect(await resolveExecutable(executable, { PATH: "" })).toBe(executable);
    expect(await resolveExecutable("codex", { PATH: "/no/such/dir" })).toBe("codex");
  });
});

describe("chooseHostAgent", () => {
  /** A PATH holding only the agents named, as npm installs them. */
  async function pathWith(...agents: string[]): Promise<NodeJS.ProcessEnv> {
    for (const name of ["MULTICODE_CODEX_EXECUTABLE", "MULTICODE_CLAUDE_EXECUTABLE"]) vi.stubEnv(name, "");
    const directory = await mkdtemp(path.join(tmpdir(), "multicode-host-agent-"));
    for (const agent of agents) {
      const file = path.join(directory, process.platform === "win32" ? `${agent}.cmd` : agent);
      await writeFile(file, "");
      await chmod(file, 0o755);
    }
    return { PATH: directory, PATHEXT: ".EXE;.CMD" };
  }

  it("is the agent installed, Codex if both are, when none is named", async () => {
    expect(await chooseHostAgent({}, await pathWith("claude"))).toBe("claude");
    expect(await chooseHostAgent({}, await pathWith("codex"))).toBe("codex");
    expect(await chooseHostAgent({}, await pathWith("claude", "codex"))).toBe("codex");
    await expect(chooseHostAgent({}, await pathWith())).rejects.toThrow("Neither Codex nor Claude Code is installed.");
  });

  it("lists every agent installed, Codex first", async () => {
    expect(await installedAgents(await pathWith("claude", "codex"))).toEqual(["codex", "claude"]);
    expect(await installedAgents(await pathWith("claude"))).toEqual(["claude"]);
    expect(await installedAgents(await pathWith())).toEqual([]);
  });

  it("is the one named, installed or not, and Codex for an executable alone", async () => {
    const claudeOnly = await pathWith("claude");
    expect(await chooseHostAgent({ agent: "codex" }, claudeOnly)).toBe("codex");
    expect(await chooseHostAgent({ agentExecutable: "/opt/codex-dev" }, claudeOnly)).toBe("codex");
    await expect(chooseHostAgent({ agent: "gemini" }, claudeOnly)).rejects.toThrow("Unsupported agent provider: gemini");
  });
});

describe("preflightAgentAuthentication", () => {
  it("refuses to host with a Codex that can't be run", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(preflightAgentAuthentication("codex", path.join(tmpdir(), "no-such-codex"), undefined)).rejects.toThrow(/Could not run .*no-such-codex/);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("preflightAgentAuthentication with a sign-in named", () => {
  it.each(["api-key", "auto", "subscription"])("refuses to host with a Claude that isn't there (%s), key or not", async (mode) => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    try {
      await expect(preflightAgentAuthentication("claude", path.join(tmpdir(), "no-such-claude"), mode)).rejects.toMatchObject({ code: "ENOENT", message: expect.stringMatching(/^Could not run .*no-such-claude \(ENOENT\)/) as string });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("denyUnsupportedStructuredInput", () => {
  const question = { type: "input.requested" as const, requestId: "codex:7", toolUseId: "item_1", questions: [] };

  async function cancelled(agentName?: string, participants: () => RoomParticipant[] = () => [], during?: () => void): Promise<{ resolved: Array<[string, unknown]>; warnings: string[] }> {
    vi.useFakeTimers();
    vi.stubEnv("MULTICODE_TUI_CHILD", "");
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const resolved: Array<[string, unknown]> = [];
    try {
      denyUnsupportedStructuredInput(question, participants, async (requestId, answers) => { resolved.push([requestId, answers]); }, ...(agentName ? [agentName] : []));
      during?.();
      await vi.advanceTimersByTimeAsync(1_500);
      return { resolved, warnings: warn.mock.calls.map((call) => String(call[0])) };
    } finally {
      warn.mockRestore();
      vi.unstubAllEnvs();
      vi.useRealTimers();
    }
  }

  it("keeps the question for a reviewer who joins before the timer runs out", async () => {
    const room: RoomParticipant[] = [];
    const reviewer: RoomParticipant = { id: "p1", name: "Grace", joinedAt: "", host: false, synced: true, capabilities: ["viewer", "prompter", "reviewer"], protocolCapabilities: ["structured-input-v1"] };
    const { resolved, warnings } = await cancelled("Codex", () => room, () => room.push(reviewer));
    expect(resolved).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("names the agent whose question it cancelled", async () => {
    const { resolved, warnings } = await cancelled("Codex");
    expect(resolved).toEqual([["codex:7", null]]);
    expect(warnings).toEqual([expect.stringContaining("Codex's question was cancelled because no connected reviewer supports structured input.")]);
  });

  it.skipIf(process.platform === "win32")("defaults to the name of the agent adapterFor created", async () => {
    await adapterFor({ agent: "codex", agentExecutable: path.join(tmpdir(), "no-such-codex") });
    const { warnings } = await cancelled();
    expect(warnings).toEqual([expect.stringContaining("Codex's question was cancelled")]);
  });
});
