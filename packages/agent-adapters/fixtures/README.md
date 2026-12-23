# Adapter fixtures

Replay timelines for `src/replay.test.ts` and `src/fixtures.test.ts`, one per
scenario: `<provider>/<agentVersion>/<scenario>.jsonl`, each with the
normalized events its replay must produce in `<scenario>.events.json`.

## The fixtures here now are SYNTHETIC

Every fixture in this directory today is hand-built, not recorded. Each meta
line says `"synthetic": true`, and the models are `gpt-synthetic` and
`claude-synthetic`. They are written from schema-typed builders
(`src/testing/synthetic/scenario-fixtures.ts`, on the vendored Codex
app-server types and the Claude Agent SDK's `SDKMessage` types) and then
passed through the same recorder tees and scrubber a live recording uses:

    npm run fixtures:record -w @multicode/agent-adapters -- --synthetic --force

The directory versions (`codex/0.157.0` and `codex/0.180.0`, `claude/2.1.350`) name the agent
versions these stand in for; no agent of that version produced them. They
contain no model output and no account data.

## Recording real fixtures (owner only)

Real recordings replace the synthetic files scenario by scenario:

    npm run fixtures:record -w @multicode/agent-adapters -- --provider codex --scenario all --model <model> --effort low --force
    npm run fixtures:record -w @multicode/agent-adapters -- --provider claude --model <model> --max-budget-usd 0.50 --force
    npx vitest run packages/agent-adapters -u

Then read every changed `.jsonl` and `.events.json` before committing. The
scrubber and the hygiene test reduce the risk of leaking paths, names and
secrets; they do not replace reading the diff. Keep at most two versions per
provider: the supported minimum and testedThrough.
