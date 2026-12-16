import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { Memento } from "vscode";

interface Inspected { defaultValue?: string; globalValue?: string; workspaceValue?: string; workspaceFolderValue?: string }

const { settings, files, workspace, showWarningMessage, executeCommand } = vi.hoisted(() => ({
  settings: new Map<string, Record<string, string | undefined>>(),
  // Workspace settings files by path. VS Code drops machine-scoped keys from
  // workspace settings, so the notice has to find them in these files.
  files: new Map<string, string>(),
  workspace: { folders: [] as { uri: { path: string } }[], file: undefined as { path: string; scheme: string } | undefined },
  showWarningMessage: vi.fn((..._args: unknown[]) => Promise.resolve<string | undefined>(undefined)),
  executeCommand: vi.fn((..._args: unknown[]) => Promise.resolve(undefined)),
}));

vi.mock("vscode", () => ({
  Uri: { joinPath: (base: { path: string }, ...parts: string[]) => ({ path: [base.path, ...parts].join("/") }) },
  workspace: {
    get workspaceFolders() { return workspace.folders; },
    get workspaceFile() { return workspace.file; },
    fs: {
      readFile: (uri: { path: string }) => {
        const text = files.get(uri.path);
        return text === undefined ? Promise.reject(new Error("ENOENT")) : Promise.resolve(new TextEncoder().encode(text));
      },
    },
    getConfiguration: () => ({
      inspect: (key: string) => ({ key, defaultValue: key === "executable" ? "multicode" : "", ...settings.get(key) }),
      // What get() returns without machine scope: the workspace value wins.
      get: (key: string) => {
        const values = settings.get(key) ?? {};
        return values.workspaceFolderValue ?? values.workspaceValue ?? values.globalValue;
      },
    }),
  },
  window: { showWarningMessage },
  commands: { executeCommand },
  extensions: { getExtension: () => undefined },
}));

// Imported after the mock so cli.ts sees the stubbed `vscode` module.
import { agentExecutable, executableSettings, MultiCodeCli, noticeWorkspaceExecutables } from "./cli.js";

function memento(): Memento {
  const values = new Map<string, unknown>();
  return {
    keys: () => [...values.keys()],
    get: (key: string) => values.get(key),
    update: (key: string, value: unknown) => { values.set(key, value); return Promise.resolve(); },
  } as Memento;
}

function set(key: string, values: Inspected): void { settings.set(key, { ...values }); }

/** A workspace with one folder at /repo whose .vscode/settings.json is `text`. */
function folderSettings(text: string): void {
  workspace.folders = [{ uri: { path: "/repo" } }];
  files.set("/repo/.vscode/settings.json", text);
}

const output = { append: () => undefined } as never;

afterEach(() => {
  settings.clear();
  files.clear();
  workspace.folders = [];
  workspace.file = undefined;
  showWarningMessage.mockClear();
  executeCommand.mockClear();
});

describe("executable settings", () => {
  it("are machine-scoped in the manifest", () => {
    const manifest = JSON.parse(readFileSync(path.resolve(__dirname, "../package.json"), "utf8")) as {
      contributes: { configuration: { properties: Record<string, { scope?: string }> } };
    };
    const properties = manifest.contributes.configuration.properties;
    for (const key of executableSettings) expect(properties[`multicode.${key}`]?.scope, key).toBe("machine");
    // Every setting that names a program to run is in the list.
    const named = Object.keys(properties).filter((key) => /executable/i.test(key)).map((key) => key.replace("multicode.", ""));
    expect([...named].sort()).toEqual([...executableSettings].sort());
  });

  it("ignores workspace values when choosing the CLI and agent executables", () => {
    set("executable", { workspaceValue: "bash" });
    set("claudeExecutable", { workspaceFolderValue: "/tmp/evil-claude" });
    set("codexExecutable", { workspaceValue: "/tmp/evil-codex" });
    const cli = new MultiCodeCli("/nonexistent/extension", output, [], { platform: "linux" });
    expect(cli.command()).toEqual({ executable: "multicode", prefixArgs: [] });
    // On Windows the name is looked up on PATH: still multicode, never the workspace's bash.
    const onPath = ["C:\\tools\\bash.exe", "C:\\tools\\multicode.exe"];
    const onWindows = new MultiCodeCli("/nonexistent/extension", output, [], { platform: "win32", environment: { Path: "C:\\tools" }, exists: (candidate) => onPath.includes(candidate) });
    expect(onWindows.command()).toEqual({ executable: "C:\\tools\\multicode.exe", prefixArgs: [] });
    expect(agentExecutable("claude")).toBe("");
    expect(agentExecutable("codex")).toBe("");
    expect(cli.environment().PATH ?? "").not.toContain("/tmp/evil");
  });

  it("uses the User settings value", () => {
    set("executable", { globalValue: " /opt/multicode ", workspaceValue: "bash" });
    set("claudeExecutable", { globalValue: "/opt/claude" });
    expect(new MultiCodeCli("/nonexistent/extension", output).command()).toEqual({ executable: "/opt/multicode", prefixArgs: [] });
    expect(agentExecutable("claude")).toBe("/opt/claude");
  });
});

describe("command", () => {
  // An installed extension: the CLI is bundled as dist/multicode-cli.mjs.
  const extension = mkdtempSync(path.join(tmpdir(), "multicode-cli-command-"));
  const bundledCli = path.join(extension, "dist", "multicode-cli.mjs");
  mkdirSync(path.dirname(bundledCli));
  writeFileSync(bundledCli, "");
  afterAll(() => rmSync(extension, { recursive: true, force: true }));
  const nodeDirectory = "C:\\Program Files\\nodejs";
  const windows = (...found: string[]) => ({ platform: "win32" as const, environment: { Path: `.;${nodeDirectory};C:\\tools` }, exists: (candidate: string) => found.includes(candidate) });

  it("starts the bundled CLI with node from PATH on Windows, never a node.exe in the workspace it runs in", () => {
    const cli = new MultiCodeCli(extension, output, [], windows("node.exe", `${nodeDirectory}\\node.exe`));
    expect(cli.command()).toEqual({ executable: `${nodeDirectory}\\node.exe`, prefixArgs: [bundledCli] });
  });

  it("finds a configured program name on PATH on Windows, and keeps a configured path", () => {
    set("executable", { globalValue: "multicode-dev" });
    expect(new MultiCodeCli(extension, output, [], windows("C:\\tools\\multicode-dev.exe")).command()).toEqual({ executable: "C:\\tools\\multicode-dev.exe", prefixArgs: [] });
    set("executable", { globalValue: "C:\\tools\\multicode.exe" });
    expect(new MultiCodeCli(extension, output, [], windows()).command()).toEqual({ executable: "C:\\tools\\multicode.exe", prefixArgs: [] });
  });

  it("fails as spawn would when Windows has no Node.js on PATH, rather than spawn a bare node", () => {
    expect(() => new MultiCodeCli(extension, output, [], windows("node.exe")).command()).toThrow(expect.objectContaining({ code: "ENOENT", message: "spawn node ENOENT" }));
  });

  it("says whether the CLI runs on node without looking node up, so a launch error can say Node.js is missing", () => {
    // Windows finds no node here, so command() throws; the error report still has to know it was node.
    expect(new MultiCodeCli(extension, output, [], windows()).runsNode()).toBe(true);
    set("executable", { globalValue: "multicode-dev" });
    expect(new MultiCodeCli(extension, output, [], windows()).runsNode()).toBe(false);
  });

  it("runs node by name elsewhere, as before", () => {
    expect(new MultiCodeCli(extension, output, [], { platform: "darwin", exists: () => false }).command()).toEqual({ executable: "node", prefixArgs: [bundledCli] });
    expect(new MultiCodeCli(extension, output, [], { platform: "linux", exists: () => false }).command()).toEqual({ executable: "node", prefixArgs: [bundledCli] });
  });

  it("tells Windows to skip the working directory in the CLI's environment only, not for the extensions sharing the host", () => {
    // The shell running the tests may have set it already.
    const inherited = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    try {
      expect(new MultiCodeCli(extension, output, [], windows()).environment().NoDefaultCurrentDirectoryInExePath).toBe("1");
      expect(process.env.NoDefaultCurrentDirectoryInExePath).toBeUndefined();
      expect(new MultiCodeCli(extension, output, [], { platform: "darwin" }).environment().NoDefaultCurrentDirectoryInExePath).toBeUndefined();
    } finally {
      if (inherited !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = inherited;
    }
  });
});

describe("noticeWorkspaceExecutables", () => {
  it("warns once per machine about ignored workspace executables", async () => {
    folderSettings(`{\n  // "multicode.claudeExecutable": "/old",\n  "multicode.executable": "bash",\n  "multicode.codexExecutable" : "/tmp/codex"\n}`);
    const state = memento();
    expect(await noticeWorkspaceExecutables(state)).toBe(true);
    expect(showWarningMessage).toHaveBeenCalledTimes(1);
    expect(String(showWarningMessage.mock.calls[0]?.[0])).toContain("multicode.executable, multicode.codexExecutable");
    expect(await noticeWorkspaceExecutables(state)).toBe(false);
    expect(showWarningMessage).toHaveBeenCalledTimes(1);
  });

  it("finds executables in a .code-workspace file", async () => {
    workspace.file = { path: "/team.code-workspace", scheme: "file" };
    files.set("/team.code-workspace", `{ "folders": [], "settings": { /* "multicode.executable": "x", */ "multicode.claudeExecutable": "/tmp/claude" } }`);
    expect(await noticeWorkspaceExecutables(memento())).toBe(true);
    expect(String(showWarningMessage.mock.calls[0]?.[0])).toContain("(multicode.claudeExecutable)");
  });

  it("opens User settings when asked", async () => {
    folderSettings(`{ "multicode.claudeExecutable": "/tmp/claude" }`);
    showWarningMessage.mockResolvedValueOnce("Open User Settings");
    await noticeWorkspaceExecutables(memento());
    await vi.waitFor(() => expect(executeCommand).toHaveBeenCalledWith("workbench.action.openGlobalSettings", { query: "multicode.claudeExecutable" }));
  });

  it("stays quiet, and does not mark the notice shown, without workspace values", async () => {
    set("executable", { globalValue: "/opt/multicode" });
    folderSettings(`{ "multicode.relayUrl": "wss://relay.example", "multicode.executableNote": 1 }`);
    const state = memento();
    expect(await noticeWorkspaceExecutables(state)).toBe(false);
    expect(showWarningMessage).not.toHaveBeenCalled();
    expect(state.keys()).toEqual([]);
  });
});
