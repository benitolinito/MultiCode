# Implementation runs

- Waves 1-4: workflow run wf_2f9ee06b-f37. Resume with the same script and args via resumeFromRunId. Task progress logs sit next to this file, and each wave is committed by its gate.
- Waves 5-30 used plans/hardening/implement-waves.workflow.js (it adds the code-size rules) with args taken from plans/hardening/waves.json. The script was removed once all 30 waves had landed; it is in git history (last version at 631e0de).
- Waves 5-8: workflow run wf_a5ca788c-bc3 (args = waves.json[4:8]). The gate commits this note.
- Waves 9-12: workflow run wf_40e2a9f3-842 (args = waves.json[8:12]).
- Wave 10 gate was run by the main session (see progress/gate-wave-10.md); commit 9cfe12a.
- Waves 11-16: workflow run wf_f3c72e6b-155 (args = waves.json[10:16]), with the fix-up pass.
- After wave 16 (main session): build, typecheck, lint, full suite green (1689 passed); compat:cross vs v0.4.18 now expects the security-floor refusal of a digest-less reviewer approval, 4/4 passed.
- Waves 17-22: workflow run wf_ebd1d22c-7a5 (args = waves.json[16:22]).
- After wave 22 (main session): build, typecheck, lint, full suite green (2035 passed); compat:cross vs v0.4.18 4/4.
- Waves 23-30: workflow run wf_61fa6fad-f49 (args = waves.json[22:30]).
- After wave 30 (main session): build, typecheck, lint, full suite green (2273 passed, 1 expected fail); compat:cross vs v0.4.18 4/4. README gained the Claude shell sandbox bullet (follow-up from claude-bash-sandbox).
