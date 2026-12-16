// No credentials. Only display completed checks from the public main branch.
const repo = "https://api.github.com/repos/benitolinito/MultiCode/actions/";
const button = document.getElementById("refresh");
const notice = document.getElementById("checked");
const names = ["site", "tls", "relay"];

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
  for (const name of names) {
    const field = document.getElementById(name);
    field.textContent = "Unknown";
    delete field.dataset.state;
  }
  try {
    const data = await read("workflows/monitor.yml/runs?branch=main&status=completed&per_page=1");
    if (Array.isArray(data.workflow_runs) && data.workflow_runs.length === 0) {
      notice.textContent = "Waiting for the first completed check. Checks are scheduled every 30 minutes.";
      return;
    }
    const run = data.workflow_runs[0];
    if (!run || !Number.isSafeInteger(run.id)) throw new Error("Invalid check result");
    const time = Date.parse(run.run_started_at);
    if (!Number.isFinite(time) || time > Date.now()) throw new Error("Unknown check time");
    const stamp = new Date(time).toLocaleString();
    if (Date.now() - time > 2 * 60 * 60_000) {
      notice.textContent = "Results are stale. Last check started " + stamp + ".";
      return;
    }
    const { jobs } = await read("runs/" + run.id + "/jobs");
    notice.textContent = "Last check started " + stamp + ".";
    for (const name of names) {
      const result = jobs.find(job => job.name === name)?.conclusion;
      const field = document.getElementById(name);
      if (result === "success") {
        field.textContent = "Passed";
        field.dataset.state = "success";
      } else if (["failure", "timed_out"].includes(result)) {
        field.textContent = "Check failed";
        field.dataset.state = "failure";
      }
    }
  } catch {
    notice.textContent = "Results unavailable. Check the workflow history on GitHub.";
  } finally {
    button.disabled = false;
  }
}
button.hidden = false;
button.addEventListener("click", refresh);
void refresh();
