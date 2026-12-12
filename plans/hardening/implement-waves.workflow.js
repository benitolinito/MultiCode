export const meta = {
  name: 'implement-hardening-waves',
  description: 'Implement hardening waves: resumable tasks with progress logs, independent review, then a build/test gate that commits each wave',
  phases: [
    { title: 'Implement', detail: 'one agent per task, resumable via progress logs' },
    { title: 'Review', detail: 'independent reviewer per task' },
    { title: 'Gate', detail: 'full build, typecheck, tests, fix, commit' },
  ],
}

const ROOT = '/Users/benlin/Documents/idk-bro'
const H = 'plans/hardening'
const COMMON =
  `Repo: ${ROOT}, branch architecture-hardening. The implementation plan is ${H}/plan.json (waves[].tasks[] with key, items, owned_files, instructions) and ${H}/PLAN.md; validated specs per cluster are ${H}/<cluster>.md (items are referenced as cluster:id); ${H}/DECISIONS.md holds the owner's decisions and OVERRIDES anything else. ` +
  `Hard rules: never push, deploy (no wrangler deploy), publish, or change GitHub/Cloudflare settings; never touch .env files; do not commit (the gate commits). Deployed Cloudflare relays and older git-cloned hosts/CLIs must keep working or fail with a clear upgrade message; saved room state from earlier versions must still resume. ` +
  `Builds: other agents work in this same tree concurrently, so NEVER run \`npm run build\`, \`tsc -b\` or \`npm test\` directly; run \`sh ${H}/build-locked.sh\` to rebuild (it serializes builds), then run focused tests with \`npx vitest run <test files>\`. Do not run the full test suite. Stop any long-running process you start (wrangler dev, workerd, a host) before you finish.`

const SIZE_RULES = `File-size and duplication rules (owner decision, see ${H}/DECISIONS.md): (a) do not create a new non-test source file under ~50 lines unless at least two modules import it; put small helpers in the module that uses them. (b) when a task consolidates or replaces existing logic (a shared module, a split, a typed command set), DELETE the old copies in the same task; no parallel old and new paths kept 'for now' unless the plan requires a compat fallback, which must be named in a comment. (c) consolidation tasks (marked below) must leave non-test source lines in their owned files lower than before, measured with git diff --numstat against HEAD excluding *test* files.`

const IMPL = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['complete', 'incomplete'] },
    summary: { type: 'string' },
    deviations: { type: 'string', description: 'where and why you departed from the plan, or files outside owned_files that still need a change' },
  },
  required: ['status', 'summary', 'deviations'],
}
const REVIEW = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['good', 'corrected', 'incomplete'] },
    problems: { type: 'array', items: { type: 'string' } },
  },
  required: ['verdict', 'problems'],
}
const GATE = {
  type: 'object',
  properties: {
    passed: { type: 'boolean' },
    commit: { type: 'string', description: 'short sha of the wave commit, or empty' },
    fixes: { type: 'array', items: { type: 'string' } },
    tests: { type: 'string', description: 'final test summary line, e.g. "Tests 312 passed (312)"' },
  },
  required: ['passed', 'commit', 'fixes', 'tests'],
}

const implement = (wave, t, attempt) => agent(
  `${COMMON}\n\nYou implement task "${t.key}" of wave ${wave.n} (${wave.name}). Find it in ${H}/plan.json and follow its instructions, reading the referenced cluster spec items for detail.\n\n` +
  `RESUMABILITY (important, work may be interrupted by usage limits): your progress log is ${H}/progress/${t.key}.md. FIRST, if it exists, read it and inspect \`git status\` / \`git diff\` for your owned files: earlier work was already done, so continue from where it stopped (verify half-finished edits). If it does not exist, create it immediately with a checklist of sub-steps. Update it after EVERY completed sub-step (what changed, what is next). Keep it terse.\n\n` +
  `Edit ONLY your owned files: ${JSON.stringify(t.files)} (plus your progress log). Other tasks in this wave own other files concurrently. If a change outside them is unavoidable, record it under "needs-followup" in your log and in deviations instead of making it.\n\n` +
  SIZE_RULES + (t.consolidate ? ' THIS IS A CONSOLIDATION TASK: rule (c) applies.' : '') + `\n\nAdd the tests the plan asks for and make your focused tests pass. Return status "complete" only when every item of the task is implemented and its focused tests pass.` + (attempt > 1 ? ' This is a retry: a previous attempt did not finish.' : ''),
  { label: `w${wave.n}:${t.key}${attempt > 1 ? ':retry' : ''}`, phase: 'Implement', schema: IMPL })

const review = (wave, t, impl) => agent(
  `${COMMON}\n\nYou are an independent, skeptical reviewer for task "${t.key}" of wave ${wave.n}. Read its instructions in ${H}/plan.json, the progress log ${H}/progress/${t.key}.md, and the implementer's report: ${JSON.stringify(impl)}. Review \`git diff\` and new files under its owned files ${JSON.stringify(t.files)}. Check: every planned item actually implemented; correctness; regressions and broken callers; compatibility rules; DECISIONS.md respected; tests meaningful; the file-size and duplication rules (${SIZE_RULES})${t.consolidate ? ' including rule (c): run git diff --numstat HEAD on the owned non-test files and confirm a net decrease, and that the old duplicated code is gone' : ''}. Fix problems directly within those owned files (rebuild via the lock script and rerun focused tests). Append a "Review" section to the progress log. Return verdict "incomplete" only if planned work is missing that you could not finish.`,
  { label: `w${wave.n}:review:${t.key}`, phase: 'Review', schema: REVIEW })

const done = []
for (const wave of args.waves) {
  log(`Wave ${wave.n}: ${wave.name} (${wave.tasks.length} tasks)`)
  let results = await pipeline(wave.tasks,
    t => implement(wave, t, 1),
    (impl, t) => impl ? review(wave, t, impl).then(r => ({ key: t.key, impl, review: r })) : { key: t.key, impl: null, review: null })

  const isDone = r => r && r.impl && r.impl.status === 'complete' && r.review && r.review.verdict !== 'incomplete'
  const retry = wave.tasks.filter((t, i) => !isDone(results[i]))
  if (retry.length) {
    log(`Wave ${wave.n}: retrying ${retry.map(t => t.key).join(', ')}`)
    const again = await pipeline(retry,
      t => implement(wave, t, 2),
      (impl, t) => impl ? review(wave, t, impl).then(r => ({ key: t.key, impl, review: r })) : { key: t.key, impl: null, review: null })
    results = results.map((r, i) => { const j = retry.indexOf(wave.tasks[i]); return j >= 0 ? again[j] : r })
  }
  // A task still unfinished is often blocked on a file another task owned. The rest of the wave is
  // finished, so one fix-up agent at a time may now edit any file.
  for (let i = 0; i < wave.tasks.length; i++) {
    if (isDone(results[i])) continue
    const t = wave.tasks[i]
    log(`Wave ${wave.n}: fix-up for ${t.key}`)
    const fix = await agent(
      `${COMMON}\n\nTask "${t.key}" of wave ${wave.n} is still unfinished after a retry. Its report and review: ${JSON.stringify(results[i])}. Read its progress log ${H}/progress/${t.key}.md (especially needs-followup and the Review sections). Every other task in this wave is finished, so you are the only agent editing now and you MAY edit any file, including files the task did not own, to finish exactly the missing planned work. Keep compatibility rules. Rebuild with the lock script, run the focused tests for everything you touched, and append a "Fix-up" section to the progress log.`,
      { label: `w${wave.n}:fixup:${t.key}`, phase: 'Implement', schema: IMPL })
    if (fix) results[i] = { key: t.key, impl: fix, review: await review(wave, { ...t, files: ['(any file: fix-up pass)'].concat(t.files) }, fix) }
  }
  const unfinished = wave.tasks.filter((t, i) => !isDone(results[i])).map(t => t.key)
  if (unfinished.length) {
    log(`Stopping before the gate: wave ${wave.n} unfinished tasks: ${unfinished.join(', ')}`)
    return { done, stoppedAt: wave.n, unfinished, results }
  }

  const gate = await agent(
    `${COMMON}\n\nYou are the gate for wave ${wave.n} (${wave.name}); all its tasks report complete: ${JSON.stringify(results.map(r => ({ key: r.key, summary: r.impl.summary, deviations: r.impl.deviations, review: r.review })))}.\n` +
    `Your log is ${H}/progress/gate-wave-${wave.n}.md (read it first if it exists; resume from it; update as you go). You are now the only agent running, so you MAY run full commands. Steps: (1) \`npm run build && npm run typecheck\`; (2) \`npx vitest run\` (full suite). (3) If anything fails, diagnose and fix it with minimal changes consistent with the plan (any file), and repeat until build, typecheck and the full suite are green. Also handle any "needs-followup" items in the wave's progress logs if they are small; otherwise list them in fixes. (3b) Record the wave's net non-test source line change: \`git diff --numstat HEAD\` plus new untracked files, excluding paths containing test, testing, test-fixtures, fixtures, plans/ and package-lock.json; report it in fixes as 'net source lines: +X/-Y'. (4) Inspect \`git status\`: make sure no build output, .vsix, secrets or stray files are staged. (5) Commit everything for this wave (including ${H}/progress/) with \`git add -A\` (after checking) and a message titled "Hardening wave ${wave.n}: ${wave.name.replace(/^W\d+\s*/, '')}" with a short body listing what the wave changed, ending with the line "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>". Never push. Return passed=false (and do not commit) only if you cannot get the build and tests green.`,
    { label: `w${wave.n}:gate`, phase: 'Gate', schema: GATE })
  if (!gate || !gate.passed) {
    log(`Gate failed for wave ${wave.n}`)
    return { done, stoppedAt: wave.n, gate, results }
  }
  log(`Wave ${wave.n} committed ${gate.commit}: ${gate.tests}`)
  done.push({ wave: wave.n, name: wave.name, commit: gate.commit, tests: gate.tests, fixes: gate.fixes, tasks: results.map(r => ({ key: r.key, summary: r.impl.summary, deviations: r.impl.deviations, review: r.review.verdict, problems: r.review.problems })) })
}
return { done, stoppedAt: null }
