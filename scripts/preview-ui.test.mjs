import { describe, expect, it } from "vitest";
import { ansiToHtml, chatPage, indexPage, run } from "./preview-ui.mjs";

describe("preview-ui", () => {
  it("runs node from a path with a space, and an argument with one", () => {
    // On Windows node is usually in "C:\\Program Files".
    expect(() => run(process.execPath, ["-e", "process.exit(process.argv[1] === 'a b' ? 0 : 1)", "a b"])).not.toThrow();
  });

  it("turns colour codes into spans and escapes the text", () => {
    const html = ansiToHtml("\x1b[1m\x1b[38;2;65;130;255m<b>\x1b[0m & \x1b[2mdim\x1b[22m");
    expect(html).toContain('<span style="color:rgb(65,130,255);font-weight:700">&lt;b&gt;</span>');
    expect(html).toContain(" &amp; ");
    expect(html).toContain('<span style="opacity:.55">dim</span>');
  });

  it("gives a chat page the theme's variables and replays the state without the CSP", () => {
    const html = '<html lang="en"><head><meta http-equiv="Content-Security-Policy" content="x"></head><body data-x="1"><script nonce="n" src="chat.js"></script></body></html>';
    const page = chatPage(html, { type: "state", text: "</script>$&" }, "light");
    expect(page).not.toContain("Content-Security-Policy");
    expect(page).toContain("--vscode-sideBar-background: #f8f8f8;");
    expect(page).toContain('class="vscode-light"');
    expect(page).toContain('"text":"\\u003c/script>$&"');
  });

  it("indexes chat states at sidebar widths and terminal frames by width", () => {
    const page = indexPage(["host-busy"], ["hosted-44", "hosted-100"]);
    expect(page).toContain('src="chat/host-busy-dark.html" width="300"');
    expect(page).toContain('<figcaption>300px · light</figcaption><iframe src="chat/host-busy-light.html" width="300"');
    expect(page).toContain('<a href="terminal/hosted-100.html">100 columns</a> · <a href="terminal/hosted-44.html">44 columns</a>');
  });
});
