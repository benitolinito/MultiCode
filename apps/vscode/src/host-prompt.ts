/**
 * Argv for `multicode prompt` when the host's room connection cannot carry a
 * prompt (before the welcome, or while the relay reconnects). The prompt goes
 * over the daemon's IPC socket as one message, so it is never split into lines
 * or read as a host slash command the way raw stdin input would be. The `--`
 * stops the CLI from reading a prompt that starts with '-' as an option.
 */
export function hostPromptFallbackArgs(sessionId: string, text: string): string[] {
  return ["prompt", "--session", sessionId, "--", text];
}
