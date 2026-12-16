import { readFile } from "node:fs/promises";
import { join } from "node:path";

export interface ViewerAssets {
  html: string;
  script: string;
  style: string;
}

/** Read the viewer once at startup. Requests can only select one of these three assets. */
export async function loadViewerAssets(directory: string): Promise<ViewerAssets> {
  const read = (file: string) => readFile(join(directory, file), "utf8");
  const [html, script, style] = await Promise.all([read("index.html"), read("viewer.js"), read("viewer.css")]);
  return { html, script, style };
}

export function viewerAsset(assets: ViewerAssets, url: string | undefined) {
  switch (url) {
    case "/watch/": return { type: "text/html", body: assets.html };
    case "/watch/viewer.js": return { type: "text/javascript", body: assets.script };
    case "/watch/viewer.css": return { type: "text/css", body: assets.style };
  }
}
