import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { Window } from "happy-dom";
import { afterEach, expect, it, vi } from "vitest";
import { publicRelayUrl } from "@multicode/protocol";
import { ViewerFeed } from "@multicode/protocol/viewer";
import { BrowserShare } from "../packages/cli/src/room/browser-share.ts";

const source = file => readFileSync(new URL("../website/watch/" + file, import.meta.url), "utf8");

// Exercise the exact page script against real encrypted host frames, with no external requests.
it.each([true, false])("opens, updates and revokes a browser link (patches %s)", async patches => {
  const feed = new ViewerFeed();
  const share = new BrowserShare({
    code: "ABCDE-23456", relayUrl: publicRelayUrl, host: "Ben", agent: "Codex", patches,
    people: () => ["Ben", "Luis"], send: frame => feed.publish(frame),
  });
  const text = "<img src=x> Use the message ID.";
  const prompt = { promptId: "1", participantId: "l", participantName: "Luis", text, submittedAt: "now" };
  share.observe({ type: "prompt.queued", prompt, position: 1 });
  share.observe({ type: "prompt.started", prompt });
  const diff = { revision: "1", createdAt: "now", truncated: false, text: [
    "Status:", " M messages.ts", "", "diff --git a/messages.ts b/messages.ts",
    "--- a/messages.ts", "+++ b/messages.ts", "@@ -22,2 +22,2 @@", " context", "-m.text", "+m.id",
  ].join("\n") };
  share.observe({ type: "workspace.diff", diff });
  share.flush();
  const page = new Window({ url: share.url });
  // happy-dom does not implement the secure-context flag for HTTPS.
  Object.defineProperty(page, "isSecureContext", { value: true });
  const [, code, id, key] = page.location.hash.split("/");
  const { document } = page;
  document.body.innerHTML = source("index.html").split("<body>")[1].split("</body>")[0];
  const requests = [];
  const fetch = async (address, options) => {
    requests.push({ address, options });
    const url = new URL(address);
    const response = feed.read(url.pathname.split("/").at(-1), url.searchParams.get("after"));
    return new Response(response.body, { status: response.status });
  };
  let poll;
  try {
    runInNewContext(source("viewer.js"), {
      document, location: page.location, history: page.history, window: page, crypto, atob, TextEncoder, TextDecoder,
      AbortController, URL, fetch, clearTimeout,
      setTimeout(fn, delay) {
        if (delay === 1200) poll = fn;
        return undefined;
      },
    });
    await vi.waitFor(() => expect(document.querySelector("article p")?.textContent).toBe(text));
    expect(document.querySelector("img, form, input, textarea")).toBeNull();
    expect(page.location.hash).toBe("");
    expect(requests).toHaveLength(1);
    expect(requests[0].address).toBe(publicRelayUrl.replace(/^wss/, "https") + "/v3/watch/" + code + "/" + id);
    expect(requests[0].options).toMatchObject({ credentials: "omit", cache: "no-store", redirect: "error" });
    expect(requests[0].options.method ?? "GET").toBe("GET");
    expect(JSON.stringify(requests)).not.toContain(key);
    expect(document.querySelector("#start").hidden).toBe(true);
    expect(document.querySelector("#changes").hidden).toBe(!patches);
    if (patches) {
      expect(document.querySelector("#file").textContent).toBe("messages.ts");
      expect(document.querySelector("#counts").textContent).toBe("+1−1");
      expect(document.querySelector(".add .numbers").textContent).toBe("23");
      expect(document.querySelector(".del .source").textContent).toBe("-m.text");
      document.querySelector("#raw").click();
      expect(document.querySelector("#patch pre").textContent).toBe(diff.text);
      document.querySelector("#wrap").click();
      expect(document.querySelector("#patch").classList.contains("wrapped")).toBe(false);
    } else {
      expect(document.body.textContent).not.toContain("messages.ts");
    }
    await poll();
    expect(document.querySelectorAll("article")).toHaveLength(1);
    // A disconnect clears content and retries with the same key.
    feed.clear();
    await poll();
    expect(document.querySelector("#room").hidden).toBe(true);
    expect(document.body.textContent).not.toContain("messages.ts");
    expect(document.querySelector("#start").hidden).toBe(true);
    share.flush(true);
    await poll();
    expect(document.querySelector("#room").hidden).toBe(false);
    expect(document.querySelectorAll("article")).toHaveLength(1);
    share.stop();
    await poll();
    expect(document.querySelector("#room").hidden).toBe(true);
    expect(document.querySelector("#message").textContent).toBe("Sharing ended");
    expect(document.querySelector("#start").hidden).toBe(false);
    expect(document.body.textContent).not.toContain(text);
    expect(document.body.textContent).not.toContain("Luis");
    expect(document.body.textContent).not.toContain("messages.ts");
    expect(document.querySelector("#start").href).toBe("https://multicode.party/#workflow");
  } finally {
    share.stop();
    await page.happyDOM.close();
  }
});

afterEach(() => { vi.useRealTimers(); });

// Every check is a request to the relay, whose daily allowance all rooms share.
it("checks a quiet room and a hidden tab less often, without losing touch, and follows a busy one closely", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
  const feed = new ViewerFeed();
  const share = new BrowserShare({
    code: "ABCDE-23456", relayUrl: publicRelayUrl, host: "Ben", agent: "Codex", patches: false,
    people: () => ["Ben"], send: frame => feed.publish(frame),
  });
  const page = new Window({ url: share.url });
  Object.defineProperty(page, "isSecureContext", { value: true });
  const { document } = page;
  let hidden = false;
  Object.defineProperty(document, "hidden", { get: () => hidden });
  document.body.innerHTML = source("index.html").split("<body>")[1].split("</body>")[0];
  let requests = 0;
  let next;
  /** The page's other timers: a request's 7 s limit, and the 25 s a snapshot stays fresh. */
  const timers = new Set();
  const fetch = async address => {
    requests += 1;
    const url = new URL(address);
    const response = feed.read(url.pathname.split("/").at(-1), url.searchParams.get("after"));
    return new Response(response.body, { status: response.status });
  };
  const messages = new Set();
  /** Plays `seconds` of the room, the host flushing as its timer would, and counts the requests. */
  const play = async (seconds, each = () => undefined) => {
    const from = requests;
    for (const until = Date.now() + seconds * 1000; Date.now() < until;) {
      const { fn, delay } = next;
      for (let left = delay; left > 0; left -= 500) {
        vi.setSystemTime(Date.now() + Math.min(500, left));
        each();
        share.flush();
        for (const timer of timers) if (Date.now() >= timer.at) { timers.delete(timer); timer.fn(); }
        messages.add(document.querySelector("#room").hidden ? document.querySelector("#message").textContent : "shown");
      }
      await fn();
      messages.add(document.querySelector("#room").hidden ? document.querySelector("#message").textContent : "shown");
    }
    return requests - from;
  };
  try {
    runInNewContext(source("viewer.js"), {
      document, location: page.location, history: page.history, window: page, crypto, atob, TextEncoder, TextDecoder,
      AbortController, URL, fetch, Date, clearTimeout: timer => timers.delete(timer),
      setTimeout(fn, delay) {
        if (fn.name === "poll") { next = { fn, delay }; return undefined; }
        const timer = { fn, at: Date.now() + delay };
        timers.add(timer);
        return timer;
      },
    });
    await vi.waitFor(() => expect(document.querySelector("#room").hidden).toBe(false));
    await play(60);
    expect(await play(300)).toBeLessThanOrEqual(61);

    // A prompt shows at the next check, and from then on the room is followed closely.
    let turn = 0;
    const type = () => {
      if (!turn++) {
        const prompt = { promptId: "1", participantId: "l", participantName: "Luis", text: "Fix it", submittedAt: "now" };
        share.observe({ type: "prompt.queued", prompt, position: 1 });
        share.observe({ type: "prompt.started", prompt });
      }
      share.observe({ type: "agent.event", event: { type: "agent.message.delta", threadId: "t", turnId: "u", itemId: "m", text: "." } });
    };
    await play(5, type);
    expect(document.querySelector("article p").textContent).toBe("Fix it");
    expect(await play(60, type)).toBeGreaterThanOrEqual(49);

    hidden = true;
    await play(12);
    expect(await play(300)).toBeLessThanOrEqual(26);
    // Never out of date for as long as the host is there.
    expect([...messages]).toEqual(["shown"]);
  } finally {
    share.stop();
    await page.happyDOM.close();
  }
});
