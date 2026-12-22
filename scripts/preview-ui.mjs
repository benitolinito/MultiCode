// npm run preview:ui [-- --serve]: the chat sidebar and the terminal UI in every state the preview tests drive, as pages
// in ui-preview/ (ignored by git). The chat pages load the real webview bundle in a light and a dark theme; the terminal
// pages are the Ink frames' colour codes as HTML. With --serve, a local server shows them at http://127.0.0.1:<port>/.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isEntryPoint } from "./is-entry-point.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const captures = ["apps/vscode/src/chat-view.preview.test.ts", "packages/cli/src/tui/app.preview.test.ts"];

/** VS Code's Dark Modern and Light Modern colours, as the --vscode-* variables a webview gets. */
const dark = {
  "font-family": "-apple-system, BlinkMacSystemFont, sans-serif", "font-size": "13px", "editor-font-family": "Menlo, Monaco, 'Courier New', monospace", "editor-font-size": "12px",
  foreground: "#cccccc", descriptionForeground: "#9d9d9d", disabledForeground: "#cccccc80", errorForeground: "#f85149", focusBorder: "#0078d4",
  "sideBar-background": "#181818", "editor-background": "#1f1f1f", "editor-foreground": "#cccccc", "editorWidget-background": "#202020", "widget-border": "#313131", "widget-shadow": "#0000005c",
  "button-background": "#0078d4", "button-foreground": "#ffffff", "button-hoverBackground": "#026ec1", "button-border": "#ffffff12", "button-secondaryBackground": "#313131", "button-secondaryForeground": "#cccccc", "button-secondaryHoverBackground": "#3c3c3c",
  "input-background": "#313131", "input-border": "#3c3c3c", "input-foreground": "#cccccc", "input-placeholderForeground": "#989898", "dropdown-background": "#313131", "dropdown-foreground": "#cccccc",
  "panel-border": "#2b2b2b", "list-hoverBackground": "#2a2d2e", "list-activeSelectionBackground": "#04395e", "list-activeSelectionForeground": "#ffffff", "toolbar-hoverBackground": "#5a5d5e50",
  "quickInput-background": "#222222", "quickInput-foreground": "#cccccc", "textLink-foreground": "#4daafc", "textLink-activeForeground": "#4daafc", "textCodeBlock-background": "#2b2b2b", "textPreformat-foreground": "#d0d0d0", "textBlockQuote-border": "#616161",
  "charts-blue": "#3794ff", "charts-green": "#89d185", "charts-orange": "#d18616", "charts-purple": "#b180d7", "charts-red": "#f14c4c", "charts-yellow": "#cca700",
  "gitDecoration-addedResourceForeground": "#81b88b", "gitDecoration-deletedResourceForeground": "#c74e39", "diffEditor-insertedLineBackground": "#9bb95533", "diffEditor-removedLineBackground": "#ff000033",
  "editorWarning-foreground": "#cca700", "testing-iconPassed": "#73c991", "testing-iconFailed": "#f14c4c", "editorLineNumber-foreground": "#6e7681", "editor-selectionBackground": "#264f78",
  "editor-findMatchBackground": "#9e6a03", "editor-findMatchHighlightBackground": "#ea5c0055", "inputValidation-errorBackground": "#5a1d1d", "inputValidation-errorBorder": "#be1100", "inputValidation-warningBackground": "#352a05",
  "scrollbarSlider-background": "#79797966", "scrollbarSlider-hoverBackground": "#646464b3", "scrollbarSlider-activeBackground": "#bfbfbf66",
  "symbolIcon-keywordForeground": "#569cd6", "symbolIcon-stringForeground": "#ce9178", "symbolIcon-numberForeground": "#b5cea8", "symbolIcon-functionForeground": "#dcdcaa", "symbolIcon-classForeground": "#4ec9b0", "symbolIcon-propertyForeground": "#9cdcfe", "symbolIcon-constantForeground": "#4fc1ff", "symbolIcon-operatorForeground": "#d4d4d4",
};
const light = { ...dark,
  foreground: "#3b3b3b", descriptionForeground: "#3b3b3b", disabledForeground: "#61616180", errorForeground: "#f85149", focusBorder: "#005fb8",
  "sideBar-background": "#f8f8f8", "editor-background": "#ffffff", "editor-foreground": "#3b3b3b", "editorWidget-background": "#f8f8f8", "widget-border": "#e5e5e5", "widget-shadow": "#00000029",
  "button-background": "#005fb8", "button-hoverBackground": "#0258a8", "button-border": "#0000001a", "button-secondaryBackground": "#e5e5e5", "button-secondaryForeground": "#3b3b3b", "button-secondaryHoverBackground": "#cccccc",
  "input-background": "#ffffff", "input-border": "#cecece", "input-foreground": "#3b3b3b", "input-placeholderForeground": "#767676", "dropdown-background": "#ffffff", "dropdown-foreground": "#3b3b3b",
  "panel-border": "#e5e5e5", "list-hoverBackground": "#f2f2f2", "list-activeSelectionBackground": "#e8e8e8", "list-activeSelectionForeground": "#000000", "toolbar-hoverBackground": "#b8b8b850",
  "quickInput-background": "#f8f8f8", "quickInput-foreground": "#3b3b3b", "textLink-foreground": "#005fb8", "textLink-activeForeground": "#005fb8", "textCodeBlock-background": "#f8f8f8", "textPreformat-foreground": "#3b3b3b", "textBlockQuote-border": "#e5e5e5",
  "charts-blue": "#1a85ff", "charts-green": "#388a34", "charts-orange": "#d18616", "charts-purple": "#652d90", "charts-red": "#e51400", "charts-yellow": "#bf8803",
  "gitDecoration-addedResourceForeground": "#587c0c", "gitDecoration-deletedResourceForeground": "#ad0707", "editorWarning-foreground": "#bf8803", "editor-selectionBackground": "#add6ff", "inputValidation-errorBackground": "#f2dede", "inputValidation-warningBackground": "#f6f5d2", "editor-findMatchBackground": "#a8ac94", "editor-findMatchHighlightBackground": "#ea5c0055",
  "scrollbarSlider-background": "#64646466",
  "symbolIcon-keywordForeground": "#0000ff", "symbolIcon-stringForeground": "#a31515", "symbolIcon-numberForeground": "#098658", "symbolIcon-functionForeground": "#795e26", "symbolIcon-classForeground": "#267f99", "symbolIcon-propertyForeground": "#001080", "symbolIcon-constantForeground": "#0070c1", "symbolIcon-operatorForeground": "#000000",
};
export const themes = { dark, light };

const escapeHtml = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** A chat page: the view's own HTML with the theme's variables, no CSP, its stylesheet beside it, and a fake VS Code API that replays the state. */
export function chatPage(html, state, theme) {
  const vars = Object.entries(themes[theme]).map(([key, value]) => `--vscode-${key}: ${value};`).join(" ");
  return html
    .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, "")
    .replace(/<html lang="en">/, `<html lang="en" style="${vars}">`)
    .replace(/<link rel="stylesheet" href="[^"]*">/, '<link rel="stylesheet" href="chat.css">')
    // VS Code pads a webview's body by 20px on each side; the sidebar widths below are the panel's, padding included.
    .replace(/<body /, `<body class="vscode-${theme}" style="background: var(--vscode-sideBar-background); color: var(--vscode-foreground); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); margin: 0; padding: 0 20px;" `)
    .replace(/<script nonce="[^"]*" src="[^"]*"><\/script>/, () => `<script>
window.acquireVsCodeApi = () => ({ postMessage: () => undefined, getState: () => undefined, setState: () => undefined });
</script><script src="chat.js"></script><script>
window.postMessage(${JSON.stringify(state).replace(/</g, "\\u003c")}, "*");
</script>`);
}

const basic = ["#000000", "#cd3131", "#0dbc79", "#e5e510", "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5"];
const bright = ["#666666", "#f14c4c", "#23d18b", "#f5f543", "#3b8eea", "#d670d6", "#29b8db", "#ffffff"];
function color256(n) {
  if (n < 8) return basic[n];
  if (n < 16) return bright[n - 8];
  if (n >= 232) { const level = 8 + (n - 232) * 10; return `rgb(${level},${level},${level})`; }
  const steps = [0, 95, 135, 175, 215, 255];
  const index = n - 16;
  return `rgb(${steps[Math.floor(index / 36)]},${steps[Math.floor(index / 6) % 6]},${steps[index % 6]})`;
}

/** A terminal frame's SGR colour codes (16, 256 and true colour, bold, dim, italic, underline, inverse, strike) as spans. */
export function ansiToHtml(frame) {
  let style = {};
  let html = "";
  for (const part of frame.split(/(\x1b\[[0-9;]*m)/)) {
    const sgr = /^\x1b\[([0-9;]*)m$/.exec(part);
    if (!sgr) {
      if (!part) continue;
      let { fg, bg } = style;
      if (style.inverse) [fg, bg] = [bg ?? "#1e1e1e", fg ?? "#d4d4d4"];
      const css = [fg && `color:${fg}`, bg && `background:${bg}`, style.bold && "font-weight:700", style.dim && "opacity:.55",
        style.italic && "font-style:italic", style.underline && "text-decoration:underline", style.strike && "text-decoration:line-through"].filter(Boolean);
      html += css.length ? `<span style="${css.join(";")}">${escapeHtml(part)}</span>` : escapeHtml(part);
      continue;
    }
    const codes = (sgr[1] || "0").split(";").map(Number);
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      if (code === 0) style = {};
      else if (code === 1) style.bold = true;
      else if (code === 2) style.dim = true;
      else if (code === 3) style.italic = true;
      else if (code === 4) style.underline = true;
      else if (code === 7) style.inverse = true;
      else if (code === 9) style.strike = true;
      else if (code === 22) style.bold = style.dim = false;
      else if (code === 23) style.italic = false;
      else if (code === 24) style.underline = false;
      else if (code === 27) style.inverse = false;
      else if (code === 29) style.strike = false;
      else if (code >= 30 && code <= 37) style.fg = basic[code - 30];
      else if (code >= 90 && code <= 97) style.fg = bright[code - 90];
      else if (code === 39) style.fg = undefined;
      else if (code >= 40 && code <= 47) style.bg = basic[code - 40];
      else if (code >= 100 && code <= 107) style.bg = bright[code - 100];
      else if (code === 49) style.bg = undefined;
      else if (code === 38 || code === 48) {
        const key = code === 38 ? "fg" : "bg";
        if (codes[i + 1] === 2) { style[key] = `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`; i += 4; }
        else if (codes[i + 1] === 5) { style[key] = color256(codes[i + 2]); i += 2; }
      }
    }
  }
  return `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#1e1e1e;color:#d4d4d4"><pre style="margin:0;padding:12px;font:13px/1.3 Menlo,Consolas,monospace;width:max-content">${html}</pre>`;
}

/** The index: each chat state at the sidebar widths people use, both themes, then the terminal frames by width. */
export function indexPage(chatStates, terminalFrames) {
  const frame = (src, width, theme) => `<figure><figcaption>${width}px · ${theme}</figcaption><iframe src="${src}" width="${width}" height="900" loading="lazy"></iframe></figure>`;
  const chat = chatStates.map((name) => `<section><h2>${escapeHtml(name)}</h2><div class="row">${
    frame(`chat/${name}-dark.html`, 300, "dark")}${frame(`chat/${name}-light.html`, 300, "light")}${frame(`chat/${name}-dark.html`, 460, "dark")}</div></section>`).join("\n");
  const byState = new Map();
  for (const name of terminalFrames) {
    const [, state, columns] = /^(.*)-(\d+)$/.exec(name) ?? [];
    if (state) byState.set(state, [...(byState.get(state) ?? []), columns]);
  }
  const terminal = [...byState].map(([state, widths]) => `<li>${escapeHtml(state)}: ${
    widths.sort((a, b) => b - a).map((columns) => `<a href="terminal/${state}-${columns}.html">${columns} columns</a>`).join(" · ")}</li>`).join("\n");
  return `<!doctype html><meta charset="utf-8"><title>MultiCode UI preview</title>
<style>body{font:14px system-ui,sans-serif;margin:24px;color:#222}h2{font-size:15px;margin:28px 0 8px}.row{display:flex;gap:16px;align-items:flex-start;overflow-x:auto}
figure{margin:0}figcaption{font-size:12px;color:#666;margin-bottom:4px}iframe{border:1px solid #ccc;border-radius:6px}</style>
<h1>MultiCode UI preview</h1><p>Each chat state at 300px (dark, light) and 460px (dark). Open a page on its own to resize it.</p>
${chat}
<h2>Terminal UI</h2><ul>${terminal}</ul>`;
}

export function run(command, args, env = {}) {
  // Only npm needs a shell on Windows, where it is a .cmd; through one, node's own path would split at the space in "C:\Program Files".
  const shell = process.platform === "win32" && command === "npm";
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", env: { ...process.env, ...env }, shell });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed`);
}

function build(out) {
  const raw = path.join(out, "raw");
  rmSync(out, { recursive: true, force: true });
  // The TypeScript build (the tests import the workspace packages as built) and the webview bundle the pages load.
  run("npm", ["run", "build"]);
  run(process.execPath, [path.join(root, "node_modules/vitest/vitest.mjs"), "run", "--project", "unit", ...captures], { MULTICODE_UI_PREVIEW: raw, FORCE_COLOR: "3" });

  const chatDir = path.join(out, "chat");
  mkdirSync(chatDir, { recursive: true });
  cpSync(path.join(root, "apps/vscode/dist/webview/chat.js"), path.join(chatDir, "chat.js"));
  cpSync(path.join(root, "apps/vscode/dist/webview/chat.css"), path.join(chatDir, "chat.css"));
  cpSync(path.join(root, "apps/vscode/media"), path.join(chatDir, "media"), { recursive: true });
  const chatStates = readdirSync(path.join(raw, "chat")).filter((file) => file.endsWith(".json")).map((file) => file.slice(0, -5)).sort();
  for (const name of chatStates) {
    const { html, state } = JSON.parse(readFileSync(path.join(raw, "chat", name + ".json"), "utf8"));
    for (const theme of Object.keys(themes)) writeFileSync(path.join(chatDir, `${name}-${theme}.html`), chatPage(html, state, theme));
  }

  const terminalDir = path.join(out, "terminal");
  mkdirSync(terminalDir, { recursive: true });
  const terminalFrames = readdirSync(path.join(raw, "terminal")).filter((file) => file.endsWith(".ansi")).map((file) => file.slice(0, -5)).sort();
  for (const name of terminalFrames) {
    writeFileSync(path.join(terminalDir, name + ".html"), ansiToHtml(readFileSync(path.join(raw, "terminal", name + ".ansi"), "utf8")));
  }
  writeFileSync(path.join(out, "index.html"), indexPage(chatStates, terminalFrames));
  return { chatStates, terminalFrames };
}

const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2" };
function serve(out) {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const file = path.resolve(out, "." + decodeURIComponent(url.pathname) + (url.pathname.endsWith("/") ? "index.html" : ""));
    if (!file.startsWith(out + path.sep) || !existsSync(file)) { response.writeHead(404).end(); return; }
    response.writeHead(200, { "content-type": types[path.extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
  });
  server.listen(0, "127.0.0.1", () => console.log(`Serving the preview at http://127.0.0.1:${server.address().port}/ (Ctrl+C to stop)`));
}

if (isEntryPoint(import.meta.url)) {
  const out = path.join(root, "ui-preview");
  const { chatStates, terminalFrames } = build(out);
  console.log(`\nWrote ${chatStates.length} chat states (light and dark) and ${terminalFrames.length} terminal frames to ${path.join(out, "index.html")}`);
  if (process.argv.includes("--serve")) serve(out);
}
