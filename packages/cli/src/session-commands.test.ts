import { RelayServer } from "@multicode/relay";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serveRelay } from "./session-commands.js";

const validLimits = { host: "127.0.0.1", port: "0", maxRooms: "100", roomsPerIp: "5", maxParticipantsPerRoom: "32" };

describe("serveRelay", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    [{ maxRooms: "0" }, "Invalid room limit: 0"],
    [{ roomsPerIp: "1.5" }, "Invalid per-IP room limit: 1.5"],
    [{ maxParticipantsPerRoom: "1" }, "Invalid participant limit: 1"],
  ] as const)("rejects %o before binding a port", async (limits, error) => {
    const listen = vi.spyOn(RelayServer.prototype, "listen").mockRejectedValue(new Error("listen reached"));
    await expect(serveRelay({ ...validLimits, ...limits, trustProxy: "1" })).rejects.toThrow(error);
    expect(listen).not.toHaveBeenCalled();
  });

  it("rejects an invalid --trust-proxy without binding a port", async () => {
    const listen = vi.spyOn(RelayServer.prototype, "listen");
    await expect(serveRelay({ ...validLimits, trustProxy: "bogus" })).rejects.toThrow('Invalid MULTICODE_TRUST_PROXY "bogus"');
    expect(listen).not.toHaveBeenCalled();
  });

  it("rejects an invalid MULTICODE_TRUST_PROXY without binding a port", async () => {
    vi.stubEnv("MULTICODE_TRUST_PROXY", "11");
    const listen = vi.spyOn(RelayServer.prototype, "listen");
    await expect(serveRelay(validLimits)).rejects.toThrow('Invalid MULTICODE_TRUST_PROXY "11"');
    expect(listen).not.toHaveBeenCalled();
  });

  it("prefers the flag over the environment", async () => {
    vi.stubEnv("MULTICODE_TRUST_PROXY", "bogus");
    const listen = vi.spyOn(RelayServer.prototype, "listen").mockRejectedValue(new Error("listen reached"));
    await expect(serveRelay({ ...validLimits, trustProxy: "cloudflare" })).rejects.toThrow("listen reached");
    expect(listen).toHaveBeenCalledOnce();
  });
});
