/** Imports nothing from vscode, so the choice is tested on its own. */

/** How long the loopback client gets to be welcomed before the relay is used instead. */
export const loopbackWelcomeMs = 5_000;
/** How long the host's own client waits before it asks a full room for a place again. */
export const fullRoomRetryMs = 10_000;

export interface HostConnectionTarget { via: "loopback" | "relay"; url: string; token: string }
type RelayState = "connected" | "reconnecting" | "lost";
type BridgeStatus = "connecting" | "connected" | "reconnecting" | "disconnected";

/**
 * Where the host's own client joins its room (see docs/design/HOST-ENGINE.md):
 * - the host's 127.0.0.1 listener when the host announced one (a `loopback`
 *   event before `invite`), so the window keeps seeing the agent while the relay is down;
 * - the relay, today's path, when nothing was announced (compat fallback: a
 *   CLI that predates MULTICODE_HOST_UI), or when the loopback client is not
 *   welcomed within 5 s or fails before its first welcome (a proxy override or
 *   endpoint-security software in the way).
 * Only `relay` is ever saved for a handoff: the loopback address is per process.
 */
export class HostConnectionChoice {
  private loopbackUrl: string | undefined;
  private relayUrl: string | undefined;
  private token: string | undefined;
  private current: HostConnectionTarget | undefined;
  private fellBack = false;
  private welcomed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private relayState: RelayState = "connected";

  constructor(private readonly options: { connect(target: HostConnectionTarget): void; log(message: string): void; welcomeMs?: number }) {}

  /** The relay address of the room, the only one a handoff may keep. */
  get relay(): string | undefined { return this.relayUrl; }
  get onLoopback(): boolean { return this.current?.via === "loopback"; }

  /** The host's `loopback` event. */
  loopbackAnnounced(url: string): void { this.loopbackUrl = url; }

  /** The host's `invite` event; `connect` uses it. */
  invite(relayUrl: string, token: string): void {
    this.relayUrl = relayUrl;
    this.token = token;
  }

  /** Connects the client: to the loopback listener unless there is none or it already failed. */
  connect(): void {
    if (!this.relayUrl || !this.token) return;
    const loopback = this.loopbackUrl !== undefined && !this.fellBack;
    this.use({ via: loopback ? "loopback" : "relay", url: loopback ? this.loopbackUrl! : this.relayUrl, token: this.token });
  }

  /** The client's `room.welcome`. */
  welcome(): void {
    this.welcomed = true;
    this.clearTimer();
  }

  /** The bridge's status: reconnecting before the first welcome on loopback is a transport error. */
  bridgeStatus(status: BridgeStatus): void {
    if (status === "reconnecting" && this.onLoopback && !this.welcomed) this.fallBack("the loopback connection failed before the room welcomed it");
  }

  /** The room is full: ask again in a while. */
  refused(): void {
    this.clearTimer();
    this.timer = setTimeout(() => this.connect(), fullRoomRetryMs);
  }

  /** The host's `reviewer-invite` event: the old invite no longer makes this client a reviewer. */
  reviewerInvite(token: string): void {
    this.token = token;
    // On the relay the next reconnect uses it; grantHostReviewer covers the connection until then.
    if (this.current?.via === "loopback") this.use({ ...this.current, token });
  }

  /** The host's `relay` event. Whether the window should show it: on the relay, the bridge's own status says it. */
  relayChanged(state: RelayState): boolean {
    this.relayState = state;
    return this.onLoopback;
  }

  /**
   * The status bar's word for the connection. On loopback the window's own
   * link is local, so what matters is whether participants can reach the room.
   */
  label(bridge: BridgeStatus): string {
    if (!this.onLoopback || bridge !== "connected" || this.relayState === "connected") return bridge;
    return this.relayState === "lost" ? "relay lost" : "relay reconnecting";
  }

  dispose(): void { this.clearTimer(); }

  private use(target: HostConnectionTarget): void {
    this.clearTimer();
    this.current = target;
    this.welcomed = false;
    if (target.via === "loopback") this.timer = setTimeout(() => this.fallBack(`the room did not welcome the loopback connection within ${Math.round((this.options.welcomeMs ?? loopbackWelcomeMs) / 1000)} s`), this.options.welcomeMs ?? loopbackWelcomeMs);
    this.options.connect(target);
  }

  private fallBack(reason: string): void {
    if (!this.onLoopback || this.welcomed) return;
    this.fellBack = true;
    this.options.log(`Joining your room through the relay: ${reason}.`);
    this.connect();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
