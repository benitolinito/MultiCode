import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isCredentialPath } from "@multicode/protocol";
import { type AgentPolicy, isNetworkPath } from "./policy.js";

/** The operating system's own folders: commands don't run without them, and they hold no credentials of the host's. */
const systemFolders = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/nix", "/dev", "/proc", "/sys", "/System"];

/** Where programs are installed besides those. */
const programFolders = ["/Library", "/Applications", "/opt/homebrew", "/opt/local", "/private/var/db", "/private/var/select", "/home/linuxbrew/.linuxbrew", "/snap", "/run/systemd"];

/** Folders that hold programs' files beside others that a link may hide, one by one but not all at once. */
const sharedFolders = ["/opt", "/var/lib"];

/** Variables that name a toolchain's folder. */
const toolchainVariables = ["CARGO_HOME", "RUSTUP_HOME", "GOROOT", "GOPATH", "JAVA_HOME", "VIRTUAL_ENV", "CONDA_PREFIX", "PYENV_ROOT", "NVM_DIR", "PNPM_HOME", "BUN_INSTALL", "DOTNET_ROOT", "ANDROID_HOME", "ANDROID_SDK_ROOT"];

const windowsProgramVariables = ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles"];

/** What a program in a `bin` folder needs from beside it. */
const besidePrograms = ["lib", "lib64", "libexec", "include", "ssl"];

/** Whether `folder` is a Python virtual environment, which is often named `.env` too, and which commands need. */
export const isVirtualEnvironment = (folder: string): Promise<boolean> => stat(path.join(folder, "pyvenv.cfg")).then((entry) => entry.isFile(), () => false);

/** The folders commands run programs from, as `environment` says, by their real paths. */
async function toolFolders(environment: NodeJS.ProcessEnv, policy: AgentPolicy): Promise<string[]> {
  const windows = policy.platform === "win32";
  const value = (name: string) => environment[name] ?? (windows ? Object.entries(environment).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1] : undefined);
  const named = [
    ...toolchainVariables.map(value), ...(windows ? windowsProgramVariables.map(value) : programFolders),
    ...[".cargo", ".rustup"].map((name) => path.join(policy.home, name)),
    ...(value("PATH") ?? "").split(path.delimiter).flatMap((entry) => {
      const beside = path.dirname(entry), name = path.basename(entry).toLowerCase();
      // Shims run what is installed beside them.
      return [entry, ...(name === "shims" ? [beside] : name === "bin" ? besidePrograms.map((folder) => path.join(beside, folder)) : [])];
    }),
  ].filter((folder): folder is string => folder !== undefined && path.isAbsolute(folder) && !isNetworkPath(folder, policy.platform));
  const real = await Promise.all([...new Set(named)].map((folder) => realpath(folder).catch(() => undefined)));
  // One that holds the home folder or the workspace says nothing about what is in it.
  return real.filter((folder): folder is string => folder !== undefined && !policy.isWithin(folder, policy.home) && !policy.isWithin(folder, policy.workspace));
}

/**
 * Says of a file or folder (a real path) that a link with a credential-like name leads to whether it must stay open to
 * commands: anyone in the room can make a link, or commit one, and hiding what one leads to must not take away the
 * system, the programs commands run, or a path the profile makes read-only (`readOnly`). Something that has a
 * credential's name itself is hidden all the same, except in the system's own folders and among its certificates.
 */
export async function linkTargetsToLeave(input: { policy: AgentPolicy; environment: NodeJS.ProcessEnv; writable: readonly string[]; readOnly: readonly string[] }): Promise<(real: string) => Promise<boolean>> {
  const { policy } = input;
  const windows = policy.platform === "win32";
  const system = windows ? [input.environment.SystemRoot ?? input.environment.SYSTEMROOT ?? "C:\\Windows"] : systemFolders;
  const settings = windows ? [] : ["/etc", "/private/etc"];
  const shared = windows ? [] : sharedFolders;
  const tools = await toolFolders(input.environment, policy);
  const under = (folders: readonly string[], file: string) => folders.some((folder) => policy.isWithin(folder, file));
  return async (real) => {
    const holds = (places: readonly string[]) => places.some((place) => policy.isWithin(real, place));
    if (under(system, real) || holds([...input.writable, policy.home, ...system, ...settings, ...shared, ...tools])) return true;
    const name = path.basename(real);
    const credential = isCredentialPath(name, policy.platform);
    if (under(settings, real)) {
      const certificate = /\.pem$/i.test(name) && under(settings.flatMap((folder) => [`${folder}/ssl`, `${folder}/pki`, `${folder}/ca-certificates`]), real);
      // Settings any program needs are open to every user of the computer.
      return (!credential || certificate) && await stat(real).then((entry) => (entry.mode & 0o004) !== 0, () => false);
    }
    if (credential) return under(tools, real) && /^(?:cacerts?|ca-bundle|ca-certificates|cert)\.pem$/i.test(name);
    return under([...tools, ...input.readOnly], real) || holds(input.readOnly);
  };
}
