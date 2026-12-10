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
  bubble: "var(--vscode-chat-requestBackground, color-mix(in srgb, var(--vscode-foreground) 9%, var(--vscode-sideBar-background, var(--vscode-editor-background))))"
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
  progress: "var(--vscode-progressBar-background)"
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
    fontSize: "9.5px"
    fontWeight: 700
    lineHeight: 1
    letterSpacing: "0.02em"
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
  xl: "10px"
  bubble: "12px"
  full: "999px"
spacing:
  hair: "2px"
  xxs: "4px"
  xs: "6px"
  sm: "8px"
  md: "10px"
  lg: "12px"
  gutter: "14px"
  item: "18px"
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
    size: "26px"
  button-send-stop:
    backgroundColor: "color-mix(in srgb, var(--vscode-foreground) 14%, transparent)"
    textColor: "{colors.fg}"
    rounded: "{rounded.full}"
    size: "26px"
  input:
    backgroundColor: "{colors.input}"
    textColor: "{colors.input-fg}"
    rounded: "{rounded.xs}"
    padding: "5px 8px"
  composer:
    backgroundColor: "{colors.input}"
    textColor: "{colors.input-fg}"
    rounded: "{rounded.xl}"
    padding: "9px 11px 2px"
  picker:
    backgroundColor: "transparent"
    textColor: "{colors.muted}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    height: "24px"
  prompt-bubble:
    backgroundColor: "{colors.bubble}"
    textColor: "{colors.fg}"
    typography: "{typography.body}"
    rounded: "{rounded.bubble}"
    padding: "8px 12px"
  participant-disc:
    textColor: "{colors.participant-blue}"
    typography: "{typography.initials}"
    rounded: "{rounded.full}"
    size: "20px"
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
    height: "34px"
    padding: "4px 4px 4px 8px"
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

Density is editor-grade: a 13px body, 24–34px rows, hairline borders and a 14px side gutter tuned for a 300–500px sidebar. Hierarchy comes from alignment and weight rather than containers. Prompts sit right-aligned in neutral bubbles with a small author line; agent prose runs unboxed at full width; tool work collapses into one muted line with a chevron and a tabular duration. The only things that get a ring of the focus color are things waiting on a person.

Confirmed rejections, from the surface's direction contract and visible in the build: no per-person colored bubbles, no cards around agent prose, no banners.

**Key Characteristics:**
- Every color is a VS Code theme variable behind a semantic alias; MultiCode adds no hue of its own.
- Participant identity is a 20px initials disc tinted with a theme chart color, the only per-person color in the view.
- Agent prose is unboxed; only prompts, diffs, decisions and the queue get edges.
- Activity is one quiet, foldable line per burst of agent work, with steps behind a hairline rail.
- Pending decisions carry a focus-colored double ring and a pill in the footer when scrolled away.
- Flat: depth is hairline borders and a 5% foreground tint, never a drop shadow.

## Colors

A borrowed palette: semantic aliases over VS Code theme variables, so the view re-skins with every theme, including high contrast.

### Primary
- **Theme Button** (`{colors.button}` with `{colors.button-fg}`): the single filled action in any group. Allow, Approve plan, Host a room, Join, Save, and the round send button. Hover moves to `{colors.button-hover}`.
- **Focus Signal** (`{colors.focus}`): the theme's focus border, used as the attention color. It rings pending decisions, borders the pending-decisions pill, colors the pending decision icon, marks the checked option in a question, and lights the composer edge when it has focus.

### Secondary
- **Participant Chart Hues** (`{colors.participant-blue}`, `{colors.participant-green}`, `{colors.participant-orange}`, `{colors.participant-purple}`, `{colors.participant-yellow}`): the theme's chart colors, assigned per person by a stable hash with collision avoidance. Each appears only inside an initials disc: the hue as text, a 22% mix into `{colors.bg}` as fill, a 45% mix as a 1px inset ring.

### Tertiary
- **Diff Green and Red** (`{colors.add}`, `{colors.del}`): git decoration colors for +/− counts, diff markers, the 2px left edge on changed lines, and a 14% tint behind them when the theme has no diff-editor background.
- **Error** (`{colors.error}` on `{colors.error-bg}`): error notices, failed step labels and failed activity glyphs.
- **Link** (`{colors.link}`): markdown links and the Steer action in the queue.
- **Status Dot** (`{colors.status-idle}`, `{colors.status-connected}`, `{colors.status-working}`, `{colors.error}`): the 7px connection dot in the header; the working state breathes.

### Neutral
- **Foreground** (`{colors.fg}`): body text, names, room title, running activity.
- **Muted** (`{colors.muted}`): bylines, timestamps, settled activity, system lines, meta text, ghost buttons, pickers.
- **Sidebar Ground** (`{colors.bg}`): the page, queue rows, and the knock-out border around stacked discs.
- **Hairline** (`{colors.line}`): every structural border and divider; lighter row dividers use a 55% mix of it, system-line rules a 70% mix.
- **Tint Surface** (`{colors.surface}`): a 5% foreground tint for pending decisions, the pending pill, the overflow disc and table heads.
- **Request Bubble** (`{colors.bubble}`): VS Code's chat request background, or a 9% foreground tint, for prompt bubbles.
- **Hover Wash** (`{colors.hover}`): the toolbar hover background on every interactive row and ghost control.
- **Input Field** (`{colors.input}`, `{colors.input-fg}`, `{colors.input-border}`): composer shell, text inputs and textareas.
- **Code Ground** (`{colors.code-block}`, `{colors.preformat}`, `{colors.editor}`): inline code, step output, decision commands; diff previews sit on the editor background so they read as a piece of the editor.
- **Contrast Border** (`{colors.contrast-border}`): transparent in normal themes; in high contrast it draws the edges bubbles and code blocks otherwise lack.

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
- **Title** (600, 13px, 1.35): room name in the header, pending decision titles, names in bylines, "Up next", changes title.
- **Body** (400, 13px, 1.5): prompts and agent prose. Bubbles cap at min(92%, 560px).
- **Body Small** (400, 12.5px): activity summaries, changes rows, decision bodies, queue text.
- **Label** (400, 11.5px): bylines, system lines, decision state, queue head, pickers, step and review buttons. Step durations and diff file headings drop to 11px.
- **Initials** (700, 9.5px, 1, 0.02em): participant discs; 8–8.5px in the smaller byline and queue discs.
- **Code** (400, 12px, 1.4 mono): inline code and decision commands. **Code Small** (11.5px, 1.5 mono) for step output, diff lines (19px line height), totals and change counts.

### Named Rules
**The Tabular Time Rule.** Durations, counts and timestamps use `font-variant-numeric: tabular-nums` and sit at the right edge of their row, so columns of numbers do not jitter while streaming.

**The Editor Font Is for Code Rule.** Monospace marks things that are literally code or machine text: commands, output, diffs, paths in meta lines, invite codes, +/− totals. Never for labels or decoration.

## Layout

A single column in a CSS grid of four rows: header (min 38px, hairline bottom), a 2px progress track, the scrolling conversation, and a footer holding the pending pill, the Up next queue and the composer. The app is an inline-size container, and the sidebar folds in steps instead of truncating: at 420px and below the composer's mention button and the usage chip's icon hide, Undo and Pull request become 26px icon buttons, and the Ask mode picker collapses to its icon; at 360px and below every mode picker collapses to its icon and the context meter keeps only its ring; at 340px and below Review becomes an eye icon, the agent name hides, and the header tightens its gap and left padding. A folded button keeps its words as its aria-label.

The conversation pads 16px top, `{spacing.gutter}` sides and 24px bottom, and fades its last 18px with a mask so content dissolves into the footer instead of being cut. Items are separated by `{spacing.item}`; a new user turn opens with `{spacing.turn}` above it, and the agent's first response tucks 4px closer to the prompt it answers. System lines take 14px above and below. The footer pads 10px.

Rows are sized for pointer and keyboard in a dense editor: 24px for activity and step lines, 26px for buttons, 28px for changed-file rows, 34px for changes heads and queue rows. Scroll regions cap their own height (steps at min(46vh, 380px), diffs at 380px, code at 320px, queue at 172px, the task list at 132px, which also starts folded when the window is shorter than 760px) so no single item can swallow the sidebar.

## Elevation & Depth

Flat. There are no drop shadows anywhere, popovers included: the mention list and the People panel are bordered surfaces like everything else. Depth is expressed with hairline borders in `{colors.line}`, the 5% `{colors.surface}` tint, and the editor background under diff previews. The only `box-shadow` uses are 1px rings: the focus-colored ring that doubles the border of a pending decision, the inset ring inside a participant disc, and a single 900ms pulse that widens the decision ring to 4px at 35% and back when a decision is jumped to.

### Shadow Vocabulary
- **Pending ring** (`box-shadow: 0 0 0 1px var(--vscode-focusBorder)`): on a decision that is waiting for a person, together with a focus-colored border.
- **Disc ring** (`box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--who) 45%, transparent)`): defines an initials disc on any ground.
- **Flash** (pulse to `0 0 0 4px color-mix(in srgb, var(--vscode-focusBorder) 35%, transparent)`): one-time attention cue when the pending pill scrolls to a decision.

### Named Rules
**The Flat Sidebar Rule.** Nothing floats. If a surface needs separating, give it a hairline or the 5% tint; shadows are reserved for the 1px rings above.

## Shapes

Small, editor-native radii that grow with the size of the container: 4px for buttons, inputs and inline code; 5px for icon buttons, pickers, activity rows and output blocks; 6px for code blocks, error notices, options and the pending pill; 8px for the bordered blocks (changes, decisions, queue list); 10px for the composer shell. Two deliberate exceptions carry meaning: the prompt bubble is 12px with a 4px bottom-right corner, pointing at its author line; and everything that stands for a person or a single action is a full circle (participant discs, the status dot, the send button).

Borders are always 1px. The one heavier stroke is the 2px left edge on diff lines and the 2px knock-out ring around stacked header discs. Steps hang from a 1px hairline rail on the left, not a box.

## Components

### Buttons
Native VS Code buttons, compact and quiet.
- **Shape:** gently squared (4px); icon buttons 5px; send is a circle.
- **Primary:** `{colors.button}` with `{colors.button-fg}`, 26px tall, 4px 11px padding, 6px icon gap. One per action group.
- **Secondary:** the theme's secondary button colors; used for Deny, Keep planning, Join a room, Cancel and Review.
- **Ghost:** muted text on transparent; Stop turn and Skip. Hover raises to `{colors.fg}` on `{colors.hover}`.
- **Icon:** 26px square, transparent, header tools (back, copy invite, logs, stop). 16px line icons at 1.4 stroke, round caps.
- **Hover / Focus / Disabled:** background change over 120ms; focus-visible is a 1px `{colors.focus}` outline offset 1px; disabled is 45% opacity. Send's disabled state uses a 10% foreground fill at full opacity, and while the agent runs it becomes a 14% foreground circle with a filled stop square.

### Inputs / Fields
- **Style:** `{colors.input}` fill, 1px `{colors.input-border}`, 4px radius, 5px 8px padding. Invite codes are set in the editor font at 12px.
- **Focus:** the border turns `{colors.focus}`; no outline is drawn on fields.

### Composer
A rounded input-background shell (10px) with a borderless auto-growing textarea (44px to 200px) on top and a control bar underneath: model, reasoning and approval-mode pickers as ghost selects (muted 11.5px, 24px tall, a small chevron, hover wash) and the round send button at the far right. The whole shell's border turns `{colors.focus}` on focus-within; when the room can't take prompts it drops to 60% opacity. Someone with only the viewer role gets a read-only composer that says "You’re watching this room" with a default cursor, and before a room starts the composer is not drawn at all.

### Prompt Bubble
Right-aligned. A byline sits above it: a 16px initials disc, the author's name in `{colors.fg}` at 600, and a muted tabular time, all in 11.5px label type. The bubble is `{colors.bubble}` with the 12/12/4/12 corner shape and no tint of the author's color.

### Agent Prose
Unboxed markdown in `{colors.fg}` at body size. Paragraphs space 9px; lists indent 20px with muted markers; blockquotes get a 2px left rule; code blocks sit on the code ground with a hairline and 6px radius. Syntax tokens use the theme's symbol-icon colors.

### Activity Line (signature)
One muted line per burst of agent work: a 16px glyph (spinner while running, check when done, alert when failed), a summary such as "Read 1 file, edited 3 files, 1 search", a tabular duration, and a chevron at 55% opacity that rotates 90° when open. Running lines lift to `{colors.fg}`. Open, the steps hang from a hairline rail; each step is a 24px row of glyph, label, time and chevron, with its output in a mono block underneath.

### Changes Row (signature)
A bordered 8px block whose head is "N files changed" in 600, the +/− totals in mono add and delete colors, a chevron, and a small secondary Review button. Open, it lists files as 28px rows (directory muted, file name in fg, per-file counts), each expanding into an inline diff on the editor background with a 2px colored edge and tinted lines.

### Decision (signature)
Approvals, plans and agent questions. Pending: `{colors.surface}` fill, 8px radius, a focus-colored border plus 1px ring, a focus-colored icon, a 13px 600 question as title ("Run this command?"), the command in a mono block, then Allow (primary), Deny (secondary), a spacer, and Stop turn (ghost). Questions render options as 6px bordered rows that take a focus border when checked. Settled: transparent, hairline only, muted 12.5px 500 title, and a right-aligned state word (Allowed in the theme's passed color; Denied and Stopped muted). Viewers without the right role see "Waiting for the host or a reviewer to decide." and the decision drops its focus border, ring and flash, because nothing is waiting on them.

### Participants
The header shows up to a few 22px discs overlapping by 5px, each knocked out with a 2px `{colors.bg}` ring, then a muted "+N" disc on `{colors.surface}`. New arrivals pop in (scale 0.8 to 1 over 200ms).

### Up Next Queue
Sits directly above the composer: a head line ("Up next", tabular count, "Runs in order" right-aligned), then a bordered 8px list of 34px rows separated by 1px hairlines. Each row shows the author's 18px disc and a one-line prompt; edit, remove and Steer appear on hover or focus-within as an overlay at the row's right edge, fading in over a short gradient of `{colors.bg}`, so hidden actions never shorten the prompt text. Editing opens a textarea in place with Cancel and Save.

### Pending Pill
When a pending decision is scrolled out of view, a full-width row appears above the queue: `{colors.surface}` with a 1px `{colors.focus}` border, a focus-colored icon and "1 decision waiting for you". Clicking it scrolls to the decision and fires the flash. For someone who can't decide, the pill is muted with a hairline border.

### Notices
System events ("Aiko joined") are centered muted 11.5px text between two hairline rules. Errors are 6px blocks in the error colors with an alert icon and fg message text.

### Motion
New items, steps and queue rows rise 5px and fade in over 200ms on `cubic-bezier(.16, 1, .3, 1)`; hovers and chevrons move in 120ms. The 2px progress bar slides a 30% segment across over 1.6s while the agent works. Under `prefers-reduced-motion` all animation and transition is removed and the progress bar becomes a static 50% strip.

## Do's and Don'ts

### Do:
- **Do** reach every color through the semantic aliases (`--fg`, `--muted`, `--bg`, `--line`, `--surface`, `--bubble`, `--focus`, `--add`, `--del`) or a `--vscode-*` variable, and derive tints with `color-mix()` into `--bg` or `transparent`.
- **Do** give a person's identity only through an initials disc tinted with a theme chart color (blue, green, orange, purple, yellow).
- **Do** mark anything waiting on *this* person with the focus color: a 1px border plus a 1px ring, and the footer pill when it is off-screen.
- **Do** keep durations, counts and timestamps tabular and right-aligned.
- **Do** separate with 1px hairlines and the 5% tint; keep radii between 4px and 10px, with circles only for people and the send action.
- **Do** cap every scroll region's height so one item never takes over the sidebar.
- **Do** honor `prefers-reduced-motion` and draw `--vscode-contrastBorder` edges in high-contrast themes.
- **Do** set `color-scheme` from the body's theme class so native checkboxes, selects and scrollbars match light and dark themes.

### Don't:
- **Don't** introduce hex, rgb or named colors; a value that does not change with the theme does not belong here.
- **Don't** use red, or any error color, as a participant identity.
- **Don't** tint prompt bubbles per person; bubbles are neutral and the disc carries the identity.
- **Don't** put agent prose in a card or bordered box.
- **Don't** add banners; status lives in the header dot, the progress track, system lines and the pending pill.
- **Don't** use drop shadows; the only box-shadows are 1px rings and the decision flash.
- **Don't** set labels or UI text in the editor font; monospace is for code, commands, paths and counts.
