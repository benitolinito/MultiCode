import { unsupportedHostCommand, type GrantableCapability, type HostCommand, type HostCommandResult } from "@multicode/protocol";
import { HostControlClient } from "@multicode/session-core";

/** The host's own room, driven over its token-gated control socket instead of a CLI spawn per action. Imports nothing from vscode. */
export class HostControl {
  private ready = false;
  constructor(readonly sessionId: string, private readonly client = HostControlClient.forSession(sessionId)) {}
  /** The host's `invite` event: from here on its socket is listening. */
  markReady(): void { this.ready = true; }

  async request<C extends HostCommand>(command: C): Promise<HostCommandResult<C["type"]>> {
    try { return await this.client.request(command); } catch (error) { throw new Error(describeHostControlError(error, this.ready), { cause: error }); }
  }

  /**
   * Makes this window a reviewer in its own room; returns what went wrong. `rejoinKey` is the key its connection proved,
   * so no one else in the room can be named in its place. A host from before `own-window` only takes a participant id, and
   * that comes from the room: `loopbackId` gives it when the connection never left this machine, and is otherwise absent.
   */
  async grantOwnWindow(rejoinKey: string, loopbackId?: string): Promise<string | undefined> {
    try { await this.client.request({ type: "own-window", rejoinKey }); return undefined; } catch (error) {
      if (!(error instanceof Error) || error.message !== unsupportedHostCommand || loopbackId === undefined) return describeHostControlError(error, this.ready);
      return (await this.setRole([loopbackId], "reviewer", true)).failures[0];
    }
  }

  /**
   * One participant at a time; returns a message for each that failed, and the host's warnings about the changes that
   * went through. The client falls back to `status` plus `capabilities` on a host without `role`.
   */
  async setRole(participantIds: readonly string[], capability: GrantableCapability, grant: boolean): Promise<{ failures: string[]; warnings: string[] }> {
    const failures: string[] = [], warnings: string[] = [];
    for (const id of participantIds) {
      await this.client.setRole(id, capability, grant).then(
        ({ warning }) => { if (warning) warnings.push(warning); },
        (error: unknown) => { failures.push(`${id}: ${describeHostControlError(error, this.ready)}`); },
      );
    }
    return { failures, warnings };
  }
}

/** The `workspace` event fires before the host's socket listens, so a refused or missing socket means "starting" until `invite`. */
export function describeHostControlError(error: unknown, ready: boolean): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message === unsupportedHostCommand) return "This needs a newer MultiCode CLI than the one set in multicode.executable.";
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ECONNREFUSED" || code === "ENOENT") return ready ? "The room's host process is not answering." : "The room is still starting.";
  return message;
}
