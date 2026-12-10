# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Small development teams (roughly 2–5 people) working on the same repository at the same time, such as a startup team or a pair building a feature. One person hosts: their VS Code runs a coding agent (Codex or Claude) against their own checkout. Teammates join the room from their own VS Code to prompt, follow, and approve the agent's work, without cloning the repository or installing an agent.

## Product Purpose

MultiCode lets several people direct and review one shared coding-agent session, live: pairing, mob programming, reviewing an agent's work as a team, onboarding someone onto a codebase. It is a live-session tool, not a background agent service; the agent runs on the host's machine and the room lasts as long as the host does. Everyone sees the same streamed agent activity, submits prompts into one shared queue, and approves the agent's commands and edits. Success is a team that steers one agent together as easily as one person steers their own, while staying confident about what the agent did and who asked for it.

## Positioning

Coding-agent sidebars are built for one person, and async cloud agents are built for handing work off. MultiCode is for the time a team spends with an agent together. MultiCode's mechanism is the shared room: a FIFO prompt queue with authorship, host-controlled roles (viewer, prompter, reviewer), room-wide approvals and structured questions, and an encrypted, read-only mirror of the host's workspace. The relay never sees prompts, output, or code.

## Operating Context

- Runs as a VS Code sidebar webview (activity bar view "Shared Agent") next to the editor, usually narrow (roughly 300–500px).
- The host's CLI process runs the agent; the extension talks to it locally. Participants connect through a relay.
- Sessions are live and long: people keep the sidebar open while they edit, review diffs, and talk.
- Agents: Codex (app-server) and Claude (Agent SDK, experimental). Claude rooms have approval modes (Ask before changes, Auto-edit, Plan only) set by the host.

## Capabilities and Constraints

- Sidebar surfaces: connection and room state, participants and their roles, the shared prompt queue (edit, remove, steer), streamed reasoning, assistant messages, commands and generic tool calls, approvals, structured multiple-choice questions, workspace diffs and changed files, model, reasoning-effort, and approval-mode pickers, invite copying, stop/leave, logs.
- Webview constraints: strict CSP (nonce-gated script, no remote assets), all rendering is client-side JavaScript in one script, state arrives as full snapshots from the extension.
- Must follow the user's VS Code theme fully (light, dark, high contrast) through VS Code theme variables; MultiCode's identity lives in layout, typography, and detail rather than its own palette.
- Accessibility: keyboard operation and screen-reader labels are expected for every control; respect reduced motion.

## Brand Commitments

- Name: MultiCode. Existing mark: `media/multicode-square.svg` / `multicode.svg`.
- Follow the VS Code theme (user confirmed).
- Agent naming follows Anthropic's branding rules: never "Claude Code" for MultiCode itself.

## Evidence on Hand

No testimonials, usage numbers, or customer names exist. Do not invent any.

## Product Principles

1. The room is the unit: every surface should make clear who asked for what and what the shared agent is doing for whom.
2. Decisions first: anything waiting on a person (approval, question, plan) must be impossible to miss.
3. Trust through visibility: commands, edits, and diffs stay inspectable, never hidden behind summaries.
4. Native to the editor: it should feel like part of VS Code, not a web page inside it.
5. Live means it survives real life: a late arrival, a dropped connection, a closed lid or a host restart should cost people as little of the conversation, and of their role, as possible.
6. Take the engine, build the room: anything the agent's own SDK already does (tools, context, compaction, task lists, sessions) is shown in the room, not rebuilt. Effort goes into what only a shared room needs.

## Accessibility & Inclusion

Must work across VS Code light, dark, and high-contrast themes, by keyboard, and with screen readers; honor `prefers-reduced-motion`.
