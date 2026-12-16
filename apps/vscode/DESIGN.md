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
    fontSize: "15px"
    fontWeight: 600
    lineHeight: 1.5
  markdown-h1:
    fontFamily: "var(--vscode-font-family)"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.3
  markdown-h2:
    fontFamily: "var(--vscode-font-family)"
    fontSize: "14.5px"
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
    fontSize: "12.5px"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "var(--vscode-font-family)"
    fontSize: "11.5px"
    fontWeight: 400
    lineHeight: 1.5
  initials:
    fontFamily: "var(--vscode-font-family)"
    fontSize: "10.5px"
    fontWeight: 650
    lineHeight: 1
  code:
    fontFamily: "var(--vscode-editor-font-family, ui-monospace, Menlo, monospace)"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.4
  code-small:
    fontFamily: "var(--vscode-editor-font-family, ui-monospace, Menlo, monospace)"
    fontSize: "11.5px"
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
    rounded: "{rounded.full}"
    size: "28px"
  button-send-stop:
    backgroundColor: "{colors.fg}"
    textColor: "{colors.bg}"
    rounded: "{rounded.full}"
    size: "28px"
  input:
    backgroundColor: "{colors.input}"
    textColor: "{colors.input-fg}"
    rounded: "{rounded.xs}"
    padding: "5px 8px"
  composer:
    backgroundColor: "{colors.input}"
    textColor: "{colors.input-fg}"
    rounded: "{rounded.xl}"
    padding: "10px 12px 2px"
  picker:
    backgroundColor: "transparent"
    textColor: "{colors.muted}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    height: "24px"
  conversation-message:
    backgroundColor: "transparent"
    textColor: "{colors.fg}"
    typography: "{typography.body}"
    padding: "0 0 0 33px"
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

The sidebar uses 13px body text, 24–34px controls and a 14px side gutter. Align people and the agent on the same left edge. Names and initials identify who spoke. A single command opens directly to its output. Group longer sequences of work behind one summary.

Keep the conversation unboxed. Reserve the persistent strip under the header for a connection interruption.

**Key Characteristics:**
- Every color is a VS Code theme variable behind a semantic alias; MultiCode adds no hue of its own.
- Participants keep their initials and chart color in the header, conversation and queue.
- Participant and agent messages share a reading column. Only diffs, decisions and the queue need edges.
- A command and its approval each open in one step. Longer runs of activity share a summary.
- Pending decisions use a focus-colored border and a footer shortcut when scrolled away.
- Flat: depth is hairline borders and a 5% foreground tint, never a drop shadow.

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
- **Link** (`{colors.link}`): markdown links and the Steer action in the queue.
- **Status Dot** (`{colors.status-idle}`, `{colors.status-connected}`, `{colors.status-working}`, `{colors.error}`): the 8px connection dot on the MultiCode mark. It pulses during connection changes.

### Neutral
- **Foreground** (`{colors.fg}`): body text, names, room title, running activity.
- **Muted** (`{colors.muted}`): bylines, timestamps, settled activity, system lines, meta text, ghost buttons, pickers.
- **Sidebar Ground** (`{colors.bg}`): the page, queue rows, and the knock-out border around stacked discs.
- **Hairline** (`{colors.line}`): every structural border and divider; lighter row dividers use a 55% mix of it, system-line rules a 70% mix.
- **Tint Surface** (`{colors.surface}`): a 5% foreground tint for pending decisions, the pending pill, the overflow disc and table heads.
- **Hover Wash** (`{colors.hover}`): the toolbar hover background on every interactive row and ghost control.
- **Input Field** (`{colors.input}`, `{colors.input-fg}`, `{colors.input-border}`): composer shell, text inputs and textareas.
- **Code Ground** (`{colors.code-block}`, `{colors.preformat}`, `{colors.editor}`): inline code, step output, decision commands; diff previews sit on the editor background so they read as a piece of the editor.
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
- **Headline** (600, 15px, 1.5): the empty-state title only.
- **Markdown H1 / H2** (600, 16px and 14.5px, 1.3): headings inside agent prose; H3–H6 stay at 13px.
- **Title** (600, 13px, 1.35): agent name in the header, pending decision titles, names in bylines, "Up next", changes title.
- Body text uses the editor UI font at 13px with 1.5 line height for both prompts and agent replies.
- **Body Small** (400, 12.5px): activity summaries, changes rows, decision bodies, queue text.
- **Label** (400, 11.5px): bylines, system lines, decision state, queue head, pickers, step and review buttons. Step durations and diff file headings drop to 11px.
- Initials use weight 650 at 10.5px and shrink to 9.5px in the queue.
- Code uses the editor monospace font. Diffs use 12px type on a 21px line, with 11px tabular line numbers.

### Named Rules
**The Tabular Time Rule.** Durations, counts and timestamps use `font-variant-numeric: tabular-nums` and sit at the right edge of their row, so columns of numbers do not jitter while streaming.

**The Editor Font Is for Code Rule.** Monospace marks things that are literally code or machine text: commands, output, diffs, paths in meta lines, invite codes, +/− totals. Never for labels or decoration.

## Layout

The 50px header shows the agent above the room code. Put the people button and Invite beside the title. The Invite label folds into the icon at 315px. Keep logs and Stop room or Leave room in Room actions. Escape dismisses the menu and restores focus. An optional reconnect notice sits above the scrolling conversation. The footer stays pinned.

Use 16px above the conversation, 14px at the sides and 24px below. Give speakers a 33px identity column and 17px between messages. Group replies in a single turn across commands and approvals. Repeat the agent name after someone steers or a new turn begins.

Rows are sized for pointer and keyboard in a dense editor: 24px for activity and step lines, 26px for buttons, 28px for changed-file rows, 34px for changes heads. Queue rows grow to fit the byline and up to three lines of text. Scroll regions cap their own height (steps at min(46vh, 380px), diffs at 380px, code at 320px, queue at 172px, the task list at 132px, which also starts folded when the window is shorter than 760px) so no single item can swallow the sidebar.

## Elevation & Depth

Separate panels with a hairline border and the editor background. Use a subtle focus ring on the composer and keep popovers flat.

### Shadow Vocabulary
- The connection dot has a 2px ring in the sidebar background so it stays distinct from the mark.
- **Flash** (pulse to `0 0 0 4px color-mix(in srgb, var(--vscode-focusBorder) 35%, transparent)`): one-time attention cue when the pending pill scrolls to a decision.

### Named Rules
**The Flat Sidebar Rule.** Use a hairline or a 5% tint to separate surfaces. Keep rings for connection status, keyboard focus and pending actions.

## Shapes

Use 4–6px radii for controls, 8px for decisions and file changes, and 12px for the composer. Participant initials sit in discs. The agent has a square terminal mark with rounded corners.

Borders are always 1px. The one heavier stroke is the 2px left edge on diff lines and the 2px knock-out ring around stacked header discs. Steps hang from a 1px hairline rail on the left, not a box.

## Components

### Buttons
Native VS Code buttons, compact and quiet.
- **Shape:** gently squared (4px); icon buttons 5px; send is a circle.
- **Primary:** `{colors.button}` with `{colors.button-fg}`, 26px tall, 4px 11px padding, 6px icon gap. One per action group.
- **Secondary:** the theme's secondary button colors; used for Deny, Keep planning, Join a room, Cancel and Review.
- **Ghost:** muted text on transparent; Stop turn and Skip. Hover raises to `{colors.fg}` on `{colors.hover}`.
- Use a 26px icon button for Back and Room actions. Give Invite a 27px primary button with a person-plus icon.
- **Hover / Focus / Disabled:** background change over 120ms; focus-visible is a 1px `{colors.focus}` outline offset 1px; disabled is 45% opacity. Send's disabled state uses a 10% foreground fill at full opacity, and while the agent runs it becomes a 14% foreground circle with a filled stop square.

### Inputs / Fields
- Mask pasted invitations. The field accepts the whole invitation as well as a token, and Escape dismisses it and restores keyboard focus.
- **Focus:** the border turns `{colors.focus}`; no outline is drawn on fields.

### Composer
The input uses a 12px radius and grows up to 200px. Give each editable model and reasoning selector its own chevron. Keep the 28px Send button at the right edge. Keep mentions, room commands, model, effort, usage, approval mode and Send compact. While the agent runs, an empty composer offers Stop to eligible participants. With text it shows Queue. Keep the draft in memory until a successful local send, with no automatic resend on reconnect. Clear on room exit.

### Conversation message
Align speakers on the left. Use a 25px initials disc or terminal glyph, a semibold name and a time aligned to the right for participant messages. For a confirmed steer, place the bent arrow and “Steered Codex” or “Steered Claude” next to the author. The text below uses the full remaining width.

### Agent Prose
Unboxed markdown in `{colors.fg}` at body size. Paragraphs space 9px; lists indent 20px with muted markers; blockquotes get a 2px left rule; code blocks sit on the code ground with a hairline and 6px radius. Syntax tokens use the theme's symbol-icon colors.

### Activity Line (signature)
Show a single step as a direct disclosure with its command or tool name and duration. Open it automatically while running and on failure. For multiple steps, show a summary, then a list with an expandable output per step. Preserve manual choices as the agent works. Show subsecond results as “<1s”.

### Changes Row (signature)
A bordered 8px block whose head is "N files changed" in 600, the +/− totals in mono add and delete colors, a chevron, and a small secondary Review button. Open, it lists files as 28px rows (directory muted, file name in fg, per-file counts), each expanding into an inline diff on the editor background with a 2px colored edge and tinted lines.

### Decision (signature)
Use a single focus-colored border around pending approvals and questions. Keep the command, scope, file changes and any truncation warning visible before the action row. Observers see a quiet border. Pause submission while reconnecting. After approval, retain an expandable receipt with the approver, scope and exact command. Execution has its own status and output.

### Participants
Show 24px initials discs with 2px rings in the sidebar background. Overlap the outer rings by 7px, or 9px below 341px. Collapse additional names into a count. The people button opens the complete list with roles.

### Up Next Queue
Show each author above the prompt and keep Steer, Edit and Remove visible to participants with permission. Explain that Steer sends the prompt into the current turn. Hide unsupported steering and disable it between turns. Keep the queue scrollable on short screens.

### Pending Pill
When a pending decision is scrolled out of view, a full-width row appears above the queue: `{colors.surface}` with a 1px `{colors.focus}` border, a focus-colored icon and "1 decision waiting for you". Clicking it scrolls to the decision and fires the flash. For someone who can't decide, the pill is muted with a hairline border.

### Notices
System events ("Aiko joined") are centered muted 11.5px text between two hairline rules. Errors are 6px blocks in the error colors with an alert icon and fg message text.

### Motion
New items, steps and queue rows rise 5px and fade in over 200ms. Hovers and chevrons move in 120ms. Three dots pulse beside the working label at 150ms intervals. Respect reduced motion by turning off animations and transitions while keeping status text visible.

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
- **Don't** put agent prose in a card or bordered box.
- **Don’t** fill the conversation with repeated connection notices. Show reconnect progress under the header.
- **Don't** use drop shadows; the only box-shadows are 1px rings and the decision flash.
- **Don't** set labels or UI text in the editor font; monospace is for code, commands, paths and counts.
