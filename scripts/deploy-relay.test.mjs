import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkDeploy, guardedPaths, healthUrl, liveAccepted, main } from "./deploy-relay.mjs";

const clean = {
  dirty: [],
  dirtyElsewhere: [],
  upstream: "origin/main",
  merged: true,
  localAccepted: [3],
  liveUrl: "https://relay.example/health",
  live: { accepted: [3], build: "abc" },
  rollback: false,
};

describe("checkDeploy", () => {
  it("passes a clean, merged tree whose protocol the live relay shares", () => {
    expect(checkDeploy(clean)).toEqual({ errors: [], warnings: [] });
  });

  it("refuses uncommitted changes to the relay's inputs", () => {
    const { errors } = checkDeploy({ ...clean, dirty: [" M apps/relay-worker/src/index.ts"] });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/uncommitted changes[\s\S]*apps\/relay-worker\/src\/index\.ts/);
  });

  it("only warns about changes elsewhere", () => {
    expect(checkDeploy({ ...clean, dirtyElsewhere: ["?? notes.txt"] })).toEqual({ errors: [], warnings: [expect.stringMatching(/outside the relay's inputs/)] });
  });

  it("refuses HEAD that is not on main's upstream", () => {
    const { errors } = checkDeploy({ ...clean, merged: false });
    expect(errors).toEqual([expect.stringMatching(/not on origin\/main.*--allow-unmerged/)]);
  });

  it("downgrades unmerged to a warning with --allow-unmerged", () => {
    expect(checkDeploy({ ...clean, merged: false }, { allowUnmerged: true })).toEqual({ errors: [], warnings: [expect.stringMatching(/--allow-unmerged/)] });
  });

  it("refuses when main has no upstream", () => {
    expect(checkDeploy({ ...clean, upstream: null, merged: false }).errors).toEqual([expect.stringMatching(/no upstream/)]);
    expect(checkDeploy({ ...clean, upstream: null, merged: false }, { allowUnmerged: true }).errors).toEqual([]);
  });

  it("warns when git fetch failed, naming the local ref", () => {
    expect(checkDeploy({ ...clean, fetchError: "offline" }).warnings).toEqual([expect.stringMatching(/offline.*local ref origin\/main/)]);
  });

  it("refuses dropping a protocol the live relay accepts", () => {
    const { errors } = checkDeploy({ ...clean, localAccepted: [4], live: { accepted: [3, 4] } });
    expect(errors).toEqual([expect.stringMatching(/v3.*RELEASING\.md.*--allow-protocol-change/)]);
    expect(errors[0]).toContain("https://relay.example/health");
  });

  it("allows dropping a protocol with --allow-protocol-change", () => {
    expect(checkDeploy({ ...clean, localAccepted: [4], live: { accepted: [3] } }, { allowProtocolChange: true }))
      .toEqual({ errors: [], warnings: [expect.stringMatching(/--allow-protocol-change/)] });
  });

  it("accepts adding a protocol the live relay does not have yet", () => {
    expect(checkDeploy({ ...clean, localAccepted: [3, 4] }).errors).toEqual([]);
  });

  it("only warns when /health is unreachable, naming the URL and the override", () => {
    const { errors, warnings } = checkDeploy({ ...clean, live: null, liveError: "timed out after 5 s" });
    expect(errors).toEqual([]);
    expect(warnings).toEqual([expect.stringMatching(/relay\.example.*--relay-url.*MULTICODE_RELAY_URL.*timed out/)]);
  });

  it("warns about a rollback", () => {
    expect(checkDeploy({ ...clean, rollback: true }).warnings).toEqual([expect.stringMatching(/rollback.*abc.*wrangler rollback/)]);
  });

  it("skips the protocol checks before the build", () => {
    expect(checkDeploy({ dirty: [], dirtyElsewhere: [], upstream: "origin/main", merged: true })).toEqual({ errors: [], warnings: [] });
  });
});

describe("helpers", () => {
  it("turns a relay URL into its /health URL", () => {
    expect(healthUrl("wss://relay.example")).toBe("https://relay.example/health");
    expect(healthUrl("ws://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787/health");
    expect(healthUrl("https://relay.example/base/")).toBe("https://relay.example/base/health");
    expect(() => healthUrl("ftp://relay.example")).toThrow(/not a ws/);
  });

  it("reads protocols, falling back to the single protocol", () => {
    expect(liveAccepted({ ok: true, protocols: [3, 4], protocol: 4 })).toEqual([3, 4]);
    expect(liveAccepted({ ok: true, protocol: 3 })).toEqual([3]);
    expect(liveAccepted({ ok: true })).toBeNull();
  });
});

/** A fake environment: every git, node and network call is answered here. */
function harness({ status = "", guarded = "", upstream = "origin\tmain", merged = true, fetchFails = false, health = { ok: true, protocol: 3 }, failing = [] } = {}) {
  const calls = [];
  const run = (command, args) => {
    calls.push([command, ...args]);
    if (command === "git") {
      const [sub] = args;
      if (sub === "status") return { status: 0, stdout: args.includes("--") ? guarded : status, stderr: "" };
      if (sub === "rev-parse" && args[1] === "HEAD") return { status: 0, stdout: "f".repeat(40), stderr: "" };
      if (sub === "rev-parse" && args[1] === "--short=12") return { status: 0, stdout: "ffffffffffff\n", stderr: "" };
      if (sub === "rev-parse") return { status: 0, stdout: "a".repeat(40), stderr: "" };
      if (sub === "for-each-ref") return { status: 0, stdout: upstream ? `origin/main\t${upstream.split("\t")[0]}\trefs/heads/${upstream.split("\t")[1]}\n` : "\n", stderr: "" };
      if (sub === "fetch") return fetchFails ? { status: 128, stdout: "", stderr: "fatal: unable to access" } : { status: 0, stdout: "", stderr: "" };
      if (sub === "merge-base") return { status: args[3] === "origin/main" ? (merged ? 0 : 1) : 1, stdout: "", stderr: "" };
    }
    const script = args[0] ?? "";
    return { status: failing.some((name) => script.includes(name)) ? 1 : 0, stdout: "", stderr: "" };
  };
  const out = { text: "", write(chunk) { this.text += chunk; } };
  const err = { text: "", write(chunk) { this.text += chunk; } };
  const healthUrls = [];
  const deps = {
    root: "/repo",
    run,
    getHealth: async (url) => {
      healthUrls.push(url);
      if (health instanceof Error) throw health;
      return health;
    },
    importPipe: async () => ({ pipeProtocolVersion: 3, publicRelayUrl: "wss://public.example" }),
    env: {},
    exists: (path) => path === join("/repo", "node_modules/wrangler/bin/wrangler.js"),
    out,
    err,
  };
  return { calls, deps, out, err, healthUrls };
}

const wranglerCall = (calls) => calls.find((call) => String(call[1]).includes("wrangler"));

describe("main", () => {
  it("records the commit in the version message, tag and RELAY_BUILD", async () => {
    const h = harness();
    expect(await main([], h.deps)).toBe(0);
    expect(h.calls.find((call) => call[1] === "status" && call.includes("--"))?.slice(-guardedPaths.length)).toEqual(guardedPaths);
    expect(h.calls).toContainEqual(["git", "fetch", "origin", "refs/heads/main", "--quiet"]);
    expect(h.calls.some((call) => String(call[1]).endsWith("tsc") && call.includes("packages/relay"))).toBe(true);
    expect(h.calls.some((call) => String(call[1]).endsWith("vitest.mjs") && call.includes("apps/relay-worker"))).toBe(true);
    expect(h.healthUrls).toEqual(["https://public.example/health"]);
    expect(wranglerCall(h.calls)?.slice(2)).toEqual(["deploy", "--message", "ffffffffffff pipe v3", "--tag", "ffffffffffff", "--var", "RELAY_BUILD:ffffffffffff"]);
  });

  it("dry-runs wrangler into a temporary directory", async () => {
    const h = harness();
    expect(await main(["--dry-run"], h.deps)).toBe(0);
    const args = wranglerCall(h.calls)?.slice(2);
    expect(args?.slice(0, 3)).toEqual(["deploy", "--dry-run", "--outdir"]);
    expect(args).not.toContain("--message");
  });

  it("refuses a dirty relay before building", async () => {
    const h = harness({ guarded: " M apps/relay-worker/src/index.ts\n", status: " M apps/relay-worker/src/index.ts\n?? notes.txt\n" });
    expect(await main([], h.deps)).toBe(1);
    expect(h.err.text).toMatch(/uncommitted changes/);
    expect(h.err.text).toMatch(/1 uncommitted change\(s\) outside/);
    expect(h.calls.some((call) => call[0] !== "git")).toBe(false);
  });

  it("refuses an unmerged HEAD unless --allow-unmerged", async () => {
    expect(await main([], harness({ merged: false }).deps)).toBe(1);
    const h = harness({ merged: false });
    expect(await main(["--allow-unmerged"], h.deps)).toBe(0);
    expect(h.err.text).toMatch(/warning: --allow-unmerged/);
  });

  it("continues with a warning when git fetch fails", async () => {
    const h = harness({ fetchFails: true });
    expect(await main([], h.deps)).toBe(0);
    expect(h.err.text).toMatch(/Could not fetch origin\/main.*unable to access/);
  });

  it("stops when the build or the tests fail, and --skip-tests skips them", async () => {
    expect(await main([], harness({ failing: ["tsc"] }).deps)).toBe(1);
    expect(await main([], harness({ failing: ["vitest"] }).deps)).toBe(1);
    const h = harness({ failing: ["vitest"] });
    expect(await main(["--skip-tests"], h.deps)).toBe(0);
    expect(h.err.text).toMatch(/--skip-tests/);
  });

  it("compares against --relay-url, then MULTICODE_RELAY_URL", async () => {
    const h = harness();
    h.deps.env = { MULTICODE_RELAY_URL: "wss://env.example" };
    await main(["--relay-url", "wss://flag.example"], h.deps);
    expect(h.healthUrls).toEqual(["https://flag.example/health"]);
    const e = harness();
    e.deps.env = { MULTICODE_RELAY_URL: "wss://env.example" };
    await main([], e.deps);
    expect(e.healthUrls).toEqual(["https://env.example/health"]);
  });

  it("refuses dropping a live protocol", async () => {
    const h = harness({ health: { ok: true, protocols: [2, 3] } });
    expect(await main([], h.deps)).toBe(1);
    expect(h.err.text).toMatch(/v2/);
    expect(wranglerCall(h.calls)).toBeUndefined();
    expect(await main(["--allow-protocol-change"], harness({ health: { ok: true, protocols: [2, 3] } }).deps)).toBe(0);
  });

  it("deploys with a warning when /health is unreachable", async () => {
    const h = harness({ health: new Error("fetch failed") });
    expect(await main([], h.deps)).toBe(0);
    expect(h.err.text).toMatch(/warning: Could not read https:\/\/public\.example\/health.*fetch failed/);
  });

  it("warns about a rollback to an older commit", async () => {
    const h = harness({ health: { ok: true, protocol: 3, build: "aaaaaaaaaaaa" } });
    // HEAD (fff...) is an ancestor of the live build (aaa...).
    const run = h.deps.run;
    h.deps.run = (command, args, options) => command === "git" && args[0] === "merge-base" && args[3] === "a".repeat(40)
      ? { status: 0, stdout: "", stderr: "" }
      : run(command, args, options);
    expect(await main([], h.deps)).toBe(0);
    expect(h.err.text).toMatch(/rollback/);
  });

  it("rejects unknown flags and bad URLs", async () => {
    expect(await main(["--force"], harness().deps)).toBe(2);
    expect(await main(["--relay-url", "ftp://x"], harness().deps)).toBe(2);
  });
});
