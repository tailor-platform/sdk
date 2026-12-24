import * as globals from "globals";

type GlobalsShape = {
  builtin?: Record<string, boolean> | undefined;
  "shared-node-browser"?: Record<string, boolean> | undefined;
  node?: Record<string, boolean> | undefined;
};

const globalsMap: GlobalsShape =
  (globals as unknown as { default?: GlobalsShape | undefined }).default ?? globals;

/**
 * Globals that free variable detection takes as defined at runtime.
 * The Tailor Platform runtime lacks those in {@link GLOBALS_MISSING_ON_PLATFORM}.
 *
 * Combines globals.builtin (ECMAScript language builtins) and
 * globals['shared-node-browser'] (shared runtime globals like
 * console, fetch, setTimeout, etc.) from the `globals` npm package.
 */
export const ES_BUILTINS = new Set([
  ...Object.keys(globalsMap.builtin ?? {}),
  ...Object.keys(globalsMap["shared-node-browser"] ?? {}),
]);

/** Names in {@link ES_BUILTINS} that the Tailor Platform runtime does not define. */
const GLOBALS_MISSING_ON_PLATFORM = new Set([
  "BroadcastChannel",
  "CloseEvent",
  "CustomEvent",
  "ErrorEvent",
  "localStorage",
  "MessageEvent",
  "Navigator",
  "performance",
  "PerformanceObserver",
  "PerformanceObserverEntryList",
  "PerformanceResourceTiming",
  "QuotaExceededError",
  "sessionStorage",
  "Storage",
  "WebAssembly",
  "WebSocket",
]);

/**
 * Globals of a script that the Tailor Platform evaluates apart from its file, such as an executor
 * trigger's `condition`: {@link ES_BUILTINS} corrected to what the runtime defines, without its
 * empty `Deno`.
 */
export const PLATFORM_SCRIPT_GLOBALS: ReadonlySet<string> = new Set([
  ...ES_BUILTINS.difference(GLOBALS_MISSING_ON_PLATFORM),
  "EventSource",
  "FileReader",
  "ImageData",
  "self",
]);

/**
 * Node-only ambient globals (`process`, `Buffer`, `require`, `setImmediate`,
 * etc.) that `@types/node` puts in the global scope but that are absent from
 * `ES_BUILTINS`, so the Tailor Platform runtime never defines them. Sourced
 * from the same `globals` package as `ES_BUILTINS` instead of a hand-curated
 * list, so a newly recognized Node-only global can't be silently omitted.
 */
export const NODE_ONLY_GLOBALS = new Set(
  Object.keys(globalsMap.node ?? {}).filter((name) => !ES_BUILTINS.has(name)),
);
