import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { trust, showWarningMessage, executeCommand, commands, spawn, execFile } = vi.hoisted(() => ({
  trust: { isTrusted: false },
  showWarningMessage: vi.fn((..._args: unknown[]): Promise<unknown> => Promise.resolve(undefined)),
  executeCommand: vi.fn((..._args: unknown[]): Promise<unknown> => Promise.resolve(undefined)),
  commands: new Map<string, (...args: unknown[]) => unknown>(),
  spawn: vi.fn(),
  execFile: vi.fn(),
}));

vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), spawn, execFile }));

vi.mock("vscode", () => {
  const disposable = { dispose: () => undefined };
  class EventEmitter<T> {
    readonly event = (_listener: (value: T) => void) => disposable;
    fire(_value: T): void {}
    dispose(): void {}
  }
  const uri = (value: string) => ({ fsPath: value, path: value, toString: () => value, with: () => uri(value) });
  return {
    EventEmitter,
    Uri: { parse: uri, file: uri, joinPath: (base: { path: string }, ...parts: string[]) => uri([base.path, ...parts].join("/")) },
    ViewColumn: { Beside: -2 },
    StatusBarAlignment: { Left: 1 },
    window: {
      createOutputChannel: () => ({ append: () => undefined, appendLine: () => undefined, clear: () => undefined, show: () => undefined, dispose: () => undefined }),
      createStatusBarItem: () => ({ show: () => undefined, dispose: () => undefined }),
      registerWebviewViewProvider: () => disposable,
      showWarningMessage,
      showInformationMessage: () => Promise.resolve(undefined),
      showErrorMessage: () => Promise.resolve(undefined),
    },
    workspace: {
      get isTrusted() { return trust.isTrusted; },
      workspaceFolders: [{ uri: uri("/repo") }],
      registerTextDocumentContentProvider: () => disposable,
      getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback, inspect: () => undefined }),
      fs: { readFile: () => Promise.reject(new Error("ENOENT")) },
    },
    commands: {
      executeCommand,
      registerCommand: (name: string, handler: (...args: unknown[]) => unknown) => { commands.set(name, handler); return disposable; },
    },
    extensions: { getExtension: () => undefined },
  };
});

// Imported after the mocks so they see the stubbed modules.
import type { ExtensionContext } from "vscode";
import { activate } from "./extension.js";
import { controlFileChanges, ensureTrustedToHost, hostingNeedsTrustMessage, manageTrustAction, MirrorChangeWarnings, nullSeparatedPaths } from "./workspace-trust.js";

afterEach(() => {
  trust.isTrusted = false;
  showWarningMessage.mockClear();
  executeCommand.mockClear();
  spawn.mockClear();
  execFile.mockClear();
});

describe("manifest", () => {
  it("declares limited untrusted-workspace support and no virtual workspaces", () => {
    const manifest = JSON.parse(readFileSync(path.resolve(__dirname, "../package.json"), "utf8")) as {
      capabilities?: { untrustedWorkspaces?: { supported?: unknown; description?: unknown; restrictedConfigurations?: unknown }; virtualWorkspaces?: unknown };
      contributes: { configuration: { properties: Record<string, unknown> } };
    };
    expect(manifest.capabilities?.virtualWorkspaces).toBe(false);
    const untrusted = manifest.capabilities?.untrustedWorkspaces;
    expect(untrusted?.supported).toBe("limited");
    expect(untrusted?.description).toMatch(/Hosting a room requires a trusted folder/);
    const restricted = untrusted?.restrictedConfigurations as string[];
    expect(restricted).toEqual(expect.arrayContaining(["multicode.claudeProjectSettings", "multicode.claudeMode", "multicode.relayUrl", "multicode.defaultAgent", "multicode.promptLimit"]));
    // Every restricted key is a real setting.
    for (const key of restricted) expect(manifest.contributes.configuration.properties, key).toHaveProperty([key]);
  });
});

describe("controlFileChanges", () => {
  it("picks editor, container, environment, CI, MCP and hook files at any depth", () => {
    const control = [".vscode/tasks.json", ".devcontainer/devcontainer.json", ".envrc", "pkg/.vscode/settings.json", ".github/workflows/ci.yml", ".mcp.json", ".husky/pre-commit"];
    expect(controlFileChanges([...control, "src/x", ".gitignore", "src/x"])).toEqual(control);
  });

  it("ignores ordinary files", () => {
    expect(controlFileChanges(["src/x", ".gitignore", "README.md", ""])).toEqual([]);
  });

  it("reads -z name lists, keeping paths that start or end with spaces", () => {
    expect(nullSeparatedPaths(".vscode/settings.json\0 odd name \0")).toEqual([".vscode/settings.json", " odd name "]);
  });
});

describe("MirrorChangeWarnings", () => {
  it("warns once per room checkpoint in a trusted mirror", () => {
    const warnings = new MirrorChangeWarnings();
    const change = { roomId: "room-1", sequence: 2, changed: ["src/a.ts", ".vscode/settings.json"], trusted: true };
    expect(warnings.next(change)).toEqual({ kind: "warning", files: [".vscode/settings.json"], message: expect.stringContaining(".vscode/settings.json") });
    expect(warnings.next(change)).toBeUndefined();
    expect(warnings.next({ ...change, sequence: 3 })?.kind).toBe("warning");
    expect(warnings.next({ ...change, roomId: "room-2" })?.kind).toBe("warning");
  });

  it("gives only a note in an untrusted mirror", () => {
    const warning = new MirrorChangeWarnings().next({ roomId: "room-1", sequence: 4, changed: [".envrc"], trusted: false });
    expect(warning).toEqual({ kind: "note", files: [".envrc"], note: expect.stringContaining("Restricted Mode") });
  });

  it("says nothing when no control file changed", () => {
    expect(new MirrorChangeWarnings().next({ roomId: "room-1", sequence: 1, changed: ["src/a.ts"], trusted: true })).toBeUndefined();
  });

  it("shortens long file lists", () => {
    const changed = Array.from({ length: 7 }, (_, index) => `.vscode/file-${index}.json`);
    const warning = new MirrorChangeWarnings().next({ roomId: "room-1", sequence: 1, changed, trusted: true });
    expect(warning?.kind === "warning" && warning.message).toContain("and 2 more");
  });
});

describe("ensureTrustedToHost", () => {
  const ui = (isTrusted: boolean, choice?: string) => ({
    isTrusted,
    showWarningMessage: vi.fn((_message: string, _options: { modal: true }, ..._items: string[]) => Promise.resolve(choice)),
    executeCommand: vi.fn((_command: string) => Promise.resolve(undefined)),
  });

  it("lets a trusted folder host without asking", async () => {
    const trusted = ui(true);
    expect(await ensureTrustedToHost(trusted)).toBe(true);
    expect(trusted.showWarningMessage).not.toHaveBeenCalled();
  });

  it("stops an untrusted folder with a modal that offers the trust settings", async () => {
    const untrusted = ui(false, manageTrustAction);
    expect(await ensureTrustedToHost(untrusted)).toBe(false);
    expect(untrusted.showWarningMessage).toHaveBeenCalledWith(hostingNeedsTrustMessage, { modal: true }, manageTrustAction);
    expect(untrusted.executeCommand).toHaveBeenCalledWith("workbench.trust.manage");
  });

  it("does nothing more when the modal is dismissed", async () => {
    const untrusted = ui(false);
    expect(await ensureTrustedToHost(untrusted)).toBe(false);
    expect(untrusted.executeCommand).not.toHaveBeenCalled();
  });
});

describe("Host command", () => {
  function memento() {
    const values = new Map<string, unknown>();
    return { keys: () => [...values.keys()], get: (key: string, fallback?: unknown) => values.has(key) ? values.get(key) : fallback, update: (key: string, value: unknown) => { values.set(key, value); return Promise.resolve(); }, setKeysForSync: () => undefined };
  }

  it("starts no CLI in an untrusted folder", async () => {
    const context = {
      subscriptions: [] as { dispose(): unknown }[],
      extensionPath: "/extension",
      extensionUri: { fsPath: "/extension", path: "/extension", toString: () => "/extension" },
      globalStorageUri: { fsPath: "/nonexistent/multicode-storage" },
      globalState: memento(),
      workspaceState: memento(),
      secrets: { get: () => Promise.resolve(undefined), store: () => Promise.resolve(), delete: () => Promise.resolve(), onDidChange: () => ({ dispose: () => undefined }) },
    };
    activate(context as unknown as ExtensionContext);
    try {
      const host = commands.get("multicode.host");
      expect(host).toBeDefined();
      spawn.mockClear();
      execFile.mockClear();
      await host?.();
      expect(showWarningMessage).toHaveBeenCalledWith(hostingNeedsTrustMessage, { modal: true }, manageTrustAction);
      expect(spawn).not.toHaveBeenCalled();
      expect(execFile).not.toHaveBeenCalled();
    } finally {
      for (const subscription of context.subscriptions) subscription.dispose();
    }
  });
});
