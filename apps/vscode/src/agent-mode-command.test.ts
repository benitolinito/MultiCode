import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { commands, showQuickPick, updates, settings } = vi.hoisted(() => ({
  commands: new Map<string, (...args: unknown[]) => unknown>(),
  showQuickPick: vi.fn((items: Array<{ value: string }>, _options?: unknown): Promise<unknown> => Promise.resolve(items.at(-1))),
  updates: [] as Array<[string, unknown]>,
  settings: new Map<string, unknown>(),
}));

vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), spawn: vi.fn(), execFile: vi.fn() }));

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
    ConfigurationTarget: { Global: 1 },
    window: {
      createOutputChannel: () => ({ append: () => undefined, appendLine: () => undefined, clear: () => undefined, show: () => undefined, dispose: () => undefined }),
      onDidChangeWindowState: () => disposable,
      createStatusBarItem: () => ({ show: () => undefined, dispose: () => undefined }),
      registerWebviewViewProvider: () => disposable,
      showQuickPick,
      showWarningMessage: () => Promise.resolve(undefined),
      showInformationMessage: () => Promise.resolve(undefined),
      showErrorMessage: () => Promise.resolve(undefined),
    },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: uri("/repo") }],
      onDidGrantWorkspaceTrust: () => disposable,
      registerTextDocumentContentProvider: () => disposable,
      getConfiguration: () => ({
        inspect: (key: string) => ({ globalValue: settings.get(key) }),
        update: (key: string, value: unknown) => { updates.push([key, value]); return Promise.resolve(); },
      }),
      fs: { readFile: () => Promise.reject(new Error("ENOENT")) },
    },
    commands: {
      executeCommand: () => Promise.resolve(undefined),
      registerCommand: (name: string, handler: (...args: unknown[]) => unknown) => { commands.set(name, handler); return disposable; },
    },
    extensions: { getExtension: () => undefined },
  };
});

// Imported after the mocks so they see the stubbed modules.
import type { ExtensionContext } from "vscode";
import { closeCode } from "@multicode/protocol";
import { activate, MultiCodeController } from "./extension.js";

function memento() {
  const values = new Map<string, unknown>();
  return { keys: () => [...values.keys()], get: (key: string, fallback?: unknown) => values.has(key) ? values.get(key) : fallback, update: (key: string, value: unknown) => { values.set(key, value); return Promise.resolve(); }, setKeysForSync: () => undefined };
}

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

afterEach(() => {
  showQuickPick.mockClear();
  updates.length = 0;
  settings.clear();
});

describe("Select Agent Approval Mode", () => {
  it("is the contributed command, and the old Claude command id still runs", () => {
    const manifest = JSON.parse(readFileSync(path.resolve(__dirname, "../package.json"), "utf8")) as { contributes: { commands: Array<{ command: string; title: string }> } };
    expect(manifest.contributes.commands).toContainEqual({ command: "multicode.selectAgentMode", title: "MultiCode: Select Agent Approval Mode" });
    expect(commands.has("multicode.selectAgentMode")).toBe(true);
    expect(commands.has("multicode.selectClaudeMode")).toBe(true);
  });

  it("sets the default agent's mode for new rooms, offering Codex's sandboxed mode first", async () => {
    await commands.get("multicode.selectAgentMode")?.();
    const offered = showQuickPick.mock.calls[0]?.[0] as Array<{ value: string; label: string }>;
    expect(offered.map((item) => item.value)).toEqual(["sandboxed", "ask", "auto-edit", "plan"]);
    expect(offered[0]?.label).toBe("Sandboxed");
    expect(updates).toEqual([["codexMode", "plan"]]);

    settings.set("defaultAgent", "claude");
    await commands.get("multicode.selectAgentMode")?.();
    expect(updates.at(-1)).toEqual(["claudeMode", "plan"]);
  });

  it("keeps the old command on Claude's modes and setting", async () => {
    await commands.get("multicode.selectClaudeMode")?.();
    expect((showQuickPick.mock.calls[0]?.[0] as Array<{ value: string }>).map((item) => item.value)).toEqual(["ask", "auto-edit", "plan"]);
    expect(updates).toEqual([["claudeMode", "plan"]]);
  });
});

describe("the approval mode a room starts in", () => {
  interface HostArguments { hostArguments(provider: "claude" | "codex", claudeAuth: string | undefined, workspace: string, projectSettings: boolean, resumed?: { name: string | undefined; handedOver: boolean }): string[] }
  const hostArguments = (provider: "claude" | "codex", resumed?: { name: string | undefined; handedOver: boolean }) =>
    (new MultiCodeController(context as unknown as ExtensionContext) as unknown as HostArguments).hostArguments(provider, undefined, "/repo", false, resumed);

  it("is the setting's for a new room, and the room's own when a paused one is resumed", () => {
    settings.set("claudeMode", "auto-edit");
    settings.set("codexMode", "auto-edit");
    settings.set("displayName", "Ada");
    expect(hostArguments("claude").join(" ")).toContain("--claude-mode auto-edit");
    expect(hostArguments("codex").join(" ")).toContain("--agent-mode auto-edit");
    for (const provider of ["claude", "codex"] as const) {
      for (const handedOver of [false, true]) expect(hostArguments(provider, { name: "Ada", handedOver }).join(" ")).not.toMatch(/-mode /);
    }
  });
});

describe("a hosting window that the room refuses", () => {
  interface Refusable { handleFatalRoomError(message: string, info?: { code?: number; outdated: boolean }): Promise<void> }
  function hosting() {
    const seen: string[] = [];
    const log = (name: string) => () => { seen.push(name); return Promise.resolve(); };
    const controller = Object.assign(Object.create(MultiCodeController.prototype) as object, {
      state: { mode: "host", ready: true, hostConnection: { refused: log("retry"), dispose: () => undefined } },
      process: { running: true, pause: log("end") },
      handoffs: { forget: log("forget") }, incoming: { dispose: () => undefined }, collaboration: { disconnect: () => undefined },
      status: {},
      chat: { note: log("note"), reconnecting: log("reconnecting"), reset: log("reset") },
    }) as unknown as Refusable;
    return { controller, seen };
  }

  it("keeps the room running and asks again when the room is full", async () => {
    const { controller, seen } = hosting();
    await controller.handleFatalRoomError("Room participant limit of 32 reached", { code: closeCode.full, outdated: false });
    await controller.handleFatalRoomError("Room participant limit of 32 reached", { code: closeCode.full, outdated: false });
    expect(seen).toEqual(["reconnecting", "note", "retry", "reconnecting", "retry"]);
  });

  it("ends the room for a refusal that is final", async () => {
    const { controller, seen } = hosting();
    await controller.handleFatalRoomError("Room not found", { code: closeCode.notFound, outdated: false });
    expect(seen).toContain("end");
    expect(seen).not.toContain("retry");
  });
});
