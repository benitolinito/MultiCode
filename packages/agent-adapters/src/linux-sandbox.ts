/**
 * Whether bubblewrap can run on a Linux host. Both agents need it there:
 * Claude Code runs every shell command through it while
 * CLAUDE_CODE_SUBPROCESS_ENV_SCRUB is set (which MultiCode always sets) and
 * will not start without it, and Codex's Linux sandbox is built on it (Codex
 * brings its own copy when the system has none). Ubuntu 23.10 and later keep
 * unprivileged programs from creating user namespaces unless an AppArmor
 * profile allows them, which stops bubblewrap: every Claude shell command then
 * fails, and so does every command Codex runs in its sandbox.
 */
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import path from "node:path";

export type LinuxSandboxProblem =
  /** No `bwrap` on PATH. */
  | { kind: "missing"; apparmor: boolean }
  /** `bwrap` is there but can't create a user namespace; `apparmor` when Ubuntu's AppArmor restriction is on. */
  | { kind: "blocked"; apparmor: boolean; detail: string };

/** What the check needs from the system; tests give their own. */
export interface LinuxSandboxProbe {
  /** The `bwrap` on PATH, or undefined. */
  findBubblewrap(): Promise<string | undefined>;
  /** Whether /proc/sys/kernel/apparmor_restrict_unprivileged_userns is 1. */
  apparmorRestricted(): Promise<boolean>;
  /** Runs a trial bubblewrap; undefined when it worked, else the last line it printed. */
  trial(bwrap: string): Promise<string | undefined>;
}

/** Whether `name` is an executable file in a PATH directory. */
export async function executableOnPath(name: string, environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  for (const directory of (environment.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(directory, name);
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
  }
  return undefined;
}

/** The trial: a user and network namespace, as both agents' sandboxes create, around `true`. */
export const bubblewrapTrialArgs = ["--ro-bind", "/", "/", "--unshare-user", "--unshare-net", "true"] as const;

export function systemLinuxSandboxProbe(environment: NodeJS.ProcessEnv): LinuxSandboxProbe {
  return {
    findBubblewrap: () => executableOnPath("bwrap", environment),
    apparmorRestricted: async () => (await readFile("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").catch(() => "")).trim() === "1",
    trial: (bwrap) => new Promise((resolve) => {
      execFile(bwrap, [...bubblewrapTrialArgs], { timeout: 5_000, env: { PATH: environment.PATH ?? "/usr/bin:/bin" } }, (error, _stdout, stderr) => {
        if (!error) { resolve(undefined); return; }
        const last = String(stderr).trim().split("\n").at(-1)?.trim();
        resolve((last || error.message).slice(0, 200));
      });
    }),
  };
}

/** Why bubblewrap can't run on this host, or undefined when it can (or the host isn't Linux). */
export async function linuxSandboxProblem(platform: NodeJS.Platform, probe: LinuxSandboxProbe): Promise<LinuxSandboxProblem | undefined> {
  if (platform !== "linux") return undefined;
  const [bwrap, apparmor] = await Promise.all([probe.findBubblewrap(), probe.apparmorRestricted()]);
  if (!bwrap) return { kind: "missing", apparmor };
  const failed = await probe.trial(bwrap);
  return failed === undefined ? undefined : { kind: "blocked", apparmor, detail: failed };
}

/** Where the fix is written out, with the AppArmor profile to add. */
export const linuxHostsDocs = "https://github.com/benitolinito/MultiCode/blob/main/docs/agents-and-approvals.md#linux-hosts";

const apparmorFix = `add an AppArmor profile that lets bubblewrap create user namespaces (the commands are under "Linux hosts" in ${linuxHostsDocs}), or turn the restriction off until the next restart with \`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0\``;

/**
 * For the host: what is wrong and how to fix it. `agent` is what needs bubblewrap: Claude Code to run any shell
 * command, Codex for its sandbox. Host-only, like every adapter diagnostic.
 */
export function linuxSandboxFix(problem: LinuxSandboxProblem, agent: "claude" | "codex"): string {
  const needs = agent === "claude" ? "Claude Code needs bubblewrap to run shell commands here (MultiCode has it keep your credentials out of them)" : "Codex's sandbox runs on bubblewrap";
  if (problem.kind === "missing") {
    const install = "install it with `sudo apt-get install bubblewrap socat` (or your system's package manager)";
    // Codex's own copy is blocked like any other bubblewrap; the AppArmor profile covers only the system's /usr/bin/bwrap.
    if (agent === "codex") return `${needs}. The copy Codex brings can't create user namespaces under Ubuntu's AppArmor setting, so ${install}, then ${apparmorFix}. Then start the room again.`;
    return `${needs}, and it isn't installed: ${install}${problem.apparmor ? `, then ${apparmorFix}` : ""}. Then start the room again.`;
  }
  if (problem.apparmor) return `${needs}, and Ubuntu's AppArmor setting keeps it from creating the user namespaces it needs ("${problem.detail}"). To fix it, ${apparmorFix}. Then start the room again.`;
  return `${needs}, and this system doesn't let it create user namespaces ("${problem.detail}"), as in some containers or with user.max_user_namespaces set to 0. See "Linux hosts" in ${linuxHostsDocs}.`;
}

/** Whether this problem stops the agent's commands: Codex brings its own bubblewrap, which runs where nothing blocks it. */
export function linuxSandboxBlocks(problem: LinuxSandboxProblem | undefined, agent: "claude" | "codex"): problem is LinuxSandboxProblem {
  if (!problem) return false;
  return agent === "claude" || problem.kind === "blocked" || problem.apparmor;
}

/** For the room: what to expect, without the host's details. */
export function linuxSandboxRoomWarning(agent: "claude" | "codex"): string {
  return agent === "claude"
    ? "Claude can't run shell commands on the host's machine: its system blocks the sandbox tool Claude Code runs them in. The host's MultiCode log (or `multicode doctor`) says how to fix it"
    : "Commands Codex runs in its sandbox fail on the host's machine: its system blocks the tool the sandbox is built on. The host's MultiCode log (or `multicode doctor`) says how to fix it";
}
