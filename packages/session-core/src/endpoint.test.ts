import path from "node:path";
import { describe, expect, it } from "vitest";
import { endpointAt, sanitizeSessionId, sessionEndpoint, sessionsRoot } from "./index.js";

describe("session endpoints", () => {
  it("keeps sessions under ~/.multicode/sessions", () => {
    expect(sessionsRoot("/home/ada")).toBe(path.join("/home/ada", ".multicode", "sessions"));
  });

  it("turns a room id into a safe session directory name", () => {
    expect(sanitizeSessionId("Room 42 / Auth Refactor")).toBe("room-42-auth-refactor");
    expect(sanitizeSessionId("HH5U4LJM3N")).toBe("hh5u4ljm3n");
    // The code as an invite and the chat show it.
    expect(sanitizeSessionId("HH5U4-LJM3N")).toBe("hh5u4ljm3n");
    expect(sanitizeSessionId("hh5u4-ljm3n")).toBe("hh5u4ljm3n");
    expect(sanitizeSessionId("x".repeat(80))).toHaveLength(64);
    expect(() => sanitizeSessionId("///")).toThrow(/letter or number/);
  });

  it("names a Unix socket in the session directory, with an upper-case code giving a lower-case directory", () => {
    const root = "/home/ada/.multicode/sessions";
    expect(sessionEndpoint("HH5U4LJM3N", { root, platform: "darwin" })).toEqual({
      roomId: "hh5u4ljm3n",
      directory: path.join(root, "hh5u4ljm3n"),
      socketPath: path.join(root, "hh5u4ljm3n", "daemon.sock"),
      tokenPath: path.join(root, "hh5u4ljm3n", "token"),
    });
    expect(sessionEndpoint("hh5u4ljm3n", { root, platform: "linux" }).socketPath).toBe(path.join(root, "hh5u4ljm3n", "daemon.sock"));
  });

  it("starts the Windows pipe's name with the name the old helpers used, which the host finishes with a suffix from its token", () => {
    const endpoint = sessionEndpoint("HH5U4LJM3N", { root: "C:/Users/ada/.multicode/sessions", platform: "win32" });
    expect(endpoint.socketPath).toBe("\\\\.\\pipe\\multicode-hh5u4ljm3n");
    expect(endpoint.tokenPath).toBe(path.join("C:/Users/ada/.multicode/sessions", "hh5u4ljm3n", "token"));
    expect(endpointAt("stale-room", "/x/stale-room", "win32").socketPath).toBe("\\\\.\\pipe\\multicode-stale-room");
  });

  it("defaults to the home directory and the running platform", () => {
    const endpoint = sessionEndpoint("abc");
    expect(endpoint.directory).toBe(path.join(sessionsRoot(), "abc"));
    expect(endpoint.socketPath).toBe(process.platform === "win32" ? "\\\\.\\pipe\\multicode-abc" : path.join(sessionsRoot(), "abc", "daemon.sock"));
  });
});
