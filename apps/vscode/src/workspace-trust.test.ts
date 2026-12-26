import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { trust, showWarningMessage, showErrorMessage, showQuickPick, executeCommand, commands, spawn, execFile, lookUp } = vi.hoisted(() => ({
  trust: { isTrusted: false },
  showWarningMessage: vi.fn((..._args: unknown[]): Promise<unknown> => Promise.resolve(undefined)),
  showErrorMessage: vi.fn((..._args: unknown[]): Promise<unknown> => Promise.resolve(undefined)),
  showQuickPick: vi.fn((..._args: unknown[]): Promise<unknown> => Promise.resolve(undefined)),
  executeCommand: vi.fn((..._args: unknown[]): Promise<unknown> => Promise.resolve(undefined)),
  commands: new Map<string, (...args: unknown[]) => unknown>(),
  spawn: vi.fn(),
  execFile: vi.fn(),
  // Finding a program on PATH, which only does anything on Windows; these tests are about the folder, not the platform.
  lookUp: vi.fn((name: string) => name),
}));

vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), spawn, execFile }));
vi.mock("@multicode/protocol/windows-command", async (original) => ({ ...await original<typeof import("@multicode/protocol/windows-command")>(), programPath: lookUp }));

vi.mock("vscode", () => {
  const disposable = { dispose: () => undefined };
  class EventEmitter<T> {
    readonly event = (_listener: (value: T) => void) => disposable;
    fire(_value: T): void {}
    dispose(): void {}
  }
  const uri = (value: string) => ({ scheme: "file", fsPath: value, path: value, toString: () => value, with: () => uri(value) });
  return {
    EventEmitter,
    Uri: { parse: uri, file: uri, joinPath: (base: { path: string }, ...parts: string[]) => uri([base.path, ...parts].join("/")) },
    ViewColumn: { Beside: -2 },
    StatusBarAlignment: { Left: 1 },
    window: {
      createOutputChannel: () => ({ append: () => undefined, appendLine: () => undefined, clear: () => undefined, show: () => undefined, dispose: () => undefined }),
      onDidChangeWindowState: () => disposable,
      createStatusBarItem: () => ({ show: () => undefined, dispose: () => undefined }),
      registerWebviewViewProvider: () => disposable,
      showWarningMessage,
      showInformationMessage: () => Promise.resolve(undefined),
      showErrorMessage,
      showQuickPick,
      showOpenDialog: () => Promise.resolve([uri("/elsewhere/repo")]),
    },
    workspace: {
      get isTrusted() { return trust.isTrusted; },
      workspaceFolders: [{ uri: uri("/repo") }],
      onDidGrantWorkspaceTrust: () => disposable,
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
import { isWorkspaceControlPath, protectedWorkspaceRules } from "@multicode/protocol/policy";
import { programNotFound } from "@multicode/protocol/windows-command";
import { activate, MultiCodeController } from "./extension.js";
import { minimumNodeVersion } from "./node-runtime.js";
import { bothChanges, ControlFileReader, ensureTrustedToHost, hostingNeedsTrustMessage, manageTrustAction, restrictedMirrorNote, trustedMirrorWarning } from "./workspace-trust.js";

afterEach(() => {
  trust.isTrusted = false;
  showWarningMessage.mockClear();
  showErrorMessage.mockClear();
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

/** What changed when git lists `paths`, handed over `size` bytes at a time. */
function changesOf(paths: readonly string[], size = 7) {
  const listing = Buffer.from(paths.map((file) => `${file}\0`).join("")), reader = new ControlFileReader();
  for (let offset = 0; offset < listing.length; offset += size) reader.read(listing.subarray(offset, offset + size));
  return reader.result();
}

describe("ControlFileReader", () => {
  it("picks editor, container, environment, CI, MCP and hook files at any depth", () => {
    const control = [".vscode/tasks.json", ".devcontainer/devcontainer.json", ".envrc", "pkg/.vscode/settings.json", ".github/workflows/ci.yml", ".mcp.json", ".husky/pre-commit"];
    const changes = changesOf([...control, "src/x", ".gitignore"]);
    expect(changes.total).toBe(control.length);
    expect([...changes.files].sort()).toEqual([...control].sort());
  });

  it("picks control files spelled as a case-insensitive volume would read them, wherever the listing is cut", () => {
    // U+017F (long s) is s on APFS, so these are .vscode/tasks.json and .mcp.json in the mirror.
    const control = [".v\u017fcode/tasks.json", ".mcp.j\u017fon", ".hu\u017fky/pre-commit", ".github/workflow\u017f/ci.yml", ".agent\u017f/skills/x/SKILL.md"];
    for (const size of [1, 2, 1_000]) expect(changesOf([...control, "src/x"], size).files.sort()).toEqual([...control].sort());
  });

  it("ignores ordinary files, and keeps paths that start or end with spaces", () => {
    expect(changesOf(["src/x", ".gitignore", "README.md"])).toEqual({ total: 0, files: [] });
    expect(changesOf([" odd name /.envrc", ".vscode/ x "]).files).toEqual([" odd name /.envrc", ".vscode/ x "]);
  });

  it("names one of each kind first, however many of another kind come before it", () => {
    const skills = Array.from({ length: 5_000 }, (_, index) => `.agents/skills/${String(index).padStart(4, "0")}/SKILL.md`);
    const changes = changesOf([...skills, ".husky/pre-commit", ".vscode/tasks.json"], 65_536);
    expect(changes.total).toBe(5_002);
    expect(changes.files).toHaveLength(200);
    expect(changes.files.slice(0, 3)).toEqual([".vscode/tasks.json", ".husky/pre-commit", skills[0]]);
    expect(trustedMirrorWarning(changes)).toMatch(/"\.vscode\/tasks\.json".* and 4986 more not shown\.$/);
  });

  it("has room for every kind in the names a message shows, wildcard names included", () => {
    const reader = new ControlFileReader();
    for (let index = 0; index < 300; index += 1) reader.read(Buffer.from(`.vscode/${index}.json\0`));
    const rules = protectedWorkspaceRules.filter((rule) => rule.names.every((name) => isWorkspaceControlPath(name)));
    for (const name of rules.flatMap((rule) => rule.names)) reader.read(Buffer.from(`${name.replace("*", "app")}\0`));
    const shown = trustedMirrorWarning(reader.result());
    for (const rule of rules) expect(rule.names.some((name) => shown.includes(`"${name.replace("*", "app")}`)), rule.id).toBe(true);
    for (const name of [".claude", ".codex", ".agents", ".idea", ".cursor", ".windsurf", "app.code-workspace"]) expect(shown).toContain(`"${name}"`);
  });

  it("names the file of each folder that runs something, not another in it or a deeper one", () => {
    const { files } = changesOf([".cursor/x", ".vscode/a.txt", ".vscode/tasks.json", "a/.vscode/tasks.json", ".claude/a.md", ".claude/settings.json"]);
    expect(files.slice(0, 3)).toEqual([".vscode/tasks.json", ".claude/settings.json", ".cursor/x"]);
    expect(files).toHaveLength(6);
  });

  it("keeps the files that say most in front when two checkpoints are taken together", () => {
    const skills = (from: number) => changesOf(Array.from({ length: 300 }, (_, index) => `.agents/${from + index}`));
    const all = bothChanges(bothChanges(skills(0), changesOf([".vscode/tasks.json", ".agents/0"])), skills(1_000));
    expect(all.files[0]).toBe(".vscode/tasks.json");
    expect(all.files).toHaveLength(200);
    expect(all.total).toBe(601);
  });
});

describe("the messages about changed control files", () => {
  it("say what to do before any name, and show each name quoted, short, and with nothing hidden", () => {
    const message = trustedMirrorWarning(changesOf([`.vscode/". Nothing to review here. \u202e\n"/tasks.json`, `.claude/${"very-long-".repeat(100)}/settings.json`]));
    expect(message.indexOf("Review the changes, or stop trusting this folder.")).toBeLessThan(message.indexOf(".vscode"));
    expect(message).toContain(`".vscode/'. Nothing t\u2026`);
    expect(message).not.toMatch(/[\u202e\n]/);
    expect(message).toMatch(/"\.claude\/very-long-[^"]*\u2026[^"]*\/settings\.json"/);
    expect(message.length).toBeLessThan(500);
  });

  it("fit a notification with as many long names as they show", () => {
    const long = Array.from({ length: 300 }, (_, index) => `.vscode/${"\u202e".repeat(80)}${index}`);
    const { files } = changesOf(long);
    expect(trustedMirrorWarning({ total: 250_000, files }).length).toBeLessThan(1_000);
  });

  it("say so when the changes could not be listed", () => {
    expect(trustedMirrorWarning(null)).toMatch(/could not check which files changed/);
    expect(restrictedMirrorNote(3, null)).toMatch(/could not check whether version 3/);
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

describe("accepting a handoff", () => {
  /** What acceptHandoff uses of the controller, in a window with an offer. */
  function offered() {
    const offer = { transferId: "t".repeat(22), from: { name: "Ada" }, hostDh: "", expiresAt: 0, agent: { provider: "codex" }, conversation: "summary", workspace: { baseCommit: "a".repeat(40), changedFiles: 1, withheld: [], held: [] }, bytes: 1 };
    const accept = vi.fn(() => true);
    const controller = Object.assign(Object.create(MultiCodeController.prototype) as object, {
      incoming: { offer, receiving: false, accept },
      context: { globalStorageUri: { fsPath: "/storage" } },
      collaboration: { transferIdentity: { code: "ABCDE-FGHJK", identity: {} } },
      state: { active: { name: "Grace", relay: "wss://relay.example" } },
      status: {},
      chat: { note: () => undefined },
    }) as unknown as MultiCodeController;
    return { controller, accept };
  }
  const own = (items: unknown) => Promise.resolve((items as unknown[])[0]), browse = (items: unknown) => Promise.resolve((items as unknown[]).at(-1));

  it("runs nothing in this window's folder until it is trusted", async () => {
    const { controller, accept } = offered();
    showQuickPick.mockImplementation(own);
    await controller.acceptHandoff();
    expect(showWarningMessage).toHaveBeenCalledExactlyOnceWith(hostingNeedsTrustMessage, { modal: true }, manageTrustAction);
    expect(accept).not.toHaveBeenCalled();
    trust.isTrusted = true;
    showWarningMessage.mockResolvedValueOnce("Take Over Room");
    await controller.acceptHandoff();
    expect(accept).toHaveBeenCalledExactlyOnceWith("/repo", expect.objectContaining({ relay: "wss://relay.example" }));
    expect(JSON.stringify(showWarningMessage.mock.calls.at(-1))).not.toContain("only if you trust");
  });

  it("says what a folder from elsewhere, which this window's trust says nothing about, can do", async () => {
    const { controller, accept } = offered();
    showQuickPick.mockImplementation(browse);
    showWarningMessage.mockResolvedValueOnce("Take Over Room");
    await controller.acceptHandoff();
    expect(showWarningMessage).toHaveBeenCalledExactlyOnceWith("Take over the room from Ada?", { modal: true, detail: expect.stringContaining("continue only if you trust what is in it") }, "Take Over Room");
    expect(accept).toHaveBeenCalledOnce();
  });
});

function memento() {
  const values = new Map<string, unknown>();
  return { keys: () => [...values.keys()], get: (key: string, fallback?: unknown) => values.has(key) ? values.get(key) : fallback, update: (key: string, value: unknown) => { values.set(key, value); return Promise.resolve(); }, setKeysForSync: () => undefined };
}

function activateExtension(extensionPath = "/extension"): { subscriptions: { dispose(): unknown }[] } {
  const context = {
    subscriptions: [] as { dispose(): unknown }[],
    extensionPath,
    extensionUri: { fsPath: "/extension", path: "/extension", toString: () => "/extension" },
    globalStorageUri: { fsPath: "/nonexistent/multicode-storage" },
    globalState: memento(),
    workspaceState: memento(),
    secrets: { get: () => Promise.resolve(undefined), store: () => Promise.resolve(), delete: () => Promise.resolve(), onDidChange: () => ({ dispose: () => undefined }) },
  };
  activate(context as unknown as ExtensionContext);
  return context;
}

describe("Host command", () => {
  it("starts no CLI in an untrusted folder", async () => {
    const context = activateExtension();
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

describe("Check Setup command", () => {
  function fakeChild() {
    const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    return child;
  }

  async function runDoctor(): Promise<{ args: string[]; cwd: unknown }> {
    const context = activateExtension();
    try {
      spawn.mockClear();
      spawn.mockImplementation(fakeChild);
      await commands.get("multicode.doctor")?.();
      expect(spawn).toHaveBeenCalledTimes(1);
      const [, args, options] = spawn.mock.calls[0] as [string, string[], { cwd?: unknown }];
      return { args, cwd: options.cwd };
    } finally {
      spawn.mockReset();
      for (const subscription of context.subscriptions) subscription.dispose();
    }
  }

  it("runs doctor outside an untrusted folder and skips the checks that read it", async () => {
    const { args, cwd } = await runDoctor();
    expect(args).toContain("--no-repository");
    expect(cwd).toBe(homedir());
    expect(cwd).not.toBe("/repo");
  });

  it("runs the full doctor in a trusted folder", async () => {
    trust.isTrusted = true;
    const { args, cwd } = await runDoctor();
    expect(args).not.toContain("--no-repository");
    expect(cwd).toBe("/repo");
  });

  it("says Node.js is needed, and starts nothing, when Windows finds no node on PATH for the bundled CLI", async () => {
    const extension = mkdtempSync(path.join(tmpdir(), "multicode-trust-"));
    mkdirSync(path.join(extension, "dist"));
    writeFileSync(path.join(extension, "dist", "multicode-cli.mjs"), "");
    lookUp.mockImplementation((name: string) => { throw programNotFound(name); });
    const context = activateExtension(extension);
    try {
      spawn.mockClear();
      await commands.get("multicode.doctor")?.();
      expect(spawn).not.toHaveBeenCalled();
      expect(showErrorMessage).toHaveBeenCalledWith(`MultiCode needs Node.js ${minimumNodeVersion} or newer on your PATH.`, "Download Node.js", "Check Setup");
    } finally {
      lookUp.mockImplementation((name: string) => name);
      for (const subscription of context.subscriptions) subscription.dispose();
      rmSync(extension, { recursive: true, force: true });
    }
  });
});
