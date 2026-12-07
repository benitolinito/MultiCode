---
version: 1
slug: "src-chat-view-ts"
primary_target: "src/chat-view.ts"
related_targets: ["src/chat-view-styles.ts","src/chat-view-script.ts"]
---

# Shared Agent sidebar (chat webview)

Mode: Operate. Scope: the VS Code "Shared Agent" sidebar webview (chat-view.ts, chat-view-styles.ts, chat-view-script.ts). Audience: 2–5 person dev teams co-prompting one agent. Job: prompt, follow, approve, review changes.

## Direction contract

THESIS: Familiar agent-sidebar conversation (Codex / Claude-style) where the only additions are what a room needs: who asked, decisions that cannot be missed, and what runs next. Refuses chat-app chrome: no colored bubbles per person, no cards around agent prose, no banners.

OWN-WORLD: Pure VS Code theme variables. Prompts are right-aligned neutral bubbles (input background) with a small author line (initials disc in a chart color + name). Agent prose is unboxed body text. Tool activity is one muted, foldable line with a chevron and right-aligned tabular duration. Diffs are a slim bordered row with +/− counts. Decisions are bordered blocks with a focus-colored edge ring and primary/secondary buttons. Composer is a rounded input-background shell with model, effort, mode pickers as ghost selects and a round send button.

STORY: A teammate opens the sidebar, reads who asked what, sees the agent working right now in one live line, answers a pending approval immediately, and queues the next prompt.

FIRST VIEWPORT: Header (room name, agent, participants stack, actions) 40px; conversation fills; "Up next" queue tray directly above composer; composer pinned bottom, primary action = send.

FORM: Category standard (canon), list position 1, seed:01d94cd393ecdf6d

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
