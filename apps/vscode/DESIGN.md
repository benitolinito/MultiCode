---
name: MultiCode
description: A shared coding-agent room that lives in the VS Code sidebar and wears the user's theme.
colors:
  fg: "var(--vscode-foreground)"
  muted: "var(--vscode-descriptionForeground)"
  bg: "var(--vscode-sideBar-background, var(--vscode-editor-background))"
  line: "var(--vscode-widget-border, var(--vscode-panel-border))"
  contrast-border: "var(--vscode-contrastBorder, transparent)"
  hover: "var(--vscode-toolbar-hoverBackground, var(--vscode-list-hoverBackground))"
  surface: "color-mix(in srgb, var(--vscode-foreground) 5%, var(--vscode-sideBar-background, var(--vscode-editor-background)))"
  raised: "color-mix(in srgb, var(--vscode-foreground) 6%, var(--vscode-sideBar-background, var(--vscode-editor-background)))"
  prompt-fill: "color-mix(in srgb, var(--vscode-foreground) 9%, var(--vscode-sideBar-background, var(--vscode-editor-background)))"
  rail: "color-mix(in srgb, var(--vscode-foreground) 12%, transparent)"
  hairline-strong: "color-mix(in srgb, var(--vscode-foreground) 19%, transparent)"
  fill-hover: "color-mix(in srgb, var(--vscode-foreground) 14%, transparent)"
  well: "color-mix(in srgb, var(--vscode-widget-shadow) 70%, transparent)"
  dot-rest: "color-mix(in srgb, var(--vscode-descriptionForeground) 64%, var(--vscode-sideBar-background))"
  focus: "var(--vscode-focusBorder)"
  add: "var(--vscode-gitDecoration-addedResourceForeground, var(--vscode-charts-green))"
  del: "var(--vscode-gitDecoration-deletedResourceForeground, var(--vscode-charts-red))"
  button: "var(--vscode-button-background)"
  button-fg: "var(--vscode-button-foreground)"
  button-hover: "var(--vscode-button-hoverBackground)"
  button-secondary: "var(--vscode-button-secondaryBackground, transparent)"
  button-secondary-fg: "var(--vscode-button-secondaryForeground, var(--vscode-foreground))"
  button-secondary-hover: "var(--vscode-button-secondaryHoverBackground, var(--vscode-toolbar-hoverBackground))"
  input: "var(--vscode-input-background)"
  input-fg: "var(--vscode-input-foreground)"
  input-border: "var(--vscode-input-border, var(--vscode-widget-border))"
  error: "var(--vscode-errorForeground)"
  error-bg: "var(--vscode-inputValidation-errorBackground)"
  link: "var(--vscode-textLink-foreground)"
  code-block: "var(--vscode-textCodeBlock-background)"
  preformat: "var(--vscode-textPreformat-foreground)"
  editor: "var(--vscode-editor-background)"
  status-idle: "var(--vscode-disabledForeground)"
  status-connected: "var(--vscode-testing-iconPassed, var(--vscode-charts-green))"
  status-working: "var(--vscode-charts-yellow)"
  participant-blue: "var(--vscode-charts-blue)"
  participant-green: "var(--vscode-charts-green)"
  participant-orange: "var(--vscode-charts-orange)"
  participant-purple: "var(--vscode-charts-purple)"
  participant-yellow: "var(--vscode-charts-yellow)"
typography:
  headline:
    fontFamily: "var(--vscode-font-family)"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.5
  markdown-h1:
    fontFamily: "var(--vscode-font-family)"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.3
  markdown-h2:
    fontFamily: "var(--vscode-font-family)"
    fontSize: "14px"
    fontWeight: 600
    lineHeight: 1.3
  title:
    fontFamily: "var(--vscode-font-family)"
    fontSize: "13px"
    fontWeight: 600
    lineHeight: 1.35
  body:
    fontFamily: "var(--vscode-font-family)"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.5
  body-small:
    fontFamily: "var(--vscode-font-family)"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "var(--vscode-font-family)"
    fontSize: "11px"
    fontWeight: 400
    lineHeight: 1.5
  initials:
    fontFamily: "var(--vscode-font-family)"
    fontSize: "10px"
    fontWeight: 600
    lineHeight: 1
  code:
    fontFamily: "var(--vscode-editor-font-family, ui-monospace, Menlo, monospace)"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.4
  code-small:
    fontFamily: "var(--vscode-editor-font-family, ui-monospace, Menlo, monospace)"
    fontSize: "11px"
    fontWeight: 400
    lineHeight: 1.5
rounded:
  xs: "4px"
  sm: "5px"
  md: "6px"
  lg: "8px"
  xl: "12px"
  full: "999px"
spacing:
  hair: "2px"
  xxs: "4px"
  xs: "6px"
  sm: "8px"
  md: "10px"
  lg: "12px"
  gutter: "14px"
  item: "17px"
  turn: "26px"
components:
  button-primary:
    backgroundColor: "{colors.button}"
    textColor: "{colors.button-fg}"
    rounded: "{rounded.xs}"
    padding: "4px 11px"
    height: "26px"
  button-primary-hover:
    backgroundColor: "{colors.button-hover}"
  button-secondary:
    backgroundColor: "{colors.button-secondary}"
    textColor: "{colors.button-secondary-fg}"
    rounded: "{rounded.xs}"
    padding: "4px 11px"
    height: "26px"
  button-secondary-hover:
    backgroundColor: "{colors.button-secondary-hover}"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.muted}"
    rounded: "{rounded.xs}"
    padding: "4px 11px"
    height: "26px"
  button-ghost-hover:
    backgroundColor: "{colors.hover}"
    textColor: "{colors.fg}"
  button-icon:
    backgroundColor: "transparent"
    textColor: "{colors.fg}"
    rounded: "{rounded.sm}"
    size: "26px"
  button-icon-hover:
    backgroundColor: "{colors.hover}"
  button-send:
    backgroundColor: "{colors.button}"
    textColor: "{colors.button-fg}"
    rounded: "{rounded.md}"
    size: "26px"
  button-send-stop:
    backgroundColor: "{colors.fg}"
    textColor: "{colors.bg}"
    rounded: "{rounded.md}"
    size: "26px"
  input:
    backgroundColor: "{colors.input}"
    textColor: "{colors.input-fg}"
    rounded: "{rounded.xs}"
    padding: "5px 8px"
  composer:
    backgroundColor: "{colors.raised}"
    textColor: "{colors.input-fg}"
    rounded: "{rounded.xl}"
    padding: "11px 12px 4px"
  timeline-dot:
    backgroundColor: "{colors.dot-rest}"
    rounded: "{rounded.full}"
    size: "7px"
  well:
    backgroundColor: "{colors.well}"
    rounded: "{rounded.lg}"
    padding: "6px 9px"
  picker:
    backgroundColor: "transparent"
    textColor: "{colors.muted}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    height: "24px"
  prompt-box:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.fg}"
    typography: "{typography.body}"
    rounded: "10px"
    padding: "7px 11px 9px"
  agent-reply:
    backgroundColor: "transparent"
    textColor: "{colors.fg}"
    typography: "{typography.body}"
    padding: "0"
  status-row:
    backgroundColor: "transparent"
    textColor: "{colors.muted}"
    typography: "{typography.body-small}"
    height: "26px"
  participant-disc:
    textColor: "{colors.bg}"
    typography: "{typography.initials}"
    rounded: "{rounded.full}"
    size: "24px"
  activity-line:
    backgroundColor: "transparent"
    textColor: "{colors.muted}"
    typography: "{typography.body-small}"
    rounded: "{rounded.sm}"
    padding: "2px 6px 2px 4px"
    height: "24px"
  activity-line-hover:
    backgroundColor: "{colors.hover}"
    textColor: "{colors.fg}"
  changes-row:
    textColor: "{colors.fg}"
    typography: "{typography.body-small}"
    rounded: "{rounded.lg}"
    padding: "4px 4px 4px 10px"
    height: "34px"
  decision-pending:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.fg}"
    typography: "{typography.body-small}"
    rounded: "{rounded.lg}"
    padding: "11px 12px 10px"
  decision-settled:
    backgroundColor: "transparent"
    textColor: "{colors.muted}"
    rounded: "{rounded.lg}"
    padding: "8px 12px"
  pending-pill:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.fg}"
    rounded: "{rounded.md}"
    padding: "5px 10px"
  queue-row:
    backgroundColor: "{colors.bg}"
    textColor: "{colors.fg}"
    typography: "{typography.body-small}"
    padding: "6px 8px 8px"
  error-notice:
    backgroundColor: "{colors.error-bg}"
    textColor: "{colors.error}"
    rounded: "{rounded.md}"
    padding: "8px 10px"
  code-inline:
    backgroundColor: "{colors.code-block}"
    textColor: "{colors.preformat}"
    typography: "{typography.code}"
    rounded: "{rounded.xs}"
    padding: "1px 4px"
---

# Design System: MultiCode

## Overview

**Creative North Star: "The Room in the Sidebar"**

MultiCode is a familiar agent-sidebar conversation that adds only what a room needs: who asked, decisions that cannot be missed, and what runs next. Everything else is borrowed from the editor it lives in. The webview owns no palette, no typeface and no shadow; it reads the active VS Code theme through `--vscode-*` variables, so in Dark Modern, Light+, Solarized or High Contrast it looks like a panel VS Code shipped itself. MultiCode's identity lives in layout, rhythm and a small set of signature rows, never in color.

The sidebar uses 13px body text, 24–34px controls and a 14px side gutter. Align people and the agent on the same left edge. Each prompt sits in a tinted box with its author's initials and name; the agent's reply follows unboxed and unnamed, as in Claude Code. A single command opens directly to its output. Group longer sequences of work behind one summary.

Box only the prompts; keep agent prose unboxed. Reserve the persistent strip under the header for a connection interruption.

**Key Characteristics:**
- Every color is a VS Code theme variable behind a semantic alias; MultiCode adds no hue of its own.
- Participants keep their initials and chart color in the header, conversation and queue.
- Prompts and replies share one left edge. Prompts sit in a 5% tint box; agent prose, diffs, decisions and the queue keep their own treatment.
- What the agent is doing right now lives in a status row pinned above the composer, not in the scrolling conversation.
- A command and its approval each open in one step. Longer runs of activity share a summary.
- Pending decisions use a focus-colored border and a footer shortcut when scrolled away.
- A turn hangs from a timeline: a 1px rail with a 7px status dot per row (done, failed, running, waiting on you).
- Mostly flat: depth is hairlines, foreground tints and recessed wells. The one floating surface is a pending decision.

## Colors

A borrowed palette: semantic aliases over VS Code theme variables, so the view re-skins with every theme, including high contrast.

### Primary
- **Theme Button** (`{colors.button}` with `{colors.button-fg}`): the single filled action in any group. Allow, Approve plan, Host a room, Join, Save, and the round send button. Hover moves to `{colors.button-hover}`.
- **Focus Signal** (`{colors.focus}`): the theme's focus border, used as the attention color. It rings pending decisions, borders the pending-decisions pill, colors the pending decision icon, marks the checked option in a question, and lights the composer edge when it has focus.

### Secondary
- **Participant Chart Hues** (`{colors.participant-blue}`, `{colors.participant-green}`, `{colors.participant-orange}`, `{colors.participant-purple}`, `{colors.participant-yellow}`): the theme's chart colors, assigned per person by a stable hash with collision avoidance. Use a 76% mix of chart color into `{colors.fg}` for dark themes and 48% for light themes. Draw the initials in `{colors.bg}`.

### Tertiary
- **Diff Green and Red** (`{colors.add}`, `{colors.del}`): git decoration colors for +/− counts, diff markers, the 2px left edge on changed lines, and a 14% tint behind them when the theme has no diff-editor background.
- **Error** (`{colors.error}` on `{colors.error-bg}`): error notices, failed step labels and failed activity glyphs.
- **Link** (`{colors.link}`): markdown links.
- **Status Dot** (`{colors.status-idle}`, `{colors.status-connected}`, `{colors.status-working}`, `{colors.error}`): the 8px connection dot on the MultiCode mark. It pulses during connection changes.

### Neutral
- **Foreground** (`{colors.fg}`): body text, names, room title, running activity.
- **Muted** (`{colors.muted}`): bylines, timestamps, settled activity, system lines, meta text, ghost buttons, pickers.
- **Sidebar Ground** (`{colors.bg}`): the page, queue rows, and the knock-out border around stacked discs.
- **Hairline** (`{colors.line}`): every structural border and divider; lighter row dividers use a 55% mix of it, system-line rules a 70% mix.
- **Tint Surface** (`{colors.surface}`): a 5% foreground tint for pending decisions, the pending pill, the overflow disc and table heads.
- **Hover Wash** (`{colors.hover}`): the toolbar hover background on every interactive row and ghost control.
- **Input Field** (`{colors.input}`, `{colors.input-fg}`, `{colors.input-border}`): composer shell, text inputs and textareas.
- **Code Ground**: one recessed surface, `{colors.well}`, for code blocks, step output and decision commands (a 6% foreground tint in light themes, where a shadow colour turns into a grey slab); inline code is a 10% foreground chip; diff previews sit on the editor background so they read as a piece of the editor.
- The theme contrast border defines the edges of controls in high contrast themes.

### Named Rules
**The Borrowed Palette Rule.** Every color is a `--vscode-*` variable or a `color-mix()` of one. If a value would look identical in every theme, it is wrong.

**The Red Is Taken Rule.** Participant colors come from blue, green, orange, purple and yellow only. Red means errors and deletions in this view and is never someone's identity.

**The Focus Means Waiting Rule.** The focus color appears only where a person's attention is wanted: a pending decision, its footer pill, a checked choice, or the field they are typing in. Settled decisions drop the ring and their fill.

## Typography

**Body Font:** the workbench font (`var(--vscode-font-family)`)
**Label/Mono Font:** the editor font (`var(--vscode-editor-font-family)`, with ui-monospace, Menlo, monospace)

**Character:** No typeface of its own. The view speaks in the user's workbench font and switches to their editor font for anything that is code, paths in inputs, counts and diffs, so commands look exactly like they will in the terminal or editor.

### Hierarchy
- **Headline** (600, 16px): the start screen's title only.
- **Markdown H1 / H2** (600, 16px and 14px, 1.3): headings inside agent prose; H3–H6 stay at 13px. The pending decision title and the room guide's heading also use 14px.
- **Title** (600, 13px, 1.35): agent name in the header, names in bylines, changes title. A settled decision's title drops to 12px, weight 500, muted.
- Body text uses the editor UI font at 13px with 1.5 line height for both prompts and agent replies.
- **Body Small** (400, 12px): activity summaries, changes rows, decision bodies, queue text, bylines, buttons.
- **Label** (400, 11px): system lines, decision state, queue head, pickers, durations, step and review buttons, diff file headings.
- Initials use weight 600 at 10px in 24px discs and 9px in the smaller byline and queue discs.
- That is the whole scale: 16, 14, 13, 12 and 11px (the `--text-*` variables). No half sizes; a new size needs a new role, not a tweak.
- Code uses the editor monospace font at 12px (commands, output, diffs on a 21px line) and 11px in meta lines (room code, paths, counts, line numbers).

### Named Rules
**The Tabular Time Rule.** Durations, counts and timestamps use `font-variant-numeric: tabular-nums` and sit at the right edge of their row, so columns of numbers do not jitter while streaming.

**The Editor Font Is for Code Rule.** Monospace marks things that are literally code or machine text: commands, output, diffs, paths in meta lines, invite codes, +/− totals. Never for labels or decoration.

## Layout

The 50px header shows the agent above the room code. Put the people button and Invite beside the title. The Invite label folds into the icon at 315px. Keep logs and Stop room or Leave room in Room actions. Escape dismisses the menu and restores focus. An optional reconnect notice sits above the scrolling conversation. The footer stays pinned.

Use 16px above the conversation, 14px at the sides and 24px below. Use 17px between items and 24px above each prompt box, so turns separate. Group replies in a single turn across commands and approvals; screen readers hear the agent's name on each reply.

Rows are sized for pointer and keyboard in a dense editor: 24px for activity and step lines, 26px for buttons, 28px for changed-file rows, 34px for changes heads. Queue rows are a single 28px line. Scroll regions cap their own height (steps at min(46vh, 380px), diffs at 380px, code at 320px, queue at min(150px, 24vh), the task list at 132px, which also starts folded when the window is shorter than 760px) so no single item can swallow the sidebar.

## Elevation & Depth

Separate panels with a hairline border or a foreground tint. Commands and output sit in recessed wells (the theme's widget shadow, thinned to 70%). The composer and a pending decision are raised a 6% tint above the ground; only the pending decision casts a shadow, built from `--vscode-widget-shadow`, because it is the one thing waiting on someone. The composer's edge takes the approval mode's colour on focus, with no glow. Popovers stay flat.

### Shadow Vocabulary
- The connection dot has a 2px ring in the sidebar background so it stays distinct from the mark.
- **Pending card** (`0 1px 2px` and `0 6px 20px` of the theme's widget shadow): the decision waiting on you.
- **Dot halos**: a running row's dot has a 2.5px ring of the link colour at 35%; a decision waiting on you has a 1px ground gap and a 1px focus ring.
- **Flash** (pulse to `0 0 0 4px color-mix(in srgb, var(--vscode-focusBorder) 35%, transparent)`): one-time attention cue when the pending pill scrolls to a decision.

### Named Rules
**The Mostly Flat Rule.** Use a hairline, a tint or a well to separate surfaces. Shadows and rings are kept for what is live: connection status, keyboard focus, a running row and a pending decision.

## Shapes

Use 4–6px radii for controls (the Send button included), 8px for wells and file changes, and 12px for prompt boxes, pending decisions and the composer. Small pill-shaped controls (pickers, the usage chip, the people button) use 999px; dots and participant initials are discs. Nothing else: no 10, 11 or 14px radii. The agent has a square terminal mark with rounded corners.

Borders are always 1px. The one heavier stroke is the 2px left edge on diff lines and the 2px knock-out ring around stacked header discs. Turn rows hang from the 1px timeline rail on the left, not a box.

## Components

### Buttons
Native VS Code buttons, compact and quiet.
- **Shape:** gently squared (4px); icon buttons 5px; send is a circle.
- **Primary:** `{colors.button}` with `{colors.button-fg}`, 26px tall, 4px 11px padding, 6px icon gap. One per action group.
- **Secondary:** the theme's secondary button colors; used for Deny, Keep planning, Join a room, Cancel and Review.
- **Ghost:** muted text on transparent; Stop turn and Skip. Hover raises to `{colors.fg}` on `{colors.hover}`.
- Use a 26px icon button for Back and Room actions. Give Invite a quiet 26px button (a 10% foreground fill) with a person-plus icon; the header has no filled button.
- **Hover / Focus / Disabled:** background change over 120ms; focus-visible is a 1px `{colors.focus}` outline offset 1px; disabled is 45% opacity. Send's disabled state uses a 10% foreground fill at full opacity, and while the agent runs it becomes a 14% foreground circle with a filled stop square.

### Inputs / Fields
- Mask pasted invitations. The field accepts the whole invitation as well as a token, and Escape dismisses it and restores keyboard focus.
- **Focus:** the border turns `{colors.focus}`; no outline is drawn on fields.

### Composer
The input uses a 12px radius and grows up to 200px. Give each editable model and reasoning selector its own chevron. Keep the 26px Send button, a 6px-radius square, at the right edge. The composer has a 19% foreground hairline at rest; on focus the edge takes the approval mode's colour (focus by default, orange in Auto-edit, blue in Plan). Keep mentions, room commands, model, effort, approval mode and Send compact, on one row. The toolbar carries at most one money chip, and only when it needs saying: a room billed per token (its cost so far, "$0.00" before the first prompt; an orange tint), or a prompt limit or spending cap four-fifths used (warning-tone text, semibold, in a 1px ring, over the tint when both apply, and the chip says how close: "≈$4.10 of $5.00"). A host whose billing couldn't be read sees the room's cost, untinted, as it may be per token. In the narrowest sidebar (320px and under) a chip takes the / button's place (typing / opens the same menu, as typing @ does for mentions) and effort folds before the model name does. A room on a plan shows none; its billing and everyone's usage are in the Usage panel (/ menu or People). Someone who can't prompt gets no box, once the room has said who they are: one muted line beside the / button, "Watching · ask Ada to prompt", or "Reviewing · …" for a reviewer, who still answers decisions. The / menu then leaves out what needs a box (Mention a file), and focus comes back to the / button. While the agent runs, an empty composer offers Stop to eligible participants. With text it shows Queue. Keep the draft in memory until a successful local send, with no automatic resend on reconnect. Clear on room exit.

### Prompt box and agent reply
A prompt is a full-width box: `{colors.prompt-fill}`, no border (the contrast border in high contrast) and a 12px radius. Its byline is an 18px initials disc, the semibold name, a muted 11px “You” or “Host”, and a right-aligned time that shows on hover or focus. For a confirmed steer, place the bent arrow and “Steered Codex” or “Steered Claude” next to the author. The agent's reply follows unboxed, with no avatar or name row; its name stays in a screen-reader-only label.

### Find bar
Ctrl/Cmd+F, or **Find in conversation** in the room menu, opens a field under the header. Matches are painted with the CSS Custom Highlight API in the editor's own find colours (`editor.findMatchHighlightBackground`, `editor.findMatchBackground`), so the conversation's DOM is never rewritten. Enter and Shift+Enter step through them, opening a folded step to show one; Escape closes the bar and returns to the composer.

### Status row
While a turn runs, a 26px row above the queue and composer speaks for the turn ("Working on Grace’s prompt…", "Writing…", or a retry or limit with its countdown). The step that is running, and every time, are in the timeline, never repeated here; Stop lives on the send button. Its dots sit in the timeline's dot column and its label on the text column, as do the queue's discs and text. The label is plain fg at 500; the breathing dots and the live time show it is working. It steps aside while a decision is pending.

### Agent Prose
Unboxed markdown in `{colors.fg}` at body size. Paragraphs space 9px; lists indent 20px with muted markers; blockquotes get a 2px left rule; code blocks sit on the code ground with a hairline and 6px radius. Syntax tokens use the theme's symbol-icon colors.

### Timeline (signature)
Replies, activity, decisions and changes in a turn each sit 20px in from the edge, with a 7px dot at 3px on their first line and a 1px rail at 6px that joins neighbouring rows, broken 7px around each dot. The dot carries the status: `{colors.dot-rest}` for prose, thoughts and changes; the success colour for finished work; the error colour for a failure; the link colour with a halo while running; the focus colour with a ring for a decision waiting on you. The rows drop their own check, spinner and alert marks. Prompts and system notices sit outside the timeline and break the rail.

### Activity Line (signature)
A step label reads as a muted verb and an fg target, same weight; a shell command's target is in the editor font at 12px ("Ran `npm test`"), and a note such as "· failed (exit 1)" stays in the UI font. Row chevrons appear on hover, focus, or when the row is open. Show a single step as a direct disclosure with its command or tool name and duration. Open it automatically on failure, and while running once it has output (never as an empty "Waiting for output…" box). For multiple steps, show a summary, then a list with an expandable output per step. Preserve manual choices as the agent works. Omit durations under a second; longer ones show at the end of the row.

### Changes Row (signature)
The turn's changes are their own timeline row, with their own dot, so they never read as the output of the step above them. A bordered 8px block whose head is "N files changed" in 600, the +/− totals in mono add and delete colors, a chevron, and a small secondary Review button; Undo and Pull request are icon buttons with tooltips. Open, it lists files as 28px rows (directory muted, file name in fg, per-file counts), each expanding into an inline diff on the editor background with a 2px colored edge and tinted lines. On the newest card, each hunk header row carries a discard button that appears on hover or focus and sticks to the right edge while the diff scrolls sideways.

### Decision (signature)
Use a single focus-colored border around pending approvals and questions, on a raised 12px card with the pending shadow; the title is 14px and the command sits in a well. Keep the command, scope, file changes and any truncation warning visible before the action row. Stack the choices as full-width 30px rows, numbered 1 Allow, 2 Allow for session, 3 Deny in muted tabular digits; every row has the same 10% fill at rest (so it reads as a button but none is nudged), hover gives `{colors.fill-hover}` and keyboard focus fills the row with the theme button colour. A quiet Stop turn sits under them at the right. A question with one pick-one answer looks the same: its options are the numbered rows, choosing one answers it, a box for a different answer has its own Send, and Skip takes Stop turn's place. Several questions, or one with several answers, keep their checkboxes and radios in rows of the same fill, with Send answer once each has an answer. A plan's text sits on the card itself, not in a box of its own. A number key answers only the card that holds focus (the pending pill and Tab both put it there): in a room a stray key must never run a command for everyone. Held keys don't repeat, so a two-press choice always takes two deliberate presses. Observers see a quiet border. Pause submission while reconnecting. After approval, retain an expandable receipt with the approver, scope and exact command. Execution has its own status and output.

### Participants
Show 24px initials discs with 2px rings in the sidebar background. Overlap the outer rings by 7px, or 9px below 341px. Collapse additional names into a count. The people button opens the complete list with roles.

### Up Next Queue
A muted "Up next N" label over one-line rows, starting at the same left edge as the rows' discs and the Tasks chevron: a 16px disc, the author's name muted, then the prompt cut to one line (the full text and settings on hover). No box around the list. The row actions (Steer while a turn runs, then Edit and Remove) are quiet muted text and icons that appear on hover or keyboard focus, as in Source Control. While a turn runs, the first row keeps its muted Steer in view so the room can find it; a touch screen shows every action. Actions in view take their own column, so a prompt's text ends before them. Steer's tooltip explains that it sends the prompt into the current turn. Steering isn't offered between turns or when the agent doesn't support it. Keep the queue scrollable on short screens.

### Pending Pill
When a pending decision is scrolled out of view, a full-width 26px row appears where the status row was (it steps aside while a decision is pending), above the Tasks line and queue: `{colors.surface}` with a 1px `{colors.focus}` border, a focus-colored icon and "1 decision waiting for you". Clicking it scrolls to the decision and fires the flash. For someone who can't decide, the pill is muted with a hairline border.

### Tasks
The agent's checklist is one unboxed line above the queue ("Tasks 1/3 · Running the auth test suite"), with a chevron that opens the list under it. Like the queue, it has no border: the footer reads as one surface above the composer.

### Room end
When a room stops or fails before opening, its last line is followed by one centred secondary button, Back to start. A failure replaces "Starting a shared agent room…" rather than sitting under it.

### Notices
System events ("Aiko joined") are centered muted label text (11px) between two hairline rules. Errors are 6px blocks in the error colors with an alert icon and fg message text.

### Motion
New items, steps and queue rows rise 5px and fade in over 200ms. Hovers and chevrons move in 120ms. Three dots breathe beside the status row's label. Respect reduced motion by turning off animations and transitions while keeping status text visible.

## Do's and Don'ts

### Do:
- **Do** derive colors from the editor theme, including the syntax colors and participant initials.
- **Do** pair participant colors with initials and full names.
- **Do** mark pending decisions that the current participant can answer with a focus-colored border and an offscreen shortcut.
- **Do** keep durations, counts and timestamps tabular and right-aligned.
- **Do** use 1px dividers and a 5% tint. Keep radii between 4px and 12px on rectangular controls.
- **Do** cap every scroll region's height so one item never takes over the sidebar.
- **Do** honor `prefers-reduced-motion` and draw `--vscode-contrastBorder` edges in high-contrast themes.
- **Do** set `color-scheme` from the body's theme class so native checkboxes, selects and scrollbars match light and dark themes.

### Don't:
- **Don't** introduce hex, rgb or named colors; a value that does not change with the theme does not belong here.
- **Don't** use red, or any error color, as a participant identity.
- **Don’t** tint the conversation per participant. The initials disc carries color and the name carries identity.
- **Don't** put agent prose in a card or bordered box; only prompts get a box.
- **Don’t** fill the conversation with repeated connection notices. Show reconnect progress under the header.
- **Don't** use drop shadows except on a pending decision; other box-shadows are rings, dot halos and the decision flash.
- **Don't** use a brand colour of the agent (for example Claude's orange) anywhere in the room; MultiCode's accents are the theme's.
- **Don't** set labels or UI text in the editor font; monospace is for code, commands, paths and counts.
