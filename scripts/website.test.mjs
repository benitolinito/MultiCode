import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { runInNewContext } from "node:vm";
import { Window } from "happy-dom";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { checkLifetime } from "./monitor.mjs";

const dir = mkdtempSync(join(tmpdir(), "multicode-site-"));
const read = file => readFileSync(join(dir, "dist", file), "utf8");

beforeAll(() => {
  cpSync(new URL("../website/", import.meta.url), dir, {
    recursive: true, filter: name => !["dist", ".impeccable"].includes(basename(String(name))),
  });
  execFileSync(process.execPath, ["build.mjs"], {
    cwd: dir, env: { ...process.env, CLOUDFLARE_WEB_ANALYTICS_TOKEN: "1".repeat(32) },
  });
});

afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

it("keeps the sample and the private viewer separate even with analytics enabled", () => {
  const sample = read("demo/index.html");
  const guest = read("watch/index.html");
  const home = read("index.html");
  expect(home).toContain("cloudflareinsights.com");
  expect(home).toContain("Sample room");
  expect(sample).toContain("connect-src 'none'");
  expect(sample).toContain("data-sample");
  expect(guest).not.toMatch(/data-sample|sample\.js|message-checks/);
  expect(guest + sample).not.toContain("cloudflareinsights.com");
  const sitemap = read("sitemap.xml");
  for (const page of ["demo", "docs", "privacy", "status", "changelog"]) {
    expect(sitemap).toContain("https://multicode.party/" + page + "/");
  }
  expect(sitemap).not.toContain("/watch/");
});

it("gives an unknown address a page of its own whose links work at any depth", () => {
  const missing = read("404.html");
  // GitHub Pages serves this file in place of the address asked for, so a relative link or asset would miss.
  const targets = [...missing.matchAll(/\s(?:href|src)="([^"]+)"/g)].map(([, target]) => target).filter(target => !target.startsWith("#"));
  expect(targets).toEqual(expect.arrayContaining(["/", "/demo/", "/docs/", "/join/"]));
  for (const target of targets) {
    expect(target).toMatch(/^\//);
    expect(() => read(target.replace(/\?.*/, "").replace(/\/$/, "/index.html"))).not.toThrow();
  }
  // A mistyped browser link still holds the room's key, so nothing here may read or report the address.
  expect(missing).not.toContain("<script");
  expect(missing).toContain('<meta name="robots" content="noindex" />');
  expect(read("sitemap.xml")).not.toContain("404");
});

it.each([false, true])("runs the browser sample without a room (reduced motion %s)", async reduced => {
  const page = new Window({ url: "https://multicode.party/demo/" });
  try {
    const { document } = page;
    document.documentElement.setAttribute("data-sample", "");
    document.body.innerHTML = read("demo/index.html").split("<body>")[1].split("</body>")[0];
    let next;
    const fetch = vi.fn();
    const code = ["assets/message-checks.js", "assets/sample.js", "watch/viewer.js"].map(read).join("\n");
    runInNewContext(code, {
      document, window: page, TextDecoder, fetch, clearTimeout: () => { next = undefined; },
      setTimeout: fn => { next = fn; }, matchMedia: () => ({ matches: reduced, addEventListener() {} }),
    });
    const byId = id => document.getElementById(id);
    if (!reduced) {
      expect(byId("verdict").textContent).toBe("1 test failed");
      next();
      next();
      expect(document.querySelector(".steer .by").textContent).toContain("Luis");
      next();
      expect(document.querySelector(".add .field").textContent).toBe("m.id");
      for (const count of [1, 2, 3]) {
        next();
        expect(document.querySelectorAll("#checks .pass")).toHaveLength(count);
      }
    }
    expect(byId("verdict").textContent).toBe("3 tests passed");
    expect(byId("finish").hidden).toBe(false);
    byId("replay").click();
    expect(document.querySelectorAll("article")).toHaveLength(1);
    byId("replay").click();
    expect(byId("finish").hidden).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  } finally { await page.happyDOM.close(); }
});

it("warns of certificate expiry and rejects missing dates", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");
  expect(() => checkLifetime("2026-01-15T00:00:00Z", now)).not.toThrow();
  expect(() => checkLifetime("2026-01-14T23:59:59Z", now)).toThrow();
  expect(() => checkLifetime("invalid", now)).toThrow();
});

it("clears old service results when a refresh returns stale or missing checks", async () => {
  const page = new Window({ url: "https://multicode.party/status/" });
  try {
    const { document } = page;
    document.body.innerHTML = read("status/index.html").split("<body>")[1].split("</body>")[0];
    const runs = age => Response.json({
      workflow_runs: [{ id: 123, event: "schedule", head_repository: { full_name: "benitolinito/MultiCode" }, run_started_at: new Date(Date.now() - age).toISOString() }],
    });
    // GitHub's answers in turn; the relay answers, except once.
    const relay = vi.fn(async () => ({ type: "opaque" }));
    const github = vi.fn()
      .mockResolvedValueOnce(runs(5 * 60 * 60_000))
      .mockResolvedValueOnce(Response.json({ jobs: [
        { name: "site", conclusion: "success" },
        { name: "tls", conclusion: "failure" },
        { name: "relay", conclusion: "cancelled" },
      ] }))
      .mockResolvedValueOnce(runs(13 * 60 * 60_000))
      .mockResolvedValueOnce(Response.json({ workflow_runs: [] }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    const fetch = (url, options) => (url === "https://multicode-relay.blin97198.workers.dev/health" ? relay : github)(url, options);
    const refresh = document.getElementById("refresh");
    const notice = document.getElementById("checked");
    const results = () => Array.from(document.querySelectorAll("#health dd"), field => field.textContent);
    runInNewContext(read("assets/status.js"), { document, fetch, AbortSignal });
    await vi.waitFor(() => expect(refresh.disabled).toBe(false));
    expect(results()).toEqual(["Passed", "Check failed", "Unknown", "Reachable"]);
    expect(notice.textContent).toContain("Last checked 5 hours ago");
    expect(relay).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ mode: "no-cors", credentials: "omit", referrerPolicy: "no-referrer" }));
    expect(github).toHaveBeenCalledWith(expect.stringContaining("/runs/123/jobs"),
      expect.objectContaining({ credentials: "omit", referrerPolicy: "no-referrer" }));
    relay.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    refresh.click();
    await vi.waitFor(() => expect(refresh.disabled).toBe(false));
    expect(notice.textContent).toContain("Results are stale. Last checked 13 hours ago");
    expect(results()).toEqual(["Unknown", "Unknown", "Unknown", "Not reachable"]);
    expect(document.querySelectorAll("#health [data-state]")).toHaveLength(1);
    refresh.click();
    await vi.waitFor(() => expect(notice.textContent).toContain("Waiting for the first completed check"));
    expect(results().slice(0, 3)).toEqual(["Unknown", "Unknown", "Unknown"]);
    refresh.click();
    await vi.waitFor(() => expect(notice.textContent).toContain("Results unavailable"));
    expect(results().slice(0, 3)).toEqual(["Unknown", "Unknown", "Unknown"]);
    expect(github).toHaveBeenCalledTimes(5);
  } finally { await page.happyDOM.close(); }
});

it.each([
  ["a pull request", { event: "pull_request", head_repository: { full_name: "benitolinito/MultiCode" } }],
  ["a fork", { event: "schedule", head_repository: { full_name: "someone/MultiCode" } }],
  ["a deleted fork", { event: "schedule", head_repository: null }],
])("shows no service results from a run started by %s", async (_, run) => {
  const page = new Window({ url: "https://multicode.party/status/" });
  try {
    const { document } = page;
    document.body.innerHTML = read("status/index.html").split("<body>")[1].split("</body>")[0];
    const asked = [];
    const fetch = async url => {
      asked.push(url);
      return url.includes("/jobs") ? Response.json({ jobs: ["site", "tls", "relay"].map(name => ({ name, conclusion: "success" })) })
        : Response.json({ workflow_runs: [{ id: 123, run_started_at: new Date().toISOString(), ...run }] });
    };
    runInNewContext(read("assets/status.js"), { document, fetch, AbortSignal });
    await vi.waitFor(() => expect(document.getElementById("refresh").disabled).toBe(false));
    expect(asked.find(url => url.includes("/runs?"))).toContain("event=schedule");
    expect(asked.some(url => url.includes("/jobs"))).toBe(false);
    expect(["site", "tls", "relay"].map(name => document.getElementById(name).textContent)).toEqual(["Unknown", "Unknown", "Unknown"]);
  } finally { await page.happyDOM.close(); }
});

it("tells people without the token prompt to update, not to put the token in the command", () => {
  expect(read("join/index.html")).not.toMatch(/join &lt;token&gt;/);
});
