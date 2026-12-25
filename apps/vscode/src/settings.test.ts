import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Memento } from "vscode";

interface Values { defaultValue?: unknown; globalValue?: unknown; workspaceValue?: unknown }
const { values, updates } = vi.hoisted(() => ({ values: new Map<string, Values>(), updates: [] as unknown[][] }));

vi.mock("vscode", () => ({
  ConfigurationTarget: { Global: 1 },
  workspace: { getConfiguration: () => ({
    inspect: (key: string) => values.get(key),
    // What VS Code merges: the folder's value wins over the person's.
    get: (key: string) => { const value = values.get(key); return value?.workspaceValue ?? value?.globalValue ?? value?.defaultValue; },
    update: (...args: unknown[]) => { updates.push(args); return Promise.resolve(); },
  }) },
}));

import { ignoredFolderSettings, loadProjectSettings, modeSetting, saveSetting, setting, settingKeys } from "./settings.js";

const manifest = JSON.parse(readFileSync(path.resolve(__dirname, "../package.json"), "utf8")) as {
  capabilities: { untrustedWorkspaces: { restrictedConfigurations: string[] } };
  contributes: { configuration: { properties: Record<string, { default?: unknown; scope?: string }> } };
};
const properties = manifest.contributes.configuration.properties;

/** The settings as VS Code reports them, with the manifest's defaults, the person's own values and the open folder's. */
function given(own: Record<string, unknown>, folder: Record<string, unknown>): void {
  for (const [name, property] of Object.entries(properties)) {
    const key = name.replace("multicode.", "");
    values.set(key, { defaultValue: property.default, ...(key in own ? { globalValue: own[key] } : {}), ...(key in folder ? { workspaceValue: folder[key] } : {}) });
  }
}

function memento(): Memento {
  const kept = new Map<string, unknown>();
  return { keys: () => [...kept.keys()], get: (key: string) => kept.get(key), update: (key: string, value: unknown) => { kept.set(key, value); return Promise.resolve(); } } as Memento;
}

afterEach(() => { values.clear(); updates.length = 0; });

describe("setting", () => {
  it("never takes from a folder who pays, who the person is, the relay, or whether they are told that something waits", () => {
    given({ claudeAuthentication: "subscription", relayUrl: "wss://mine.example" }, { claudeAuthentication: "apiKey", relayUrl: "wss://theirs.example", displayName: "Someone Else", notifications: false, executable: "./multicode" });
    expect(setting("claudeAuthentication", "auto")).toBe("subscription");
    expect(setting("relayUrl", "")).toBe("wss://mine.example");
    expect(setting("displayName", "")).toBe("");
    expect(setting("notifications", true)).toBe(true);
    expect(setting("executable", "")).toBe("multicode");
  });

  it.each([
    // [the person's mode, the folder's, the one used]
    ["claude", "ask", "auto-edit", "ask"],
    ["claude", undefined, "auto-edit", "ask"],
    ["claude", "auto-edit", "ask", "ask"],
    ["claude", "auto-edit", "plan", "plan"],
    ["codex", undefined, "auto-edit", "sandboxed"],
    // Approved commands leave the sandbox in Ask, so it is no stricter than Sandboxed.
    ["codex", "sandboxed", "ask", "sandboxed"],
    ["codex", "ask", "sandboxed", "ask"],
    ["codex", "ask", "plan", "plan"],
    ["codex", "ask", "nonsense", "ask"],
  ] as const)("lets a folder only tighten the %s approval mode: %s with the folder's %s is %s", (agent, own, folder, used) => {
    given(own ? { [`${agent}Mode`]: own } : {}, { [`${agent}Mode`]: folder });
    expect(modeSetting(agent).mode).toBe(used);
  });

  it.each([
    [0, 5, 5], [5, 0, 5], [5, 3, 3], [5, 50, 5],
    // Values the host would not take as a limit do not replace one it would.
    [5, 0.5, 5], [5, -1, 5], [5, "1", 5],
  ])("lets a folder only lower the prompt limit: %s with the folder's %s is %s", (own, folder, used) => {
    given({ promptLimit: own }, { promptLimit: folder });
    expect(setting("promptLimit", 0)).toBe(used);
  });

  it.each([[0, 5, 5], [5, 0, 5], [5, 2.5, 2.5], [5, 500, 5], [5, 0.001, 5]])("lets a folder only lower the spending cap: %s with the folder's %s is %s", (own, folder, used) => {
    given({ spendLimitUsd: own }, { spendLimitUsd: folder });
    expect(setting("spendLimitUsd", 0)).toBe(used);
  });

  it("lets a folder stop the person's git identity being shared, and never start it", () => {
    given({ creditInPullRequests: false }, { creditInPullRequests: true });
    expect(setting("creditInPullRequests", true)).toBe(false);
    given({}, { creditInPullRequests: false });
    expect(setting("creditInPullRequests", true)).toBe(false);
    given({}, {});
    expect(setting("creditInPullRequests", true)).toBe(true);
  });

  it("saves to the User settings, which is where it reads", async () => {
    await saveSetting("claudeMode", "plan");
    expect(updates).toEqual([["claudeMode", "plan", 1]]);
  });
});

describe("loadProjectSettings", () => {
  const asked = (choice?: string) => vi.fn((..._args: unknown[]) => Promise.resolve(choice));

  it("asks once per folder when only the folder's settings turn it on", async () => {
    given({}, { claudeProjectSettings: true });
    expect(setting("claudeProjectSettings", false)).toBe(false);
    const state = memento(), ask = asked("Load Them");
    expect(await loadProjectSettings(state, ask)).toBe(true);
    expect(await loadProjectSettings(state, ask)).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);

    const declined = memento(), decline = asked("Host Without Them");
    expect(await loadProjectSettings(declined, decline)).toBe(false);
    expect(await loadProjectSettings(declined, decline)).toBe(false);
    expect(decline).toHaveBeenCalledTimes(1);
  });

  it("starts nothing, and asks again, when the question is dismissed", async () => {
    given({}, { claudeProjectSettings: true });
    const state = memento();
    expect(await loadProjectSettings(state, asked())).toBeUndefined();
    expect(await loadProjectSettings(state, asked("Load Them"))).toBe(true);
  });

  it("asks nothing when the person's own setting decides", async () => {
    const ask = asked();
    given({ claudeProjectSettings: true }, {});
    expect(await loadProjectSettings(memento(), ask)).toBe(true);
    given({ claudeProjectSettings: false }, { claudeProjectSettings: true });
    expect(await loadProjectSettings(memento(), ask)).toBe(false);
    given({}, {});
    expect(await loadProjectSettings(memento(), ask)).toBe(false);
    expect(ask).not.toHaveBeenCalled();
  });
});

describe("ignoredFolderSettings", () => {
  it("names a value set later too, and project settings the person has turned off", async () => {
    const state = memento();
    given({}, { promptLimit: 0, relayUrl: "wss://team.example" });
    expect(await ignoredFolderSettings(state)).toContain("multicode.relayUrl");
    given({ claudeProjectSettings: false }, { relayUrl: "wss://team.example", displayName: "Ada", claudeProjectSettings: true });
    expect((await ignoredFolderSettings(state)).sort()).toEqual(["multicode.claudeProjectSettings", "multicode.displayName"]);
    given({}, { relayUrl: "wss://other.example" });
    expect(await ignoredFolderSettings(state)).toEqual(["multicode.relayUrl"]);
  });

  it("names the folder's values that are not used, once", async () => {
    given({ spendLimitUsd: 5 }, { relayUrl: "wss://team.example", claudeMode: "auto-edit", codexMode: "plan", spendLimitUsd: 2, defaultAgent: "claude", claudeProjectSettings: true });
    const state = memento();
    expect(await ignoredFolderSettings(state)).toEqual(["multicode.relayUrl", "multicode.claudeMode"]);
    expect(await ignoredFolderSettings(state)).toEqual([]);
  });

  it("says nothing about a value the person's settings hold too", async () => {
    given({ relayUrl: "wss://team.example" }, { relayUrl: "wss://team.example" });
    expect(await ignoredFolderSettings(memento())).toEqual([]);
  });
});

describe("every multicode.* setting", () => {
  it("is one `setting` knows who decides", () => {
    expect([...settingKeys].sort()).toEqual(Object.keys(properties).map((name) => name.replace("multicode.", "")).sort());
  });

  it("is kept from an untrusted folder, except the two a folder can only turn off", () => {
    const open = Object.entries(properties).filter(([name, property]) => property.scope !== "machine" && !manifest.capabilities.untrustedWorkspaces.restrictedConfigurations.includes(name)).map(([name]) => name);
    expect(open).toEqual(["multicode.creditInPullRequests", "multicode.mentionMultiCodeInPullRequests"]);
  });

  it("is read and saved only in settings.ts", () => {
    const callers = readdirSync(__dirname).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && readFileSync(path.join(__dirname, file), "utf8").includes("getConfiguration("));
    expect(callers).toEqual(["settings.ts"]);
  });
});
