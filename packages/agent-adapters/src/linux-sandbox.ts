/**
 * Whether bubblewrap can run on a Linux host. Both agents need it there:
 * Claude Code runs every shell command through it while
 * CLAUDE_CODE_SUBPROCESS_ENV_SCRUB is set (which MultiCode always sets) and
 * will not start without it, and Codex's Linux sandbox is built on it (Codex
 * brings its own copy when the system has none). Ubuntu 23.10 and later keep
 * unprivileged programs from creating user namespaces unless an AppArmor
 * profile allows them, which stops bubblewrap: every Claude shell command then
 * fails, and so does every command Codex runs in its sandbox. Ubuntu 26.04 also
 * ships its own profile for bubblewrap (bwrap-userns-restrict), under which
 * bubblewrap runs but the commands it runs can't create user namespaces of
 * their own. Claude Code's shell sandbox needs one inside bubblewrap's, so
 * every sandboxed Claude command fails there.
 */
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import path from "node:path";

/**
 * `apparmor` is whether Ubuntu's AppArmor restriction on user namespaces is on; `ubuntuProfile` whether Ubuntu's own
 * bubblewrap profile (bwrap-userns-restrict) is in place, which keeps the commands bubblewrap runs from creating user
 * namespaces and has to be turned off for the fix to hold.
 */
export type LinuxSandboxProblem =
  /** No `bwrap` on PATH. */
  | { kind: "missing"; apparmor: boolean; ubuntuProfile?: boolean }
  /** `bwrap` is there but can't create a user namespace. */
  | { kind: "blocked"; apparmor: boolean; ubuntuProfile?: boolean; detail: string }
  /** `bwrap` runs, but a command it runs can't create a user namespace of its own, as Claude's shell sandbox does. */
  | { kind: "nested"; ubuntuProfile: boolean; detail: string };

/** What the check needs from the system; tests give their own. */
export interface LinuxSandboxProbe {
  /** The `bwrap` on PATH, or undefined. */
  findBubblewrap(): Promise<string | undefined>;
  /** Whether /proc/sys/kernel/apparmor_restrict_unprivileged_userns is 1. */
  apparmorRestricted(): Promise<boolean>;
  /** Whether /etc/apparmor.d/bwrap-userns-restrict is there and not turned off. */
  ubuntuProfile(): Promise<boolean>;
  /** Runs a trial bubblewrap (see bubblewrapTrialArgs); undefined when it worked, else the last line it printed. */
  trial(bwrap: string, kind: "plain" | "nested"): Promise<string | undefined>;
}

/** Whether `name` is an executable file in a PATH directory. */
export async function executableOnPath(name: string, environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  for (const directory of (environment.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(directory, name);
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
  }
  return undefined;
}

const exists = (file: string) => access(file).then(() => true, () => false);

/**
 * The trials. Plain: a user and network namespace, as both agents' sandboxes create, around `true`. Nested: the same
 * around a second bubblewrap that does it again, as Claude Code's shell sandbox does for each command.
 */
export function bubblewrapTrialArgs(bwrap: string, kind: "plain" | "nested"): string[] {
  const plain = ["--ro-bind", "/", "/", "--unshare-user", "--unshare-net", "true"];
  // The inner one writes its user namespace's maps through /proc, which has to be this namespace's own.
  const layer = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-user", "--unshare-net"];
  return kind === "plain" ? plain : [...layer, bwrap, ...layer, "true"];
}

export function systemLinuxSandboxProbe(environment: NodeJS.ProcessEnv): LinuxSandboxProbe {
  return {
    findBubblewrap: () => executableOnPath("bwrap", environment),
    apparmorRestricted: async () => (await readFile("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").catch(() => "")).trim() === "1",
    ubuntuProfile: async () => await exists("/etc/apparmor.d/bwrap-userns-restrict") && !await exists("/etc/apparmor.d/disable/bwrap-userns-restrict"),
    trial: (bwrap, kind) => new Promise((resolve) => {
      execFile(bwrap, bubblewrapTrialArgs(bwrap, kind), { timeout: 5_000, env: { PATH: environment.PATH ?? "/usr/bin:/bin" } }, (error, _stdout, stderr) => {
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
  const [bwrap, apparmor, ubuntuProfile] = await Promise.all([probe.findBubblewrap(), probe.apparmorRestricted(), probe.ubuntuProfile()]);
  if (!bwrap) return { kind: "missing", apparmor, ubuntuProfile };
  // The nested trial is the one Claude's shell sandbox needs; when it fails, the plain one says how far bubblewrap gets.
  const nested = await probe.trial(bwrap, "nested");
  if (nested === undefined) return undefined;
  const plain = await probe.trial(bwrap, "plain");
  return plain === undefined ? { kind: "nested", ubuntuProfile, detail: nested } : { kind: "blocked", apparmor, ubuntuProfile, detail: plain };
}

/** Where the fix is written out, with the AppArmor profile to add. */
export const linuxHostsDocs = "https://github.com/benitolinito/MultiCode/blob/main/docs/agents-and-approvals.md#linux-hosts";

/** Ubuntu's own profile overrides the one the docs add, and the sysctl alone doesn't lift it, so it goes first. */
function apparmorFix(ubuntuProfile: boolean | undefined): string {
  if (ubuntuProfile) return `turn off Ubuntu's bwrap-userns-restrict AppArmor profile, which keeps the commands bubblewrap runs from creating user namespaces, and add a profile that lets bubblewrap create them (the commands are under "Linux hosts" in ${linuxHostsDocs})`;
  return `add an AppArmor profile that lets bubblewrap create user namespaces (the commands are under "Linux hosts" in ${linuxHostsDocs}), or turn the restriction off until the next restart with \`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0\``;
}

/**
 * For the host: what is wrong and how to fix it. `agent` is what needs bubblewrap: Claude Code to run any shell
 * command, Codex for its sandbox. Host-only, like every adapter diagnostic.
 */
export function linuxSandboxFix(problem: LinuxSandboxProblem, agent: "claude" | "codex"): string {
  if (problem.kind === "nested") {
    const fix = problem.ubuntuProfile ? `To fix it, ${apparmorFix(true)}. Then start the room again.` : `See "Linux hosts" in ${linuxHostsDocs}.`;
    return `Claude's shell sandbox runs each command in a user namespace inside bubblewrap's, and this system doesn't let it create one ("${problem.detail}"), so every sandboxed command fails. ${fix}`;
  }
  const needs = agent === "claude" ? "Claude Code needs bubblewrap to run shell commands here (MultiCode has it keep your credentials out of them)" : "Codex's sandbox runs on bubblewrap";
  if (problem.kind === "missing") {
    const install = "install it with `sudo apt-get install bubblewrap socat` (or your system's package manager)";
    // Codex's own copy is blocked like any other bubblewrap; the AppArmor profile covers only the system's /usr/bin/bwrap.
    if (agent === "codex") return `${needs}. The copy Codex brings can't create user namespaces under Ubuntu's AppArmor setting, so ${install}, then ${apparmorFix(problem.ubuntuProfile)}. Then start the room again.`;
    return `${needs}, and it isn't installed: ${install}${problem.apparmor ? `, then ${apparmorFix(problem.ubuntuProfile)}` : ""}. Then start the room again.`;
  }
  if (problem.apparmor) return `${needs}, and Ubuntu's AppArmor setting keeps it from creating the user namespaces it needs ("${problem.detail}"). To fix it, ${apparmorFix(problem.ubuntuProfile)}. Then start the room again.`;
  return `${needs}, and this system doesn't let it create user namespaces ("${problem.detail}"), as in some containers or with user.max_user_namespaces set to 0. See "Linux hosts" in ${linuxHostsDocs}.`;
}

/**
 * Whether this problem stops the agent's commands: Codex brings its own bubblewrap, which runs where nothing blocks it.
 * A nested one stops only Claude's shell sandbox, which is the adapter's to report.
 */
export function linuxSandboxBlocks(problem: LinuxSandboxProblem | undefined, agent: "claude" | "codex"): boolean {
  if (!problem || problem.kind === "nested") return false;
  return agent === "claude" || problem.kind === "blocked" || problem.apparmor;
}

/** For the room: what to expect, without the host's details. */
export function linuxSandboxRoomWarning(agent: "claude" | "codex"): string {
  return agent === "claude"
    ? "Claude can't run shell commands on the host's machine: its system blocks the sandbox tool Claude Code runs them in. The host's MultiCode log (or `multicode doctor`) says how to fix it"
    : "Commands Codex runs in its sandbox fail on the host's machine: its system blocks the tool the sandbox is built on. The host's MultiCode log (or `multicode doctor`) says how to fix it";
}
