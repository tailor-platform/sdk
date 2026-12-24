import { readFileSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseJSON5 } from "confbox/json5";
import { transformSync } from "rolldown/utils";

export const TS_EXTENSIONS = [".ts", ".mts"];
export const JS_TO_TS = new Map([
  [".js", ".ts"],
  [".mjs", ".mts"],
]);
/** How a TypeScript file is transformed before it is loaded. */
export const TS_TRANSFORM_OPTIONS = {
  tsconfig: false,
  // A value import can run module initialization even if only used in a type.
  typescript: { onlyRemoveTypeImports: true },
};
export const KNOWN_EXTENSIONS = [".ts", ".tsx", ".mts", ".js", ".mjs", ".json"];

// --- tsconfig paths resolution ---

const tsconfigPathsCache = new Map();

function parseTsconfig(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return parseJSON5(text);
  }
}

// Walks the `extends` chain and returns the nearest-defined `baseUrl` (which
// may come from a different config than the one defining `paths`), the
// nearest-defined `paths` object (TypeScript replaces, not merges, inherited
// `paths` once a config defines its own), and the directory of the config
// that defines that `paths` object (the TS 5.0+ fallback base when no
// `baseUrl` is defined anywhere in the chain).
function resolveEffectiveConfig(configFilePath, content, visited) {
  if (visited.has(configFilePath)) return {};
  visited.add(configFilePath);

  const baseDir = dirname(configFilePath);
  const opts = content.compilerOptions ?? {};
  const ownBaseUrl =
    typeof opts.baseUrl === "string" ? resolvePath(baseDir, opts.baseUrl) : undefined;
  const ownRawPaths =
    opts.paths && typeof opts.paths === "object" && !Array.isArray(opts.paths)
      ? opts.paths
      : undefined;

  let inherited = {};
  const extendsField = content.extends;
  if (typeof extendsField === "string") {
    const base = resolvePath(baseDir, extendsField);
    const extendsPath = base.endsWith(".json") ? base : base + ".json";
    try {
      const sub = parseTsconfig(readFileSync(extendsPath, { encoding: "utf-8" }));
      inherited = resolveEffectiveConfig(extendsPath, sub, visited);
    } catch (e) {
      if (e?.code !== "ENOENT" && !(e instanceof SyntaxError)) throw e;
    }
  }

  return {
    baseUrl: ownBaseUrl ?? inherited.baseUrl,
    rawPaths: ownRawPaths ?? inherited.rawPaths,
    pathsBaseDir: ownRawPaths ? baseDir : inherited.pathsBaseDir,
  };
}

function collectPathsInto(out, configFilePath, content, visited) {
  const { baseUrl, rawPaths, pathsBaseDir } = resolveEffectiveConfig(
    configFilePath,
    content,
    visited,
  );
  if (!rawPaths) return;

  const absBase = baseUrl ?? pathsBaseDir ?? dirname(configFilePath);
  for (const [alias, targets] of Object.entries(rawPaths)) {
    if (!Array.isArray(targets)) continue;
    const normalized = targets
      .filter((t) => typeof t === "string")
      .map((t) => {
        const isWildcard = t.endsWith("/*");
        const resolved = resolvePath(absBase, isWildcard ? t.slice(0, -2) : t);
        return pathToFileURL(resolved).href + (isWildcard ? "/*" : "");
      });
    if (normalized.length === 0) continue;
    out[alias] = normalized;
  }
}

// cacheGeneration partitions the cache per import-nonce run, so a tsconfig
// edited between two in-process runs is re-read instead of served stale.
function loadTsconfigPaths(startDir, cacheGeneration) {
  const cacheKey = `${cacheGeneration}\u0000${startDir}`;
  if (tsconfigPathsCache.has(cacheKey)) return tsconfigPathsCache.get(cacheKey);

  const paths = Object.create(null);
  let dir = startDir;
  let prev = "";
  while (dir !== prev) {
    try {
      const configFilePath = join(dir, "tsconfig.json");
      const content = parseTsconfig(readFileSync(configFilePath, { encoding: "utf-8" }));
      collectPathsInto(paths, configFilePath, content, new Set());
      break;
    } catch (e) {
      if (e?.code !== "ENOENT" && !(e instanceof SyntaxError)) throw e;
      if (e instanceof SyntaxError) break;
    }
    prev = dir;
    dir = dirname(dir);
  }

  tsconfigPathsCache.set(cacheKey, paths);
  return paths;
}

function matchTsconfigPaths(specifier, paths) {
  if (paths[specifier]?.length > 0) {
    return paths[specifier];
  }
  const wildcardEntries = Object.entries(paths)
    .filter(([alias]) => alias.endsWith("/*"))
    .toSorted((a, b) => b[0].length - a[0].length);
  for (const [alias, targets] of wildcardEntries) {
    const prefix = alias.slice(0, -2);
    if (specifier.startsWith(prefix + "/")) {
      const rest = specifier.slice(prefix.length + 1);
      return targets.map((t) => (t.endsWith("/*") ? t.slice(0, -2) + "/" + rest : t));
    }
  }
  return null;
}

function tryResolveWithExtensionsSync(base, context, nextResolve) {
  if (!TS_EXTENSIONS.some((ext) => base.endsWith(ext))) {
    for (const ext of TS_EXTENSIONS) {
      for (const suffix of ["", "/index"]) {
        try {
          return nextResolve(base + suffix + ext, context);
        } catch (e) {
          if (e?.code !== "ERR_MODULE_NOT_FOUND") throw e;
        }
      }
    }
  }
  try {
    return nextResolve(base, context);
  } catch (e) {
    const code = e?.code;
    if (code !== "ERR_MODULE_NOT_FOUND" && code !== "ERR_UNSUPPORTED_DIR_IMPORT") throw e;
  }
  return null;
}

// --- import-nonce propagation ---

const IMPORT_NONCE_PARAM = "tailorImportNonce";

// Carries a parent's cache-busting nonce onto project-local resolutions, so a
// nonce'd entry module gets a fresh evaluation of its whole project subgraph.
// Bare specifiers are left alone: node_modules packages (and workspace-linked
// ones resolving outside node_modules) must stay singletons.
function propagateImportNonce(resolved, parentURL) {
  if (!resolved?.url?.startsWith("file:")) return resolved;
  if (!parentURL?.startsWith("file:")) return resolved;
  const nonce = new URL(parentURL).searchParams.get(IMPORT_NONCE_PARAM);
  if (!nonce) return resolved;
  const url = new URL(resolved.url);
  if (url.searchParams.has(IMPORT_NONCE_PARAM) || url.pathname.includes("/node_modules/")) {
    return resolved;
  }
  url.searchParams.set(IMPORT_NONCE_PARAM, nonce);
  return { ...resolved, url: url.href };
}

function isProjectLocalSpecifier(specifier) {
  return (
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("file:") ||
    specifier.startsWith("#")
  );
}

// --- module hooks ---

// Sync hooks for module.registerHooks() (Node >= 22.15.0). Node < 22.18.0 crashes
// on require() of scheme-only builtins (node:sqlite, node:test, node:sea) once both
// resolve and load are registered — nodejs/node#58607, fixed by nodejs/node#58612.
export function resolveSync(specifier, context, nextResolve) {
  const { parentURL } = context;
  const resolved = resolveTsSync(specifier, context, nextResolve);
  return isProjectLocalSpecifier(specifier) ? propagateImportNonce(resolved, parentURL) : resolved;
}

function resolveTsSync(specifier, context, nextResolve) {
  const { parentURL } = context;
  try {
    return nextResolve(specifier, context);
  } catch (err) {
    if (err.code !== "ERR_MODULE_NOT_FOUND" && err.code !== "ERR_UNSUPPORTED_DIR_IMPORT") throw err;

    if (
      err.code === "ERR_UNSUPPORTED_DIR_IMPORT" &&
      (specifier.startsWith(".") || specifier.startsWith("/"))
    ) {
      for (const ext of TS_EXTENSIONS) {
        try {
          return nextResolve(specifier + "/index" + ext, context);
        } catch (e) {
          if (e?.code !== "ERR_MODULE_NOT_FOUND") throw e;
        }
      }
      throw err;
    }

    if (!specifier.startsWith(".") && !specifier.startsWith("/")) {
      // Non-relative: try tsconfig path aliases
      if (parentURL?.startsWith("file://")) {
        const parentParsed = new URL(parentURL);
        const parentNonce = parentParsed.searchParams.get(IMPORT_NONCE_PARAM) ?? "";
        parentParsed.search = "";
        parentParsed.hash = "";
        const parentDir = dirname(fileURLToPath(parentParsed));
        const tsconfigPaths = loadTsconfigPaths(parentDir, parentNonce);
        const candidates = matchTsconfigPaths(specifier, tsconfigPaths);
        if (candidates) {
          for (const candidate of candidates) {
            const result = tryResolveWithExtensionsSync(candidate, context, nextResolve);
            if (result) return propagateImportNonce(result, parentURL);
          }
        }
      }
      throw err;
    }

    const lastSegment = specifier.split("/").pop() ?? "";
    if (!KNOWN_EXTENSIONS.some((ext) => lastSegment.endsWith(ext))) {
      for (const ext of TS_EXTENSIONS) {
        try {
          return nextResolve(specifier + ext, context);
        } catch (e) {
          if (e?.code !== "ERR_MODULE_NOT_FOUND") throw e;
        }
      }
    }

    for (const [jsExt, tsExt] of JS_TO_TS) {
      if (specifier.endsWith(jsExt)) {
        try {
          return nextResolve(specifier.slice(0, -jsExt.length) + tsExt, context);
        } catch (e) {
          if (e?.code !== "ERR_MODULE_NOT_FOUND") throw e;
        }
      }
    }

    throw err;
  }
}

export function loadSync(url, context, nextLoad) {
  if (url.startsWith("file:")) {
    const parsedUrl = new URL(url);
    if (
      TS_EXTENSIONS.some((ext) => parsedUrl.pathname.endsWith(ext)) &&
      !parsedUrl.pathname.endsWith(".d.ts") &&
      !parsedUrl.pathname.endsWith(".d.mts")
    ) {
      parsedUrl.search = "";
      parsedUrl.hash = "";
      const filePath = fileURLToPath(parsedUrl);
      const source = readFileSync(filePath, { encoding: "utf-8" });
      const { code, errors, map } = transformSync(filePath, source, {
        ...TS_TRANSFORM_OPTIONS,
        sourcemap: process.sourceMapsEnabled,
      });
      const error = errors.at(0);
      if (error) {
        // oxlint-disable-next-line typescript/only-throw-error -- The CLI and Vitest recognize plain diagnostics and handle user-thrown Errors separately.
        throw {
          code: "InvalidSyntax",
          filename: filePath,
          startLine: error.loc?.line,
          message: error.message.split("\n", 1)[0].replace(/^\[\w+\] /, ""),
        };
      }
      let output = `${code}\n//# sourceURL=${url}`;
      if (map) {
        const data = JSON.stringify({
          ...map,
          sources: [parsedUrl.href],
          sourcesContent: undefined,
        });
        const dataUrl = `data:application/json;base64,${Buffer.from(data).toString("base64")}`;
        output += `\n//# sourceMappingURL=${dataUrl}`;
      }
      return { format: "module", shortCircuit: true, source: output };
    }
  }
  return nextLoad(url, context);
}
