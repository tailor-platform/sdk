import * as path from "pathe";
import { buildFunctionBundle, type FunctionBundleSettings } from "#/cli/services/function-bundle";
import { logger, styles } from "#/cli/shared/logger";
import { resolveTSConfigWithFallback } from "#/cli/shared/resolve-tsconfig";
import ml from "#/utils/multiline";
import type { AllowedRuntimeGlobals } from "#/configure/config/types";

/**
 * Options for bundling auth hooks
 */
export interface BundleAuthHooksOptions extends FunctionBundleSettings {
  /** Absolute path to the config file that exports the auth definition */
  configPath: string;
  /** Auth namespace name */
  authName: string;
  /** Key of the Auth service under the config's `auth`, when the config keys its Auth services by name */
  authKey?: string | undefined;
  /** Environment variables to inject into the hook args */
  env?: Record<string, string | number | boolean> | undefined;
  /** Directory the tsconfig is resolved against */
  baseDir: string;
  /** Globals each installed package may reference */
  allowedRuntimeGlobals?: AllowedRuntimeGlobals | undefined;
}

/**
 * Bundle a single auth hook handler.
 *
 * Follows the same pattern as the executor bundler:
 * 1. Generate an in-memory entry module that re-exports the handler as `main`
 * 2. Bundle with rolldown + tree-shaking
 * @param options - Bundle options
 * @returns Map of function name to bundled code
 */
export async function bundleAuthHooks(
  options: BundleAuthHooksOptions,
): Promise<Map<string, string>> {
  const {
    configPath,
    authName,
    authKey,
    env = {},
    bundleLogLevel = "DEBUG",
    baseDir,
    allowedRuntimeGlobals,
  } = options;

  logger.newline();
  logger.log(`Bundling auth hook for ${styles.info(`"${authName}"`)}`);

  const tsconfig = await resolveTSConfigWithFallback(baseDir);

  const functionName = `auth-hook--${authName}--before-login`;

  const code = await buildFunctionBundle({
    ...options,
    kind: "auth-hook",
    name: functionName,
    sourceFile: path.resolve(configPath),
    tsconfig,
    bundleLogLevel,
    define: { "process.env.TAILOR_APP_LOG_LEVEL": JSON.stringify(bundleLogLevel) },
    runtimeGlobals: { label: `Auth hook "${authName}"`, allowed: allowedRuntimeGlobals },
    entry: (absoluteConfigPath) => ml /* js */ `
      import _config from "${absoluteConfigPath}";
      const __auth_hook_function = _config.auth${authKey === undefined ? "" : `[${JSON.stringify(authKey)}]`}.hooks.beforeLogin.handler;
      export async function main(args) {
        const env = ${JSON.stringify(env)};
        return await __auth_hook_function({ ...args, env });
      }
    `,
  });

  logger.log(`${styles.success("Bundled")} auth hook for ${styles.info(`"${authName}"`)}`);

  const bundledCode = new Map<string, string>();
  bundledCode.set(functionName, code);
  return bundledCode;
}
