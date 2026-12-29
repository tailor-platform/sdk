import * as path from "pathe";
import * as rolldown from "rolldown";
import { createBundleLog } from "#/cli/bundler/bundle-log";
import { createLogLevelTreeshakeOptions } from "#/cli/bundler/bundle-log-level";
import { createCliEntryExternalPlugin } from "#/cli/bundler/cli-entry-external";
import {
  assertPackageRuntimeGlobalsAllowed,
  checkForbiddenRuntimeGlobals,
} from "#/cli/bundler/forbidden-runtime-globals";
import {
  composeFunctionTreeshakeOptions,
  createUserTreeshakeOptions,
  FUNCTION_BUNDLE_COMMENT_OPTIONS,
} from "#/cli/bundler/function-treeshake";
import {
  createPlatformBundleDefinePlugin,
  type BundledRepresentations,
} from "#/cli/bundler/platform-bundle-plugin";
import {
  createSdkBuilderPurePlugin,
  type SdkBuilderAnnotationCache,
} from "#/cli/bundler/sdk-builder-pure-plugin";
import { chunkCodeWithSourcemap, type ProjectSourcesFilter } from "#/cli/bundler/sourcemap-sources";
import {
  createTsconfigPathsPlugin,
  type TsconfigLookupCache,
} from "#/cli/bundler/tsconfig-paths-plugin";
import { createUnmappedSourcesPlugin } from "#/cli/bundler/unmapped-sources-plugin";
import { createVirtualEntry } from "#/cli/bundler/virtual-entry";
import { computeBundlerContextHash, withCache, type BundleCache } from "#/cli/cache/bundle-cache";
import { createHookFailures, type HookFailures } from "#/cli/services/hook-failures";
import { serializeStartContext, type StartContext } from "#/cli/services/workflow/start-context";
import { createStartTransformPlugin } from "#/cli/services/workflow/start-transformer";
import type { AllowedRuntimeGlobals, LogLevel, TreeshakeOptions } from "#/configure/config/types";
import type { EffectiveDateDefault, EffectiveDecimalDefault } from "#/runtime/types";

/**
 * Bundle settings shared by every function built in one CLI run
 */
export interface FunctionBundleSettings {
  /** Start context for workflow/job transformations */
  startContext?: StartContext | undefined;
  /** Optional bundle cache for skipping unchanged builds */
  cache?: BundleCache | undefined;
  /** Whether to enable inline sourcemaps */
  inlineSourcemap?: boolean | undefined;
  /** Whether inline sourcemaps embed the source text of installed packages */
  inlineSourcemapDependencySources?: boolean | string[] | undefined;
  /** Which of the project's own sources keep their text in inline sourcemaps */
  inlineSourcemapProjectSources?: ProjectSourcesFilter | undefined;
  /** Files left out of inline sourcemaps, so an edit that does not change their code leaves the bundle as it was */
  unmappedSources?: readonly string[] | undefined;
  /** Controls which console calls are kept in bundled code */
  bundleLogLevel?: LogLevel | undefined;
  /** Overrides how unused code is removed from bundled code */
  bundleTreeshake?: TreeshakeOptions | undefined;
  /** Globals each installed package may reference */
  allowedRuntimeGlobals?: AllowedRuntimeGlobals | undefined;
  /** Optional tsconfig lookup cache shared across bundles in this CLI run */
  tsconfigCache?: TsconfigLookupCache | undefined;
  /** Optional SDK builder annotation results shared across bundles in this CLI run */
  sdkBuilderAnnotationCache?: SdkBuilderAnnotationCache | undefined;
  /** Representation applied to `t` date fields that omit `as` */
  dateDefault?: EffectiveDateDefault | undefined;
  /** Representation applied to `t.decimal()` fields that omit `as` */
  decimalDefault?: EffectiveDecimalDefault | undefined;
  /** Whether `kyselyTypePlugin` is configured with `temporal: true`, which the bundled `getDB` follows */
  kyselyTemporal?: boolean | undefined;
  /** Whether `kyselyTypePlugin` is configured with `decimal: true`, which the bundled `getDB` follows */
  kyselyDecimal?: boolean | undefined;
}

interface RuntimeGlobalsCheck {
  /** Names the function in error messages */
  label: string;
  /** Globals each installed package may reference */
  allowed?: AllowedRuntimeGlobals | undefined;
}

/**
 * Options for bundling one function
 */
export interface BuildFunctionBundleOptions extends FunctionBundleSettings {
  /** Function kind, used for the cache key and the entry module ID */
  kind: "resolver" | "executor" | "workflow-job" | "auth-hook";
  /** Namespace the function name is unique within, if any */
  namespace?: string | undefined;
  /** Function name */
  name: string;
  /** File the entry imports the function from */
  sourceFile: string;
  /** tsconfig resolved for the owning config */
  tsconfig: string | undefined;
  /** Generates the entry module source. The source is part of the cache key, so this also runs on a cache hit and must have no side effects */
  entry: (absoluteSourcePath: string) => string;
  /** Creates the plugins that rewrite the function's sources before path resolution; defaults to the start transform */
  createTransformPlugins?:
    | ((hookFailures: HookFailures) => (rolldown.Plugin | undefined)[])
    | undefined;
  /** Value representations whose conversion code the bundle keeps */
  representations?: BundledRepresentations | undefined;
  /** Expressions replaced with constants while bundling */
  define?: Record<string, string> | undefined;
  /** Rejects Node-only globals in the bundle */
  runtimeGlobals: RuntimeGlobalsCheck;
}

/**
 * Bundle one function entry with rolldown, restoring it from the bundle cache
 * when nothing it depends on changed.
 * @param options - Bundle options
 * @returns Bundled code
 */
export async function buildFunctionBundle(options: BuildFunctionBundleOptions): Promise<string> {
  const {
    kind,
    namespace,
    name,
    sourceFile,
    tsconfig,
    entry,
    createTransformPlugins,
    representations,
    define,
    runtimeGlobals,
    startContext,
    cache,
    inlineSourcemap,
    inlineSourcemapDependencySources,
    inlineSourcemapProjectSources,
    unmappedSources = [],
    bundleLogLevel = "DEBUG",
    bundleTreeshake,
    tsconfigCache,
    sdkBuilderAnnotationCache,
    dateDefault = "legacy",
    decimalDefault = "legacy",
    kyselyTemporal = false,
    kyselyDecimal = false,
  } = options;

  const absoluteSourcePath = path.resolve(sourceFile);
  const entrySource = entry(absoluteSourcePath);
  const contextHash = computeBundlerContextHash({
    sourceFile,
    // The entry and the plugins fold in config values that live outside every
    // source file, so a cached bundle would otherwise survive a change to them.
    // Encoded as a tuple rather than joined, so no separator has to be a
    // character no value can contain.
    extraContext: JSON.stringify([
      serializeStartContext(startContext),
      entrySource,
      dateDefault,
      decimalDefault,
      kyselyTemporal,
      kyselyDecimal,
      unmappedSources,
    ]),
    tsconfig,
    inlineSourcemap,
    inlineSourcemapDependencySources,
    inlineSourcemapProjectSources,
    bundleLogLevel,
    bundleTreeshake,
  });

  const { code, packageRuntimeGlobals } = await withCache({
    cache,
    kind,
    namespace,
    name,
    sourceFile,
    contextHash,
    async build(cachePlugins, trackDependency) {
      const virtualEntry = createVirtualEntry(
        `${kind}:${name}`,
        entrySource,
        "js",
        absoluteSourcePath,
      );
      const hookFailures = createHookFailures();
      const plugins: rolldown.InputOptions["plugins"] = [
        createCliEntryExternalPlugin(hookFailures),
        virtualEntry.plugin,
        ...(createTransformPlugins?.(hookFailures) ?? [
          createStartTransformPlugin(startContext, hookFailures),
        ]),
        createTsconfigPathsPlugin({ onTsconfigRead: trackDependency, cache: tsconfigCache }),
        createPlatformBundleDefinePlugin(representations, {
          dateDefault,
          decimalDefault,
          kyselyTemporal,
          kyselyDecimal,
        }),
        createSdkBuilderPurePlugin(sdkBuilderAnnotationCache),
        createUnmappedSourcesPlugin(unmappedSources),
        ...cachePlugins,
      ];

      const bundleLog = createBundleLog({ tsconfig });
      const buildOptions = {
        input: virtualEntry.input,
        write: false,
        output: {
          format: "esm",
          sourcemap: true,
          minify: inlineSourcemap
            ? {
                mangle: {
                  keepNames: true,
                },
              }
            : true,
          comments: FUNCTION_BUNDLE_COMMENT_OPTIONS,
          codeSplitting: false,
        },
        tsconfig,
        plugins,
        ...(define && { transform: { define } }),
        treeshake: composeFunctionTreeshakeOptions([
          createLogLevelTreeshakeOptions(bundleLogLevel),
          createUserTreeshakeOptions(bundleTreeshake),
        ]),
        ...bundleLog.options,
      } as rolldown.BuildOptions;
      const result = await hookFailures.run(() => rolldown.build(buildOptions));
      const [chunk] = result.output;
      bundleLog.assertAllResolved(chunk);

      return {
        code: chunkCodeWithSourcemap({
          chunk,
          inlineSourcemap: inlineSourcemap ?? false,
          dependencySources: inlineSourcemapDependencySources ?? false,
          projectSources: inlineSourcemapProjectSources,
        }),
        packageRuntimeGlobals: checkForbiddenRuntimeGlobals(chunk, runtimeGlobals.label),
      };
    },
  });
  assertPackageRuntimeGlobalsAllowed(
    packageRuntimeGlobals,
    runtimeGlobals.label,
    runtimeGlobals.allowed,
  );

  return code;
}
