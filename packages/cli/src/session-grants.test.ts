import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { approvalView, type AgentEvent, type ApprovalDecision, type ResolveDecisionOptions } from "@multicode/protocol";
import { SessionGrants, runsRepositoryCode, sessionGrantSubject } from "./session-grants.js";

type Requested = Extract<AgentEvent, { type: "approval.requested" }>;
const codex = (requestId: number, command: string, cwd = "/w", extra: Record<string, unknown> = {}): Requested => ({
  type: "approval.requested", requestId, approvalKind: "item/commandExecution/requestApproval",
  details: { command, cwd, kind: "command", ...extra }, request: { kind: "command", title: "Allow Codex to run a command?", command, cwd },
});
const claudeBash = (requestId: number, command: string, input: Record<string, unknown> = {}, cwd = "/w"): Requested => ({
  type: "approval.requested", requestId: String(requestId), approvalKind: "claude.tool.Bash",
  details: { toolName: "Bash", input: { command, ...input } }, request: { kind: "command", title: "Allow Claude to use Bash?", toolName: "Bash", command, cwd },
});

/** A fake adapter whose resolveApproval pushes approval.resolved, as both adapters do. */
function harness(isReviewer: (participantId: string) => boolean = () => true) {
  const resolved: AgentEvent[] = [], announced: string[] = [], warnings: string[] = [];
  const open = new Set<string>();
  const calls: Array<{ requestId: string | number; decision: ApprovalDecision; options: ResolveDecisionOptions }> = [];
  const grants = new SessionGrants({
    resolveApproval: async (requestId, decision, options) => {
      calls.push({ requestId, decision, options });
      if (!open.delete(String(requestId))) throw new Error(`Approval request ${requestId} is no longer pending`);
      resolved.push({ type: "approval.resolved", requestId, decision, ...(options.actorName ? { actorName: options.actorName } : {}) });
    },
    isReviewer,
    announce: (text) => announced.push(text),
    warn: (text) => warnings.push(text),
  });
  /** The adapter asks; returns what the room would publish. */
  const ask = (event: Requested) => { open.add(String(event.requestId)); return grants.agentEvent(event); };
  /** The adapter's resolved events, as the host's pump passes them on. */
  const drain = () => resolved.splice(0).map((event) => grants.agentEvent(event));
  return { grants, ask, drain, calls, announced, warnings };
}

describe("runsRepositoryCode", () => {
  it.each([
    "npm test", "npm run build", "yarn", "pnpm -r test", "npx vitest", "make", "make -C sub all", "pytest -q", "python -m pytest", "cargo test", "cargo run",
    "go test ./...", "go run .", "gradle build", "./gradlew test", "mvn package", "./configure", "bin/rails test", "node scripts/x.js", "bash build.sh",
    "sh -c 'echo hi'", "cat x | xargs rm", "ls && npm test", "FOO=1 npm test", "env FOO=1 npm test", "timeout 5 npm test", "sudo make install",
    "echo $(whoami)", "echo `id`", "git commit -m x", "git -c core.pager=x log", "find . -exec rm {} ;", "./script", "/usr/bin/env ls", "$TOOL run",
    "cd sub; ./run", "diff <(ls a) <(ls b)", "awk -f prog.awk x", "gen.py --all",
    // Global options that take a value, and wrappers whose arguments hide the command.
    "git -C sub commit -m x", "git --git-dir .git push", "git bisect run ls", "go -C sub test ./...", "sudo -u bob npm test", "timeout -s KILL 5 make", "nice -n 5 ./run",
    "npx vite build", "vite build", "docker compose up", "eslint .",
    // Shell grammar that still runs the program after it, and quotes or escapes inside a word.
    "! npm test", "if npm test; then :; fi", "2>&1 npm test", ">out.log npm test", "np''m test", '"n"pm test', "n\\pm test", '"npm" test',
    "env npm test", "command npm test", "exec npm test", "sh -c 'npm test'", "ls; npm test", "ls & npm test", "{ npm test; }", "ls # x", "ls\u00a0-la",
    // Runners no list names: only the allowlist is grantable.
    "flutter test", "gulp build", "tclsh build.tcl", "dart test", "grunt", "go version",
    // Allowlisted programs with options that run something, or arguments the shell expands.
    "rg --pre ./x foo", "rg '--pre=./x' foo", "rg --pre-glob '*.md' foo", "rg --hostname-bin ./x foo", "git log *", "cat *.ts", "cat ~/.ssh/id_rsa", "echo $HOME",
    "git --no-pager -c core.pager=x log", "git --config-env=core.pager=X log", "git -C sub status", "git status -c x", "git stash", "git", "echo hi > out.txt", "ls 'a'b",
    // Git options that write files or run diff drivers, redirections other than the quiet two or not at the end, and the
    // `~` and `^` zsh's extended globbing reads as patterns.
    "git diff --output=/tmp/x", "git log -1 --format=%B --output out.txt", "git diff --ext-diff", "git show --textconv HEAD:a", "git log --output='x'",
    "ls 2>out.txt", "ls 1>&2", "ls 2>&1 -la", "2>/dev/null ls", "ls 2>/dev/null&", "ls 2>&1>out", "rg foo --p^x", "git log --format='%h'x", "cd src && ls",
    "cat a~b", "ls x^y", "cat ^a",
    // Git runs the diff drivers, textconv filters and gpg.program of whatever repository it discovers, which may be one
    // the agent planted as plain files (HEAD, config, objects/, refs/) outside the protected `.git`.
    "git status", "git diff --no-index a.txt b.txt", "git log --oneline -5", "git show HEAD:package.json", "git --no-pager log -3", "git rev-parse HEAD",
    // Options that follow links found on the way, which may be made after the grant.
    "grep -R foo src", "grep -nR foo src", "grep --dereference-recursive foo src", "rg -L foo", "rg -nL foo src", "rg --follow foo", "ls -LR src",
    "wc --files0-from=list.txt", "wc -l --files0=list.txt", "wc --f list.txt", "wc -c '--files0-from=list.txt'",
    "git ls-files", "git blame a.ts", "ls && git diff", "git status 2>&1 | head -5",
  ])("refuses %s", (command) => expect(runsRepositoryCode(command)).toBe(true));

  it.each(["ls -la", "cat README.md", "grep -rn foo src", "rg TODO", "wc -l src/a.ts", "cat tools/gen.py", "mkdir -p dist", `grep -rn "foo bar" src`,
    "rg 'a b' src", "ls | wc -l", "head -n 5 a.txt && tail b.txt", "pwd; echo done", "ls -la 2>&1", "ls missing 2>/dev/null && pwd", "rg -n foo src 2>&1 | head -5",
    "grep --include='*.ts' -rn foo src", `grep --include="*.md" -rln TODO .`, "cat src/a.ts:12", "echo user@host a+b=c,d 50%"])(
    "allows %s", (command) => expect(runsRepositoryCode(command)).toBe(false));
});

describe("sessionGrantSubject", () => {
  it("covers a plain Claude Bash or Codex command, by its exact text and directory", () => {
    expect(sessionGrantSubject(codex(1, "ls -la"))).toMatchObject({ command: "ls -la", cwd: "/w" });
    expect(sessionGrantSubject(claudeBash(1, "pwd"))).toMatchObject({ command: "pwd", cwd: "/w" });
    // Without a directory it would name a different command after every `cd`.
    expect(sessionGrantSubject({ ...claudeBash(1, "pwd"), request: { kind: "command", title: "T", toolName: "Bash", command: "pwd" } })).toBeUndefined();
  });

  it("is never offered for git, which runs the config of a repository planted outside `.git` in its directory", () => {
    expect(sessionGrantSubject(codex(1, "git diff --no-index a.txt b.txt", "/work/pkg"))).toBeUndefined();
    expect(sessionGrantSubject(claudeBash(1, "git status"))).toBeUndefined();
  });

  it("is never offered for anything that widens access, is flagged, isn't a command, or runs repository code", () => {
    const never: Requested[] = [
      codex(1, "ls", "/w", { kind: "writeStdin" }),
      codex(1, "ls", "/w", { additionalPermissions: { fileSystem: { write: ["/"] } } }),
      { ...codex(1, "curl x", "/w", { networkApprovalContext: { host: "x" } }), request: { kind: "network", title: "Reach x?", command: "curl x" } },
      codex(1, "cat .env", "/w", { policy: { rule: "sensitive-read", sessionGrantable: false } }),
      codex(1, "npm test"),
      claudeBash(1, "! npm test"),
      claudeBash(1, "flutter test"),
      (({ request: _request, ...event }) => event)(codex(1, "ls")),
      { type: "approval.requested", requestId: 1, approvalKind: "item/fileChange/requestApproval", details: {}, request: { kind: "file-change", title: "Change files?", files: [] } },
      { type: "approval.requested", requestId: 1, approvalKind: "item/permissions/requestApproval", details: {}, request: { kind: "permissions", title: "More access?", permissions: ["Write: /"] } },
      { type: "approval.requested", requestId: 1, approvalKind: "claude.tool.ExitPlanMode", details: { toolName: "ExitPlanMode", input: { plan: "x" } }, request: { kind: "plan", title: "Plan", plan: "x" } },
      { type: "approval.requested", requestId: 1, approvalKind: "claude.tool.Write", details: { toolName: "Write" }, request: { kind: "file-change", title: "Write", files: [] } },
    ];
    for (const event of never) expect(sessionGrantSubject(event), JSON.stringify(event)).toBeUndefined();
  });

  it("is never offered for a command or directory that the view shows without some of its text", async () => {
    // Spaces, tabs and newlines around a command are nothing to the shell; any other space is part of a name.
    expect(sessionGrantSubject(claudeBash(1, "  cat notes.txt \n"))).toMatchObject({ command: "cat notes.txt" });
    for (const space of ["\u00a0", "\u3000", "\u2003", "\r\n"]) expect(sessionGrantSubject(claudeBash(1, `cat notes.txt${space}`)), JSON.stringify(space)).toBeUndefined();
    for (const cwd of ["/w/src ", "/w/src\u00a0"]) expect(sessionGrantSubject(codex(1, "ls", cwd)), JSON.stringify(cwd)).toBeUndefined();
    const { grants, ask, calls } = harness();
    ask(claudeBash(1, "cat notes.txt"));
    await grants.resolve("1", "accept", { name: "Ana" }, "session");
    expect(ask(claudeBash(2, "cat notes.txt\u00a0"))).toMatchObject({ requestId: "2" });
    expect(calls).toHaveLength(1);
  });

  // Only Linux keeps names that aren't UTF-8.
  it.runIf(process.platform === "linux")("is never offered when a link leads through a name that isn't text", () => {
    const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), "multicode-grants-")));
    const folder = Buffer.concat([Buffer.from(`${cwd}/`), Buffer.from([0xff])]);
    mkdirSync(folder);
    writeFileSync(Buffer.concat([folder, Buffer.from("/x")]), "x\n");
    symlinkSync(Buffer.from([0xff, 0x2f, 0x78]), path.join(cwd, "notes"));
    expect(sessionGrantSubject(claudeBash(1, "cat notes", {}, cwd))).toBeUndefined();
    expect(sessionGrantSubject(claudeBash(1, "cat other", {}, cwd))).toBeDefined();
    rmSync(cwd, { recursive: true, force: true });
  });

  it("is never offered for a command or directory with hidden characters, whose shown text names more than one request", async () => {
    expect(sessionGrantSubject(codex(1, "ls", "/w/\u200b"))).toBeUndefined();
    expect(sessionGrantSubject(codex(1, "cat \u202ex"))).toBeUndefined();
    // A grant for the text as spelled out never answers the request holding the real character.
    const { grants, ask, calls } = harness();
    ask(codex(1, "ls", "/w/<U+200B>"));
    await grants.resolve(1, "accept", { name: "Ana" }, "session");
    expect(ask(codex(2, "ls", "/w/\u200b"))).toMatchObject({ requestId: 2 });
    ask(codex(3, "cat '<U+202E>x'"));
    await grants.resolve(3, "accept", { name: "Ana" }, "session");
    expect(ask(codex(4, "cat '\u202ex'"))).toMatchObject({ requestId: 4 });
    expect(calls.map((call) => call.requestId)).toEqual([1, 3]);
  });
});

describe("SessionGrants", () => {
  it("offers the grant after a plain Allow, so old clients still label the plain accept", () => {
    const { ask } = harness();
    const offered = ask(codex(1, "ls")) as Requested;
    expect(offered.request?.options).toEqual([
      { id: "accept", decision: "accept", label: "Allow" },
      { id: "accept-session", decision: "accept", label: "Allow for this session", description: "This exact command in /w, until the session ends or the host revokes it" },
    ]);
    expect(approvalView(offered).sessionOption?.label).toBe("Allow for this session");
    expect(approvalView(offered).options?.find((option) => option.decision === "accept")?.label).toBe("Allow");
    expect(ask(codex(2, "npm test"))).toEqual(codex(2, "npm test"));
  });

  it("grants on a scoped accept, then answers the identical request itself without publishing it", async () => {
    const { grants, ask, drain, calls, announced } = harness();
    ask(codex(1, "ls -la"));
    await grants.resolve(1, "accept", { name: "Ana" }, "session");
    expect(calls).toEqual([{ requestId: 1, decision: "accept", options: { actorName: "Ana" } }]);
    expect(drain()).toEqual([{ type: "approval.resolved", requestId: 1, decision: "accept", actorName: "Ana", scope: "session", subject: "ls -la" }]);
    expect(announced).toEqual([expect.stringMatching(/^Ana allowed `ls -la` in \/w for this session/)]);
    expect(grants.list()).toEqual([{ command: "ls -la", cwd: "/w", actorName: "Ana" }]);

    expect(ask(codex(2, "ls -la"))).toBeUndefined();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual({ requestId: 2, decision: "accept", options: { actorName: "Ana" } });
    expect(drain()).toEqual([{ type: "approval.resolved", requestId: 2, decision: "accept", actorName: "Ana", scope: "session", subject: "ls -la" }]);
  });

  it("treats a skill or slash command's shell command as the Bash call it would be: a grant for one covers the other", async () => {
    // The request ClaudeAgentAdapter sends for the PreSkillShellCommand hook (claudeSkillShellApprovalRequest).
    const skillShell = (requestId: number, command: string, toolName = "Bash"): Requested => ({
      type: "approval.requested", requestId: String(requestId), approvalKind: "claude.skill-shell",
      details: { toolName, displayName: "Shell command from /status", input: { command }, summary: command, suggestions: [] },
      request: { kind: "command", title: "Allow /status to run a shell command?", toolName, command, cwd: "/w", reason: "This shell command is written into the skill or slash command /status. It runs as /status loads, not as a tool call." },
    });
    const { grants, ask, calls } = harness();
    expect(sessionGrantSubject(skillShell(1, "ls -la"))).toMatchObject({ command: "ls -la" });
    expect(sessionGrantSubject(skillShell(1, "npm test"))).toBeUndefined();
    // PowerShell calls are never grantable, from a tool call or a skill.
    expect(sessionGrantSubject(skillShell(1, "Get-ChildItem", "PowerShell"))).toBeUndefined();
    ask(claudeBash(1, "ls -la"));
    await grants.resolve("1", "accept", { name: "Ana" }, "session");
    // Runs without asking, as the Bash call would now.
    expect(ask(skillShell(2, "ls -la"))).toBeUndefined();
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual({ requestId: "2", decision: "accept", options: { actorName: "Ana" } });
  });

  it("matches exactly: other arguments or another directory ask again", async () => {
    const { grants, ask } = harness();
    ask(codex(1, "ls"));
    await grants.resolve(1, "accept", { name: "Ana" }, "session");
    expect(ask(codex(2, "ls -la"))).toMatchObject({ requestId: 2 });
    expect(ask(codex(3, "ls", "/other"))).toMatchObject({ requestId: 3 });
    expect(ask(codex(4, "ls "))).toBeUndefined(); // the same command as every client shows it
  });

  it("refuses a scope on a request that didn't offer one, or on anything but an accept", async () => {
    const { grants, ask, calls } = harness();
    ask(codex(1, "npm test"));
    await expect(grants.resolve(1, "accept", { name: "Ana" }, "session")).rejects.toThrow("can't be allowed for the session");
    ask(codex(2, "ls"));
    await expect(grants.resolve(2, "decline", { name: "Ana" }, "session")).rejects.toThrow("Only an accept");
    expect(calls).toEqual([]);
    await grants.resolve(2, "decline", { name: "Ana" });
    expect(calls).toEqual([{ requestId: 2, decision: "decline", options: { actorName: "Ana" } }]);
  });

  it("grants nothing when the agent no longer takes the accept", async () => {
    const { grants, ask, drain } = harness();
    ask(codex(1, "ls"));
    drain();
    grants.agentEvent({ type: "approval.resolved", requestId: 1, decision: "cancel", withdrawn: true });
    await expect(grants.resolve(1, "accept", { name: "Ana" }, "session")).rejects.toThrow("can't be allowed");
    const again = harness();
    again.ask(codex(1, "ls"));
    await again.grants.resolve(1, "accept", { name: "Ana" }); // a plain accept closes it at the adapter
    again.ask(codex(2, "ls"));
    await again.grants.resolve(2, "accept", { name: "Ben" }, "session");
    expect(again.grants.list()).toHaveLength(1);
  });

  it("revokes every grant, announced, on revokeAll and when the agent restarts", async () => {
    const { grants, ask, announced } = harness();
    ask(codex(1, "ls"));
    await grants.resolve(1, "accept", { name: "Ana" }, "session");
    expect(grants.revokeAll("the host revoked them")).toBe(1);
    expect(announced.at(-1)).toBe("Session grants revoked (the host revoked them): 1 command asks for approval again.");
    expect(ask(codex(2, "ls"))).toMatchObject({ requestId: 2 });
    expect(grants.revokeAll("again")).toBe(0);
    expect(announced).toHaveLength(2);

    await grants.resolve(2, "accept", { name: "Ana" }, "session");
    grants.agentEvent({ type: "agent.exited", exitCode: 1, signal: null });
    expect(grants.list()).toEqual([]);
    expect(announced.at(-1)).toMatch(/agent restarted/);
  });

  it("revokes every grant when the agent's mode changes, not when the same mode is republished", async () => {
    const { grants, ask, announced } = harness();
    grants.modeChanged("ask");
    ask(codex(1, "ls"));
    await grants.resolve(1, "accept", { name: "Ana" }, "session");
    grants.modeChanged("ask");
    expect(grants.list()).toHaveLength(1);
    grants.modeChanged("auto-edit");
    expect(grants.list()).toEqual([]);
    expect(announced.at(-1)).toBe("Session grants revoked (the agent's mode changed to auto-edit): 1 command asks for approval again.");
  });

  it("keeps a grant made inside Claude's sandbox from covering the same command outside it", async () => {
    const { grants, ask } = harness();
    ask(claudeBash(1, "ls"));
    await grants.resolve("1", "accept", { name: "Ana" }, "session");
    expect(ask(claudeBash(2, "ls"))).toBeUndefined();
    expect(ask(claudeBash(3, "ls", { dangerouslyDisableSandbox: true }))).toMatchObject({ requestId: "3" });
    expect(grants.list()).toEqual([{ command: "ls", cwd: "/w", actorName: "Ana" }]);
  });

  it("asks again once a name in the command, or its directory, leads somewhere else", async () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "multicode-grants-")));
    const cwd = path.join(base, "ws");
    mkdirSync(path.join(cwd, "sub"), { recursive: true });
    writeFileSync(path.join(cwd, "notes.txt"), "notes\n");
    writeFileSync(path.join(base, "secret"), "secret\n");
    const { grants, ask } = harness();
    let id = 0;
    const allow = async (command: string, from = cwd) => { ask(claudeBash(id += 1, command, {}, from)); await grants.resolve(String(id), "accept", { name: "Ana" }, "session"); };
    const asks = (command: string, from = cwd) => ask(claudeBash(id += 1, command, {}, from)) !== undefined;
    for (const command of ["cat notes.txt", "cat later.txt", "grep -fnotes.txt x sub", "head --lines=1 sub/a.txt"]) await allow(command);
    await allow("ls", path.join(cwd, "sub"));
    expect(asks("cat notes.txt")).toBe(false);
    // An edit, or making the missing file, changes nothing about what is read.
    writeFileSync(path.join(cwd, "notes.txt"), "more\n");
    writeFileSync(path.join(cwd, "later.txt"), "x\n");
    expect([asks("cat notes.txt"), asks("cat later.txt"), asks("head --lines=1 sub/a.txt")]).toEqual([false, false, false]);

    rmSync(path.join(cwd, "notes.txt"));
    rmSync(path.join(cwd, "sub"), { recursive: true });
    symlinkSync(path.join(base, "secret"), path.join(cwd, "notes.txt"));
    symlinkSync(base, path.join(cwd, "sub"));
    expect([asks("cat notes.txt"), asks("grep -fnotes.txt x sub"), asks("head --lines=1 sub/a.txt"), asks("ls", path.join(cwd, "sub"))]).toEqual([true, true, true, true]);
    expect(asks("cat later.txt")).toBe(false);
    // A link that stays as it is can be granted: what it leads to is part of the grant.
    await allow("cat notes.txt");
    expect(asks("cat notes.txt")).toBe(false);
    // One that can't be followed isn't.
    symlinkSync("loop", path.join(cwd, "loop"));
    expect(sessionGrantSubject(claudeBash(99, "cat loop", {}, cwd))).toBeUndefined();
  });

  it("goes up from where a link leads, as the system does when it opens a path", async () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "multicode-grants-")));
    const cwd = path.join(base, "ws");
    for (const folder of [path.join(cwd, "docs"), path.join(cwd, "via"), path.join(base, "home", "sub")]) mkdirSync(folder, { recursive: true });
    for (const file of [path.join(cwd, "config"), path.join(base, "home", "config"), path.join(base, "x")]) writeFileSync(file, "text\n");
    symlinkSync(["via", "..", "config"].join(path.sep), path.join(cwd, "link"));
    const { grants, ask } = harness();
    let id = 0;
    const allow = async (command: string) => { ask(claudeBash(id += 1, command, {}, cwd)); await grants.resolve(String(id), "accept", { name: "Ana" }, "session"); };
    const asks = (command: string) => ask(claudeBash(id += 1, command, {}, cwd)) !== undefined;
    // Windows reads such a link its own way, so there it can't be granted.
    if (process.platform === "win32") expect(sessionGrantSubject(claudeBash(99, "cat link", {}, cwd))).toBeUndefined();
    const commands = ["cat docs/../config", process.platform === "win32" ? "cat via/../config" : "cat link", "cat gone/../config", "cat ../x"];
    for (const command of commands) await allow(command);
    expect(commands.map(asks)).toEqual([false, false, false, false]);

    for (const name of ["docs", "via", "gone"]) {
      rmSync(path.join(cwd, name), { recursive: true, force: true });
      symlinkSync(path.join(base, "home", "sub"), path.join(cwd, name), "dir");
    }
    expect(commands.map(asks)).toEqual([true, true, true, false]);
    rmSync(base, { recursive: true, force: true });
  });

  it("keeps and announces no grant when the agent was given a decline after all", async () => {
    const announced: string[] = [], warnings: string[] = [];
    let given: ApprovalDecision | undefined = "decline";
    const grants = new SessionGrants({ resolveApproval: async () => given, isReviewer: () => true, announce: (text) => announced.push(text), warn: (text) => warnings.push(text) });
    grants.agentEvent(codex(1, "ls"));
    await grants.resolve(1, "accept", { name: "Ana" }, "session");
    expect(announced).toEqual([]);
    const declined: AgentEvent = { type: "approval.resolved", requestId: 1, decision: "decline" };
    expect(grants.agentEvent(declined)).toEqual(declined);
    expect(grants.agentEvent(codex(2, "ls"))).toBeDefined();

    // The same when the grant itself answers.
    given = undefined;
    await grants.resolve(2, "accept", { name: "Ana" }, "session");
    expect(announced).toHaveLength(1);
    given = "decline";
    expect(grants.agentEvent(codex(3, "ls"))).toBeUndefined();
    await vi.waitFor(() => expect(warnings).toEqual([expect.stringContaining("could not allow `ls`")]));
  });

  it.runIf(process.platform === "win32")("reads Git Bash's drive paths, and grants nothing on another machine or in Git Bash's own folders", () => {
    expect(sessionGrantSubject(claudeBash(1, "cat /d/x/a.txt", {}, "D:\\x"))?.targets).toContain("d:\\x\\a.txt");
    for (const command of ["cat //server.invalid/share/a", "cat /etc/hosts", "ls /"]) expect(sessionGrantSubject(claudeBash(1, command, {}, "D:\\x")), command).toBeUndefined();
  });

  it("stops at once when whoever made the grant is no longer a reviewer, by who they are and not their name", async () => {
    const reviewers = new Set(["p1", "p2"]);
    const { grants, ask, calls, announced } = harness((participantId) => reviewers.has(participantId));
    ask(codex(1, "ls"));
    await grants.resolve(1, "accept", { name: "Ana", participantId: "p1" }, "session");
    ask(codex(2, "pwd"));
    await grants.resolve(2, "accept", { name: "Ana", participantId: "p2" }, "session");
    ask(codex(3, "ls -la"));
    await grants.resolve(3, "accept", { name: "Ana" }, "session"); // the host
    reviewers.delete("p1");
    expect(grants.list().map((grant) => grant.command)).toEqual(["pwd", "ls -la"]);
    expect(ask(codex(4, "ls"))).toMatchObject({ requestId: 4 });
    expect(announced.at(-1)).toMatch(/^Ana is no longer a reviewer/);
    expect(ask(codex(5, "pwd"))).toBeUndefined();
    expect(ask(codex(6, "ls -la"))).toBeUndefined();
    await vi.waitFor(() => expect(calls).toHaveLength(5));
    // Given the role back, they don't get the grant back.
    reviewers.add("p1");
    expect(ask(codex(7, "ls"))).toMatchObject({ requestId: 7 });
  });

  it("drops a former reviewer's grants when the role goes, so having it back doesn't bring them back", async () => {
    const reviewers = new Set(["p1", "p2"]);
    const { grants, ask, announced } = harness((participantId) => reviewers.has(participantId));
    for (const [id, command, participantId] of [[1, "ls", "p1"], [2, "wc -l a", "p1"], [3, "pwd", "p2"]] as const) {
      ask(codex(id, command));
      await grants.resolve(id, "accept", { name: participantId === "p1" ? "Ana" : "Ben", participantId }, "session");
    }
    announced.length = 0;
    grants.rolesChanged();
    expect(announced).toEqual([]);
    reviewers.delete("p1");
    grants.rolesChanged();
    reviewers.add("p1");
    expect(announced).toEqual(["Ana is no longer a reviewer: the commands they allowed for this session ask for approval again."]);
    expect(grants.list().map((grant) => grant.command)).toEqual(["pwd"]);
    expect(ask(codex(4, "ls"))).toMatchObject({ requestId: 4 });
    expect(ask(codex(5, "pwd"))).toBeUndefined();
  });

  it("closes offers when the turn ends", async () => {
    const { grants, ask } = harness();
    ask(codex(1, "ls"));
    grants.agentEvent({ type: "turn.completed", threadId: "t", turnId: "1" });
    await expect(grants.resolve(1, "accept", { name: "Ana" }, "session")).rejects.toThrow("can't be allowed");
  });
});
