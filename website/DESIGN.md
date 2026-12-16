---
name: MultiCode
description: A product landing page with an interactive example of a shared coding room.
colors:
  brand: "#155eef"
  brand-hover: "#0d49c7"
  paper: "#f9fbff"
  ink: "#111827"
  text: "#4c5463"
  rule: "#dfe5ef"
  wash: "#ebf2ff"
  white: "#ffffff"
  dark-paper: "#090d15"
  dark-ink: "#f2f4f8"
  dark-text: "#b6bbc4"
  dark-rule: "#242c3c"
  dark-wash: "#0e182b"
  dark-blue: "#75a2ff"
  dark-focus: "#93b9ff"
  editor: "#0b111c"
  panel: "#101723"
  console-text: "#f2f6ff"
  green: "#80e4ae"
  fail: "#ff9fa8"
typography:
  display:
    fontFamily: "IBM Plex Sans, sans-serif"
    fontSize: "clamp(3.35rem, 6.2vw, 5.65rem)"
    fontWeight: 520
    lineHeight: 1.02
    letterSpacing: "-0.036em"
  headline:
    fontFamily: "IBM Plex Sans, sans-serif"
    fontSize: "clamp(2.6rem, 5vw, 4.3rem)"
    fontWeight: 520
    lineHeight: 1.04
    letterSpacing: "-0.036em"
  title:
    fontFamily: "IBM Plex Sans, sans-serif"
    fontSize: "1.45rem"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "-0.02em"
  body:
    fontFamily: "DM Sans, sans-serif"
    fontSize: "1rem"
    fontWeight: 450
    lineHeight: 1.55
  action:
    fontFamily: "DM Sans, sans-serif"
    fontSize: "1rem"
    fontWeight: 680
    lineHeight: 1.3
    letterSpacing: "-0.015em"
  wordmark:
    fontFamily: "Bricolage Grotesque, DM Sans, sans-serif"
    fontSize: "1.55rem"
    fontWeight: 770
    lineHeight: 1
    letterSpacing: "-0.04em"
  code:
    fontFamily: "SFMono-Regular, Menlo, Consolas, Liberation Mono, monospace"
    fontSize: "0.9em"
    lineHeight: 1.6
rounded:
  command: "0.55rem"
  compact: "0.6rem"
  action: "0.65rem"
  room: "1rem"
  circle: "50%"
spacing:
  gutter: "clamp(1.25rem, 5vw, 5rem)"
  section: "clamp(4rem, 8vw, 7.5rem)"
components:
  button-primary:
    backgroundColor: "{colors.brand}"
    textColor: "{colors.white}"
    typography: "{typography.action}"
    rounded: "{rounded.action}"
    padding: "0.7rem 1.35rem"
  button-primary-hover:
    backgroundColor: "{colors.brand-hover}"
  button-secondary:
    textColor: "{colors.ink}"
    typography: "{typography.action}"
    rounded: "{rounded.action}"
    padding: "0.7rem 1.35rem"
  button-secondary-hover:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.paper}"
  button-github:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.paper}"
    rounded: "{rounded.compact}"
    padding: "0.5rem 0.95rem"
  navigation:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
  room:
    backgroundColor: "{colors.editor}"
    textColor: "{colors.console-text}"
    rounded: "{rounded.room}"
  command:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.console-text}"
    typography: "{typography.code}"
    rounded: "{rounded.command}"
    padding: "0.45rem 0.3rem 0.45rem 1rem"
  disclosure:
    textColor: "{colors.ink}"
    padding: "1.35rem 0"
---

# Design System: MultiCode

## Overview

**Creative North Star: "One shared editor"**

The first screen shows how Ben and Luis work with one coding agent. Their cursor colors identify them in the shared room and the permissions example.

Large headings and generous margins give readers room to scan. Inside the editor, tighter rows keep the prompt, code and agent activity close together.

**Key Characteristics:**
- Interlocking brackets in blue and ink
- Two named cursors and a field of blue dots
- A dark editor, a compact row of supported tools and a keyboard illustration

## Colors

**The Brand Blue Rule.** Keep MultiCode blue on the left bracket and filled actions in both themes. Use the lighter blue for emphasized type, wave highlights and selected tabs on dark paper.

Paper, ink, body text, rules and the blue wash each have a dark counterpart. The right bracket follows ink. Use white on brand blue. The editor and command bars stay dark, with mint marking added lines and completed work. Rose marks failed checks. Every result also carries a written state.

## Typography

Set headings in IBM Plex Sans at weight 520 for the hero and section headings and 600 for smaller titles. Keep Bricolage Grotesque for the MultiCode wordmark. Use DM Sans for explanations, controls and queue messages. Give instructional paragraphs more leading (1.65). Reserve monospace for commands, filenames and code. The diff uses numbered rows with 1.5 to 1.75 line spacing depending on available height. Reading pages use a smaller title (`clamp(2.35rem, 5.4vw, 4.1rem)`) and larger body text (1.075rem) with 1.7 leading.

## Layout

Center the reading column (67rem) inside a wider navigation bar (78rem). Put setup instructions and the keyboard illustration side by side at roughly equal widths. Split the FAQ into heading and detail columns (2:3). The closing band centers the heading over both actions.

At 53rem the menu collapses, setup stacks and the conversation moves above the editor. Show Ben, Luis and a compact Codex reply above the changed lines. Keep the test count beside the filename at every size. Reserve space for wrapping messages so the demo height stays fixed. At 43rem the cursors move below the actions and the display size changes to `clamp(2rem, 9.8vw, 4.1rem)`.

Reading pages (docs, guides, status, changelog and privacy) use a single 43rem column under a slim header with the wordmark and a Docs link. They always use the dark theme and end with links to the other guides.

## Elevation & Depth

Thin rules separate rows on the page. A keyline and a soft shadow frame the room. On dark paper, shadows stay neutral so nothing glows blue: the filled action keeps a black lift and the permissions card relies on its border. The blue dots in the opening and the white dots behind “Code together” share a 24-second wave cycle. Foreground dots rise farther than distant ones, and nearby dots ease away from the pointer.

## Shapes

Use rounded rectangles for actions, commands and the room. Place teammate initials inside circles. Tilt the cursors slightly to point inward.

## Components

- **Navigation** stays visible during scrolling. Links turn blue on hover. GitHub becomes an icon at phone widths.
- **Theme** defaults to dark. The footer selector saves the visitor’s choice for future visits.
- **Install actions** pair a filled VS Code link with an outlined CLI link. On the blue closing band, the filled action turns white. Both rise slightly on hover and settle on press.
- **Sample room** is the title of the homepage demo, so it is never mistaken for a live session. It loops automatically when in view. Ben asks Codex to fix duplicate messages after reconnecting. Luis suggests comparing message IDs. Beside his name, draw the blue arrow and fade in “Steered Codex” over 350ms. Highlight the change from `m.text` to `m.id` on line 7. Show the passing test count within five seconds. Hold the completed reply for three seconds before returning to Ben’s prompt.
- **Demo controls** appear in the room header on hover, keyboard focus or tap. Keep the timeline and toolbar out of the room. The test count opens the report and pauses the demo. The two cursor shortcuts beside the headline jump to either prompt. Reduced motion shows the final state by default.
- **People and roles** shows how the host controls access. Changing Luis’s role updates a checklist of permissions.
- **Supported tools** use monochrome marks with readable names. Editor links select the corresponding guide. Agent links open the compatibility question.
- **Setup** has three tabs in order — VS Code, Cursor & Windsurf, and CLI. A blue rule (3px) marks the selected tab. On narrow screens, keep the labels and hide the icons. Each tab shows installation, then separate instructions for hosting and joining. The Cursor & Windsurf guide links to Open VSX and lets visitors copy the extension ID. Copy controls confirm success with a check and text. A failed copy selects the text for manual copying.
- **Keyboard illustration** connects two white keys to one blue MultiCode key. Ben’s and Luis’s cursors point to their tools. The icons and caption follow the setup tab, showing how different tools can share a room. On a tab change, the two tool keys press first, followed by the shared key. Skip the motion when the visitor requests reduced motion.
- **Questions** expand in place. The plus rotates into a blue cross when open.
- **Docs directory** lists every guide as a ruled row with a blue title and a one-line summary. A search field on the blue wash filters the list.
- **Service status** lists the website, certificates and relay as ruled rows. Each shows Passed, Check failed or Unknown, with mint or rose only on a definite result. The notice above says when results are stale, unavailable or still waiting for the first check.

## Do's and Don'ts

- **Do** pair queue colors with written states and mark added lines with a plus.
- **Do** keep keyboard focus visible against paper, blue and editor backgrounds.
- **Don't** recolor the editor when the page theme changes.
- **Don't** animate the wave, cursors or code reveals when reduced motion is requested.

## Browser guest view

The standalone `watch/` page is a working session. Preserve the graphite editor palette, MultiCode mark, compact system type, blue speaker initials and green live status. Keep code in a monospace face. The guest client serves only its own HTML, CSS and JavaScript. Keep it independent of marketing fonts, scripts and analytics.

- Show the host’s session and connection state together, with participants alongside on wide screens. Stack conversation and changes below 870px. Center the conversation when no patch is shared.
- Keep the filename, changed lines, line numbers and plus or minus signs visible. Wrap lines initially. Preserve raw diff access and the guest’s scroll position while messages arrive.
- Show the invitation recovery step for missing, expired and unavailable links. Keep the setup link off the live view. Clear all shared content before offering it on exit.
- The sample page (`sample.html`, published at /demo/) reuses this layout with sample data. Label it as a sample session, list the three checks under the diff and end with a filled blue setup link. It makes no network requests.
