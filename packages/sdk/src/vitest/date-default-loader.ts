import { existsSync } from "node:fs";
import * as mod from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isSyntaxDiagnostic } from "#/utils/syntax-diagnostic";
import { installTailordbClientStub } from "#/utils/tailordb-client-stub";
import type { EffectiveDateDefault, EffectiveDecimalDefault } from "#/runtime/types";

/**
 * Read `defaultDateRepresentation` from an imported `tailor.config.ts` module.
 *
 * Accepts exactly what the config schema accepts: absent, `"temporal"`, or
 * `"date"`. Any other value is rejected rather than read as the legacy default, since the
 * CLI rejects the same config and the test run would otherwise disagree with it.
 * @param configModule - The imported module namespace
 * @returns The representation `t` date fields without `as` follow
 */
export function dateDefaultFromConfig(configModule: unknown): EffectiveDateDefault {
  const appConfig =
    configModule && typeof configModule === "object"
      ? (configModule as { default?: unknown }).default
      : undefined;
  const value =
    appConfig && typeof appConfig === "object"
      ? (appConfig as { defaultDateRepresentation?: unknown }).defaultDateRepresentation
      : undefined;
  if (value === undefined) return "legacy";
  if (value === "temporal" || value === "date") return value;
  throw new Error(
    `defaultDateRepresentation must be "temporal", "date", or omitted, but tailor.config.ts sets ${JSON.stringify(value)}.`,
  );
}

/**
 * Read `defaultDecimalRepresentation` from an imported `tailor.config.ts` module.
 *
 * Accepts exactly what the config schema accepts: absent or `"decimal"`.
 * @param configModule - The imported module namespace
 * @returns The representation `t.decimal()` fields without `as` follow
 */
export function decimalDefaultFromConfig(configModule: unknown): EffectiveDecimalDefault {
  const appConfig =
    configModule && typeof configModule === "object"
      ? (configModule as { default?: unknown }).default
      : undefined;
  const value =
    appConfig && typeof appConfig === "object"
      ? (appConfig as { defaultDecimalRepresentation?: unknown }).defaultDecimalRepresentation
      : undefined;
  if (value === undefined) return "legacy";
  if (value === "decimal") return value;
  throw new Error(
    `defaultDecimalRepresentation must be "decimal" or omitted, but tailor.config.ts sets ${JSON.stringify(value)}.`,
  );
}

/** What the Vitest host reads from `tailor.config.ts` for the tailor-runtime environment. */
export type ConfigDefaults = {
  /** The representation `t` date fields without `as` follow. */
  dateDefault: EffectiveDateDefault;
  /** The representation `t.decimal()` fields without `as` follow. */
  decimalDefault: EffectiveDecimalDefault;
  /** Whether the kyselyTypePlugin the config exports is configured with `temporal: true`. */
  kyselyTemporal: boolean;
  /** Whether the kyselyTypePlugin the config exports is configured with `decimal: true`. */
  kyselyDecimal: boolean;
};

const KYSELY_TYPE_PLUGIN_ID = "@tailor-platform/kysely-type";

function kyselyTypePluginOptionOf(configModule: unknown, option: "temporal" | "decimal"): boolean {
  const plugins =
    configModule && typeof configModule === "object"
      ? (configModule as { plugins?: unknown }).plugins
      : undefined;
  if (!Array.isArray(plugins)) return false;
  const plugin = plugins.find(
    (candidate): candidate is { pluginConfig?: Record<string, unknown> } =>
      typeof candidate === "object" &&
      candidate !== null &&
      (candidate as { id?: unknown }).id === KYSELY_TYPE_PLUGIN_ID,
  );
  return plugin?.pluginConfig?.[option] === true;
}

/**
 * Read the `temporal` option of the kyselyTypePlugin a config module exports in `plugins`.
 * @param configModule - The imported module namespace
 * @returns Whether the plugin is configured with `temporal: true`
 */
export function kyselyTemporalFromConfig(configModule: unknown): boolean {
  return kyselyTypePluginOptionOf(configModule, "temporal");
}

/**
 * Read the `decimal` option of the kyselyTypePlugin a config module exports in `plugins`.
 * @param configModule - The imported module namespace
 * @returns Whether the plugin is configured with `decimal: true`
 */
export function kyselyDecimalFromConfig(configModule: unknown): boolean {
  return kyselyTypePluginOptionOf(configModule, "decimal");
}

type TsHookModule = {
  resolveSync: Parameters<typeof mod.registerHooks>[0]["resolve"];
  loadSync: Parameters<typeof mod.registerHooks>[0]["load"];
};

// The hook is process-global, so loads are serialized to keep one load's
// deregistration from pulling the hook out from under another.
let pending: Promise<unknown> = Promise.resolve();

function serialize<T>(task: () => Promise<T>): Promise<T> {
  const next = pending.then(task, task);
  pending = next.catch(() => undefined);
  return next;
}

// Imports the way the CLI does: the same TypeScript hook resolves extensionless
// relative imports and tsconfig paths, and the same tailordb stub lets a module
// construct a client at module scope, so a config the CLI accepts loads here.
async function importLikeCli(configPath: string): Promise<unknown> {
  const url = pathToFileURL(configPath).href;
  const restoreStub = installTailordbClientStub();
  try {
    if ("Bun" in globalThis || "Deno" in globalThis) return await import(url);
    const hookUrl = pathToFileURL(
      resolve(dirname(fileURLToPath(import.meta.url)), "../cli/ts-hook.mjs"),
    );
    const { resolveSync, loadSync } = (await import(hookUrl.href)) as TsHookModule;
    const hooks = mod.registerHooks({ resolve: resolveSync, load: loadSync }) as {
      deregister?: () => void;
    };
    try {
      return await import(url);
    } finally {
      hooks.deregister?.();
    }
  } finally {
    restoreStub();
  }
}

// The CLI TypeScript hook reports a parse failure of the TypeScript source as a plain object
// with code "InvalidSyntax". A SyntaxError instance is not treated as one:
// config code that runs JSON.parse on a malformed environment variable throws
// the same class, and that is an evaluation failure, not a source problem.
function isSourceParseError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "InvalidSyntax"
  );
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describeParseError(error: unknown, configPath: string): string {
  if (!isSyntaxDiagnostic(error)) return `${configPath}: ${describeError(error)}`;
  const { message, filename, startLine } = error;
  return `${filename}${startLine === undefined ? "" : `:${startLine}`}: ${message}`;
}

/**
 * Load `defaultDateRepresentation` and the kyselyTypePlugin's `temporal` option
 * from one import of a `tailor.config.ts` file in the Vitest host process,
 * before the tailor-runtime environment applies.
 *
 * A missing file or a file that does not parse fails the run, as does a value
 * the config schema rejects. A config that throws while being evaluated, for
 * example on an environment variable only the deploy environment sets, is
 * reported and read as the legacy default with `temporal` off, the way the
 * secrets loader has always tolerated it.
 * @param configPath - Absolute path to tailor.config.ts
 * @returns The date default and the kysely `temporal` option the config sets
 */
export async function loadConfigDefaultsFromConfig(configPath: string): Promise<ConfigDefaults> {
  if (!existsSync(configPath)) {
    throw new Error(
      `tailor-runtime: tailor.config.ts not found at ${configPath}. Check the \`config\` option of tailorRuntime().`,
    );
  }
  let configModule: unknown;
  try {
    configModule = await serialize(() => importLikeCli(configPath));
  } catch (error) {
    if (isSourceParseError(error)) {
      throw new Error(`tailor-runtime could not parse ${describeParseError(error, configPath)}`, {
        cause: error,
      });
    }
    console.warn(
      `tailor-runtime could not load ${configPath} to read defaultDateRepresentation and defaultDecimalRepresentation; t date fields and t.decimal() fields use string values in this run. If the config sets "temporal" or "date" for dates, or "decimal" for t.decimal(), tests disagree with tailor.d.ts until the error is fixed: ${describeError(error)}`,
    );
    return {
      dateDefault: "legacy",
      decimalDefault: "legacy",
      kyselyTemporal: false,
      kyselyDecimal: false,
    };
  }
  return {
    dateDefault: dateDefaultFromConfig(configModule),
    decimalDefault: decimalDefaultFromConfig(configModule),
    kyselyTemporal: kyselyTemporalFromConfig(configModule),
    kyselyDecimal: kyselyDecimalFromConfig(configModule),
  };
}
