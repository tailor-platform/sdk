import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { followHostThemeScript, studioThemeCss } from "@tailor-platform/shared/studio-theme";
import { viewerScriptElements } from "@tailor-platform/shared/viewer-scripts";
import * as path from "pathe";
import { GRAPH_ELEMENT_ID, OPTIONS_ELEMENT_ID } from "../viewer/embedded-ids";
import type { AppGraph } from "@tailor-platform/sdk/cli";

const STYLES_LINK = '<link rel="stylesheet" href="./styles.css" />';
const VIEWER_SCRIPT = '<script src="./viewer.js" type="module"></script>';

function blockPattern(id: string): RegExp {
  return new RegExp(`<script type="application/json" id="${id}">([\\s\\S]*?)</script>`);
}

/** Settings the host passes to the viewer. */
export interface ViewerOptions {
  /**
   * `dataFlow`: show the data flow of one table at a time instead of the overview. `both`: show
   * the overview, and the data flow when the URL hash holds its state, with links between them,
   * for a page with no host that has a Data flow tab.
   */
  view?: "dataFlow" | "both";
  /**
   * URL of the Data flow tab that overview cards link to; without it, cards are not links. Ignored
   * with `view: "both"`, where cards open the data flow in the same page.
   */
  dataFlowHref?: string;
  /** URL of the ERD tab that a table links to; without it, tables have no ERD link. */
  erdHref?: string;
}

/** Contents of the built viewer: the HTML template, its stylesheet, and the browser bundle. */
export interface ViewerAssets {
  html: string;
  css: string;
  js: string;
}

// Escape "<" so a value like "</script>" cannot terminate the data element
// early; JSON.parse restores the original characters.
function dataBlock(id: string, value: unknown): string {
  return `<script type="application/json" id="${id}">${JSON.stringify(value).replaceAll("<", "\\u003c")}</script>\n    `;
}

function readEmbedded<T>(html: string, id: string): T | undefined {
  const match = blockPattern(id).exec(html);
  return match?.[1] === undefined ? undefined : (JSON.parse(match[1]) as T);
}

function readBuiltAssets(): ViewerAssets {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "viewer-assets");
  if (!fs.existsSync(path.join(dir, "viewer.js"))) {
    throw new Error(`Architecture viewer assets not found at ${dir}. Build the package first.`);
  }
  const read = (file: string) => fs.readFileSync(path.join(dir, file), "utf8");
  return { html: read("index.html"), css: read("styles.css"), js: read("viewer.js") };
}

/**
 * Build the self-contained architecture viewer HTML document. CSS and JS are
 * inlined, the JS also runs where a page inserts the document without running
 * its `<script>` elements, and the graph is embedded as a JSON data block that
 * {@link extractEmbeddedGraph} reads back.
 * @param graph - Graph to embed; when undefined, the viewer fetches `/graph.json` instead.
 * @param assets - Viewer assets; defaults to the ones built into the package.
 * @param options - Settings from the host, embedded next to the graph.
 * @returns The self-contained HTML document.
 */
export function renderViewerHtml(
  graph: AppGraph | undefined,
  assets: ViewerAssets = readBuiltAssets(),
  options: ViewerOptions = {},
): string {
  if (!assets.html.includes(STYLES_LINK) || !assets.html.includes(VIEWER_SCRIPT)) {
    throw new Error("Architecture viewer index.html is missing expected asset references.");
  }

  const blocks =
    (graph === undefined ? "" : dataBlock(GRAPH_ELEMENT_ID, graph)) +
    (Object.keys(options).length === 0 ? "" : dataBlock(OPTIONS_ELEMENT_ID, options));
  const scripts = viewerScriptElements({ classic: followHostThemeScript, module: assets.js });

  return assets.html
    .replace(
      STYLES_LINK,
      () => `<style>\n${studioThemeCss}\n${assets.css}\n</style>\n    ${scripts.head}`,
    )
    .replace(VIEWER_SCRIPT, () => `${blocks}${scripts.body}`);
}

/**
 * Read the graph embedded in a viewer HTML document.
 * @param html - HTML produced by {@link renderViewerHtml}.
 * @returns The embedded graph, or undefined when the document embeds none.
 */
export function extractEmbeddedGraph(html: string): AppGraph | undefined {
  return readEmbedded<AppGraph>(html, GRAPH_ELEMENT_ID);
}

/**
 * Read the host settings embedded in a viewer HTML document.
 * @param html - HTML produced by {@link renderViewerHtml}.
 * @returns The embedded settings, or undefined when the document embeds none.
 */
export function extractViewerOptions(html: string): ViewerOptions | undefined {
  return readEmbedded<ViewerOptions>(html, OPTIONS_ELEMENT_ID);
}
