import { RolldownMagicString } from "rolldown";
import type { EffectiveDateDefault, EffectiveDecimalDefault } from "#/runtime/types";
import type * as rolldown from "rolldown";

// Match the exact `process.env.__TAILOR_PLATFORM_BUNDLE` member-expression: the
// leading lookbehind rejects a longer owner (`foo.process.env…`) or identifier,
// the trailing `\b` rejects a longer key (`…_BUNDLE_MODE`).
const GATE = /(?<![\w$.])process\.env\.__TAILOR_PLATFORM_BUNDLE\b/g;

// Fold the gate to `true` so the minifier DCEs the test-only workflow
// registry/serialize runner. Apply in every bundler that builds runnable
// functions; a missed path leaves the env read in place and fails loudly on the
// Platform's Web runtime (no `process`), which an e2e catches. rolldown exposes
// no `define`, so this is a transform-level replace rather than a define.
//
// The fold above only proves the branch dead after transform+parse; rolldown
// still resolves every top-level import a module contains before it can shake
// the dead branch out of the output. `createWorkflowJob`'s test-only invoker
// wrapper (test-env-key.ts, reachable from every bundler through the public
// `createWorkflowJob` export) needs `node:async_hooks` for correct scoping
// across concurrent local job invocations, but that specifier is never
// available on the Platform runtime and is unreachable there once the gate
// folds — so resolve it as external rather than failing the build over an
// import that never survives to the bundled output.
// Read at module top level, so unlike GATE they must not throw where `process` is absent.
const WITHOUT_DATE_GATE =
  /(?<![\w$.])globalThis\.process\?\.env\.__TAILOR_PLATFORM_BUNDLE_WITHOUT_DATE\b/g;
const WITHOUT_TEMPORAL_GATE =
  /(?<![\w$.])globalThis\.process\?\.env\.__TAILOR_PLATFORM_BUNDLE_WITHOUT_TEMPORAL\b/g;
const WITHOUT_DECIMAL_GATE =
  /(?<![\w$.])globalThis\.process\?\.env\.__TAILOR_PLATFORM_BUNDLE_WITHOUT_DECIMAL\b/g;
// Read at call time by `valueRepresentationOf`; folded to the configured literal here.
const DATE_DEFAULT_GATE =
  /(?<![\w$.])globalThis\.process\?\.env\.__TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT\b/g;

// Read at call time by `valueRepresentationOf`; folded to the configured literal here.
const DECIMAL_DEFAULT_GATE =
  /(?<![\w$.])globalThis\.process\?\.env\.__TAILOR_PLATFORM_BUNDLE_DECIMAL_DEFAULT\b/g;

// Read at module top level by the bundled `getDB` of `@tailor-platform/sdk/plugin/kysely-type/db`.
const KYSELY_TEMPORAL_GATE =
  /(?<![\w$.])globalThis\.process\?\.env\.__TAILOR_PLATFORM_BUNDLE_KYSELY_TEMPORAL\b/g;
const KYSELY_DECIMAL_GATE =
  /(?<![\w$.])globalThis\.process\?\.env\.__TAILOR_PLATFORM_BUNDLE_KYSELY_DECIMAL\b/g;

/**
 * Value representations (`as: "date"`, `"temporal"`, `"decimal"`) whose conversion code a bundle keeps.
 */
export type BundledRepresentations = {
  date: boolean;
  temporal: boolean;
  decimal: boolean;
};

/**
 * Configuration values the platform bundle folds into the SDK runtime.
 */
export type PlatformBundleDefaults = {
  /** Representation applied to `t` date fields that omit `as` */
  dateDefault: EffectiveDateDefault;
  /** Representation applied to `t.decimal()` fields that omit `as` */
  decimalDefault: EffectiveDecimalDefault;
  /** Whether `kyselyTypePlugin` is configured with `temporal: true` */
  kyselyTemporal: boolean;
  /** Whether `kyselyTypePlugin` is configured with `decimal: true` */
  kyselyDecimal: boolean;
};

/**
 * Create the platform bundle define plugin.
 * @param representationsInput - Value representations whose conversion code the bundle keeps; when omitted, date and Temporal are kept, and Decimal is kept only under a decimal default
 * @param defaults - Configuration values the bundle folds into the SDK runtime
 * @returns Rolldown plugin folding the platform bundle gates
 */
export function createPlatformBundleDefinePlugin(
  representationsInput: BundledRepresentations | undefined,
  defaults: PlatformBundleDefaults,
): rolldown.Plugin {
  const { dateDefault, decimalDefault, kyselyTemporal, kyselyDecimal } = defaults;
  const representations = representationsInput ?? {
    date: true,
    temporal: true,
    decimal: decimalDefault === "decimal",
  };
  const dateDefaultLiteral = dateDefault === "legacy" ? "undefined" : JSON.stringify(dateDefault);
  const decimalDefaultLiteral =
    decimalDefault === "legacy" ? "undefined" : JSON.stringify(decimalDefault);
  const kyselyTemporalLiteral = kyselyTemporal ? '"true"' : "undefined";
  const kyselyDecimalLiteral = kyselyDecimal ? '"true"' : "undefined";
  return {
    name: "tailor-platform-bundle-define",
    transform(code) {
      if (!code.includes("__TAILOR_PLATFORM_BUNDLE")) return null;
      const source = new RolldownMagicString(code)
        .replaceAll(GATE, "true")
        .replaceAll(WITHOUT_DATE_GATE, String(!representations.date))
        .replaceAll(WITHOUT_TEMPORAL_GATE, String(!representations.temporal))
        .replaceAll(WITHOUT_DECIMAL_GATE, String(!representations.decimal))
        .replaceAll(DATE_DEFAULT_GATE, dateDefaultLiteral)
        .replaceAll(DECIMAL_DEFAULT_GATE, decimalDefaultLiteral)
        .replaceAll(KYSELY_TEMPORAL_GATE, kyselyTemporalLiteral)
        .replaceAll(KYSELY_DECIMAL_GATE, kyselyDecimalLiteral);
      return {
        code: source.toString(),
        map: source.generateMap({ hires: "boundary" }).toString(),
      };
    },
    resolveId(source) {
      if (source === "node:async_hooks") return { id: source, external: true };
      return null;
    },
  };
}

export const platformBundleDefinePlugin: rolldown.Plugin = createPlatformBundleDefinePlugin(
  undefined,
  { dateDefault: "legacy", decimalDefault: "legacy", kyselyTemporal: false, kyselyDecimal: false },
);
