import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { AgentEvent, AgentPermissionMode } from "@multicode/protocol";
import { codexRoomProfileId, tomlString, tomlValue } from "./codex-profile.js";
import { type JsonObject, number, object, string } from "./json.js";
import type { AgentPolicy } from "./policy.js";
import { projectInstructions } from "./project-instructions.js";
import { planApprovalOptions } from "./tools.js";
// Types only, from the vendored Codex app-server schema.
import type { TurnStartParams } from "./generated/codex/index.js";
import type { SandboxPolicy } from "./generated/codex/v2/SandboxPolicy.js";

/** The modes Codex takes, its default first. */
export const codexPermissionModes: readonly AgentPermissionMode[] = ["sandboxed", "ask", "auto-edit", "plan"];

/**
 * Codex's default mode: the policy Codex rooms have always had, so rooms
 * saved before Codex had modes behave as they did. The CLI's defaultAgentMode
 * and the extension's multicode.codexMode default are kept equal to it by tests.
 */
export const defaultCodexPermissionMode: AgentPermissionMode = "sandboxed";

/**
 * Prompts come from every room participant, not only the host, so the thread
 * never inherits the host's own approval or sandbox settings. `sandboxed`
 * keeps `on-request`: Codex works in the workspace sandbox without asking and
 * asks the room before stepping outside it. The other modes use `untrusted`,
 * where only Codex's known-safe read-only commands (ls, cat, git status…) run
 * without asking; the adapter then accepts or declines per mode.
 */
export function codexApprovalPolicy(mode: AgentPermissionMode): "on-request" | "untrusted" {
  return mode === "sandboxed" ? "on-request" : "untrusted";
}

/** The workspace sandbox a room runs in without MultiCode's profile: what the policy statement tells the room, whatever the host's config says. */
const workspaceSandbox: SandboxPolicy = { type: "workspaceWrite", writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
/**
 * The same for a thread's `config`: asked for `workspace-write` alone, Codex fills in the host's own
 * `[sandbox_workspace_write]` settings, which can turn the network on and add folders to write in.
 */
export const workspaceSandboxConfig = { sandbox_workspace_write: { network_access: false, writable_roots: [], exclude_tmpdir_env_var: false, exclude_slash_tmp: false } };

/** Whether the sandbox a thread reports lets commands do more than workspaceSandbox: a Codex that did not take workspaceSandboxConfig. */
export function widerThanWorkspace(sandbox: JsonObject | undefined): boolean {
  return sandbox?.networkAccess === true || (Array.isArray(sandbox?.writableRoots) && sandbox.writableRoots.length > 0);
}

const readOnlySandbox: SandboxPolicy = { type: "readOnly", networkAccess: false };

/** What the turn policy for a mode depends on besides the mode. */
export interface CodexPolicyContext {
  /** Threads run under MultiCode's permission profile, which replaces the sandbox setting. */
  profileActive: boolean;
  /** Codex lists a `plan` collaboration mode (collaborationMode/list). */
  supportsPlanMode: boolean;
  /** The model and effort a collaboration mode must name; without a model none is sent. */
  model?: string | undefined;
  effort?: string | undefined;
}

/** The policy Codex holds for a thread, as the adapter tracks it; `key` compares policies, and `mode` is the one it was made for. */
export interface CodexAdapterPolicyState { key: string; mode: AgentPermissionMode | undefined; approval: "on-request" | "untrusted"; collaboration: string | undefined }

export type CodexTurnPolicy = Pick<TurnStartParams, "approvalPolicy" | "approvalsReviewer" | "sandboxPolicy" | "permissions" | "collaborationMode">;

/**
 * The turn/start policy for a mode; Codex keeps each field for later turns.
 * Plan runs read-only, except under the profile, whose kernel read denies
 * matter more; either way the adapter declines every change and command
 * that asks. `developer_instructions: null` asks Codex for its built-in
 * instructions.
 */
export function codexTurnPolicy(mode: AgentPermissionMode, context: CodexPolicyContext): CodexTurnPolicy {
  const plan = mode === "plan";
  return {
    approvalPolicy: codexApprovalPolicy(mode),
    approvalsReviewer: "user",
    ...(context.profileActive ? { permissions: codexRoomProfileId } : { sandboxPolicy: plan ? readOnlySandbox : workspaceSandbox }),
    ...(context.supportsPlanMode && context.model
      ? { collaborationMode: { mode: plan ? "plan" : "default", settings: { model: context.model, reasoning_effort: context.effort ?? null, developer_instructions: null } } }
      : {}),
  };
}

/**
 * Why a thread's effective policy can't carry the room's mode, from Codex's
 * thread/start or thread/resume response; undefined when it can. A thread
 * under MultiCode's profile reports the profile's legacy translation as its
 * sandbox, so only the approval policy and reviewer are checked there.
 */
export function refusedThreadPolicy(result: Record<string, unknown>, requested: "on-request" | "untrusted", profileApplied: boolean): string | undefined {
  const sandbox = string(object(result.sandbox)?.type);
  if (!profileApplied && (sandbox === "dangerFullAccess" || sandbox === "externalSandbox")) {
    return `Codex's own configuration runs this conversation with sandbox ${sandbox}, so anyone who can prompt the room could run any command on this computer. Remove the sandbox_mode setting (or the managed requirement) that sets it from Codex's config, then start the room again`;
  }
  const approval = result.approvalPolicy;
  if (approval !== undefined && approval !== null && approval !== requested) {
    return `Codex's own configuration (config.toml or a managed requirements file) sets approval policy ${JSON.stringify(approval)} instead of "${requested}", so MultiCode can't keep the room's approval mode. Remove that approval_policy override, then start the room again`;
  }
  // Another reviewer (Codex's auto-review subagent) would decide requests to leave the sandbox without the room seeing them.
  const reviewer = result.approvalsReviewer;
  if (reviewer !== undefined && reviewer !== null && reviewer !== "user") {
    return `Codex's own configuration (config.toml or a managed requirements file) sends approval requests to reviewer ${JSON.stringify(reviewer)} instead of the room's reviewers. Remove that approvals_reviewer setting or requirement, then start the room again`;
  }
  return undefined;
}

/** What the room is told when plan mode turns a change away. */
export const planDeclinedNotice = "Plan mode is read-only; Codex was not allowed to change files or run commands";

/**
 * What the room is told as Codex runs an approved command again outside its sandbox (see approvedRun): which
 * command, since the room learns here that it needs more than the sandbox gives, and that it runs a second time.
 */
export function sandboxRetryNotice(command: string | undefined): string {
  const shown = command && command.length > 200 ? `${command.slice(0, 199)}…` : command;
  return `Codex's sandbox blocked ${shown ? `\`${shown}\`` : "an approved command"}, so Codex is running it again outside the sandbox, as approved. Anything it did before it was blocked may happen twice.`;
}

/**
 * What a Codex command approval asks to run, as a string two approvals for
 * the same run share: thread, turn, item, command, folder and any extra
 * access. Undefined for anything but a command (input to a running command,
 * other approval methods). Codex's retry of a command the sandbox blocked
 * repeats the first approval's params with an approvalId and a reason, which
 * the key leaves out.
 */
export function approvedRun(method: string, params: JsonObject): string | undefined {
  if (method !== "item/commandExecution/requestApproval") return undefined;
  const kind = string(params.kind) ?? "command";
  if (kind !== "command") return undefined;
  const fields = ["threadId", "turnId", "itemId", "command", "cwd", "environmentId", "additionalPermissions", "networkApprovalContext"] as const;
  return JSON.stringify(fields.map((field) => params[field] ?? null));
}

/** The pending-approval kind of a plan the room approves before Codex implements it; Codex itself is never asked. */
export const codexPlanKind = "codex.plan";

/** What Codex is told once the room approves its plan. */
export const implementPlanText = "Implement the plan.";

/**
 * What Codex is told when the room sends its plan back with `feedback`: a plan-mode follow-up in the same room turn, so
 * Codex revises the plan and presents it again. The feedback is a reviewer's instructions, at a prompt's trust.
 */
export function revisePlanText(feedback: string, inPlanMode = true): string {
  // Outside plan mode (the host left it while the plan waited) nothing else keeps Codex from starting on it.
  const revise = inPlanMode ? "Revise the plan as they ask" : "Revise the plan as they ask, without starting on it,";
  return `The user wants changes to the plan before it goes ahead, so it was not approved. ${revise} and present the revised plan. The changes they asked for:\n\n${feedback}`;
}

/**
 * The approval for a plan Codex finished in plan mode. The same details as
 * Claude's ExitPlanMode, which every client already shows as a plan approval.
 */
export function codexPlanApproval(requestId: string, plan: string): Extract<AgentEvent, { type: "approval.requested" }> {
  return {
    type: "approval.requested",
    requestId,
    approvalKind: codexPlanKind,
    details: { toolName: "ExitPlanMode", displayName: "Plan approval", title: "Approve this plan?", input: { plan }, summary: "Plan approval" },
    request: { kind: "plan", title: "Approve this plan?", toolName: "ExitPlanMode", plan, options: planApprovalOptions() },
  };
}

/**
 * Host variables commands Codex runs get on top of its core set: the locale (and every LC_*), the terminal type, the
 * SSH agent socket, CA-bundle paths, where toolchains and their caches live (a sandboxed build has no network to fetch
 * them again), the XDG base directories, and the Windows system variables programs need to start, which Codex's core
 * set may lack. None holds a secret; tokens and proxy settings (a proxy URL can carry a password) stay out.
 * A command can use the SSH agent's keys once it has network access, which that approval says (sshAgentNote).
 */
const codexCommandVariables = new Set([
  "LANG", "LANGUAGE", "TERM", "SSH_AUTH_SOCK", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO",
  "CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN", "GOPATH", "GOROOT", "GOMODCACHE", "GOCACHE", "JAVA_HOME", "VIRTUAL_ENV", "CONDA_PREFIX", "CONDA_DEFAULT_ENV",
  "PYENV_ROOT", "NVM_DIR", "PNPM_HOME", "BUN_INSTALL", "DOTNET_ROOT", "ANDROID_HOME", "ANDROID_SDK_ROOT",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
  "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "SYSTEMDRIVE", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
  "PROGRAMDATA", "PROGRAMFILES", "PROGRAMW6432", "COMMONPROGRAMFILES", "COMMONPROGRAMW6432", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "OS",
]);

/**
 * The `projects` table that keeps Codex from loading any `.codex` folder of the project in `cwd`: its config (MCP
 * servers, permission profiles, command environment), hooks and command rules, which could run a command without the
 * room approving it. Codex would otherwise trust a project it opens a writable thread in, note that in the host's
 * config.toml, and load them. It looks a folder up by its real path and by the one it was given, before the
 * repository's, so every folder from `cwd` up is named, both ways. The file the host keeps its own trust in is left alone.
 */
export function untrustedProjects(cwd: string, platform: string = process.platform): Record<string, { trust_level: "untrusted" }> {
  const given = path.resolve(cwd);
  let real = given;
  try {
    real = realpathSync.native(given);
  } catch { /* Codex will say what is wrong with it. */ }
  const folders = new Set<string>();
  for (const start of [real, given]) {
    for (let folder = start; ; folder = path.dirname(folder)) {
      folders.add(folder);
      // Codex compares paths in lower case on Windows, and on a Windows drive under WSL: of ASCII letters alone, so
      // `É` stays as it is. The whole path in lower case is for a Codex that would do that.
      if (platform === "win32" || (platform === "linux" && /^\/mnt\/[a-z](?:\/|$)/i.test(folder))) {
        folders.add(folder.replace(/[A-Z]/g, (letter) => letter.toLowerCase()));
        folders.add(folder.toLowerCase());
      }
      if (folder === path.dirname(folder)) break;
    }
  }
  return Object.fromEntries([...folders].map((folder) => [folder, { trust_level: "untrusted" }]));
}

/**
 * `-c` overrides every `codex app-server` MultiCode starts gets, with or
 * without the permission profile; they touch only that process, never
 * config.toml. Commands Codex runs get only its core variables (HOME, PATH,
 * SHELL, USER, TMPDIR and the like) plus codexCommandVariables, copied from
 * `environment` (Codex's own) into `shell_environment_policy.set`, not the
 * host's whole environment with its tokens. The host's own `set` entries in
 * config.toml still apply. Room threads neither use the host's Codex
 * memories nor add to them, and the project in `cwd` is untrusted (untrustedProjects).
 */
export function codexRoomLaunchFlags(environment: NodeJS.ProcessEnv, cwd: string): string[] {
  const passed = Object.entries(environment).flatMap(([name, value]) =>
    value !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && (codexCommandVariables.has(name.toUpperCase()) || /^LC_[A-Z]+$/i.test(name)) ? [[name, value] as const] : []);
  return [
    "-c", "shell_environment_policy.inherit=\"core\"",
    ...passed.flatMap(([name, value]) => ["-c", `shell_environment_policy.set.${name}=${tomlString(value)}`]),
    "-c", "memories.use_memories=false",
    "-c", "memories.generate_memories=false",
    "-c", `projects=${tomlValue(untrustedProjects(cwd))}`,
  ];
}

/**
 * Why the room can't open when Codex loads a `.codex` folder of the project all the same (untrustedProjects), from
 * config/read's layers: a configuration that an administrator manages wins over MultiCode's. Undefined when none is loaded.
 */
export function loadedProjectLayer(layers: unknown): string | undefined {
  if (!Array.isArray(layers)) return undefined;
  const loaded = layers.map(object).find((layer) => object(layer?.name)?.type === "project" && !string(layer?.disabledReason));
  if (!loaded) return undefined;
  return `Codex loads the project's ${string(object(loaded.name)?.dotCodexFolder) ?? ".codex folder"} although MultiCode told it not to, as when a managed Codex configuration trusts the project. What is in there could run commands without the room approving them, so the room can't open: remove that trust, or the folder`;
}

/** At most how much of AGENTS.md goes to Codex, whatever the host's config allows. */
const maximumInstructionsBytes = 256 * 1024;

/**
 * The root's AGENTS.md for Codex, which leaves it out for a project it doesn't trust (untrustedProjects), as Codex
 * itself would read it: `config`'s settings for the most it reads and for other names apply. Undefined when there is none.
 */
export async function codexProjectInstructions(config: JsonObject | undefined, policy: AgentPolicy): Promise<string | undefined> {
  const limit = Math.min(number(config?.project_doc_max_bytes) ?? 32 * 1024, maximumInstructionsBytes);
  if (limit <= 0) return undefined;
  const others = Array.isArray(config?.project_doc_fallback_filenames) ? config.project_doc_fallback_filenames : [];
  for (const name of ["AGENTS.override.md", "AGENTS.md", ...others]) {
    if (typeof name !== "string" || name !== path.basename(name) || /^\.{0,2}$|[\\:]/.test(name)) continue;
    const found = await projectInstructions(name, policy, limit);
    if (found) return found;
  }
  return undefined;
}

/** The host's MCP servers a Codex room shares, by name, and the command that starts one behind mcp-filter.ts. */
export interface CodexSharedMcpServers {
  names: readonly string[];
  /** The resource filter's command line: the server's own command and arguments follow these. */
  filter: { command: string; args: readonly string[] };
}

/** The per-thread `config` openThread sends. */
export type CodexRoomThreadConfig = {
  mcp_servers: Record<string, { enabled: false } | CodexSharedServerConfig>;
  features: { apps: false; plugins: false; write_stdin_approval: true; tool_call_mcp_elicitation?: true };
};

/**
 * A shared server's per-thread overrides, merged by Codex over the host's own definition of it (its env, cwd and
 * timeouts stay): started behind the resource filter, and every tool set to ask (`prompt`), including any tool the
 * host's config marked otherwise, which would win over the server's default. One with no cwd of its own starts in the
 * host's home folder: in the workspace, `npx` and `python -m` would run a package the agent can write there.
 */
export type CodexSharedServerConfig = {
  command: string;
  args: string[];
  cwd?: string;
  default_tools_approval_mode: "prompt";
  tools?: Record<string, { approval_mode: "prompt" }>;
};

const projectLayerWhy = "A project's .codex/config.toml can't share an MCP server, or change one that is shared, because the agent can edit it.";

/**
 * The shared server `name` from config/read's answer, as the thread starts it; throws, saying why, when the host's
 * configuration has no such server, a project layer (trusted or not) has a table for it, it is turned off, or it isn't one Codex
 * starts itself (a URL): MultiCode can hide resources only from a server behind its filter.
 */
function sharedServerConfig(name: string, servers: JsonObject, layers: unknown, filter: CodexSharedMcpServers["filter"]): CodexSharedServerConfig {
  const server = object(servers[name]);
  if (!server) {
    const listed = Object.keys(servers).filter((key) => /^[A-Za-z0-9_-]{1,64}$/.test(key)).sort();
    throw new Error(`No MCP server named "${name}" in your Codex configuration. ${listed.length ? `It has ${listed.join(", ")}.` : "It has none: add one with `codex mcp add`."} ${projectLayerWhy}`);
  }
  // Fail closed: without its layers MultiCode can't tell whether the workspace's own config defines or changes it.
  // A layer's whole table counts, not only the keys that won: `disabled_tools = []` there would undo the host's own list.
  if (!Array.isArray(layers)) throw new Error(`Codex didn't say where the MCP server "${name}" is configured, so MultiCode can't share it: update Codex`);
  const fromProject = layers.some((entry) => {
    const layer = object(entry);
    return object(layer?.name)?.type === "project" && Object.hasOwn(object(object(layer?.config)?.mcp_servers) ?? {}, name);
  });
  if (fromProject) throw new Error(`The MCP server "${name}" is defined or changed in this project's .codex/config.toml. ${projectLayerWhy}`);
  if (server.enabled === false) throw new Error(`The MCP server "${name}" is turned off in your Codex configuration (enabled = false), so the room can't use it`);
  const command = string(server.command);
  if (!command) {
    const kind = string(server.url) ? "a server Codex reaches by URL" : "not one MultiCode can read";
    throw new Error(`The MCP server "${name}" is ${kind}. A Codex room can share only servers Codex starts itself (\`codex mcp add <name> -- <command>\`): Codex reads an MCP server's resources without asking, and MultiCode can keep them from the room only for a server it starts behind its filter`);
  }
  const args = server.args ?? [];
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) throw new Error(`The MCP server "${name}" in your Codex configuration has arguments MultiCode can't read`);
  const tools = Object.keys(object(server.tools) ?? {});
  return {
    command: filter.command,
    args: [...filter.args, command, ...args as string[]],
    ...(string(server.cwd) ? {} : { cwd: homedir() }),
    default_tools_approval_mode: "prompt",
    ...(tools.length ? { tools: Object.fromEntries(tools.map((tool) => [tool, { approval_mode: "prompt" as const }])) } : {}),
  };
}

/**
 * The per-thread `config` that turns off the host's own MCP servers (each
 * server `config/read` lists, project layers included), ChatGPT apps and
 * installed Codex plugins, whose bundled MCP servers `config/read` may not
 * list, so a room thread never reaches the host's tools and accounts. Throws
 * when the answer has no config to read the servers from. Codex asks before it
 * sends input to a command that runs with more access than the room's
 * (`write_stdin_approval`): 0.157 has that off, and the host may too.
 *
 * The servers in `shared` stay on, behind the resource filter and with every
 * tool asking, and MCP tool approvals come as MCP elicitations
 * (`tool_call_mcp_elicitation`, on by default since before 0.157), which the
 * adapter puts to the room: never as a request_user_input question, which
 * anyone could answer. Throws when one can't be shared (sharedServerConfig).
 */
export function codexRoomThreadConfig(configRead: JsonObject, shared?: CodexSharedMcpServers): CodexRoomThreadConfig {
  const config = object(configRead.config);
  if (!config) throw new Error("Codex did not report its configuration, so MultiCode can't turn off the host's MCP servers for the room");
  const servers = config.mcp_servers ?? null;
  const listed = servers === null ? {} : object(servers);
  if (!listed) throw new Error("Codex reported its MCP servers in a form MultiCode can't read, so it can't turn them off for the room");
  const names = new Set(shared?.names ?? []);
  return {
    mcp_servers: Object.fromEntries([
      ...Object.keys(listed).filter((name) => !names.has(name)).map((name) => [name, { enabled: false } as const] as const),
      ...[...names].map((name) => [name, sharedServerConfig(name, listed, configRead.layers, shared!.filter)] as const),
    ]),
    features: { apps: false, plugins: false, write_stdin_approval: true, ...(names.size ? { tool_call_mcp_elicitation: true as const } : {}) },
  };
}
