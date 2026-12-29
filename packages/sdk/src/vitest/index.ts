import { createBlockPlugin, createEnvironmentPlugin } from "./plugin";
import type { Plugin } from "vitest/config";

/**
 * Creates Vitest plugins that emulate the Tailor Platform function runtime environment.
 *
 * **Beta:** This API may change in future releases.
 *
 * ## What it does
 *
 * 1. **Node.js module blocking** (transform hook) — Imports of `node:*` modules
 *    (and bare builtins like `crypto`, `fs`) in non-test source files are replaced
 *    with code that throws an error with a suggestion for the Web Standard API alternative.
 *    Test files are exempt and can use `node:*` freely. Test file patterns are read
 *    from the resolved Vitest config (`test.include`).
 *
 * 2. **Node.js globals removal** (environment) — ECMAScript standard globals, Web Standard
 *    APIs, and platform mocks are kept, including a few that the Tailor Platform runtime does
 *    not have, such as `performance` and `WebSocket`. All others (`Buffer`, `global`,
 *    `setImmediate`, `clearImmediate`, etc.) read as `undefined`.
 *
 * 3. **Platform API mocks** (environment) — All platform APIs are auto-injected with
 *    control objects: `mockTailordb`, `mockWorkflow`, `mockSecretmanager`,
 *    `mockAuthconnection`, `mockIdp`, `mockFile`, `mockIconv`, `mockAigateway`,
 *    `mockSandbox`, `mockLogger`. Each
 *    provides response configuration, call recording, and reset.
 *
 * 4. **Environment resolution** — Rewrites `environment: "tailor-runtime"` to the
 *    absolute path of the bundled environment module via the config hook.
 *
 * ## Known limitations
 *
 * - **`process`** and **`require`** are NOT removed or blocked. Vitest's internal
 *   runner depends on them. On the real Tailor Platform runtime, they do not exist.
 * - **Dynamic `import()`** of bundled files bypasses the transform hook since
 *   those files are loaded through Node.js native loader.
 * ## Options
 *
 * - **`config`** — Path to `tailor.config.ts`. Loads `defineSecretManager()` values
 *   into `mockSecretmanager` so `getSecret()` returns the configured values.
 * @example
 * ```typescript
 * // vitest.config.ts
 * import { defineConfig } from "vitest/config";
 * import { tailorRuntime } from "@tailor-platform/sdk/vitest";
 *
 * export default defineConfig({
 *   plugins: [tailorRuntime({ config: "./tailor.config.ts" })],
 *   test: {
 *     environment: "tailor-runtime",
 *   },
 * });
 * ```
 * @param options - Optional configuration
 * @param options.config - Path to tailor.config.ts to load SecretManager values into mock
 * @returns Array of Vite plugins
 */
export function tailorRuntime(options?: { config?: string }): Plugin[] {
  return [createBlockPlugin(), createEnvironmentPlugin(options)];
}

export {
  mockTailordb,
  mockWorkflow,
  mockSandbox,
  mockSecretmanager,
  mockAuthconnection,
  mockIdp,
  mockFile,
  mockIconv,
  mockAigateway,
  mockLogger,
  type MockSandboxExecHandler,
  type MockSandboxExecOutput,
  type MockSandboxExecution,
  type MockAigatewayOptions,
  type MockAuthconnectionOptions,
  type MockFileOptions,
  type MockIconvOptions,
  type MockIdpOptions,
  type MockLoggerOptions,
  type MockSecretmanagerOptions,
  type MockStoredFile,
  type MockStoredUser,
  type MockTailordbOptions,
  type QueryBehavior,
  type QueryMatch,
  type QueryMatcher,
} from "./mock";

export {
  mockTailordbWithPGlite,
  type ExecutedPGliteQuery,
  type MockTailordbPGliteOptions,
} from "./mocks/tailordb-pglite";

export { runWorkflowLocally, type RunWorkflowLocallyOptions } from "./workflow-local";
export { applyDateRepresentation } from "./date-representation";
export { createKyselyMock, type KyselyMock, type ExecutedQuery } from "./mock-kysely";
export type { TailordbSqlCheckOptions, TailordbSqlConstruct } from "./tailordb-sql";
export {
  createKyselyPGlite,
  prepareFixtures,
  type CreateKyselyPGliteOptions,
  type PGliteClient,
  type PGliteQueryResult,
  type Unmigrated,
} from "./pglite-kysely";
export type { PGliteField } from "./pglite-temporal";
export { stubVectorSimilarity } from "./pglite-vector-similarity";
export {
  MigrationStepError,
  runMigrationSteps,
  type RunMigrationStepsOptions,
  type RunnableMigrationStep,
} from "./migration-steps";
