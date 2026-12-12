# gate wave 12 (agent.status event)
- [x] 1 build + typecheck (fixed: agent.status in approval-view.test, server-messages.test tables, e2e sampleEvents; added agentEventGuards entry + minimal fixture)
- [x] 2 full vitest: 97 files passed, 1601 tests passed (after replay snapshot refresh -u for claude/2.1.341/compact)

- [x] 4 git status check: only source, tests, fixtures, compat-fixtures/wire/head, progress logs; net source lines +413/-40
- [x] 5 commit
- [x] 3 followups:
  - exhaustive tables: agent.status added to approval-view.test.ts, server-messages.test.ts (+ laterEventTypes), e2e compat/scenario.ts sampleEvents
  - agentEventGuards["agent.status"] = { kind: string, text: string } + minimal-server-messages.json entry (reducer safety tests cover it)
  - replay snapshot claude/2.1.341/compact.events.json refreshed (adds Compact tool.started/completed pair)
  - in-process scenario publishes a transient + a persistent agent.status; compat-fixtures/wire/head recaptured (persistent one appears in Carol's room.history)
  - fake-codex `say` turn sends model/rerouted, so the process scenario carries agent.status to N-1 clients
  - agentStatus moved into ChatSnapshot (chat-snapshot.ts); ChatModelSnapshot and the webview cast removed
  - compat:cross (v0.4.18, node relay): (B) old host + new client passes; (A) new host + 0.4.18 client fails at "Bob to see the approval resolved" -- PRE-EXISTING (same failure with HEAD 3defddf as new side): the host requires an approval digest and refuses the 0.4.18 client's answer ("Update MultiCode..."), which the scenario doesn't expect. The say turn (with agent.status) passed for the old client before that step.
