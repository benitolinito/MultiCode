---
version: 1
slug: "src-chat-view-ts"
primary_target: "src/chat-view.ts"
related_targets: ["src/chat-view-styles.ts","src/webview/*.ts"]
---

# Shared Agent sidebar (chat webview)

Mode: Operate. Scope: the VS Code "Shared Agent" sidebar webview (chat-view.ts, chat-view-styles.ts, webview/*.ts). Audience: 2–5 person dev teams co-prompting one agent. Job: prompt, follow, approve, review changes.

## Direction contract

THESIS: Familiar agent-sidebar conversation (Codex / Claude-style) where the only additions are what a room needs: who asked, decisions that cannot be missed, and what runs next. Refuses chat-app chrome: no colored bubbles per person, no cards around agent prose, no banners.

## Interaction and visual direction

The editor supplies the palette, type, focus treatment and contrast settings. Use one left-aligned reading column with a narrow identity gutter. Ben and Luis have named bylines and stable initials. Codex or Claude has a terminal glyph. A confirmed steer names the agent alongside the participant who sent it.

Keep Invite visible beside the overlapping initials. Put logs and the room exit action in Room actions. Show a single agent byline across command and approval details in the same turn. Repeat it after a participant steers. Each command opens directly to output, and a separate approval receipt identifies who allowed it.

Keep the conversation scrollable between the header and composer. Show the queue author, message and permitted actions together. Put the approval scope and any missing information above actions. When someone opens a patch near the bottom edge, bring the first changed lines into view.

Use separate chevrons for the model and reasoning selectors. Keep the working indicator beside the current activity and honor reduced motion.

Host and Join have separate explanations. Guests can paste the masked invitation. The host can copy it again before a teammate arrives. A temporary disconnect keeps the transcript and local draft available for editing. Resume sending only on a deliberate action after reconnection.

Review at narrow and wide widths, short heights, in both light and dark high contrast modes, with reduced motion and using the keyboard.
