// A scripted shared turn. Run each version of messages.ts on local fixtures.
(() => {
  const demo = document.querySelector("#product");
  const play = demo.querySelector(".play");
  const restart = demo.querySelector(".restart");
  const progress = demo.querySelector(".progress");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let still = reduced.matches;
  const duration = 14000;
  const firstRun = 4050;
  const luisStart = 4800;
  const steerStart = 6900;
  const steeredAt = 8000;
  const finalRun = 10300;
  const completeAt = 11000;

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
      { passed: replay.length === 1 && replay[0].id === a.id,
        detail: replay.length === 1 ? "1 copy" : replay.length + " copies" },
      { passed: order.join() === "A,B,C", detail: order.join(" → ") },
      { passed: replies.map(m => m.id).join() === "D,E", detail: replies.length + " of 2" },
    ];
  }

  const before = checkMessages(all => all);
  const byText = checkMessages(all => [...new Map(all.map(m => [m.text, m])).values()]);
  const byId = checkMessages(all => [...new Map(all.map(m => [m.id, m])).values()]);

  const [ben, luis, agent] = [...demo.querySelectorAll(".message")].map(row => ({
    row,
    state: row.querySelector(".state"),
    prompt: row.querySelector(".prompt"),
    text: row.querySelector(".prompt").textContent,
  }));
  const pointer = demo.querySelector(".steering-pointer");
  const removed = demo.querySelector("del");
  const additions = demo.querySelectorAll("ins");
  const key = demo.querySelector("mark");
  const tests = demo.querySelector(".tests");
  const rows = tests.querySelectorAll(".test");
  const summary = tests.querySelector("strong");

  function setText(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }

  function message(person, label, text, active, typing = false) {
    setText(person.state, label);
    setText(person.prompt, text);
    person.row.classList.toggle("active", active);
    person.row.classList.toggle("complete", label === "Done" || label === "Complete");
    person.prompt.classList.toggle("typing", typing);
  }

  function changeLine(line, fraction) {
    line.classList.toggle("pending", fraction <= 0);
    const writing = fraction > 0 && fraction < 1;
    line.classList.toggle("writing", writing);
    const source = line.firstElementChild;
    source.style.width = writing ? Math.ceil(fraction * source.textContent.length) + "ch" : "";
  }

  function showTests(time) {
    const checks = time < luisStart ? before : time < completeAt ? byText : byId;
    // Luis adds the regression test for two distinct replies in the same turn.
    const count = time < steeredAt ? 2 : 3;
    const running = (time >= firstRun && time < luisStart) || (time >= finalRun && time < completeAt);
    let failed = 0;
    rows.forEach((row, i) => {
      row.classList.toggle("pending", i >= count);
      if (i >= count) return;
      const { passed, detail } = checks[i];
      if (!passed) failed++;
      const status = running ? "running" : passed ? "pass" : "fail";
      if (row.dataset.result !== status) row.dataset.result = status;
      setText(row.querySelector("span"), running ? "" : detail);
    });
    const status = running ? "running" : failed ? "fail" : "pass";
    if (tests.dataset.status !== status) tests.dataset.status = status;
    const result = failed ? failed + (failed === 1 ? " test failed" : " tests failed") : count + " tests passed";
    setText(summary, running ? "Running…" : result);
  }

  function render(time) {
    // Derive every animation from the same clock so pause and replay stay in sync.
    function fraction(start, end) {
      if (still) return time < start ? 0 : 1;
      return Math.max(0, Math.min(1, (time - start) / (end - start)));
    }
    const done = time >= completeAt;
    const steered = time >= steeredAt;
    const first = fraction(0, 1700);
    const second = fraction(luisStart, 6250);
    const steering = time >= steerStart && !steered;

    message(ben, first < 1 ? "Typing…" : done ? "Done" : "Running",
      ben.text.slice(0, Math.ceil(first * ben.text.length)), !steered, first < 1);
    const luisLabel = !second ? "Online" : second < 1 ? "Typing…" :
      steered ? "Steered" : steering ? "↗ Steer" : "Queued";
    message(luis, luisLabel, second ? luis.text.slice(0, Math.ceil(second * luis.text.length)) :
      "Joined the room.", second > 0 && !done, second > 0 && second < 1);
    luis.prompt.classList.toggle("waiting", !second);
    luis.row.classList.toggle("steering", steering);

    const action = time < 1700 ? "One message appears twice on reconnect." :
      time < firstRun ? "I’ll group messages by text." :
      time < luisStart ? "Testing a reconnect…" :
      !steered ? "The replayed message now appears once." :
      time < 9100 ? "Two replies had the same text. One was lost." :
      time < finalRun ? "Switching the map key to the message ID." :
      !done ? "Running all three tests…" : agent.text;
    message(agent, done ? "Complete" : "Turn 1", action, done);

    // Luis sends his queued prompt into the same turn.
    const approach = (1 - fraction(steerStart, steeredAt - 180)) ** 2;
    const pressing = time >= steeredAt - 180 && !steered;
    pointer.style.opacity = still ? 0 : fraction(steerStart, steerStart + 330) - fraction(steeredAt, steeredAt + 330);
    pointer.style.transform = `translate(${-65 * approach}px, ${36 * approach}px) scale(${pressing ? .78 : 1})`;
    // Keep the first edit on screen while Luis changes just the map key.
    const erase = fraction(9100, 9450);
    const type = still ? erase : fraction(9450, 9750);
    const field = erase < 1 ? "text".slice(0, Math.ceil(4 * (1 - erase))) : "id".slice(0, Math.ceil(2 * type));
    setText(key, "m." + field);
    key.classList.toggle("by-text", type === 0);
    key.classList.toggle("writing", erase > 0 && type < 1);
    const firstLine = fraction(2100, 2630);
    removed.classList.toggle("unchanged", firstLine === 0);
    changeLine(additions[0], firstLine);
    changeLine(additions[1], fraction(2630, 3220));
    changeLine(additions[2], fraction(3220, 3270));
    changeLine(additions[3], fraction(3270, 3960));
    showTests(time);
    progress.style.transform = `scaleX(${time / duration})`;
  }

  let elapsed = still ? duration : 0;
  let playing = !still;
  let onscreen = false;
  let frame, previous;

  function tick(now) {
    const delta = now - previous;
    if (delta >= 30) {
      elapsed += Math.min(delta, 100);
      previous = now;
      if (elapsed >= duration) {
        if (still) {
          elapsed = duration;
          playing = false;
          sync();
          return;
        }
        elapsed %= duration;
      }
      render(elapsed);
    }
    frame = requestAnimationFrame(tick);
  }

  function sync() {
    cancelAnimationFrame(frame);
    const running = playing && onscreen && !document.hidden;
    progress.hidden = still;
    setText(play.querySelector("span"), running ? "Pause" : "Play");
    play.setAttribute("aria-label", running ? "Pause demo" : "Play demo");
    play.querySelector("use").setAttribute("href", running ? "#pause" : "#play");
    // Keep the completed example readable until the code first comes into view.
    render(!onscreen && elapsed === 0 ? duration : elapsed);
    if (running) {
      previous = performance.now();
      frame = requestAnimationFrame(tick);
    }
  }

  function start(time, center = false) {
    elapsed = time;
    playing = true;
    if (center || !onscreen) demo.scrollIntoView({ block: "center" });
    sync();
  }

  demo.querySelector(".playback").hidden = false;
  play.addEventListener("click", () => {
    if (elapsed === duration) elapsed = 0;
    if (!playing || !onscreen) start(elapsed);
    else {
      playing = false;
      sync();
    }
  });
  restart.addEventListener("click", () => start(0));
  document.querySelectorAll(".collaborator").forEach(cursor => {
    cursor.disabled = false;
    cursor.addEventListener("click", () => {
      start(cursor.classList.contains("luis") ? luisStart : 0, true);
      play.focus({ preventScroll: true });
    });
  });

  new IntersectionObserver(([entry]) => {
    onscreen = entry.intersectionRatio >= .2;
    sync();
  }, { threshold: .2 }).observe(demo.querySelector("pre"));
  document.addEventListener("visibilitychange", sync);
  reduced.addEventListener("change", event => {
    still = event.matches;
    playing = !still;
    elapsed = still ? duration : 0;
    sync();
  });
  sync();
})();
