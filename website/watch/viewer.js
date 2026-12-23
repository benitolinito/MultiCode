(() => {
  "use strict";
  const byId = id => document.getElementById(id);
  const sample = document.documentElement.hasAttribute("data-sample");
  const stream = byId("stream");
  const patch = byId("patch");
  const raw = byId("raw");
  const leave = byId("leave");
  const latest = byId("latest");
  const status = byId("status");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const lifetime = 3_600_000;
  const freshness = 25_000;
  let key, endpoint, aad, nextPoll, staleTimer, timeout, pending;
  let finished = false;
  let opened = false;
  let validUntil = 0;
  let revision = 0;
  let expires = 0;
  let after = "";
  let previous;
  let missingSince = 0;
  let shown = "";
  let changedAt = Date.now();

  function element(tag, text, className) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function notice(message, hint) {
    previous = undefined;
    after = shown = "";
    byId("room").hidden = true;
    byId("busy").toggleAttribute("hidden", finished);
    byId("lock").toggleAttribute("hidden", !finished);
    byId("start").hidden = !finished || !opened;
    byId("tools").hidden = true;
    latest.hidden = true;
    for (const id of ["stream", "people", "patch", "title", "queue", "agent", "until", "scope", "file", "counts", "update"]) byId(id).replaceChildren();
    byId("message").textContent = message;
    byId("hint").textContent = hint;
    byId("notice").hidden = false;
  }

  function end(message, hint) {
    if (finished) return;
    finished = true;
    clearTimeout(nextPoll);
    clearTimeout(staleTimer);
    clearTimeout(timeout);
    pending?.abort();
    key = endpoint = aad = undefined;
    leave.hidden = true;
    notice(message, hint);
  }

  function avatar(name, isHost, bot = false) {
    const badge = element("span", bot ? "" : Array.from(name.trim())[0]?.toUpperCase() || "·",
      "avatar" + (bot ? " bot" : isHost ? " host" : ""));
    if (bot) {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 24 24");
      const path = document.createElementNS(svg.namespaceURI, "path");
      path.setAttribute("d", "m4 5 7 7-7 7m9 0h7");
      svg.append(path);
      badge.append(svg);
    }
    badge.setAttribute("aria-hidden", "true");
    return badge;
  }

  function row(item, agent) {
    const tags = { steer: "Steered", review: "Review", result: "Activity" };
    const bot = item.kind === "reply" || item.kind === "review" || (item.kind === "result" && item.name === agent);
    const article = element("article", "", item.kind);
    const author = element("div", "", "by");
    author.append(element("bdi", item.name));
    const tag = tags[item.kind] || (item.kind === "prompt" && item.host === true ? "Host" : "");
    if (tag) author.append(element("span", tag, "tag"));
    const message = element("p", item.text);
    message.dir = "auto";
    article.append(avatar(item.name, item.host === true, bot), author, message);
    return article;
  }

  // Keep arbitrary workspace text inert. Token spans never interpret markup.
  function sourceLine(line) {
    const source = element("span", "", "source");
    const words = /\b(?:function|return|const|let|var|new|async|await|class|import|from|export|if|else|def|true|false|null)\b|\b[A-Za-z_$][\w$]*\.\w+|\b[A-Za-z_$][\w$]*(?=\()/g;
    let last = 0;
    for (const match of line.matchAll(words)) {
      const word = match[0];
      source.append(line.slice(last, match.index));
      last = match.index + word.length;
      const kind = line[last] === "(" ? "call" : word.includes(".") ? "field" : "keyword";
      source.append(element("span", word, kind));
    }
    source.append(line.slice(last));
    return source;
  }

  // Keep the original available for filenames, rename metadata and partial hunks.
  // Only interpret +/- as a change inside a unified diff hunk.
  function renderPatch(data) {
    const text = data.patch;
    const empty = byId("empty");
    const clean = text.trim() === "Status:\n(clean)";
    patch.hidden = empty.hidden = true;
    byId("tools").hidden = true;
    byId("file").textContent = "";
    byId("counts").replaceChildren();
    patch.replaceChildren();
    if (!text || clean) {
      empty.hidden = false;
      empty.textContent = clean ? "The workspace has no pending changes." : "Changes will appear after the agent finishes a turn.";
      return;
    }
    let oldLine, newLine, added = 0, removed = 0;
    const files = [];
    const code = element("code", "");
    const lines = text.split("\n");
    const first = lines.findIndex(line => line.startsWith("diff --git "));
    const summary = first > 0 ? lines.slice(0, first).filter(line => line.trim() && line !== "Status:") : [];
    for (const line of lines.slice(Math.max(0, first))) {
      if (line.startsWith("diff --git ")) {
        oldLine = newLine = undefined;
        const path = line.split(" b/").at(-1);
        files.push(path);
        code.append(element("div", path, "path"));
        continue;
      }
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)/.exec(line);
      if (hunk) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
        code.append(element("div", hunk[3].trim() || line, "hunk"));
        continue;
      }
      if (oldLine === undefined && /^(--- |\+\+\+ |index )/.test(line)) continue;
      const change = oldLine !== undefined && /^[+ -]/.test(line);
      const add = change && line[0] === "+";
      const del = change && line[0] === "-";
      if (add) added++;
      if (del) removed++;
      const entry = element("div", "", add ? "line add" : del ? "line del" : "line");
      const numbers = element("span", "", "numbers");
      numbers.setAttribute("aria-hidden", "true");
      numbers.append(element("span", change && !add ? oldLine++ : ""), element("span", change && !del ? newLine++ : ""));
      entry.append(numbers, sourceLine(line));
      code.append(entry);
    }
    if (files.length === 1) code.querySelector(".path").remove();
    const counts = byId("counts");
    if (added || removed) {
      counts.append(element("span", "+" + added, "plus"), element("span", "−" + removed, "minus"));
    }
    byId("file").textContent = files.length === 1 ? files[0] : files.length ? files.length + " files" : "Workspace";
    // Status can also list files without a patch, e.g. untracked files.
    if (summary.length) {
      const details = element("details", "", "status-files");
      details.append(element("summary", "Git status"), element("pre", summary.join("\n")));
      code.prepend(details);
    }
    if (raw.getAttribute("aria-pressed") === "true") patch.append(element("pre", text));
    else patch.append(code);
    byId("tools").hidden = patch.hidden = false;
    patch.scrollTop = patch.scrollLeft = 0;
  }

  raw.addEventListener("click", () => {
    raw.setAttribute("aria-pressed", String(raw.getAttribute("aria-pressed") !== "true"));
    if (previous) renderPatch(previous);
  });
  byId("wrap").addEventListener("click", () => {
    byId("wrap").setAttribute("aria-pressed", String(patch.classList.toggle("wrapped")));
  });

  const atBottom = () => stream.scrollHeight - stream.scrollTop - stream.clientHeight < 24;
  stream.addEventListener("scroll", () => { latest.hidden = atBottom(); });
  latest.addEventListener("click", () => { stream.scrollTop = stream.scrollHeight; });
  function live() {
    status.className = "live";
    if (status.textContent !== "Live") status.textContent = "Live";
  }

  function render(data) {
    opened = true;
    if (!sample) live();
    byId("notice").hidden = true;
    byId("room").hidden = false;
    if (!previous) {
      byId("changes").hidden = !data.patches;
      byId("jump").hidden = !data.patches;
      byId("room").classList.toggle("text-only", !data.patches);
      byId("title").textContent = data.host + "’s session";
      if (!sample) byId("until").textContent = "Link expires at " + new Date(data.expires).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    }
    byId("agent").textContent = data.agent + (data.working ? " is working…" : "");
    byId("queue").hidden = !data.queued.length;
    byId("queue").textContent = "Up next · " + data.queued.join(", ");
    if (!sample) byId("scope").textContent = data.shortened ? "Showing part of the shared activity." :
      data.patches ? "New messages only. Diffs may include earlier edits." : "Only new messages and activity are shared.";
    if (JSON.stringify(previous?.people) !== JSON.stringify(data.people)) {
      byId("people").replaceChildren(...data.people.map((name, index) => {
        const li = document.createElement("li");
        li.append(avatar(name, index === 0), element("bdi", name));
        return li;
      }));
    }
    if (previous?.patch !== data.patch) renderPatch(data);
    if (JSON.stringify(previous?.rows) !== JSON.stringify(data.rows)) {
      const follow = !previous || atBottom();
      if (previous && data.rows.length !== previous.rows.length && data.rows.length) {
        byId("update").textContent = "New activity from " + data.rows.at(-1).name;
      }
      if (data.rows.length) {
        // Leave earlier messages and text selections in place during a streaming reply.
        data.rows.forEach((item, index) => {
          const old = stream.children[index];
          if (JSON.stringify(previous?.rows[index]) === JSON.stringify(item)) return;
          const entry = row(item, data.agent);
          if (old) old.replaceWith(entry);
          else {
            if (!previous || index >= previous.rows.length) entry.classList.add("arriving");
            stream.append(entry);
          }
        });
        while (stream.children.length > data.rows.length) stream.lastChild.remove();
      } else {
        const waiting = element("div", "", "empty");
        waiting.append(element("strong", "You’re connected"), element("p", "New prompts and replies will appear here."));
        stream.replaceChildren(waiting);
      }
      if (follow) stream.scrollTop = stream.scrollHeight;
      latest.hidden = atBottom();
    }
    previous = data;
  }

  byId("jump").addEventListener("click", () => {
    byId("changes").open = true;
    byId("change-label").focus({ preventScroll: true });
    byId("changes").scrollIntoView({ block: "start" });
  });

  // The generated sample page never parses an invitation or connects to a relay.
  if (sample) {
    playSample(render);
    return;
  }

  function decode(text) {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(binary, char => char.charCodeAt(0));
  }

  function expired() {
    end("This link has expired", "Ask the host to create a new browser link.");
  }

  async function receive(body) {
    if (body.length < 38 || body.length > 65_536 || !/^[\w-]+$/.test(body)) throw new Error();
    const bytes = decode(body);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: aad }, key, bytes.slice(12));
    if (finished) return;
    const data = JSON.parse(decoder.decode(plain));
    const now = Date.now();
    if (data.version !== 1 || !Number.isSafeInteger(data.revision) || !Number.isSafeInteger(data.issued) ||
        !Number.isSafeInteger(data.expires) || data.expires - data.issued > lifetime || data.issued > now + freshness ||
        (expires && data.expires !== expires)) throw new Error();
    if (data.expires <= now) return expired();
    if (data.issued + freshness <= now) {
      if (!previous) notice("Waiting for a fresh update", "If this continues, check that your device clock is correct.");
      return;
    }
    if (data.revision <= revision) return;
    revision = data.revision;
    expires = data.expires;
    after = body.slice(0, 16);
    missingSince = 0;
    clearTimeout(staleTimer);
    validUntil = Math.min(data.issued + freshness, expires, now + freshness);
    staleTimer = setTimeout(() => {
      if (Date.now() >= expires) expired();
      else notice("Reconnecting…", "Waiting for a fresh update from the host.");
    }, validUntil - now);
    // The host sends a quiet room again every few seconds, to keep it fresh.
    const content = JSON.stringify({ ...data, revision: 0, issued: 0 });
    if (content !== shown) changedAt = now;
    shown = content;
    render(data);
  }

  // Every check is a request to the relay, which allows only so many a day for all rooms together. Follow a busy room
  // closely and check a quiet one, or a hidden tab, less often. Even the longest wait, on top of the 8 seconds a host
  // takes to send a quiet room again, is within `freshness`.
  function pace() {
    if (document.hidden) return 12_000;
    const quiet = Date.now() - changedAt;
    return quiet < 10_000 ? 1200 : quiet < 60_000 ? 2500 : 5000;
  }

  async function poll() {
    if (finished) return;
    if (expires && Date.now() >= expires) return expired();
    let delay;
    pending = new AbortController();
    timeout = setTimeout(() => pending.abort(), 7000);
    try {
      const response = await fetch(endpoint + (after ? "?after=" + after : ""), {
        signal: pending.signal, cache: "no-store", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      });
      if (finished) return;
      if (response.status === 410) {
        end("Sharing ended", "Ask the host for a new link to watch again.");
      } else if (response.status === 404) {
        clearTimeout(staleTimer);
        missingSince ||= Date.now();
        if (Date.now() - missingSince >= freshness) {
          end("This link is unavailable", "The host may have stopped sharing. Ask for a new browser link.");
        } else {
          notice("Sharing is unavailable", "The host may be offline or have stopped sharing. Checking again…");
          delay = 2500;
        }
      } else if (response.status === 429) {
        delay = 5000;
        status.className = "";
        status.textContent = "Retrying…";
        if (!previous) notice("The room is busy", "Trying again in a few seconds.");
      } else if (response.status === 204) {
        if (previous) live();
      } else if (response.status === 200) {
        const body = await response.text();
        if (finished) return;
        try { await receive(body); }
        catch { end("Couldn’t open this invitation", "Check that you opened the complete browser link from the host."); }
      } else {
        throw new Error();
      }
    } catch {
      if (finished) return;
      delay = 3500;
      status.className = "";
      status.textContent = "Reconnecting…";
      if (!previous) notice("Reconnecting…", "Waiting for a connection to the relay.");
    } finally {
      clearTimeout(timeout);
      pending = undefined;
      if (!finished) nextPoll = setTimeout(poll, delay ?? pace());
    }
  }

  // Background tabs can suspend timers. Recheck freshness before showing the room.
  document.addEventListener("visibilitychange", () => {
    if (finished || document.hidden || !key) return;
    if (expires && Date.now() >= expires) return expired();
    if (previous && Date.now() >= validUntil) notice("Reconnecting…", "Waiting for a fresh update from the host.");
    if (!pending) { clearTimeout(nextPoll); void poll(); }
  });

  function leaveRoom() {
    end("You left the room", "Open the original invitation again to return while the host is sharing.");
    byId("message").focus();
  }
  leave.addEventListener("click", leaveRoom);
  window.addEventListener("pagehide", leaveRoom, { once: true });
  // A second invitation pasted into this tab changes only the fragment.
  window.addEventListener("hashchange", () => {
    if (!location.hash) return;
    leaveRoom();
    location.reload();
  });

  async function start() {
    const match = /^#v1\/([A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5})\/([\w-]{22})\/([\w-]{43})$/.exec(location.hash);
    history.replaceState(null, "", location.pathname);
    if (!match) return end("A browser link is required", "Ask the host to create a read-only browser link in MultiCode and send it to you.");
    if (!window.isSecureContext || !crypto.subtle || window !== window.top) {
      return end("Open the link in a secure tab", "Use the original HTTPS link in a separate browser tab.");
    }
    const [, code, id, secret] = match;
    const relay = location.origin === "https://multicode.party"
      ? "https://multicode-relay.blin97198.workers.dev/v3/watch/" : new URL("../v3/watch/", location.href).href;
    endpoint = relay + code + "/" + id;
    aad = new TextEncoder().encode("multicode/watch/v1/" + code + "/" + id);
    key = await crypto.subtle.importKey("raw", decode(secret), "AES-GCM", false, ["decrypt"]);
    if (finished) { key = undefined; return; }
    leave.hidden = false;
    void poll();
  }

  start().catch(() => end("Couldn’t open this invitation", "Try opening the original browser link in a new tab."));
})();
