import { readBooleanEnv } from "#/cli/args/env-vars";

/**
 * Resolve whether inline sourcemaps should be enabled.
 *
 * Resolution order:
 * 1. Config value (`inlineSourcemap` in defineConfig) — if explicitly set
 * 2. Environment variable `TAILOR_INLINE_SOURCEMAP` — if explicitly set
 * 3. Default: `true`
 * @param configValue - The `inlineSourcemap` value from AppConfig
 * @returns Whether inline sourcemaps should be enabled
 */
export function resolveInlineSourcemap(configValue?: boolean): boolean {
  return configValue ?? readBooleanEnv("TAILOR_INLINE_SOURCEMAP");
}
