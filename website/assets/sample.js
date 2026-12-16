// Only /demo/ includes this script. The renderer is the same one used by the guest page.
function playSample(render) {
  const byId = id => document.getElementById(id);
  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const button = byId("replay");
  const rows = [
    { kind: "prompt", host: true, name: "Ben", text: "Fix duplicate messages after reconnecting." },
    { kind: "reply", name: "Codex", text: "I’ll group messages by text." },
    { kind: "steer", name: "Luis", text: "Use the message ID. Two people can send the same text." },
    { kind: "reply", name: "Codex", text: "I kept both replies and removed the duplicate." },
  ];
  const labels = ["Replayed message", "Message order", "Same text, different IDs"];
  const tests = labels.map(label => {
    const li = document.createElement("li");
    const result = document.createElement("span");
    li.append(label, result);
    byId("checks").append(li);
    return result;
  });
  const patch = edited => [
    "diff --git a/messages.ts b/messages.ts",
    "--- a/messages.ts",
    "+++ b/messages.ts",
    "@@ -4,6 +4,6 @@ function reconnect() {",
    "   const all = [...current, ...incoming]",
    "   const unique = new Map(",
    ...(edited ? ["-    all.map(m => [m.text, m])", "+    all.map(m => [m.id, m])"] : ["     all.map(m => [m.text, m])"]),
    "   )",
    "   setMessages([...unique.values()])",
    " }",
  ].join("\n");

  const frames = [0, 1050, 2150, 3400, 4050, 4450, 4850];
  const last = frames.length - 1;
  let timer, step;
  function show(index) {
    clearTimeout(timer);
    step = index;
    const done = index === last;
    const edited = index >= 3;
    render({
      host: "Ben", agent: "Codex", people: ["Ben", "Luis"], queued: [], working: !done,
      rows: rows.slice(0, done ? 4 : Math.min(3, index + 1)), patches: true, patch: patch(edited),
    });
    const results = edited ? messageChecks.byId : messageChecks.byText;
    tests.forEach((el, i) => {
      const checking = edited && index < i + 4;
      const { passed, detail } = results[i];
      el.className = checking ? "pending" : passed ? "pass" : "fail";
      el.textContent = checking ? "Running…" : (passed ? "Pass · " : "Fail · ") + detail;
    });
    byId("verdict").textContent = edited && !done ? "Testing…" :
      results.every(item => item.passed) ? "3 tests passed" : "1 test failed";
    byId("status").textContent = done ? "Complete" : "In progress";
    byId("status").classList.toggle("live", done);
    byId("room").classList.toggle("edited", edited);
    byId("finish").hidden = !done;
    button.textContent = done ? "Replay" : "Show result";
    if (!done && !document.hidden) timer = setTimeout(() => show(index + 1), frames[index + 1] - frames[index]);
  }

  button.addEventListener("click", () => {
    if (step === last) {
      byId("changes").open = true;
      byId("stream").scrollTop = 0;
      byId("raw").setAttribute("aria-pressed", "false");
    }
    show(step === last ? 0 : last);
  });
  document.addEventListener("visibilitychange", () => { if (step !== last) show(step); });
  motion.addEventListener("change", () => { if (motion.matches) show(last); });
  show(motion.matches ? last : 0);
}
