# MultiCode website

The marketing site is plain HTML, CSS, and JavaScript. The example room plays a scripted session in which Ben and Luis fix duplicate chat messages with Codex. The browser checks each edit against sample messages. The demo never connects to a relay or starts an agent.

## Interactive sample and docs

After building, open `/demo/` for the local, read-only Ben and Luis example. The build reuses the room markup from `watch/index.html`. Only the sample loads `assets/sample.js`. It shares the homepage's message fixtures, has a no-connections content security policy and never reads a room invitation. Keep a reduced-motion final frame, a skip button and a replay action. The demo should show one failure before Luis steers and three passing checks afterward.

The guide index at `/docs/` filters titles and summaries on the device. Update the release highlights in `pages/changelog.html` with each release. The privacy page explains viewer scope, link revocation, agent providers and what the relay can see.

## Monitoring

The monitor workflow runs every 30 minutes and on manual dispatch. It checks site content, both HTTPS names (including a 14-day renewal warning) and the public relay protocol. A failed check retries after 10 seconds and then fails the job. GitHub Actions notification settings control failure emails. No room, external alert service or credentials are needed. For local diagnostics run `node scripts/monitor.mjs` with one of `site`, `tls` or `relay`.

The status page reads the public workflow results on GitHub. It treats unavailable data, a missing check or runs older than 12 hours as unknown; GitHub starts the scheduled runs hours apart. It also tries the public relay from the visitor's browser. If the website itself is down, use the [workflow history](https://github.com/benitolinito/MultiCode/actions/workflows/monitor.yml). These checks observe GitHub's network, so local filtering can still interrupt access elsewhere.

## Browser guest page

The standalone `watch/` directory is the read-only client for a live room. The site build copies it unchanged. Keep the page separate from marketing scripts and third-party assets. The browser removes the link fragment before fetching encrypted snapshots. See [browser guest setup](../docs/design/BROWSER-GUEST.md) for the local relay and release order.

## Production deployment

The site is published to GitHub Pages at <https://multicode.party/> by `.github/workflows/website.yml` whenever `website/` changes on `main`. The workflow runs `node website/build.mjs` and publishes only `website/dist/`. The build uses Node’s standard library. It copies the homepage and assets and generates the join page, guides, sitemap and robots.txt.

GitHub Pages serves `404.html` at every unknown address. Its links start at the root, since the address can be at any depth, and it has no scripts or analytics: a mistyped browser link still holds the room's key.

The custom domain is configured in the repository’s GitHub Pages settings. The workflow publishes at the root of `multicode.party`. In Cloudflare, keep the four GitHub Pages A records and four AAAA records on the root, and point `www` to `benitolinito.github.io` with a CNAME. Use DNS only. GitHub Pages manages HTTPS and redirects. Check the [GitHub Pages domain instructions](https://docs.github.com/en/pages/configuring-a-custom-domain-for-your-github-pages-site/managing-a-custom-domain-for-your-github-pages-site) before changing DNS.

## Run locally

From the repository root, start a local server and open <http://127.0.0.1:18473/>.

```bash
node website/build.mjs
python3 -m http.server 18473 --bind 127.0.0.1 --directory website/dist
```

Rebuild after editing. For a new guide, create `pages/<slug>.html` with a plain-text H1 and opening paragraph, then link `guides/<slug>/` on the homepage. The build uses the heading and paragraph for the search title, link preview and description. Keep the join page static. Invites contain the public instructions URL and the private token on separate lines. Never send tokens to the website.

## Search and discovery

Use the URL-prefix property `https://multicode.party/` in [Google Search Console](https://search.google.com/search-console). Choose HTML tag verification. Add only the tag’s content value as a GitHub Actions repository variable named `GOOGLE_SITE_VERIFICATION`, then rerun **Publish website**. Confirm ownership, keep the variable in place and submit [sitemap.xml](https://multicode.party/sitemap.xml). Inspect the homepage, join page and guides after deployment.

After each deploy the workflow submits the sitemap to [IndexNow](https://www.indexnow.org/), which Bing, DuckDuckGo, Yandex and others share. The key in `website.yml` is public by design and is published as `/<key>.txt`. Google ignores IndexNow and reads the sitemap. To see Bing queries and clicks, import the Search Console property into [Bing Webmaster Tools](https://www.bing.com/webmasters).

The build also writes `llms.txt`, a plain-text summary for AI assistants, from the guide titles and summaries. Edit its fixed lines in `build.mjs` when the product facts change. Guide pages carry breadcrumb structured data, and the homepage carries a `SoftwareApplication` description.

Compare impressions, clicks and search queries by landing page every 28 days. Check GitHub referrals, Marketplace installs, Open VSX downloads and npm downloads separately. Downloads include repeat installs and automated activity. The animated example used by the three READMEs lives in `assets/shared-session.gif` and links back to the interactive homepage.

## Visitor counts

Visitors are counted with [Cloudflare Web Analytics](https://developers.cloudflare.com/web-analytics/). Its beacon sets no cookies and collects no personal data. It records page views, referrers, browsers and countries. In the Cloudflare dashboard, add `multicode.party` under **Analytics & Logs → Web Analytics** and choose the JavaScript snippet, since the DNS records are not proxied. Add only the snippet’s token as a GitHub Actions repository variable named `CLOUDFLARE_WEB_ANALYTICS_TOKEN`, then rerun **Publish website**. The build adds the beacon to the public marketing pages. The browser guest page stays free of analytics. Without the variable, the site has no analytics. Ad blockers hide some visits, so treat the numbers as a lower bound.

## Link previews

The homepage points to a static [share banner](assets/multicode-social.png) and [Apple touch icon](assets/apple-touch-icon.png). Keep the Open Graph and Twitter image URLs absolute under `https://multicode.party/assets/`. The title appears in the link caption.

To refresh the PNGs, serve the source directory with `python3 -m http.server 18473 --bind 127.0.0.1 --directory website` and open the [local artwork](http://127.0.0.1:18473/social-card.html) in a desktop browser at least 1200 CSS pixels wide. Once the fonts load, capture `#banner` at 1200 × 630 and `#icon` at 180 × 180 in CSS pixels. The artwork reuses the homepage logo, cursor labels and fonts. Only the PNGs are published.

## Quickstart illustration

Two [white keys](assets/key-ice.webp) connect to one [blue key](assets/key-blue.webp). Both are original 560 × 480 transparent renders. The SVG in `index.html` adds the tool marks, cursors and connections. Keep the marks separate so the guide can switch tools without replacing the key images. The diagram shows the relationship between teammates and a room. Keep the current app screenshots out of Quickstart until the product UI is redesigned.

The Cursor, Windsurf, Codex and Claude Code marks come from [Lobe Icons](https://github.com/lobehub/lobe-icons) 6.21.0 under the [MIT license](assets/Lobe-Icons-LICENSE.txt). The Cursor and Windsurf guide uses a conservative milestone from the [Open VSX download count](https://open-vsx.org/api/benitolinito/multicode/latest). The browser never fetches a counter.

## Check a change

- Scroll to the demo. It should start automatically and pause offscreen. Ben’s prompt is already visible. After Luis’s message appears, a blue arrow draws beside his name and **Steered Codex** fades in. Codex changes `m.text` to `m.id` on line 7. All three checks should pass within five seconds. The completed reply stays visible for three seconds before the loop restarts.
- Open the test count before and after the edit. **Same text, different IDs** should change from **1 of 2** to **2 of 2**. Playback pauses while the report is open. Escape closes it and restores the previous playback state.
- Hover over the demo or tab into it to reveal the pause button at the top right. Use Space or Enter to pause and resume. On a phone, tap the conversation or code to reveal the control. It should hide after three seconds of playback. Scrolling should leave it hidden.
- Select Ben’s or Luis’s cursor to play from that prompt. With reduced motion enabled the room should show the final result until you choose to play. With JavaScript disabled, the final diff and test count should still be visible.
- Check a 390 × 844 viewport. Both prompts, the test count and the last changed line should fit before scrolling. At 375 × 667, scroll to the code to start playback. The room should stay the same height throughout.
- Change Luis’s role in **People and roles** and check which permissions are available.
- Select **Use the CLI** to open the terminal guide. Use the arrow keys to switch between VS Code, Cursor & Windsurf and CLI. Verify the install commands against the [project README](../README.md). Check that the Cursor & Windsurf tab copies `benitolinito.multicode` and links to the same [Open VSX listing](https://open-vsx.org/extension/benitolinito/multicode) as the FAQ.
- Follow the editor names below the demo and verify each opens the corresponding guide. The agent names should open the supported agents question. Each guide should show both host and guest directions. Match the two key icons to the caption on each tab. The keys press briefly on a change unless reduced motion is enabled. With JavaScript disabled, all three guides and the default illustration should remain visible.
- Check the mobile menu, FAQ, and footer theme selector with a keyboard. New visitors start in dark mode. Reload after choosing light mode to verify the preference persists.
- Check that the blue dots in the opening and the white dots behind **Code together** animate as each section comes into view. Nearby dots should ease back when the pointer leaves. Touch scrolling should leave the waves undisturbed. With reduced motion enabled, both waves stay still.

The fonts and their licenses live in `assets/fonts/`. The background waves use the Canvas API in `assets/signal.js`. The demo timeline and message checks live in `assets/demo.js`. See [DESIGN.md](DESIGN.md) for the visual system.
