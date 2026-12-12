# codex-request-user-input progress
- [x] read spec + code
- [x] codex.ts: route "input" for item/tool/requestUserInput; requestInput (secret -> {answers:{}} + persistent warning; no questions -> same), codexQuestions mapper (10 q / 20 opts / 12-char header), resolveInput, withdrawInputs on serverRequest/resolved, turn/completed, fail(); structuredQuestions true
- [x] agent.ts: denyUnsupportedStructuredInput(event, participants, resolve, agentName = adapterFor's adapter displayName ?? "The agent"); host.ts untouched
- [x] tests: codex.test.ts (6 new + 2 updated), agent.test.ts (2 new)
- [x] build-locked OK; vitest codex.test.ts + agent.test.ts pass; oxlint clean

## needs-followup (outside owned files)
packages/agent-adapters/src/contract.test.ts now fails "codex adapter contract > does not claim structuredQuestions"
because Codex reports structuredQuestions: true. Fix (verified passing in a temp copy): import codexIn, codexOut from
./testing/synthetic/codex.js and add to codexHarness.timelines:
    question: codexTimeline("question", [
      ...codexHandshake({ threadId }),
      ...turnStart(4, { ...turn1, text: contractPrompts.question }),
      codexOut({ id: 0, method: "item/tool/requestUserInput", params: { ...turn1, itemId: "ask_1", isBlocking: true, questions: [
        { id: "indent", header: "Indentation", question: "Do you prefer tabs or spaces?", isOther: false, isSecret: false, options: [{ label: "Tabs", description: "" }, { label: "Spaces", description: "" }] },
      ] } }),
      codexIn({ id: 0, result: { answers: { indent: { answers: ["Tabs"] } } } }),
      itemCompleted({ ...turn1, item: agentMessage("msg_1", "Tabs") }),
      turnCompleted({ ...turn1, status: "completed" }),
      codexKilled,
    ]),

## Review
- Checked against codex-parity-status.md#codex-request-user-input and the plan's deviation for host.ts. Everything in the spec is implemented:
  - the "input" route, with secret questions declined (`{answers:{}}` plus a lasting warning, nothing sent to the room);
  - question mapping (10 questions, 20 options, 12-character header or "Question n", allowFreeform from isOther or no options);
  - the `codex:<id>` request id capped at 128, with itemId as toolUseId;
  - resolveInput's reply shape, null giving "Skipped", and stale ids throwing;
  - withdrawal on serverRequest/resolved, turn/completed and fail();
  - structuredQuestions true in both configs;
  - denyUnsupportedStructuredInput's optional agentName, which defaults to the display name of the adapter adapterFor created, so host.ts is unchanged.
- Compatibility: the input.* events and `withdrawn` already exist, so there is no wire change. Older Codex versions that never send the request are unaffected. Answering a request deletes it from pendingInputs before Codex's own serverRequest/resolved arrives, so that message never causes a false withdrawal.
- Every spec test case is covered, and the tests check exact reply shapes. No new source files were added. This is not a consolidation task.
- Verified:
  - `vitest codex.test.ts agent.test.ts`: 94 passed.
  - `tsc --noEmit` for agent-adapters and cli is clean, and oxlint is clean.
  - build-locked currently fails only in packages/protocol/src/fit.test.ts (TS2352), which belongs to the byte-fit task, not this one.
- Confirmed the follow-up: contract.test.ts "does not claim structuredQuestions" fails (1 of 24) because structuredQuestions is now true, as the spec intends. The fix in needs-followup belongs to the contract-suite owner.
- I made no changes.
