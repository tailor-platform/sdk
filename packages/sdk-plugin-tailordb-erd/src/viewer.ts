import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { relationKindByType } from "@tailor-platform/sdk/cli";
import { followHostThemeScript, studioThemeCss } from "@tailor-platform/shared/studio-theme";
import {
  viewerScriptFallback,
  viewerScriptMarker,
  viewerScriptTag,
} from "@tailor-platform/shared/viewer-scripts";
import * as path from "pathe";
import type { TailorDbErdSchema } from "./types";

const STYLES_LINK = '<link rel="stylesheet" href="./styles.css" />';
const APP_SCRIPT = '<script src="./app.js" type="module"></script>';

export interface WriteViewerDistOptions {
  schema: TailorDbErdSchema;
  distDir: string;
}

export interface BuildViewerHtmlOptions {
  schema: TailorDbErdSchema;
  currentSchema?: TailorDbErdSchema;
  diff?: unknown;
  title?: string;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function assetDirCandidates(): string[] {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return [path.join(currentDir, "viewer-assets")];
}

// Embed data as JSON (not executable JS) so it is both consumed by the viewer
// and trivially extractable by external tooling. Escape "<" so a value like
// "</script>" cannot terminate the data <script> element early; JSON.parse
// restores the original characters.
function jsonDataBlock(id: string, value: unknown): string {
  const json = JSON.stringify(value).replaceAll("<", "\\u003c");
  return `<script type="application/json" id="${id}">${json}</script>`;
}

/**
 * Resolve the packaged ERD viewer asset directory.
 * @returns Absolute path to the viewer asset directory.
 */
function resolveViewerAssetsDir(): string {
  for (const candidate of assetDirCandidates()) {
    if (fs.existsSync(path.join(candidate, "index.html"))) {
      return candidate;
    }
  }

  throw new Error(`ERD viewer assets not found. Checked: ${assetDirCandidates().join(", ")}`);
}

/**
 * Build the self-contained ERD viewer HTML document. CSS, JS, and the schema
 * are inlined as separately extractable blocks: a `<style>` element, a
 * `<script type="module" data-tailor-viewer>`, and a `<script
 * type="application/json" id="erd-schema">` data block. This renders without
 * any sibling asset files and lets external tooling (including the ERD diff
 * command) pull out the schema via `JSON.parse`. A fallback `<img>` after the
 * scripts runs them when the page was inserted without running them.
 * @param options - Viewer build options.
 * @returns The self-contained HTML document.
 */
export function buildViewerHtml(options: BuildViewerHtmlOptions): string {
  const assetsDir = resolveViewerAssetsDir();
  const html = fs.readFileSync(path.join(assetsDir, "index.html"), "utf8");
  const css = fs.readFileSync(path.join(assetsDir, "styles.css"), "utf8");
  const appJs = fs.readFileSync(path.join(assetsDir, "app.js"), "utf8");

  if (!html.includes(STYLES_LINK) || !html.includes(APP_SCRIPT)) {
    throw new Error("ERD viewer index.html is missing expected asset references for inlining.");
  }

  const dataBlocks = [
    jsonDataBlock("erd-schema", options.schema),
    jsonDataBlock("erd-relation-kinds", relationKindByType),
    ...(options.currentSchema === undefined
      ? []
      : [jsonDataBlock("erd-current-schema", options.currentSchema)]),
    ...(options.diff === undefined ? [] : [jsonDataBlock("erd-diff", options.diff)]),
  ].join("\n    ");
  // Escape any "</script" in the inlined module so it cannot terminate the
  // <script> element early. "<\/script" is equivalent JS (\/ === /).
  const safeAppJs = appJs.replace(/<\/script/gi, "<\\/script");
  const inlineScript = `${viewerScriptTag("module")}\n${safeAppJs}\n</script>`;

  return html
    .replace(
      "<title>TailorDB ERD</title>",
      () => `<title>${escapeHtml(options.title ?? "TailorDB ERD")}</title>`,
    )
    .replace(
      STYLES_LINK,
      () =>
        `<style>\n${studioThemeCss}\n${css}\n</style>\n    ${viewerScriptTag()}${viewerScriptMarker}${followHostThemeScript}</script>`,
    )
    .replace(APP_SCRIPT, () => `${dataBlocks}\n    ${inlineScript}\n    ${viewerScriptFallback}`);
}

/**
 * Write the self-contained TailorDB ERD viewer to `<distDir>/index.html`.
 * @param options - Viewer dist write options.
 */
export function writeViewerDist(options: WriteViewerDistOptions): void {
  fs.rmSync(options.distDir, { recursive: true, force: true });
  fs.mkdirSync(options.distDir, { recursive: true });
  fs.writeFileSync(
    path.join(options.distDir, "index.html"),
    buildViewerHtml({ schema: options.schema }),
    "utf8",
  );
}
