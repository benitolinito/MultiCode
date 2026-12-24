// No credentials. Only display completed checks that the schedule started: those run what is on main. `branch=main` alone
// also matches a run for a pull request from a fork whose branch is called main.
const repo = "https://api.github.com/repos/benitolinito/MultiCode/actions/";
const button = document.getElementById("refresh");
const notice = document.getElementById("checked");
const names = ["site", "tls", "relay"];
const reach = document.getElementById("reach");
// GitHub starts the scheduled checks hours apart, up to ten in the week measured: a shorter limit hid good results.
const freshMs = 12 * 60 * 60_000;

function show(field, text, state) {
  field.textContent = text;
  if (state) field.dataset.state = state;
  else delete field.dataset.state;
}

/** "3 hours ago" */
function ago(ms) {
  const minutes = Math.round(ms / 60_000);
  const format = new Intl.RelativeTimeFormat("en", { numeric: "always" });
  if (minutes < 1) return "just now";
  return minutes < 60 ? format.format(-minutes, "minute") : format.format(-Math.round(minutes / 60), "hour");
}

/** Whether this browser gets any answer from the relay. It is another origin, so what the answer says can't be read. */
async function reachRelay() {
  show(reach, "Checking…");
  try {
    await fetch("https://multicode-relay.blin97198.workers.dev/health", {
      mode: "no-cors", cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(10_000),
    });
    show(reach, "Reachable", "success");
  } catch {
    show(reach, "Not reachable", "failure");
  }
}

async function read(path) {
  const response = await fetch(repo + path, {
    credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("No public results");
  return response.json();
}

async function refresh() {
  button.disabled = true;
  notice.textContent = "Checking the latest results…";
  for (const name of names) show(document.getElementById(name), "Unknown");
  await Promise.all([reachRelay(), readChecks()]);
  button.disabled = false;
}

async function readChecks() {
  try {
    const data = await read("workflows/monitor.yml/runs?branch=main&event=schedule&status=completed&per_page=1");
    if (Array.isArray(data.workflow_runs) && data.workflow_runs.length === 0) {
      notice.textContent = "Waiting for the first completed check.";
      return;
    }
    const run = data.workflow_runs[0];
    if (!run || !Number.isSafeInteger(run.id) || run.event !== "schedule" || run.head_repository?.full_name !== "benitolinito/MultiCode") throw new Error("Invalid check result");
    const time = Date.parse(run.run_started_at);
    if (!Number.isFinite(time) || time > Date.now()) throw new Error("Unknown check time");
    const age = Date.now() - time;
    const stamp = ago(age) + ", " + new Date(time).toLocaleString();
    if (age > freshMs) {
      notice.textContent = "Results are stale. Last checked " + stamp + ".";
      return;
    }
    const { jobs } = await read("runs/" + run.id + "/jobs");
    notice.textContent = "Last checked " + stamp + ".";
    for (const name of names) {
      const result = jobs.find(job => job.name === name)?.conclusion;
      const field = document.getElementById(name);
      if (result === "success") show(field, "Passed", "success");
      else if (["failure", "timed_out"].includes(result)) show(field, "Check failed", "failure");
    }
  } catch {
    notice.textContent = "Results unavailable. Check the workflow history on GitHub.";
  }
}
button.hidden = false;
button.addEventListener("click", refresh);
void refresh();
