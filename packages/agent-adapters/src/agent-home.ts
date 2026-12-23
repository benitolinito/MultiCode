import { homedir } from "node:os";

/**
 * The home folder an agent started with `environment` keeps its own files under. Both agents take it from
 * USERPROFILE on Windows and ignore HOME there, which Git Bash and some company setups point at another folder.
 */
export function agentHome(environment: NodeJS.ProcessEnv | undefined, platform: NodeJS.Platform = process.platform): string {
  return (platform === "win32" ? environment?.USERPROFILE : environment?.HOME)?.trim() || homedir();
}
