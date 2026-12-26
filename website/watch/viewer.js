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

  // The agent writes Markdown. Its answer is built from elements and plain text, never read as HTML, and whatever this
  // subset does not know stays as typed. No lookbehind: Safari before 16.4 rejects the whole script over one.
  const marks = new RegExp([
    /\\([!-/:-@[-`{-~])/, // 1: escaped
    /(`+)(?!`)([^]*?[^`])\2(?!`)/, // 3: code
    /!?\[((?:\\.|[^\\[\]])*)\]\((?:<([^<>\n]*)>|([^\s()<>]*(?:\([^\s()<>]*\)[^\s()<>]*)*))(?:\s+"[^"]*")?\)/, // 4: label, 5-6: address
    /\*\*(?=\S)((?:`[^`]*`|[^`])+?)\*\*(?!\*)/, // 7: strong
    /\*(?=[^\s*])((?:`[^`]*`|\*\*[^*]+\*\*|[^*`])+)\*(?![\w*])/, // 8: emphasis
    /_(?=[^\s_])((?:`[^`]*`|[^_`])+)_(?!\w)/, // 9: emphasis
    /~~(?=\S)([^~]+)~~/, // 10: struck out
    /<(https?:\/\/[^\s<>]+)>/, // 11: address
    /(https?:\/\/[^\s<>"`]+)/, // 12: address in a sentence
  ].map(part => part.source).join("|"), "g");

  function link(address, label) {
    let url;
    try { url = new URL(address); } catch { /* A file in the host's workspace. */ }
    if (url?.protocol !== "https:" && url?.protocol !== "http:") return element("span", label);
    const node = element("a", label);
    node.href = node.title = url.href;
    node.target = "_blank";
    node.rel = "noopener noreferrer";
    return node;
  }

  /** Past `depth` levels, marks inside marks stay as typed: an answer could nest thousands. */
  function write(node, text, depth = 16) {
    if (!depth) { node.append(text); return node; }
    const next = new RegExp(marks);
    let last = 0;
    for (let match; (match = next.exec(text));) {
      const [whole, escaped, , code, label, quoted, plain, strong, starred, lined, struck, address, bare] = match;
      const emphasis = starred ?? lined;
      // A sum or part of a name, such as `2 ** 3 ** 4`, `2*3*4` or `a_b_c`.
      if (/\s$/.test(strong ?? emphasis ?? struck ?? "") || (emphasis && /[\w*]/.test(text[match.index - 1] ?? ""))) {
        next.lastIndex = match.index + 1;
        continue;
      }
      let made, end = match.index + whole.length;
      if (escaped) made = escaped;
      else if (code !== undefined) made = element("code", code.replace(/\n/g, " ").replace(/^ (.*[^ ].*) $/, "$1"));
      else if (label !== undefined) made = link(quoted ?? plain, label.replace(/\\(.)/g, "$1").replace(/[`*]/g, "") || quoted || plain || whole);
      else if (strong) made = write(element("strong", ""), strong, depth - 1);
      else if (emphasis) made = write(element("em", ""), emphasis, depth - 1);
      else if (struck) made = write(element("s", ""), struck, depth - 1);
      else {
        // The full stop or bracket after an address belongs to the sentence.
        const url = address ?? bare.replace(bare.includes("(") ? /[.,;:!?'*_\]]+$/ : /[.,;:!?'*_\])]+$/, "");
        if (bare) end = match.index + url.length;
        made = link(url, url);
      }
      node.append(text.slice(last, match.index), made);
      last = next.lastIndex = end;
    }
    node.append(text.slice(last));
    return node;
  }

  const fence = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
  const heading = /^ {0,3}(#{1,6})\s+(.*)$/;
  const rule = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
  const quote = /^ {0,3}> ?/;
  const bullet = /^( {0,3}(?:[-*+]|(\d{1,9})[.)]))(?:( {1,4})(?=\S)|\s*$| )/;
  // Each run of spaces can match in one place only, so a long line that is no divider fails at once.
  const divider = /^\s*(?:\|\s*)?:?-+:?\s*(?:\|\s*:?-+:?\s*)*(?:\|\s*)?$/;
  const cells = line => line.trim().replace(/\\\|/g, "\0").replace(/^\||\|$/g, "").split("|").map(cell => cell.trim().replace(/\0/g, "|"));
  const isTable = (lines, at) => lines[at].includes("|") && divider.test(lines[at + 1] ?? "") &&
    cells(lines[at]).length === cells(lines[at + 1]).length;

  /** Appends the blocks written in `lines` to `node`. Past `depth` levels, quotes and lists stay as typed. */
  function writeBlocks(node, lines, depth = 8) {
    let text = [];
    const flush = () => {
      if (text.length) node.append(write(element("p", ""), text.join("\n")));
      text = [];
    };
    const add = child => { flush(); node.append(child); return child; };
    for (let i = 0; i < lines.length;) {
      const line = lines[i];
      const open = fence.exec(line)?.[1];
      const title = heading.exec(line);
      const item = depth && !rule.test(line) && bullet.exec(line);
      if (open) {
        const inner = [];
        const closed = () => { const end = fence.exec(lines[i])?.[1]; return end?.startsWith(open) && lines[i].trim() === end; };
        while (++i < lines.length && !closed()) inner.push(lines[i]);
        i++;
        add(element("pre", inner.join("\n")));
      } else if (title) {
        add(write(element("h" + Math.min(6, title[1].length + 2), ""), title[2].replace(/\s+#+\s*$/, "")));
        i++;
      } else if (rule.test(line)) {
        add(element("hr", ""));
        i++;
      } else if (depth && quote.test(line)) {
        const inner = [];
        for (; i < lines.length && quote.test(lines[i]); i++) inner.push(lines[i].replace(quote, ""));
        writeBlocks(add(element("blockquote", "")), inner, depth - 1);
      } else if (item && (!text.length || (line.trim() !== item[1].trim() && (!item[2] || item[2] === "1")))) {
        const list = add(element(item[2] ? "ol" : "ul", ""));
        if (item[2]) list.start = Number(item[2]);
        const kind = item[1].at(-1);
        for (let next; i < lines.length && !rule.test(lines[i]) && (next = bullet.exec(lines[i]))?.[1].at(-1) === kind;) {
          const width = next[1].length + (next[3]?.length ?? 1);
          const inner = [lines[i++].slice(width)];
          // Its own lines are indented as far as its text. A paragraph may also run on without.
          for (; i < lines.length; i++) {
            const own = lines[i].search(/\S/);
            if (own >= 0 && own < width && (!inner.at(-1).trim() || startsBlock(lines, i))) break;
            inner.push(lines[i].slice(own < 0 ? width : Math.min(own, width)));
          }
          writeBlocks(list.appendChild(element("li", "")), inner, depth - 1);
        }
      } else if (isTable(lines, i)) {
        const table = add(element("div", "", "table")).appendChild(element("table", ""));
        const width = cells(line).length;
        const row = (source, tag) => {
          const tr = table.appendChild(element("tr", ""));
          for (const cell of cells(source).slice(0, width)) tr.append(write(element(tag, ""), cell));
        };
        row(line, "th");
        for (i += 2; i < lines.length && lines[i].trim() && !startsBlock(lines, i); i++) row(lines[i], "td");
      } else {
        if (line.trim()) text.push(line.trim());
        else flush();
        i++;
      }
    }
    flush();
    return node;
  }

  const startsBlock = (lines, at) => [fence, heading, rule, quote, bullet].some(start => start.test(lines[at]));

  function row(item, agent) {
    const tags = { steer: "Steered", review: "Review", result: "Activity" };
    const bot = item.kind === "reply" || item.kind === "review" || (item.kind === "result" && item.name === agent);
    const article = element("article", "", item.kind);
    const author = element("div", "", "by");
    author.append(element("bdi", item.name));
    const tag = tags[item.kind] || (item.kind === "prompt" && item.host === true ? "Host" : "");
    if (tag) author.append(element("span", tag, "tag"));
    // People's prompts stay as they typed them.
    const message = item.kind === "reply" ? writeBlocks(element("div", "", "answer"), item.text.split(/\r?\n/)) : element("p", item.text);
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
