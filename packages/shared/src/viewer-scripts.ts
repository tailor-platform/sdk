/**
 * Opening tag of a viewer script that {@link viewerScriptFallback} re-creates.
 * @param type - The script's `type`, such as `module`; omit for a classic script
 * @returns The `<script>` start tag
 */
export function viewerScriptTag(type?: string): string {
  return type === undefined
    ? "<script data-tailor-viewer>"
    : `<script type="${type}" data-tailor-viewer>`;
}

/** Statement the first viewer script runs, so {@link viewerScriptFallback} knows the scripts ran. */
export const viewerScriptMarker = 'document.documentElement.dataset.tailorViewerBooted = "1";';

/**
 * Re-creates the tagged viewer scripts, in document order, on a page that inserted the viewer
 * without running its `<script>` elements, as GitHub's pull request artifact preview does.
 * Place it after the scripts, at the end of `<body>`.
 */
export const viewerScriptFallback =
  '<img src="data:," alt="" hidden onerror="' +
  "if (!document.documentElement.dataset.tailorViewerBooted) {" +
  "for (const source of document.querySelectorAll('script[data-tailor-viewer]')) {" +
  "const script = document.createElement('script');" +
  "if (source.type === 'module') script.type = 'module';" +
  "script.textContent = source.textContent;" +
  "document.body.appendChild(script);" +
  "}}" +
  '">';

/**
 * The script elements of a self-contained viewer page, which run whether or not the page that
 * shows it runs `<script>` elements.
 * @param scripts - Script sources
 * @param scripts.classic - Classic script for `<head>`, such as one that applies the host theme
 * @param scripts.module - The viewer's module
 * @returns `head`, the classic script, which also marks the scripts as run; `body`, for the end of
 * `<body>`: the module, then {@link viewerScriptFallback}
 */
export function viewerScriptElements(scripts: { classic: string; module: string }): {
  head: string;
  body: string;
} {
  // "<\/script" is equivalent JS (\/ === /) that cannot end the element early.
  const module = scripts.module.replace(/<\/(script)/gi, "<\\/$1");
  return {
    head: `${viewerScriptTag()}${viewerScriptMarker}${scripts.classic}</script>`,
    body: `${viewerScriptTag("module")}\n${module}\n</script>\n    ${viewerScriptFallback}`,
  };
}
