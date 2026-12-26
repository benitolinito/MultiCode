import { afterEach, describe, expect, it, vi } from "vitest";
import { fullRoomRetryMs, HostConnectionChoice, loopbackWelcomeMs, type HostConnectionTarget } from "./host-connection.js";

const relay = "wss://relay.example/";
const loopback = "ws://127.0.0.1:41234/host-ui/c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0LXNlY3JldA";
const token = "K7MNP-4XQ2R.secret.reviewer";

function choice() {
  const connects: HostConnectionTarget[] = [];
  const logs: string[] = [];
  const connection = new HostConnectionChoice({ connect: (target) => connects.push(target), log: (message) => logs.push(message) });
  return { connection, connects, logs };
}

afterEach(() => { vi.useRealTimers(); });

describe("HostConnectionChoice", () => {
  it("joins over loopback when the host announced it, and stays once welcomed", () => {
    vi.useFakeTimers();
    const { connection, connects, logs } = choice();
    connection.loopbackAnnounced(loopback);
    connection.invite(relay, token);
    connection.connect();
    expect(connects).toEqual([{ via: "loopback", url: loopback, token }]);
    connection.welcome();
    vi.advanceTimersByTime(loopbackWelcomeMs * 2);
    connection.bridgeStatus("reconnecting");
    expect(connects).toHaveLength(1);
    expect(logs).toEqual([]);
    expect(connection.relay).toBe(relay);
  });

  it("falls back to the relay when the loopback client is not welcomed in time", () => {
    vi.useFakeTimers();
    const { connection, connects, logs } = choice();
    connection.loopbackAnnounced(loopback);
    connection.invite(relay, token);
    connection.connect();
    vi.advanceTimersByTime(loopbackWelcomeMs - 1);
    expect(connects).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(connects.at(-1)).toEqual({ via: "relay", url: relay, token });
    expect(logs[0]).toMatch(/through the relay: .*within 5 s/);
    expect(connection.onLoopback).toBe(false);
    // Another connect (a later invite or reconnect) stays on the relay.
    connection.connect();
    expect(connects.at(-1)?.via).toBe("relay");
  });

  it("asks a full room for a place again, the same way, until it is disposed", () => {
    vi.useFakeTimers();
    const { connection, connects } = choice();
    connection.loopbackAnnounced(loopback);
    connection.invite(relay, token);
    connection.connect();
    connection.refused();
    vi.advanceTimersByTime(fullRoomRetryMs - 1);
    expect(connects).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(connects.map((target) => target.via)).toEqual(["loopback", "loopback"]);
    connection.refused();
    connection.dispose();
    vi.advanceTimersByTime(fullRoomRetryMs * 2);
    expect(connects).toHaveLength(2);
  });

  it("falls back to the relay on a transport error before the first welcome", () => {
    vi.useFakeTimers();
    const { connection, connects, logs } = choice();
    connection.loopbackAnnounced(loopback);
    connection.invite(relay, token);
    connection.connect();
    connection.bridgeStatus("connecting");
    expect(connects).toHaveLength(1);
    connection.bridgeStatus("reconnecting");
    expect(connects.map((target) => target.via)).toEqual(["loopback", "relay"]);
    expect(logs[0]).toContain("failed before the room welcomed it");
    // The timer went with the loopback attempt.
    vi.advanceTimersByTime(loopbackWelcomeMs * 2);
    expect(connects).toHaveLength(2);
  });

  it("uses the relay when nothing was announced (an older CLI)", () => {
    vi.useFakeTimers();
    const { connection, connects, logs } = choice();
    connection.invite(relay, token);
    connection.connect();
    connection.bridgeStatus("reconnecting");
    vi.advanceTimersByTime(loopbackWelcomeMs * 2);
    expect(connects).toEqual([{ via: "relay", url: relay, token }]);
    expect(logs).toEqual([]);
  });

  it("never offers the loopback url as the handoff's relay", () => {
    const { connection } = choice();
    expect(connection.relay).toBeUndefined();
    connection.loopbackAnnounced(loopback);
    expect(connection.relay).toBeUndefined();
    connection.invite(relay, token);
    connection.connect();
    expect(connection.relay).toBe(relay);
    connection.bridgeStatus("reconnecting");
    expect(connection.relay).toBe(relay);
    connection.dispose();
  });

  it("reconnects with a rotated reviewer invite on loopback, and keeps it for the relay otherwise", () => {
    vi.useFakeTimers();
    const onLoopback = choice();
    onLoopback.connection.loopbackAnnounced(loopback);
    onLoopback.connection.invite(relay, token);
    onLoopback.connection.connect();
    onLoopback.connection.welcome();
    onLoopback.connection.reviewerInvite("K7MNP-4XQ2R.secret.rotated");
    expect(onLoopback.connects.at(-1)).toEqual({ via: "loopback", url: loopback, token: "K7MNP-4XQ2R.secret.rotated" });
    onLoopback.connection.welcome();

    const onRelay = choice();
    onRelay.connection.invite(relay, token);
    onRelay.connection.connect();
    onRelay.connection.reviewerInvite("K7MNP-4XQ2R.secret.rotated");
    expect(onRelay.connects).toHaveLength(1);
    onRelay.connection.connect();
    expect(onRelay.connects.at(-1)?.token).toBe("K7MNP-4XQ2R.secret.rotated");
  });

  it("shows the relay's state on loopback, and the bridge's own otherwise", () => {
    const { connection } = choice();
    connection.loopbackAnnounced(loopback);
    connection.invite(relay, token);
    connection.connect();
    connection.welcome();
    expect(connection.relayChanged("reconnecting")).toBe(true);
    expect(connection.label("connected")).toBe("relay reconnecting");
    expect(connection.relayChanged("lost")).toBe(true);
    expect(connection.label("connected")).toBe("relay lost");
    connection.relayChanged("connected");
    expect(connection.label("connected")).toBe("connected");
    connection.dispose();

    const viaRelay = choice();
    viaRelay.connection.invite(relay, token);
    viaRelay.connection.connect();
    expect(viaRelay.connection.relayChanged("reconnecting")).toBe(false);
    expect(viaRelay.connection.label("reconnecting")).toBe("reconnecting");
  });
});
