// A scripted shared turn. Run each version of messages.ts on local fixtures.
(() => {
  function checkMessages(dedupe) {
    const a = { id: "A", text: "Ready?" };
    const b = { id: "B", text: "Yes" };
    const c = { id: "C", text: "Pushed!" };
    const replay = dedupe([a, { ...a }]);
    const order = dedupe([a, b, c]).map(m => m.id);
    const replies = dedupe([
      { id: "D", author: "Ben", text: "Thanks!" },
      { id: "E", author: "Luis", text: "Thanks!" },
    ]);
    return [
      {
        passed: replay.length === 1 && replay[0].id === a.id,
        detail: replay.length === 1 ? "1 copy" : replay.length + " copies",
      },
      { passed: order.join() === "A,B,C", detail: order.join(" → ") },
      { passed: replies.map(m => m.id).join() === "D,E", detail: replies.length + " of 2" },
    ];
  }

  const byText = checkMessages(all => [...new Map(all.map(m => [m.text, m])).values()]);
  const byId = checkMessages(all => [...new Map(all.map(m => [m.id, m])).values()]);

  const scene = document.getElementById("product");
  const get = selector => scene.querySelector(selector);
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const toggle = get(".toggle");
  const seek = get(".player input");
  const button = get(".result");
  const report = get(".report");
  const lines = get(".diff");
  const newLine = get(".new");
  const steer = get(".steer");
  const reply = get(".done");
  const icon = get(".verdict");
  const confirmation = get(".steering");
  const [shaft, tip] = confirmation.querySelectorAll("path");
  const label = confirmation.querySelector("span");
  const answer = get(".desktop-reply");
  const compact = get(".mobile-reply");
  const answerText = answer.textContent;
  const lastLines = scene.querySelectorAll(".new ~ div");
  const cases = report.querySelectorAll("li");
  const displayTime = get(".clock span");
  const end = Number(seek.max);
  const luisAt = 760;
  const confirmAt = 1500;
  const replyAt = 2360;
  const testAt = 3710;
  const finishAt = 4580;
  let elapsed = reduced.matches ? end : 0;
  let playing = !reduced.matches;
  let visible = false;
  let previous, frame, shownState, lastCue;
  const ease = x => 1 - (1 - x) ** 3;
  const smooth = x => x * x * (3 - 2 * x);
  const write = (el, v) => {
    if (el.textContent !== v) el.textContent = v;
  };
  const opacity = (el, v) => {
    el.style.opacity = v;
  };

  function status(state) {
    if (state === shownState) return;
    shownState = scene.dataset.state = state;
    const running = state === "running";
    const results = state === "passed" ? byId : byText;
    const fails = results.filter(test => !test.passed).length;
    const summary = running ? "Testing…" : fails ? fails + " test failed" : results.length + " tests passed";
    write(get(".result strong"), summary);
    write(get(".detail"), !running && fails ? "Same text, different IDs" : "messages.test.ts");
    get(".verdict path").setAttribute(
      "d",
      running ? "M12 6v6l4 2" : fails ? "m9 9 6 6m-6 0 6-6" : "m7.5 12 3.2 3.2 5.8-6.4",
    );
    cases.forEach((item, i) => {
      const { passed, detail } = results[i];
      item.classList.toggle("failed", !running && !passed);
      write(item.querySelector("span"), running ? "…" : detail);
    });
  }

  // Keep the label in the layout. Only the stroke, text opacity and ink change.
  function renderConfirmation(t, still) {
    const ms = still ? (t >= confirmAt ? 350 : 0) : Math.max(0, Math.min(350, t - confirmAt));
    if (ms === lastCue) return;
    lastCue = ms;
    const progress = (from, to) => smooth(Math.max(0, Math.min(1, (ms - from) / (to - from))));
    const draw = progress(0, 145);
    const head = progress(135, 215);
    shaft.style.setProperty("--draw", draw);
    tip.style.setProperty("--draw", head);
    opacity(shaft, progress(0, 38));
    opacity(tip, progress(135, 165));
    opacity(label, progress(148, 310));
    confirmation.style.setProperty("--accent", (1 - progress(222, 350)) * 100 + "%");
  }

  // Drive the conversation and diff from the same clock so seeking preserves their timing.
  function render(t) {
    const still = reduced.matches;
    const fraction = (a, b) => (still ? Number(t >= a) : Math.max(0, Math.min(1, (t - a) / (b - a))));
    const replying = t >= replyAt;
    const testing = t >= testAt;
    const complete = t >= finishAt;
    const luis = ease(fraction(luisAt, 1120));
    const insert = smooth(fraction(2900, 3330));
    const reveal = smooth(fraction(3140, 3580));
    const result = ease(fraction(finishAt, finishAt + 360));
    const reset = still || !playing || t === end ? 1 : 1 - smooth(fraction(9590, end));
    opacity(steer, luis * reset);
    steer.style.transform = "translateY(" + (1 - luis) * 4 + "px)";
    renderConfirmation(t, still);
    const emphasis = smooth(fraction(2420, 2780)) - smooth(fraction(2850, 3060));
    lines.style.setProperty("--focus-word", emphasis);
    scene.toggleAttribute("data-edit", t >= 2870);
    opacity(newLine, reveal);
    newLine.style.clipPath = "inset(0 " + (100 - 100 * ease(reveal)) + "% 0 0)";
    newLine.style.setProperty("--caret", !still && t >= 3410 && t < 4140 ? 1 : 0);
    const keyLength = still ? 4 : Math.floor(4 * fraction(3290, 3690));
    write(get(".new mark"), "m.id".slice(0, keyLength));
    for (const line of lastLines) line.style.transform = "translateY(" + (insert - 1) * 100 + "%)";
    opacity(lines, 0.85 + 0.15 * reset);

    const response = ease(fraction(replyAt, replyAt + 310));
    reply.style.setProperty("--response", response * reset);
    write(answer, complete ? answerText : "I’ll switch to IDs and rerun the tests.");
    const transition = 1 - fraction(finishAt - 130, finishAt);
    opacity(answer, reset * (complete ? result : response * transition));
    answer.style.transform = "translateY(" + (1 - (complete ? result : response)) * 4 + "px)";
    write(
      compact,
      complete ? "Both replies stay visible." : replying ? "Switching to IDs…" : "Matching by text…",
    );
    opacity(compact, reset * (complete ? result : transition));
    status(complete ? "passed" : testing ? "running" : "failed");
    icon.style.transform =
      testing && !complete && !still ? "rotate(" + 360 * fraction(testAt, finishAt) + "deg)" : "none";
    write(displayTime, "0:" + String(Math.floor(t / 1000)).padStart(2, "0"));
    seek.style.setProperty("--time", (100 * t) / end + "%");
    seek.value = t;
    const seconds = (seek.valueAsNumber / 1000).toFixed(1) + " of " + end / 1000 + " seconds";
    if (seek.getAttribute("aria-valuetext") !== seconds) seek.setAttribute("aria-valuetext", seconds);
  }

  function tick(now) {
    elapsed += Math.max(0, now - previous);
    previous = now;
    if (elapsed >= end) {
      if (reduced.matches) return start(end, false);
      elapsed %= end;
    }
    render(elapsed);
    frame = requestAnimationFrame(tick);
  }

  function sync() {
    cancelAnimationFrame(frame);
    const run = visible && playing && !document.hidden && report.hidden;
    toggle.title = run ? "Pause demo" : "Play demo";
    toggle.setAttribute("aria-label", toggle.title);
    toggle.querySelector("use").setAttribute("href", run ? "#pause" : "#play");
    render(!visible && !elapsed ? end : elapsed);
    if (run) {
      previous = performance.now();
      frame = requestAnimationFrame(tick);
    }
  }

  function closeReport() {
    if (report.hidden) return;
    report.hidden = true;
    button.setAttribute("aria-expanded", "false");
    sync();
  }

  function start(ms, run, center = false) {
    closeReport();
    elapsed = ms;
    playing = run;
    if (center) scene.scrollIntoView({ block: "center" });
    sync();
  }
  button.disabled = false;
  get(".player").hidden = false;
  button.addEventListener("click", () => {
    if (!report.hidden) return closeReport();
    report.hidden = false;
    button.setAttribute("aria-expanded", "true");
    sync();
  });
  document.addEventListener("click", event => {
    if (!event.target.closest(".results")) closeReport();
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && !report.hidden) {
      closeReport();
      button.focus();
    }
  });
  get(".results").addEventListener("focusout", e => {
    if (e.relatedTarget && !e.relatedTarget.closest(".results, .player")) closeReport();
  });
  seek.addEventListener("keydown", event => {
    if (event.key === " ") {
      event.preventDefault();
      toggle.click();
    }
  });
  seek.addEventListener("input", () => start(Number(seek.value), false));
  toggle.addEventListener("click", () =>
    start(elapsed >= end ? 0 : elapsed, !playing || !visible || !report.hidden, !visible),
  );
  get(".reset").addEventListener("click", () => start(0, true, !visible));
  for (const person of document.querySelectorAll(".collaborator")) {
    person.disabled = false;
    person.addEventListener("click", () => {
      start(person.classList.contains("ben") ? 0 : luisAt, true, true);
      toggle.focus({ preventScroll: true });
    });
  }
  reduced.addEventListener("change", () => start(reduced.matches ? end : 0, !reduced.matches));
  document.addEventListener("visibilitychange", sync);
  new IntersectionObserver(
    ([entry]) => {
      visible = entry.intersectionRatio >= 0.32;
      sync();
    },
    { threshold: 0.32 },
  ).observe(lines);
  sync();
})();
