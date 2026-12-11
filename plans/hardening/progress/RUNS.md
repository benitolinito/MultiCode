# Implementation runs

- Waves 1-4: workflow run wf_2f9ee06b-f37. Resume with the same script and args via resumeFromRunId. Task progress logs sit next to this file, and each wave is committed by its gate.
- Waves 5-30 use plans/hardening/implement-waves.workflow.js (it adds the code-size rules) with args taken from plans/hardening/waves.json.
- Waves 5-8: workflow run wf_a5ca788c-bc3 (args = waves.json[4:8]). The gate commits this note.
- Waves 9-12: workflow run wf_40e2a9f3-842 (args = waves.json[8:12]).
