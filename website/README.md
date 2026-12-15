# MultiCode website

The marketing site is plain HTML, CSS, and JavaScript. The example room plays a scripted session in which Ben and Luis fix duplicate chat messages with Codex. The browser checks each edit against sample messages. The demo never connects to a relay or starts an agent.

## Production deployment

The site is published to GitHub Pages at <https://benitolinito.github.io/MultiCode/> by `.github/workflows/website.yml` whenever `website/` changes on `main`. Only `index.html`, `multicode.css`, `multicode.js`, and `assets/` are published.

## Run locally

From the repository root, start a local server and open <http://127.0.0.1:18473/>.

```bash
python3 -m http.server 18473 --bind 127.0.0.1 --directory website
```

## Link previews

The homepage points to a static [share banner](assets/multicode-social.png) and [Apple touch icon](assets/apple-touch-icon.png). Keep the Open Graph and Twitter image URLs absolute, including the `/MultiCode/` path. The title appears in the link caption.

To refresh the PNGs, open the [local artwork](http://127.0.0.1:18473/social-card.html) in a desktop browser at least 1200 CSS pixels wide. Once the fonts load, capture `#banner` at 1200 × 630 and `#icon` at 180 × 180 in CSS pixels. The artwork reuses the homepage logo, cursor labels and fonts. Only the PNGs are published.

## Product screenshots

The [editor panel](assets/room-editor.webp) comes from the extension’s `MultiCodeChatView` and browser webview with dark VS Code theme variables. The [terminal](assets/room-terminal.webp) shows the ANSI output of `InteractiveCli` at 70 columns. Both use the same example messages from Ben and Luis. To refresh them, use the [room fixtures](../apps/vscode/src/test-fixtures/room-messages.ts) and the [CLI test harness](../packages/cli/src/tui/app.test.ts) to replay the demo with Ben as host and Luis as a guest. Capture at double resolution and export lossless WebP. Keep real invites, private repositories and account details out of screenshots.

The Cursor, Windsurf, Codex and Claude Code marks come from [Lobe Icons](https://github.com/lobehub/lobe-icons) 6.21.0 under the [MIT license](assets/Lobe-Icons-LICENSE.txt). The Cursor and Windsurf guide uses a conservative milestone from the [Open VSX download count](https://open-vsx.org/api/benitolinito/multicode/latest). The browser never fetches a counter.

## Check a change

- Scroll to the demo. It should start automatically, pause offscreen and loop after 14 seconds. Grouping by text should remove a replayed message but drop one of two replies with the same text. After Luis steers Codex to use message IDs, **Same text, different IDs** should show **2 of 2** and all three tests should pass.
- Try pause, resume and restart. Select Ben’s or Luis’s cursor to play from that prompt. With reduced motion enabled the room should show the final result until you choose to play. With JavaScript disabled, the final diff and test results should still be visible.
- Check a 390 × 844 viewport. Both prompts, the test count and the last changed line should fit before scrolling. At 375 × 667, scroll to the code to start playback. The room should stay the same height throughout.
- Change Luis’s role in **People and roles** and check which permissions are available.
- Select **Use the CLI** to open the terminal guide. Use the arrow keys to switch between VS Code, Cursor & Windsurf and CLI. Verify the install commands against the [project README](../README.md). Check that the Cursor & Windsurf tab copies `benitolinito.multicode` and links to the same [Open VSX listing](https://open-vsx.org/extension/benitolinito/multicode) as the FAQ.
- Follow the editor names below the demo and verify each opens the corresponding guide. The agent names should open the supported agents question. Each guide should show both host and guest directions. Enlarge each screenshot and press Escape to return focus to it. With JavaScript disabled, all three guides and both full-size images should remain available.
- Check the mobile menu, FAQ, and footer theme selector with a keyboard. New visitors start in dark mode. Reload after choosing light mode to verify the preference persists.
- Check that the blue dots in the opening and the white dots behind **Code together** animate as each section comes into view. Nearby dots should ease back when the pointer leaves. Touch scrolling should leave the waves undisturbed. With reduced motion enabled, both waves stay still.

The fonts and their licenses live in `assets/fonts/`. The background waves use the Canvas API in `assets/signal.js`. The demo timeline and message checks live in `assets/demo.js`. See [DESIGN.md](DESIGN.md) for the visual system.
