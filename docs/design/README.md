# Design records

Why MultiCode works the way it does. These documents were written before or while each piece was built, so some details have since changed: the code is the source of truth, and these explain the reasoning behind it. Code comments link to them where a decision matters.

## Features

- [Browser guest study](BROWSER-GUEST.md) covers a read-only guest experience, the offline prototype and the constraints on live access.
- [HOST-ENGINE.md](HOST-ENGINE.md): how a host process talks to the VS Code extension, the terminal UI and the CLI, and how older hosts, CLIs, relays and saved rooms keep working.
- [HOST-IDENTITY.md](HOST-IDENTITY.md): how clients know that a frame is the host's, what happens to that when a room changes hosts, and how an answer is bound to the request that was shown.
- [HOST-RESTART-AND-REVIEWER-INVITES.md](HOST-RESTART-AND-REVIEWER-INVITES.md): rooms that survive a host restart (pause and resume), and reviewer invites, including their threat model.
- [LIVE-SESSIONS-PLAN.md](LIVE-SESSIONS-PLAN.md): the live-session design (shared prompt queue, live activity).

## Hardening specs

[hardening/DECISIONS.md](hardening/DECISIONS.md) holds the owner's decisions, which override the specs where they differ.

- [adapter-tests.md](hardening/adapter-tests.md): test seams, replay tests and the vendored Codex types for the Codex and Claude adapters.
- [agent-policy.md](hardening/agent-policy.md): one policy for what agents may read, write and run, and how Claude and Codex enforce it.
- [approvals.md](hardening/approvals.md): how approvals and questions are opened, withdrawn, expired and shown, the same way in every client.
- [ci-release.md](hardening/ci-release.md): workflow linting, release notes, the single product version and VSIX packaging.
- [codex-parity-status.md](hardening/codex-parity-status.md): agent stderr, the provider and mode interface, and the agent.status event.
- [compat-harness.md](hardening/compat-harness.md): saved room state validation, migrations and fixtures, and cross-version compatibility.
- [host-engine.md](hardening/host-engine.md): the host engine changes item by item: host commands, IPC and cleanup.
- [protocol-evolution.md](hardening/protocol-evolution.md): close codes, and changing the wire protocol without breaking older clients.
- [relay-shared.md](hardening/relay-shared.md): code shared by the Node relay and the Cloudflare Worker: room codes, limits and proxy handling.
- [room-reducer.md](hardening/room-reducer.md): the room state reducer shared by every client.
- [ui-structure.md](hardening/ui-structure.md): the VS Code webview structure and its tests.
- [workspace-perf.md](hardening/workspace-perf.md): workspace snapshots and checkpoints in large repositories.

The hardening work plan (waves, task lists) and the per-task progress logs are not kept here. They are in git history at the tags `archive/plans` and `archive/progress-logs`.
