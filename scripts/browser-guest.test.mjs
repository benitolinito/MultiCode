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
    people: () => ["Ben", "Luis"], label: ({ name }) => name, send: frame => feed.publish(frame),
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

/** What the page shows for an agent's answer, using the page as the sample does: with no link and no relay. */
function answer(text) {
  const page = new Window({ url: "https://multicode.party/demo/" });
  const { document } = page;
  document.documentElement.setAttribute("data-sample", "");
  document.body.innerHTML = source("index.html").split("<body>")[1].split("</body>")[0];
  runInNewContext(source("viewer.js"), {
    document, window: page, TextDecoder, URL,
    playSample: render => render({
      host: "Ben", agent: "Codex", people: ["Ben"], queued: [], working: false, patches: false, patch: "",
      rows: [{ kind: "prompt", name: "Ben", text }, { kind: "reply", name: "Codex", text }],
    }),
  });
  expect(document.querySelector("article.prompt p").textContent).toBe(text);
  return document.querySelector("article.reply .answer");
}

it.each([
  ["**Fixed** the _retry_ in `send()`, ~~not~~ *here*.", "<p><strong>Fixed</strong> the <em>retry</em> in <code>send()</code>, <s>not</s> <em>here</em>.</p>"],
  ["***Both***, **uses `a ** b`** and *a **b***", "<p><strong><em>Both</em></strong>, <strong>uses <code>a ** b</code></strong> and <em>a <strong>b</strong></em></p>"],
  ["snake_case_name, 2*3*4, 2 ** 3 ** 4, __init__, a * b * c, \\*as is\\*", "<p>snake_case_name, 2*3*4, 2 ** 3 ** 4, __init__, a * b * c, *as is*</p>"],
  ["**not closed and `neither", "<p>**not closed and `neither</p>"],
  ["## Result ##\nDone.\nTwice.\n\n---\nNext", "<h4>Result</h4><p>Done.\nTwice.</p><hr><p>Next</p>"],
  ["1. One\n   - Inner\n\n   More\n2. Two\nruns on\n\nAfter", "<ol start=\"1\"><li><p>One</p><ul><li><p>Inner</p></li></ul><p>More</p></li><li><p>Two\nruns on</p></li></ol><p>After</p>"],
  ["Steps:\n- a\n- b\n3. c", "<p>Steps:</p><ul><li><p>a</p></li><li><p>b</p></li></ul><ol start=\"3\"><li><p>c</p></li></ol>"],
  ["It was\n2024. A year\n-1 or -x", "<p>It was\n2024. A year\n-1 or -x</p>"],
  ["1. Run\n   ```sh\n   npm i\n     **x** <b>\n   ```\n   then", "<ol start=\"1\"><li><p>Run</p><pre>npm i\n  **x** &lt;b&gt;</pre><p>then</p></li></ol>"],
  ["````md\n```\nin\n```\n````\nout", "<pre>```\nin\n```</pre><p>out</p>"],
  ["```ts\nstill **typing", "<pre>still **typing</pre>"],
  ["> Note\n> - a\n\nend", "<blockquote><p>Note</p><ul><li><p>a</p></li></ul></blockquote><p>end</p>"],
  ["a | b\n - | :-: \n1 | 2", "<div class=\"table\"><table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table></div>"],
  ["Files:\n| File | Why |\n|---|:-:|\n| `a\\|b` | **x** |\n| c |\n\nend", "<p>Files:</p><div class=\"table\"><table><tr><th>File</th><th>Why</th></tr><tr><td><code>a|b</code></td><td><strong>x</strong></td></tr><tr><td>c</td></tr></table></div><p>end</p>"],
])("formats an answer: %j", (text, html) => {
  expect(answer(text).innerHTML).toBe(html);
});

it("shows an answer with thousands of marks inside marks, as typed past a few levels", () => {
  const text = `a${"*".repeat(4_095)}`;
  const shown = answer(text);
  expect(shown.querySelectorAll("strong").length).toBeLessThanOrEqual(16);
  expect(shown.textContent).toMatch(/^a\*{3000,}$/);
});

it("links only to web addresses, and never reads an answer as HTML", () => {
  const shown = answer([
    "<img src=x onerror=alert(1)> <script>alert(1)</script> [<b>bold</b>](https://a.example/x_(y)?q=1)",
    "[run](javascript:alert(1)) [data](data:text/html,x) [`app.ts`](C:/Users/ben/app.ts) ![shot](https://a.example/s.png)",
    "(see https://b.example/path_a_b). <https://c.example/>",
  ].join("\n\n"));
  expect([...shown.querySelectorAll("*")].map(node => node.localName).filter(name => name !== "p")).toEqual(["a", "span", "span", "span", "a", "a", "a"]);
  expect(shown.textContent).toBe("<img src=x onerror=alert(1)> <script>alert(1)</script> <b>bold</b>run data app.ts shot(see https://b.example/path_a_b). https://c.example/");
  const links = [...shown.querySelectorAll("a")];
  expect(links.map(link => link.getAttribute("href"))).toEqual([
    "https://a.example/x_(y)?q=1", "https://a.example/s.png", "https://b.example/path_a_b", "https://c.example/",
  ]);
  expect(links.every(link => link.target === "_blank" && link.rel === "noopener noreferrer")).toBe(true);
});

// An answer is cut at 4096 characters, so this is the most one can hold.
it.each(["> ", "- ", "**a", "*a ", "_**a**", "`a``", "[a](", "[a]((b)", "~~a", "| ", "- - ", "* * ", "|-", "https://a", "<https://", "\\", "1. \n"])(
  "shows an answer full of %j without hanging", part => {
    const text = part.repeat(Math.ceil(4096 / part.length)).slice(0, 4096);
    const start = performance.now();
    expect(answer(text + "\n" + part + "x")).toBeTruthy();
    expect(performance.now() - start).toBeLessThan(2000);
  });

it.each([
  ["a table divider", (a, b) => "|\n" + a + "-" + b + "x"],
  ["a table divider with bars", (a, b) => "|\n" + a.slice(900) + "|" + b.slice(900) + "-" + a.slice(900) + "|" + b.slice(900) + "x"],
  ["a heading", (a, b) => "# x" + a + "#" + b + "x"],
  ["a rule", (a, b) => "*" + a + "*" + b + "*" + a + "x"],
  ["emphasis", (a, b) => "**x" + a + "*" + b + "x"],
])("shows %s with long runs of spaces without hanging", (_, line) => {
  const text = line(" ".repeat(1900), " ".repeat(1900));
  const start = performance.now();
  expect(answer(text).textContent).toContain("x");
  expect(performance.now() - start).toBeLessThan(2000);
});

afterEach(() => { vi.useRealTimers(); });

// Every check is a request to the relay, whose daily allowance all rooms share.
it("checks a quiet room and a hidden tab less often, without losing touch, and follows a busy one closely", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
  const feed = new ViewerFeed();
  const share = new BrowserShare({
    code: "ABCDE-23456", relayUrl: publicRelayUrl, host: "Ben", agent: "Codex", patches: false,
    people: () => ["Ben"], label: ({ name }) => name, send: frame => feed.publish(frame),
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
