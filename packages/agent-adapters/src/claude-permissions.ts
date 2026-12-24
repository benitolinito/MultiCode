import type { PermissionMode, PreSkillShellCommandHookInput, SyncHookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import type { AgentPermissionMode, ApprovalRequest } from "@multicode/protocol";
import { parseAgentPermissionMode } from "@multicode/protocol";
import { object, string as text } from "./json.js";

/**
 * Host-selected approval policy. `ask` requires a room decision for every
 * mutation and command, `auto-edit` lets Claude edit files inside the
 * workspace without asking, and `plan` keeps Claude read-only until a
 * reviewer approves its plan. Bypassing permissions is deliberately absent:
 * prompts come from every room participant, not only the host.
 */
export type ClaudePermissionMode = Exclude<AgentPermissionMode, "sandboxed">;

export const sdkPermissionModes: Record<ClaudePermissionMode, PermissionMode> = { ask: "default", "auto-edit": "acceptEdits", plan: "plan" };

/** MultiCode's mode for each SDK mode it models; auto, dontAsk and bypassPermissions have none. */
export const multicodePermissionModes = new Map<string, ClaudePermissionMode>(Object.entries(sdkPermissionModes).map(([mode, sdkMode]) => [sdkMode, mode as ClaudePermissionMode]));

/** How much each mode lets Claude do without asking the room, least first. */
const modeLatitude: Record<ClaudePermissionMode, number> = { plan: 0, ask: 1, "auto-edit": 2 };

/**
 * What Claude Code's answer to a mode change means for the room. Claude Code
 * names the mode now in effect, which can differ from the one asked for, so
 * that is the mode to record. An answer that names no mode (older SDKs and
 * Claude Code, other hosts) leaves the requested mode as the best guess, as
 * before. `unsafe` is a mode MultiCode does not model (auto, dontAsk,
 * bypassPermissions, or one newer than this code) or one that lets Claude do
 * more than the mode asked for: recording either would tell the room it is
 * asked about calls it is not.
 *
 * The adapter also reads the mode Claude Code reports without being asked
 * (its initialize answer, and the init frame at the start of each turn) this
 * way, with `requested` the mode the room is in.
 */
export function claudeModeAnswer(requested: ClaudePermissionMode, answer: unknown): { mode: ClaudePermissionMode } | { unsafe: string } {
  const reported = text(object(answer)?.mode);
  if (reported === undefined) return { mode: requested };
  const mode = multicodePermissionModes.get(reported);
  return mode !== undefined && modeLatitude[mode] <= modeLatitude[requested] ? { mode } : { unsafe: reported };
}

/**
 * What the host and room hear when Claude Code reports an unsafe mode (see
 * claudeModeAnswer). `when` says how the report came about, such as "after
 * MultiCode asked for ask".
 */
const unsafeModeNotice = (reported: string, when: string) => `Claude Code reports permission mode ${reported.slice(0, 40)} ${when}. MultiCode does not allow that mode, so it refuses every tool call Claude makes, and every shell command in a skill or slash command, until the host sets a mode again.`;

/** What the host and room hear when Claude Code reports a mode other than the one the room is in. */
export interface ModeNotices {
  /** Claude Code reports `reported`, a mode MultiCode does not allow (see claudeModeAnswer). */
  unsafe(reported: string): string;
  /** Claude Code reports `mode`, which lets Claude do less than the room's mode; the room's mode becomes `mode`. */
  narrower(mode: ClaudePermissionMode): string;
}

/** Claude Code's answer to a mode change MultiCode asked for. */
export const modeChangeNotices = (requested: ClaudePermissionMode): ModeNotices => ({
  unsafe: (reported) => unsafeModeNotice(reported, `after MultiCode asked for ${requested}`),
  narrower: (mode) => `Claude Code kept ${mode} mode when MultiCode asked for ${requested}; the room's mode says ${mode}.`,
});

/** What the host and room hear about a mode Claude Code reports on its own, at startup or at the start of a turn, while the room is in `roomMode`. */
export interface ReportedModeNotices extends ModeNotices {
  /** For the host: MultiCode asks Claude Code for the room's mode (see restoreRoomMode); `refusing` when tool calls are refused meanwhile. */
  asking(reported: string | undefined, refusing: boolean): string;
  /** Claude Code reported `reported`, an unsafe mode, and its answer to MultiCode's request for the room's mode named no mode. */
  unconfirmed(reported: string): string;
}

export const reportedModeNotices = (roomMode: ClaudePermissionMode, when: "start" | "turn"): ReportedModeNotices => {
  const how = when === "start" ? `when MultiCode started it in ${roomMode}` : `at the start of a turn while the room's mode is ${roomMode}`;
  return {
    unsafe: (reported) => unsafeModeNotice(reported, how),
    narrower: (mode) => `Claude Code reports ${mode} mode, not ${roomMode}; the room's mode says ${mode}.`,
    asking: (reported, refusing) => reported === undefined
      ? `Claude Code's initialize answer names no permission mode; MultiCode asks it for ${roomMode}.`
      : `Claude Code reports permission mode ${reported.slice(0, 40)} ${how}; MultiCode asks it for ${roomMode} again${refusing ? " and refuses tool calls until it answers" : ""}.`,
    unconfirmed: (reported) => `Claude Code reports permission mode ${reported.slice(0, 40)} ${how}, and its answer when MultiCode asked for ${roomMode} again named no mode. MultiCode does not allow that mode, so it refuses every tool call Claude makes, and every shell command in a skill or slash command, until Claude Code reports ${roomMode} at the start of a turn or the host sets a mode again.`,
  };
};

/**
 * Claude's answer to a tool call while an unsafe mode is in effect.
 * `restoring` is the mode MultiCode has asked Claude Code for and is still
 * waiting on (see restoreRoomMode).
 */
export const unsafeModeRefusal = (reported: string, restoring?: ClaudePermissionMode) => `MultiCode refuses tool calls while Claude Code reports permission mode ${reported.slice(0, 40)}, which the room did not choose. ${restoring === undefined ? "The host has to set the mode again." : `MultiCode has asked Claude Code for ${restoring} mode and is waiting for its answer.`}`;

/**
 * The oldest Claude Code known to run PreSkillShellCommand hooks: the one the
 * 0.3.337 Agent SDK bundles (0.3.239's types have no such event). A Claude
 * Code older than this, or one that does not report its version or whether it
 * registered the hooks, keeps skill and slash-command shell turned off
 * (disableSkillShellExecution), since nothing would check those commands.
 */
export const claudeSkillShellHookSince = "2.1.337";

/**
 * The oldest Claude Code that honours client_composed (see pushUserMessage). An older one, or one that does not
 * report its version, would read files named with `@` and run slash commands from a room prompt, so MultiCode
 * refuses the prompts it would act on (see promptCommandRefusal).
 */
export const claudeClientComposedSince = "2.1.248";

/**
 * Why a room prompt is refused when Claude Code may not honour client_composed: one that starts with `/` (other than
 * the room's /compact) or names something with `@` after a space, as Claude Code's own `@path` mentions do.
 * Undefined when Claude Code would pass the text on as written.
 */
export function promptCommandRefusal(text: string, version: string | undefined): string | undefined {
  if (!text.trimStart().startsWith("/") && !/(?:^|\s)@\S/.test(text)) return undefined;
  const which = version === undefined ? "This Claude Code does not say which version it is, so it" : `Claude Code ${version.slice(0, 40)}`;
  return `${which} may read files named with @ or run a slash command from this prompt, outside the room's file policy. Update Claude Code to ${claudeClientComposedSince} or newer, or send the prompt without them.`;
}

/**
 * How long Claude Code waits for the PreSkillShellCommand hook, in seconds
 * (the matcher's timeout). Claude Code runs a command whose hook timed out,
 * so the adapter gives up on the room a minute earlier and refuses it.
 */
export const skillShellHookTimeoutSeconds = 24 * 60 * 60;
export const skillShellApprovalTimeoutMs = (skillShellHookTimeoutSeconds - 60) * 1000;

/** The hook's answer: `allow` adds nothing (the command runs unless something else refuses it); `deny` keeps it from running. */
export function skillShellDecision(permissionDecision: "allow" | "deny", permissionDecisionReason: string): SyncHookJSONOutput {
  return { hookSpecificOutput: { hookEventName: "PreSkillShellCommand", permissionDecision, permissionDecisionReason } };
}

/** Claude's answer to a skill or slash-command shell command while an unsafe mode is in effect (see unsafeModeRefusal). */
export const unsafeModeSkillShellRefusal = (reported: string, restoring?: ClaudePermissionMode) => `MultiCode refuses shell commands in skills and slash commands while Claude Code reports permission mode ${reported.slice(0, 40)}, which the room did not choose. ${restoring === undefined ? "The host has to set the mode again." : `MultiCode has asked Claude Code for ${restoring} mode and is waiting for its answer.`}`;

/** Who started the skill or command, as the room is told. */
const skillShellStarters: Record<string, string> = { user: "a room member", claude: "Claude" };

/**
 * The room's prompt for a shell command written into a skill or custom slash
 * command (the !`command` syntax). It is shown as a command, as a Bash call
 * is, so session grants apply to it the same way; the title and reason say it
 * comes from /name and is not a tool call. Pure.
 */
export function claudeSkillShellApprovalRequest(input: Pick<PreSkillShellCommandHookInput, "tool_name" | "command_name" | "invoked_by"> & { cwd?: string }, command: string, policyWhy?: string): ApprovalRequest {
  const name = `/${input.command_name.replace(/^\//, "")}`;
  const starter = skillShellStarters[input.invoked_by];
  const origin = `This shell command is written into the skill or slash command ${name}${starter ? `, started by ${starter}` : ""}. It runs as ${name} loads, not as a tool call.`;
  return { kind: "command", title: `Allow ${name} to run a shell command?`, toolName: input.tool_name || "Bash", reason: policyWhy ? `${policyWhy} ${origin}` : origin, command, ...(input.cwd ? { cwd: input.cwd } : {}) };
}

/** The mode named by `value`, `ask` when there is none; throws on an unknown mode and on Codex's `sandboxed`. */
export function claudePermissionMode(value: string | undefined): ClaudePermissionMode {
  const mode = value === undefined ? "ask" : parseAgentPermissionMode(value);
  if (mode === "sandboxed") throw new Error("Claude has no sandboxed mode; use ask, auto-edit, or plan");
  return mode;
}
