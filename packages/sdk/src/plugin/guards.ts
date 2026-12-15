// Runtime guards and helpers for plugin authoring types.
//
// These live outside plugin/types.ts (a pure type module) because they are
// runtime functions. The types they operate on are imported type-only.
import { GENERATION_TIME_HOOK_KEYS } from "#/parser/plugin-config/definition-hooks";
import type { Plugin, PluginGeneratedExecutor, PluginGeneratedExecutorWithFile } from "./types";

/**
 * Reads a table name without assuming plugin output is a valid table object.
 * @param table - Raw table value returned by a plugin hook.
 * @returns The table name when it is a string; otherwise, undefined.
 */
export function getRawPluginTableName(table: unknown): string | undefined {
  const name =
    typeof table === "object" && table !== null && "name" in table ? table.name : undefined;
  return typeof name === "string" ? name : undefined;
}

/**
 * Checks if a plugin has any generation-time hooks.
 * @param plugin - The plugin object to inspect.
 * @returns True if the plugin has at least one generation hook.
 */
export function hasGenerationHooks(
  plugin: Partial<Record<(typeof GENERATION_TIME_HOOK_KEYS)[number], unknown>>,
): boolean {
  return GENERATION_TIME_HOOK_KEYS.some((key) => !!plugin[key]);
}

type TailorDBNamespaceHook = NonNullable<Plugin["onTailorDBNamespaceLoaded"]>;

/**
 * Returns the plugin's TailorDB namespace hook, accepting its deprecated former name.
 * @param plugin - The plugin to read the hook from.
 * @returns The hook bound to the plugin, or undefined when the plugin defines neither name.
 */
export function tailorDBNamespaceHookOf(plugin: Plugin): TailorDBNamespaceHook | undefined {
  // oxlint-disable-next-line typescript/no-deprecated -- Plugins written before the rename still define it.
  const hook = plugin.onTailorDBNamespaceLoaded ?? plugin.onNamespaceLoaded;
  return hook?.bind(plugin);
}

/**
 * Checks if a plugin executor uses file-based resolution.
 * @param executor - The plugin executor to check.
 * @returns True if the executor uses file-based resolution.
 */
export function isPluginExecutorWithFile(
  executor: PluginGeneratedExecutor,
): executor is PluginGeneratedExecutorWithFile {
  return "resolve" in executor && "context" in executor;
}
