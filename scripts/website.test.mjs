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
  expect(read("index.html")).toContain("cloudflareinsights.com");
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
