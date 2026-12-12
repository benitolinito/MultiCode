import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { installed, showWarningMessage, showInformationMessage, executeCommand, registerCommand, registerWebviewViewProvider } = vi.hoisted(() => ({
  installed: new Set<string>(),
  showWarningMessage: vi.fn((..._args: unknown[]): Promise<unknown> => Promise.resolve(undefined)),
  showInformationMessage: vi.fn((..._args: unknown[]): Promise<unknown> => Promise.resolve(undefined)),
  executeCommand: vi.fn((..._args: unknown[]): Promise<unknown> => Promise.resolve(undefined)),
  registerCommand: vi.fn(),
  registerWebviewViewProvider: vi.fn(),
}));

vi.mock("vscode", () => ({
  extensions: { getExtension: (id: string) => installed.has(id.toLowerCase()) ? { id } : undefined },
  window: { showWarningMessage, showInformationMessage, showErrorMessage: () => Promise.resolve(undefined), registerWebviewViewProvider, createOutputChannel: vi.fn(), createStatusBarItem: vi.fn() },
  commands: { executeCommand, registerCommand },
}));

// Imported after the mock so they see the stubbed module.
import type { ExtensionContext } from "vscode";
import { activate } from "./extension.js";
import { offerOldPublisherUninstall, oldExtensionId, oldPublisherInstalled, oldPublisherMessage, reloadAction, uninstallOldAction } from "./old-publisher.js";

const newContext = { extension: { id: "benitolinito.multicode" } };

afterEach(() => {
  installed.clear();
  for (const mock of [showWarningMessage, showInformationMessage, executeCommand, registerCommand, registerWebviewViewProvider]) mock.mockReset();
  showWarningMessage.mockResolvedValue(undefined);
  showInformationMessage.mockResolvedValue(undefined);
  executeCommand.mockResolvedValue(undefined);
});

describe("oldPublisherInstalled", () => {
  it("is false when only the new extension is installed, without reading the context", () => {
    expect(oldPublisherInstalled({} as Pick<ExtensionContext, "extension">)).toBe(false);
  });

  it("is false when the new extension (the manifest's ID) is installed alone", () => {
    const manifest = JSON.parse(readFileSync(path.resolve(__dirname, "../package.json"), "utf8")) as { publisher: string; name: string };
    const id = `${manifest.publisher}.${manifest.name}`;
    expect(id).toBe(newContext.extension.id);
    expect(id.toLowerCase()).not.toBe(oldExtensionId);
    installed.add(id.toLowerCase());
    expect(oldPublisherInstalled({ extension: { id } } as Pick<ExtensionContext, "extension">)).toBe(false);
  });

  it("is true when the old extension is installed next to the new one", () => {
    installed.add(oldExtensionId);
    expect(oldPublisherInstalled(newContext as Pick<ExtensionContext, "extension">)).toBe(true);
  });

  it("is false in the old extension itself, whatever the ID's case", () => {
    installed.add(oldExtensionId);
    expect(oldPublisherInstalled({ extension: { id: "Benitolinito1.MultiCode-VSCode" } } as Pick<ExtensionContext, "extension">)).toBe(false);
  });
});

describe("offerOldPublisherUninstall", () => {
  it("does nothing when the warning is dismissed", async () => {
    await offerOldPublisherUninstall();
    expect(showWarningMessage).toHaveBeenCalledWith(oldPublisherMessage, uninstallOldAction);
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it("uninstalls the old extension, then reloads when asked", async () => {
    showWarningMessage.mockResolvedValue(uninstallOldAction);
    showInformationMessage.mockResolvedValue(reloadAction);
    await offerOldPublisherUninstall();
    expect(executeCommand.mock.calls).toEqual([
      ["workbench.extensions.uninstallExtension", oldExtensionId],
      ["workbench.action.reloadWindow"],
    ]);
  });

  it("does not reload unless asked", async () => {
    showWarningMessage.mockResolvedValue(uninstallOldAction);
    await offerOldPublisherUninstall();
    expect(executeCommand.mock.calls).toEqual([["workbench.extensions.uninstallExtension", oldExtensionId]]);
  });
});

describe("activate with the old extension installed", () => {
  it("registers nothing and shows one warning", () => {
    installed.add(oldExtensionId);
    const context = { subscriptions: [] as unknown[], ...newContext };
    activate(context as unknown as ExtensionContext);
    expect(registerCommand).not.toHaveBeenCalled();
    expect(registerWebviewViewProvider).not.toHaveBeenCalled();
    expect(context.subscriptions).toEqual([]);
    expect(showWarningMessage).toHaveBeenCalledTimes(1);
    expect(showWarningMessage).toHaveBeenCalledWith(oldPublisherMessage, uninstallOldAction);
  });
});
