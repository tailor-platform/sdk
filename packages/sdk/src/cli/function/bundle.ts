/**
 * Bundler for the function run command
 *
 * Bundles a single function file for server-side execution.
 * Generates an entry file based on the detected function type and bundles
 * with rolldown, following the same patterns as the existing bundlers.
 */

import * as fs from "node:fs";
import * as path from "pathe";
import * as rolldown from "rolldown";
import { createBundleLog } from "#/cli/bundler/bundle-log";
import { createLogLevelTreeshakeOptions } from "#/cli/bundler/bundle-log-level";
import { createCliEntryExternalPlugin } from "#/cli/bundler/cli-entry-external";
import { getDistDir } from "#/cli/bundler/dist-dir";
import {
  composeFunctionTreeshakeOptions,
  createUserTreeshakeOptions,
  FUNCTION_BUNDLE_COMMENT_OPTIONS,
} from "#/cli/bundler/function-treeshake";
import { createPlatformBundleDefinePlugin } from "#/cli/bundler/platform-bundle-plugin";
import { resolveTSConfigWithFallback } from "#/cli/bundler/resolve-tsconfig";
import {
  buildResolverResultSerialization,
  buildResolverValidatedInputExpr,
  INVOKER_EXPR,
  resolverRepresentations,
} from "#/cli/bundler/runtime-exprs";
import { createSdkBuilderPurePlugin } from "#/cli/bundler/sdk-builder-pure-plugin";
import { chunkCodeWithSourcemap } from "#/cli/bundler/sourcemap-sources";
import { createTsconfigPathsPlugin } from "#/cli/bundler/tsconfig-paths-plugin";
import { createGeneratedEntryResolverPlugin } from "#/cli/bundler/virtual-entry";
import { createHookFailures } from "#/cli/services/hook-failures";
import { assertDefined } from "#/utils/assert";
import ml from "#/utils/multiline";
import type { FunctionBundleSettings } from "#/cli/services/function-bundle";
import type { EffectiveDateDefault, EffectiveDecimalDefault } from "#/runtime/types";
import type { Resolver } from "#/types/resolver.generated";
import type { DetectedFunction } from "./detect";

/** Machine user info resolved from config and API for bundle-time principal context. */
export interface ResolvedMachineUser {
  /** Machine user name */
  name: string;
  /** Machine user ID (UUID from API, or nil UUID if it is not deployed) */
  id: string;
  /** Attributes from config (null if not found in config, e.g. external auth) */
  attributes: Record<string, unknown> | null;
  /** Attribute list from config */
  attributeList: unknown[];
}

interface BundleForRunOptions extends Omit<
  FunctionBundleSettings,
  | "startContext"
  | "cache"
  | "tsconfigCache"
  | "sdkBuilderAnnotationCache"
  | "allowedRuntimeGlobals"
  | "unmappedSources"
> {
  /** Detected function info */
  detected: DetectedFunction;
  /** Absolute path to the source file */
  sourceFile: string;
  /** Directory to resolve the bundler's tsconfig against (the owning config's directory) */
  baseDir: string;
  /** Environment variables (embedded in the bundle) */
  env?: Record<string, string | number | boolean> | undefined;
  /** Machine user info for injecting principal context into the bundle */
  machineUser: ResolvedMachineUser;
  /** Workspace ID for user context */
  workspaceId: string;
  /** For resolvers: the `defaultPermission` of the namespace owning the file */
  defaultPermission?: Resolver["permission"] | undefined;
}

interface BundleForRunResult {
  /** The bundled JavaScript code */
  bundledCode: string;
  /** Name used for the script */
  scriptName: string;
  /** Absolute paths of the project files loaded for the script, excluding installed packages */
  sourceFiles: string[];
}

/**
 * Bundle a function file for `function run` execution.
 * @param options - Bundle options
 * @returns Bundled code and script name
 */
export async function bundleForRun(options: BundleForRunOptions): Promise<BundleForRunResult> {
  const {
    detected,
    sourceFile,
    baseDir,
    env = {},
    machineUser,
    workspaceId,
    inlineSourcemap = false,
    bundleLogLevel = "DEBUG",
    dateDefault = "legacy",
    decimalDefault = "legacy",
    kyselyTemporal = false,
    kyselyDecimal = false,
  } = options;

  const outputDir = path.resolve(getDistDir(), "test-run");
  fs.mkdirSync(outputDir, { recursive: true });

  const baseName = `test-run--${detected.name}`;
  const scriptName = `${baseName}.js`;
  const entryPath = path.join(outputDir, `${baseName}.entry.js`);

  const entryContent = generateEntry({
    detected,
    sourceFile,
    env,
    machineUser,
    workspaceId,
    defaultPermission: options.defaultPermission,
    dateDefault,
    decimalDefault,
  });
  fs.writeFileSync(entryPath, entryContent);

  const tsconfig = await resolveTSConfigWithFallback(baseDir);

  const bundleLog = createBundleLog({ tsconfig });
  const hookFailures = createHookFailures();
  let loadedModuleIds: string[] = [];
  const buildResult = await hookFailures.run(() =>
    rolldown.build({
      plugins: [
        createCliEntryExternalPlugin(hookFailures),
        createGeneratedEntryResolverPlugin(entryPath, baseDir),
        createTsconfigPathsPlugin(),
        createPlatformBundleDefinePlugin(
          detected.type === "resolver"
            ? resolverRepresentations(detected.fields, dateDefault, decimalDefault)
            : undefined,
          { dateDefault, decimalDefault, kyselyTemporal, kyselyDecimal },
        ),
        createSdkBuilderPurePlugin(),
        {
          name: "function-run-loaded-modules",
          // `chunk.moduleIds` leaves out modules whose code is all inlined or re-exported.
          buildEnd() {
            loadedModuleIds = [...this.getModuleIds()];
          },
        },
      ],
      input: entryPath,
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
        // Emit sourcemap `sources` relative to cwd so stack traces resolve
        // back to paths a user can open (e.g. `resolvers/add.ts`), not the
        // rolldown-default virtual output dir which produces spurious `..`
        // segments.
        dir: process.cwd(),
      },
      tsconfig,
      treeshake: composeFunctionTreeshakeOptions([
        createLogLevelTreeshakeOptions(bundleLogLevel),
        createUserTreeshakeOptions(options.bundleTreeshake),
      ]),
      ...bundleLog.options,
    } as rolldown.BuildOptions),
  );
  const chunk = buildResult.output[0];
  bundleLog.assertAllResolved(chunk);

  const bundledCode = chunkCodeWithSourcemap({
    chunk,
    inlineSourcemap,
    dependencySources: options.inlineSourcemapDependencySources ?? false,
    projectSources: options.inlineSourcemapProjectSources,
    sourcesDir: process.cwd(),
  });
  const sourceFiles = loadedModuleIds
    .map((id) => path.normalize(id))
    .filter((id) => path.isAbsolute(id) && id !== entryPath && !id.includes("/node_modules/"));

  return { bundledCode, scriptName, sourceFiles };
}

type GenerateEntryOptions = {
  detected: DetectedFunction;
  /** Absolute path to the source file */
  sourceFile: string;
  /** Environment variables to embed */
  env: Record<string, string | number | boolean>;
  machineUser: ResolvedMachineUser;
  workspaceId: string;
  /** For resolvers: the `defaultPermission` of the namespace owning the file */
  defaultPermission?: Resolver["permission"] | undefined;
  /** Representation applied to `t` date fields that omit `as` */
  dateDefault: EffectiveDateDefault;
  /** Representation applied to `t.decimal()` fields that omit `as` */
  decimalDefault: EffectiveDecimalDefault;
};

/**
 * Generate entry file content based on the detected function type.
 * @param options - Detected function info and the context embedded into the entry
 * @returns Entry file content string
 */
function generateEntry(options: GenerateEntryOptions): string {
  const {
    detected,
    sourceFile,
    env,
    machineUser,
    workspaceId,
    defaultPermission,
    dateDefault,
    decimalDefault,
  } = options;
  const absoluteSourcePath = path.resolve(sourceFile);

  switch (detected.type) {
    case "plain":
      if (detected.namedMain) {
        return ml /* js */ `
          export { main } from "${absoluteSourcePath}";
        `;
      }
      return ml /* js */ `
        import _fn from "${absoluteSourcePath}";
        export { _fn as main };
      `;

    case "resolver": {
      // Mirrors the production resolver bundler (services/resolver/bundler.ts):
      // both call buildResolverValidatedInputExpr so the permission
      // guard and input validation can't drift between the two entry points.
      // In production, the operationHook injects caller into context.
      // For function run, we embed machine user info since there's no operationHook.
      const principalExpr = buildMachinePrincipalExpr(machineUser, workspaceId);
      const validatedInputExpr = buildResolverValidatedInputExpr({
        permission: detected.permission,
        defaultPermission,
      });
      const { importStatement, resultExpr } = buildResolverResultSerialization(
        detected.fields?.output,
        dateDefault,
        decimalDefault,
      );
      return ml /* js */ `
        import _internalResolver from "${absoluteSourcePath}";
        import { t } from "@tailor-platform/sdk";
        ${importStatement}

        const $tailor_resolver_body = async (rawInput) => {
          const _caller = ${principalExpr};
          const invoker = (${INVOKER_EXPR}) ?? _caller;
          const context = { input: rawInput, env: ${JSON.stringify(env)}, caller: _caller, invoker };
          const input = ${validatedInputExpr};
          const result = await _internalResolver.body({ ...context, input });
          return ${resultExpr};
        };

        export { $tailor_resolver_body as main };
      `;
    }

    case "executor": {
      // Mirrors the production executor bundler (services/executor/bundler.ts).
      // In production, buildExecutorArgsExpr injects actor into args.
      // For function run, we embed machine user as actor.
      const principalExpr = buildMachinePrincipalExpr(machineUser, workspaceId);
      return ml /* js */ `
        import _internalExecutor from "${absoluteSourcePath}";

        const _env = ${JSON.stringify(env)};
        const _actor = ${principalExpr};

        const __executor_function = async (args) => {
          const _invoker = ${INVOKER_EXPR} ?? _actor;
          return _internalExecutor.operation.body({ ...args, env: _env, actor: _actor, invoker: _invoker });
        };

        export { __executor_function as main };
      `;
    }

    case "workflow-job": {
      // Mirrors the production workflow bundler (services/workflow/bundler.ts).
      // Note: user context is not available when executing workflow jobs this way.
      // The production workflow bundler's user mapping is being fixed in fix/workflow-user.
      const exportName = assertDefined(detected.exportName, "workflow job export name missing");
      const principalExpr = buildMachinePrincipalExpr(machineUser, workspaceId);
      return ml /* js */ `
        import { ${JSON.stringify(exportName)} as _internalJob } from "${absoluteSourcePath}";

        const env = ${JSON.stringify(env)};
        const fallbackInvoker = ${principalExpr};

        export async function main(input) {
          const invoker = ${INVOKER_EXPR} ?? fallbackInvoker;
          return await _internalJob.body(input, { env, invoker });
        }
      `;
    }
  }
}

/**
 * Build a JSON expression for a machine user TailorPrincipal object.
 * @param machineUser - Resolved machine user info
 * @param workspaceId - Workspace ID
 * @returns JSON string for the user expression
 */
function buildMachinePrincipalExpr(machineUser: ResolvedMachineUser, workspaceId: string): string {
  return JSON.stringify({
    id: machineUser.id,
    type: "machine_user",
    workspaceId,
    attributes: machineUser.attributes ?? {},
    attributeList: machineUser.attributeList,
  });
}
