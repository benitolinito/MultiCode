import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL(".", import.meta.url));
const dist = join(source, "dist");
const base = "https://multicode.party/";
const read = path => readFileSync(join(source, path), "utf8");
const write = (path, text) => writeFileSync(join(dist, path), text);
mkdirSync(dist, { recursive: true });
for (const file of ["multicode.css", "multicode.js", "assets", "watch"]) {
  cpSync(join(source, file), join(dist, file), { recursive: true });
}

// Share just the room layout. The sample has no invitation, analytics or network access.
const room = read("watch/index.html").split("<!-- shared room -->")[1]?.split("<!-- guest footer -->")[0];
if (!room?.includes("<!-- sample checks -->")) throw new Error("Missing shared guest layout");
const checks = '<div class="tests"><h2>messages.test.ts <span id="verdict" role="status"></span></h2><ul id="checks"></ul></div>';
mkdirSync(join(dist, "demo"), { recursive: true });
write("demo/index.html", read("sample.html").replace("<!-- guest room -->",
  room.replace("<!-- sample checks -->", checks) + "</div>"));

let home = read("index.html");
const verification = process.env.GOOGLE_SITE_VERIFICATION;
if (verification) {
  if (!/^[\w-]+$/.test(verification)) throw new Error("Expected only the Search Console verification token.");
  home = home.replace("</head>", `  <meta name="google-site-verification" content="${verification}" />\n  </head>`);
}
// Cloudflare Web Analytics: only marketing pages get the beacon. Leave the guest client untouched.
const analyticsToken = process.env.CLOUDFLARE_WEB_ANALYTICS_TOKEN;
if (analyticsToken && !/^[0-9a-f]{32}$/i.test(analyticsToken)) throw new Error("Expected only the Cloudflare Web Analytics token (32 hex characters).");
const analytics = analyticsToken ? `    <script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token": "${analyticsToken}"}'></script>\n` : "";
home = home.replace("\n  </head>", `\n${analytics}  </head>`);
write("index.html", home);
write(".nojekyll", "");
write("robots.txt", `User-agent: *\nAllow: /\n\nSitemap: ${base}sitemap.xml\n`);

// Each article starts with a plain-text title and summary for search and link previews.
const pages = readdirSync(join(source, "pages")).filter(file => file.endsWith(".html")).map(file => {
  const slug = file.slice(0, -5);
  const content = read("pages/" + file);
  const path = ["join", "docs", "privacy", "status", "changelog"].includes(slug) ? `${slug}/` : `guides/${slug}/`;
  const intro = /^<h1>([^<>"]+)<\/h1>\s*<p>([^<>"]+)<\/p>/.exec(content);
  if (!intro || !home.includes(`href="${path}"`)) throw new Error(`Check the title, summary and homepage link for ${file}`);
  return { path, content, heading: intro[1], description: intro[2] };
});
const guides = pages.filter(page => page.path.startsWith("guides/") || ["join/", "privacy/"].includes(page.path));
const mark = home.match(/<symbol id="mark"[^>]*>[\s\S]*?<\/symbol>/)[0];
// Rebuild the generated guides so removed pages cannot linger in a local preview.
rmSync(join(dist, "guides"), { recursive: true, force: true });
for (const { path, content, heading, description } of pages) {
  const root = path.startsWith("guides/") ? "../../" : "../";
  const article = path === "docs/" ? content.replace("<!-- directory -->", guides.map(guide =>
    `<a href="../${guide.path}"><strong>${guide.heading}</strong><span>${guide.description}</span></a>`).join("\n")) : content;
  const script = ["docs/", "status/"].includes(path) ? `    <script defer src="../assets/${path.slice(0, -1)}.js"></script>\n` : "";
  const title = path === "join/" ? heading : heading + " | MultiCode";
  mkdirSync(join(dist, path), { recursive: true });
  write(path + "index.html", `<!doctype html>
<html lang="en" data-theme="dark">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="theme-color" content="#090d15" />
    <title>${title}</title>
    <meta name="description" content="${description}" />
    <link rel="canonical" href="${base}${path}" />
    <meta property="og:type" content="article" />
    <meta property="og:site_name" content="MultiCode" />
    <meta property="og:url" content="${base}${path}" />
    <meta property="og:title" content="${title}" />
    <meta property="og:description" content="${description}" />
    <meta property="og:image" content="${base}assets/multicode-social.png" />
    <meta property="og:image:alt" content="Ben and Luis’s cursors point to the MultiCode logo." />
    <meta name="twitter:card" content="summary_large_image" />
    <link rel="icon" href="${root}assets/multicode-mark.svg" type="image/svg+xml" />
    <link rel="stylesheet" href="${root}multicode.css?v=guest-demo" />
    <link rel="stylesheet" href="${root}assets/article.css" />
${script}${analytics}  </head>
  <body>
    <svg class="symbols" aria-hidden="true">${mark}</svg>
    <header>
      <nav class="wrap" aria-label="Main">
        <a class="brand" href="${root}"><svg aria-hidden="true"><use href="#mark"/></svg>MultiCode</a>
        <a href="${root}${path === "docs/" ? "#workflow" : "docs/"}">${path === "docs/" ? "Quickstart" : "Docs"}</a>
      </nav>
    </header>
    <main class="reading wrap">
      <article>${article}</article>
      ${path === "docs/" ? "" : `<nav aria-label="More guides" class="guide-links">
        <h2>More guides</h2>
        ${guides.filter(item => item.path !== path).map(item =>
          `<a href="${root}${item.path}">${item.heading}</a>`).join("\n        ")}
      </nav>`}
    </main>
  </body>
</html>
`);
}
write("sitemap.xml", `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${["", "demo/", ...pages.map(page => page.path)].map(path => `  <url><loc>${base}${path}</loc></url>`).join("\n")}
</urlset>
`);

// Validate navigation using the production project prefix, including links between guides.
const routes = new Map(["", "demo/", ...pages.map(page => page.path)].map(path =>
  [base + path, readFileSync(join(dist, path, "index.html"), "utf8")]));
for (const [url, html] of routes) {
  if (!html.includes(`<link rel="canonical" href="${url}"`)) throw new Error(`Missing canonical URL on ${url}`);
  for (const [, href] of html.matchAll(/<a\s[^>]*?href="([^"]+)"/g)) {
    const target = new URL(href, url);
    if (target.origin !== new URL(base).origin) continue;
    const fragment = target.hash.slice(1);
    target.hash = "";
    const destination = routes.get(target.href);
    if (!destination || (fragment && !destination.includes(`id="${fragment}"`))) {
      throw new Error(`Broken link on ${url}: ${href}`);
    }
  }
}
