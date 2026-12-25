import * as vscode from "vscode";
import type { AgentPermissionMode } from "@multicode/protocol";

/**
 * The one place MultiCode reads its settings. VS Code's merged value lets the open folder's `.vscode/settings.json`
 * win over the person's own User settings, and that file belongs to whoever writes the repository or hosts the room
 * whose mirror is open. So the folder never decides who pays, how the agent asks, which relay is used, or what is
 * shared about the person: those come from the person's own settings, and a folder can at most be stricter.
 *
 * The manifest's `scope` does not do this alone: with a remote window (SSH, WSL, a container) a `machine` setting is
 * not read from the person's local User settings, and an `application` one is read neither from the remote machine's
 * settings nor from a profile's, so changing the scope would silently drop values people have set.
 */

/** Settings only the person decides: a folder's value is ignored. The machine-scoped ones VS Code already keeps from folders. */
const ownSettings = [
  "executable", "codexExecutable", "claudeExecutable",
  "claudeSandbox", "claudeSandboxAllowedDomains", "claudeMcpServers", "codexMcpServers", "claudeCommands",
  "claudeAuthentication", "displayName", "relayUrl", "notifications",
] as const;

/** Settings a folder may make stricter than the person's own value, never looser: the value to use, given both. */
const stricterSettings: { [key: string]: (own: unknown, folder: unknown) => unknown } = {
  claudeMode: stricterMode,
  codexMode: stricterMode,
  promptLimit: (own, folder) => lowerLimit(own, folder, validPromptLimit),
  spendLimitUsd: (own, folder) => lowerLimit(own, folder, validSpendLimit),
  // Turned on by a folder only once the person agrees (askForProjectSettings).
  claudeProjectSettings: bothOn,
  creditInPullRequests: bothOn,
  mentionMultiCodeInPullRequests: bothOn,
};

/** Settings a trusted folder may choose: which agent the Host picker lists first. */
const folderSettings = ["defaultAgent"] as const;

export type OwnSetting = (typeof ownSettings)[number];
/** Every setting this file knows how to read, by its key without `multicode.`; a test holds it against package.json. */
export const settingKeys: readonly string[] = [...ownSettings, ...Object.keys(stricterSettings), ...folderSettings];

/** Planning changes nothing, and asking is stricter than editing without asking. Codex's sandboxed mode and asking are different protections, so neither replaces the other. */
function stricterMode(own: unknown, folder: unknown): unknown {
  return folder === "plan" || (folder === "ask" && own === "auto-edit") ? folder : own;
}

function lowerLimit(own: unknown, folder: unknown, valid: (value: unknown) => value is number): unknown {
  return valid(folder) && (!valid(own) || folder < own) ? folder : own;
}

function bothOn(own: unknown, folder: unknown): unknown {
  return folder === false ? false : own;
}

export const validPromptLimit = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 0;
/** In whole cents, as the host reads it. */
export const validSpendLimit = (value: unknown): value is number => typeof value === "number" && value >= 0.01 && value <= 100_000;

const configuration = () => vscode.workspace.getConfiguration("multicode");

/** A setting's value: the person's own (User settings, or a remote machine's), or the default, as the lists above let a folder change it. */
export function setting<T>(key: string, fallback: T): T {
  const values = configuration().inspect<T>(key);
  const own = values?.globalValue ?? values?.defaultValue ?? fallback;
  const folder = values?.workspaceFolderValue ?? values?.workspaceValue;
  if (folder === undefined) return own;
  if ((folderSettings as readonly string[]).includes(key)) return folder;
  return (stricterSettings[key]?.(own, folder) ?? own) as T;
}

/** The approval mode for new rooms, and the default the CLI starts in when it is told none. */
export function modeSetting(agent: "claude" | "codex"): { mode: AgentPermissionMode; defaultMode: AgentPermissionMode } {
  const key = `${agent}Mode`, fallback = agent === "claude" ? "ask" : "sandboxed";
  return { mode: setting<AgentPermissionMode>(key, fallback), defaultMode: configuration().inspect<AgentPermissionMode>(key)?.defaultValue ?? fallback };
}

/** Saves a setting where `setting` reads it: the person's User settings, never the folder's. */
export async function saveSetting(key: string, value: unknown): Promise<void> {
  await configuration().update(key, value, vscode.ConfigurationTarget.Global);
}

const projectSettingsAnswerKey = "multicode.projectSettingsAnswer";

/**
 * Whether a Claude room hosted here loads the repository's .claude/settings.json, whose allow rules and hooks skip the
 * room's approvals. The person's own setting decides. A folder that turns it on, as a person or the repository may
 * have written, is asked about once and the answer kept in VS Code's own storage for the folder. Undefined: the
 * person dismissed the question, so nothing should start.
 */
export async function loadProjectSettings(state: vscode.Memento, ask: (message: string, options: vscode.MessageOptions, ...items: string[]) => Thenable<string | undefined>): Promise<boolean | undefined> {
  if (setting("claudeProjectSettings", false)) return true;
  const values = configuration().inspect<boolean>("claudeProjectSettings");
  if (values?.globalValue !== undefined || (values?.workspaceFolderValue ?? values?.workspaceValue) !== true) return false;
  const answered = state.get<boolean>(projectSettingsAnswerKey);
  if (answered !== undefined) return answered;
  const load = "Load Them", without = "Host Without Them";
  const choice = await ask("Load this repository's Claude settings?", {
    modal: true,
    detail: "This folder's settings turn on multicode.claudeProjectSettings. The allow rules and hooks in its .claude/settings.json would then take effect without the room's approval, so load them only if you trust everyone who can change this repository.\n\nMultiCode remembers your answer for this folder.",
  }, load, without);
  if (choice !== load && choice !== without) return undefined;
  await state.update(projectSettingsAnswerKey, choice === load);
  return choice === load;
}

const ignoredNoticeKey = "multicode.ignoredFolderSettingsShown";

/** The folder's settings that `setting` does not use, for a notice shown once for each value: only those not named before. */
export async function ignoredFolderSettings(state: vscode.Memento): Promise<string[]> {
  const shown = state.get<Record<string, string>>(ignoredNoticeKey) ?? {}, now: Record<string, string> = {};
  for (const key of settingKeys) {
    const values = configuration().inspect(key);
    const folder = values?.workspaceFolderValue ?? values?.workspaceValue;
    // Asked about when a room is hosted, unless the person's own setting has decided.
    if (folder === undefined || (key === "claudeProjectSettings" && values?.globalValue === undefined)) continue;
    const value = JSON.stringify(folder);
    if (JSON.stringify(setting(key, values?.defaultValue)) !== value) now[key] = value;
  }
  const unseen = Object.keys(now).filter((key) => shown[key] !== now[key]);
  if (unseen.length) await state.update(ignoredNoticeKey, now);
  return unseen.map((key) => `multicode.${key}`);
}
