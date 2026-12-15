import { createRequire } from "node:module";
import { parseSync } from "oxc-parser";
import * as path from "pathe";
import * as rolldown from "rolldown";
import { withBundleConcurrency } from "#/cli/bundler/bundle-concurrency";
import { createBundleLog } from "#/cli/bundler/bundle-log";
import { createLogLevelTreeshakeOptions } from "#/cli/bundler/bundle-log-level";
import {
  composeFunctionTreeshakeOptions,
  createUserTreeshakeOptions,
  FUNCTION_BUNDLE_COMMENT_OPTIONS,
} from "#/cli/bundler/function-treeshake";
import { resolveTSConfigWithFallback } from "#/cli/bundler/resolve-tsconfig";
import {
  createTsconfigPathsPlugin,
  type TsconfigLookupCache,
} from "#/cli/bundler/tsconfig-paths-plugin";
import { createVirtualEntry } from "#/cli/bundler/virtual-entry";
import { computeBundlerContextHash, withCache, type BundleCache } from "#/cli/cache/bundle-cache";
import { CLIError } from "#/cli/errors/errors";
import { reportWarning } from "#/cli/errors/warnings";
import { createHookFailures } from "#/cli/services/hook-failures";
import { logger, styles } from "#/cli/ui/logger";
import { HTTP_METHODS, type HttpMethodKey } from "#/parser/service/http-adapter/index";
import { getNodeBuiltinMessage, isNodeBuiltinImport } from "#/utils/node-builtins";
import type { LogLevel, TreeshakeOptions } from "#/configure/config/types";

const ADAPTER_BUNDLE_WARN_BYTES = 64 * 1024;
const ADAPTER_BUNDLE_ERROR_BYTES = 256 * 1024;
const nodeRequire = createRequire(import.meta.url);
const GRAPHQL_WEB_MODULE = nodeRequire.resolve("@0no-co/graphql.web");

export interface HttpAdapterBundleInput {
  name: string;
  sourceFile: string;
  methods: HttpMethodKey[];
  hasOutput: boolean;
}

export interface HttpAdapterBundleResult {
  /** Adapter name → bundled input JS string. */
  bundledInputs: Map<string, string>;
  /** Adapter name → bundled output JS string. Only populated when the adapter has an output. */
  bundledOutputs: Map<string, string>;
}

/**
 * Bundle each adapter's `input` (and `output`, if present) into a standalone
 * IIFE defining a global `transform(input)` entry point. `input` gets a
 * generated dispatcher that routes by `req.method`; `output` is used as is.
 * @param adapters - Detected adapters to bundle
 * @param baseDir - Directory the owning config's tsconfig is resolved against
 * @param cache - Optional bundle cache for skipping unchanged builds
 * @param bundleLogLevel - Controls which console calls are kept in bundled code
 * @param tsconfigCache - Optional tsconfig lookup cache shared across bundles in this CLI run
 * @param bundleTreeshake - Overrides how unused code is removed from bundled code
 * @returns Bundled scripts keyed by adapter name
 */
export async function bundleHttpAdapters(
  adapters: HttpAdapterBundleInput[],
  baseDir: string,
  cache?: BundleCache,
  bundleLogLevel: LogLevel = "DEBUG",
  tsconfigCache?: TsconfigLookupCache,
  bundleTreeshake?: TreeshakeOptions,
): Promise<HttpAdapterBundleResult> {
  if (adapters.length === 0) {
    return { bundledInputs: new Map(), bundledOutputs: new Map() };
  }

  logger.debug(
    `Bundling ${styles.highlight(adapters.length.toString())} files for ${styles.info('"http-adapter"')}`,
  );

  const tsconfig = await resolveTSConfigWithFallback(baseDir);

  // rolldown.build() is memory-intensive; cap parallelism like the other SDK bundlers.
  const tasks = adapters.flatMap((adapter) => {
    const kinds: Array<"input" | "output"> = adapter.hasOutput ? ["input", "output"] : ["input"];
    return kinds.map((kind) => ({ adapter, kind }));
  });
  const results = await withBundleConcurrency(tasks, ({ adapter, kind }) =>
    bundleAdapterScript(
      adapter,
      kind,
      tsconfig,
      cache,
      bundleLogLevel,
      tsconfigCache,
      bundleTreeshake,
    ),
  );

  const bundledInputs = new Map<string, string>();
  const bundledOutputs = new Map<string, string>();
  for (const [name, kind, code] of results) {
    if (kind === "input") {
      bundledInputs.set(name, code);
    } else {
      bundledOutputs.set(name, code);
    }
  }

  logger.debug(`${styles.success("Bundled")} ${styles.info('"http-adapter"')}`);

  return { bundledInputs, bundledOutputs };
}

async function bundleAdapterScript(
  adapter: HttpAdapterBundleInput,
  kind: "input" | "output",
  tsconfig: string | undefined,
  cache: BundleCache | undefined,
  bundleLogLevel: LogLevel = "DEBUG",
  tsconfigCache?: TsconfigLookupCache,
  bundleTreeshake?: TreeshakeOptions,
): Promise<[string, "input" | "output", string]> {
  const contextHash = computeBundlerContextHash({
    sourceFile: adapter.sourceFile,
    extraContext: kind === "input" ? adapter.methods.join(",") : "",
    tsconfig,
    inlineSourcemap: false,
    bundleLogLevel,
    bundleTreeshake,
    prefix: `${kind}:document-query-normalize-v1`,
  });

  const { code } = await withCache({
    cache,
    kind: kind === "input" ? "http-adapter-input" : "http-adapter-output",
    name: adapter.name,
    sourceFile: adapter.sourceFile,
    contextHash,
    async build(cachePlugins, trackDependency) {
      const absoluteSourcePath = path.resolve(adapter.sourceFile);
      const entryContent =
        kind === "input"
          ? buildInputEntry(absoluteSourcePath, adapter.methods, GRAPHQL_WEB_MODULE)
          : buildOutputEntry(absoluteSourcePath);
      const entry = createVirtualEntry(
        `http-adapter:${adapter.name}:${kind}`,
        entryContent,
        "js",
        absoluteSourcePath,
      );

      const hookFailures = createHookFailures();
      const rejectNodeImports: rolldown.Plugin = {
        name: "http-adapter-reject-node-imports",
        resolveId(source) {
          if (!isNodeBuiltinImport(source)) return null;
          hookFailures.record(
            CLIError({
              code: "HTTP_ADAPTER_NODE_IMPORT_UNSUPPORTED",
              message: `HTTP adapter "${adapter.name}": ${getNodeBuiltinMessage(source)}`,
              context: { name: adapter.name, specifier: source },
            }),
          );
          return { id: source, external: true };
        },
      };

      // Stub out `@tailor-platform/sdk` imports: only the brand matters at
      // build time, and the IIFE must not depend on external globals.
      const stubSdkImports: rolldown.Plugin = {
        name: "http-adapter-stub-sdk",
        resolveId(source) {
          if (source === "@tailor-platform/sdk" || source.startsWith("@tailor-platform/sdk/")) {
            return { id: "\0http-adapter-sdk-stub", moduleSideEffects: false };
          }
          return null;
        },
        load(id) {
          if (id === "\0http-adapter-sdk-stub") {
            return "export const createHttpAdapter = (cfg) => cfg;\nexport default { createHttpAdapter };\n";
          }
          return null;
        },
      };

      const plugins: rolldown.Plugin[] = [
        entry.plugin,
        rejectNodeImports,
        stubSdkImports,
        createTsconfigPathsPlugin({ onTsconfigRead: trackDependency, cache: tsconfigCache }),
        ...cachePlugins,
      ];

      const bundleLog = createBundleLog({ tsconfig });
      const buildOptions = {
        input: entry.input,
        write: false,
        output: {
          format: "iife",
          sourcemap: false,
          minify: true,
          comments: FUNCTION_BUNDLE_COMMENT_OPTIONS,
          codeSplitting: false,
        },
        tsconfig,
        plugins,
        // es2017 on purpose: async/await must survive downleveling so
        // rejectAsyncInBundle can reject it (lower targets rewrite it into
        // generator+Promise code that evades the check and breaks on Sobek).
        transform: { target: "es2017" },
        treeshake: composeFunctionTreeshakeOptions([
          createLogLevelTreeshakeOptions(bundleLogLevel),
          createUserTreeshakeOptions(bundleTreeshake),
        ]),
        ...bundleLog.options,
      } as rolldown.BuildOptions;
      const result = await hookFailures.run(() => rolldown.build(buildOptions));
      bundleLog.assertAllResolved();
      const bundled = result.output[0].code;

      const byteLength = Buffer.byteLength(bundled, "utf8");
      if (byteLength > ADAPTER_BUNDLE_ERROR_BYTES) {
        throw CLIError({
          code: "HTTP_ADAPTER_BUNDLE_TOO_LARGE",
          message: `HTTP adapter "${adapter.name}" ${kind} script is ${byteLength} bytes, exceeding the ${ADAPTER_BUNDLE_ERROR_BYTES} byte limit`,
          context: {
            name: adapter.name,
            kind,
            byteLength,
            limitBytes: ADAPTER_BUNDLE_ERROR_BYTES,
          },
        });
      }
      if (byteLength > ADAPTER_BUNDLE_WARN_BYTES) {
        reportWarning(
          {
            type: "httpAdapterBundleLarge",
            message: `HTTP adapter "${adapter.name}" ${kind} script is ${byteLength} bytes, larger than the recommended ${ADAPTER_BUNDLE_WARN_BYTES} byte limit`,
            context: {
              name: adapter.name,
              kind,
              file: adapter.sourceFile,
              byteLength,
              recommendedBytes: ADAPTER_BUNDLE_WARN_BYTES,
            },
          },
          { onceKey: `httpAdapterBundleLarge:${adapter.sourceFile}:${adapter.name}:${kind}` },
        );
      }

      // Load-time checks only see the handler functions; imported helpers can
      // still introduce async/await, so verify the whole bundle is synchronous.
      rejectAsyncInBundle(bundled, adapter.name, kind);

      return { code: bundled, packageRuntimeGlobals: {} };
    },
  });

  return [adapter.name, kind, code];
}

function buildInputEntry(
  absoluteSourcePath: string,
  methods: HttpMethodKey[],
  graphqlPrinterModule: string,
): string {
  const cases = methods
    .map((method) => {
      const result = `__adapter.input.${method}(req)`;
      const expression = `__normalizeHttpAdapterGraphQLRequest(${result})`;
      return `    case "${HTTP_METHODS[method]}": return ${expression};`;
    })
    .join("\n");
  const supported = methods.map((m) => HTTP_METHODS[m]).join(", ");
  const documentNormalizer = `import { print as __printHttpAdapterDocument } from ${JSON.stringify(graphqlPrinterModule)};
function __normalizeHttpAdapterGraphQLRequest(result) {
  if (!result || typeof result.query === "string") {
    return result;
  }
  return { ...result, query: __printHttpAdapterDocument(result.query) };
}
`;
  return `${documentNormalizer}import __adapter from ${JSON.stringify(absoluteSourcePath)};
globalThis.transform = function(req) {
  switch (req.method) {
${cases}
    default: throw new Error("HTTP adapter received unsupported method: " + req.method + " (supported: ${supported})");
  }
};
`;
}

function buildOutputEntry(absoluteSourcePath: string): string {
  return `import __adapter from ${JSON.stringify(absoluteSourcePath)};
globalThis.transform = __adapter.output;
`;
}

function rejectAsyncInBundle(code: string, adapterName: string, kind: "input" | "output"): void {
  // Use a fake filename so oxc treats this as a module. The bundle is already
  // minified IIFE; oxc parses it without complaint.
  const { program } = parseSync(`${adapterName}.${kind}.bundle.js`, code);

  let asyncFound = false;
  const stack: unknown[] = [program];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object") continue;
    const n = node as Record<string, unknown>;
    const type = typeof n.type === "string" ? n.type : "";
    if (type === "AwaitExpression") {
      asyncFound = true;
      break;
    }
    if (
      (type === "FunctionDeclaration" ||
        type === "FunctionExpression" ||
        type === "ArrowFunctionExpression") &&
      n.async === true
    ) {
      asyncFound = true;
      break;
    }
    if ((type === "ForOfStatement" || type === "ForStatement") && n.await === true) {
      asyncFound = true;
      break;
    }
    for (const key of Object.keys(n)) {
      const child = n[key];
      if (Array.isArray(child)) {
        for (const c of child) stack.push(c);
      } else if (child && typeof child === "object") {
        stack.push(child);
      }
    }
  }

  if (asyncFound) {
    throw CLIError({
      code: "HTTP_ADAPTER_ASYNC_UNSUPPORTED",
      message: `HTTP adapter "${adapterName}" ${kind} bundle contains async/await, which is unavailable in the gateway runtime.`,
      suggestion:
        "Check imported helper modules — even if your handler is synchronous, an async helper will fail at runtime.",
      context: { name: adapterName, kind },
    });
  }
}
