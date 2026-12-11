import { readFile } from "node:fs/promises";
import { hostCommandTimeoutMs, unsupportedHostCommand, type Capability, type GrantableCapability, type HostCommand, type HostCommandResult, type RoomParticipant } from "@multicode/protocol";
import { discoverLiveSession } from "./discovery.js";
import { sessionEndpoint, type SessionEndpoint } from "./endpoint.js";
import { requestLocalIpc } from "./index.js";

/** Sends typed host commands to a running room's control socket. */
export class HostControlClient {
  private resolved: SessionEndpoint | undefined;
  constructor(private readonly locate: SessionEndpoint | (() => Promise<SessionEndpoint>)) {}

  /** A client for `roomId`, or without one for the one live room hosted from `cwd`, found on first use. */
  static forSession(roomId?: string, cwd = process.cwd(), options: { root?: string } = {}): HostControlClient {
    return new HostControlClient(roomId ? sessionEndpoint(roomId, options) : () => discoverLiveSession(cwd, options));
  }

  async endpoint(): Promise<SessionEndpoint> {
    return this.resolved ??= typeof this.locate === "function" ? await this.locate() : this.locate;
  }

  /** Reads the token on every call, so a restarted host's new token is picked up. */
  async request<C extends HostCommand>(command: C, timeoutMs = hostCommandTimeoutMs(command.type)): Promise<HostCommandResult<C["type"]>> {
    const { socketPath, tokenPath } = await this.endpoint();
    return requestLocalIpc(socketPath, (await readFile(tokenPath, "utf8")).trim(), command, timeoutMs);
  }

  /** Grant or revoke one capability of a participant named by id, or else by exact name. */
  async setRole(participant: string, capability: GrantableCapability, grant: boolean): Promise<RoomParticipant> {
    try {
      return (await this.request({ type: "role", participant, capability, grant })).participant;
    } catch (error) {
      if (!(error instanceof Error) || error.message !== unsupportedHostCommand) throw error;
    }
    // legacy: remove with the minimum-host-version gate (protocol-evolution). Hosts without `role` take the whole capability set.
    const { participants } = await this.request({ type: "status" });
    const named = participants.filter((candidate) => candidate.name === participant);
    const match = participants.find((candidate) => candidate.id === participant) ?? named[0];
    if (!match) throw new Error("Participant not found");
    if (match.id !== participant && named.length > 1) throw new Error(`Several participants are named ${participant}; use the id from /participants`);
    const capabilities = new Set<Capability>(match.capabilities);
    if (grant) capabilities.add(capability); else capabilities.delete(capability);
    await this.request({ type: "capabilities", participantId: match.id, capabilities: [...capabilities] });
    return { ...match, capabilities: [...capabilities] };
  }
}
