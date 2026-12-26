// Application configuration input types for defineConfig().
//
// This is a pure type module: type declarations only, no zod/schema
// references, importable type-only from any layer.
import type { AIGatewayConfig } from "#/configure/services/aigateway/types";
import type { AuthConfig, AuthOwnConfig } from "#/configure/services/auth/types";
import type { IdPConfig, IdPOwnConfig } from "#/configure/services/idp/types";
import type { ResolverPermission } from "#/configure/services/resolver/permission";
import type { SecretsConfig } from "#/configure/services/secrets/types";
import type { StaticWebsiteConfig } from "#/configure/services/staticwebsite/types";
import type { TailorDBReplicationDestinationConfig } from "#/configure/services/tailordb-replication/types";
import type {
  TailorDBOwnServiceConfigInput,
  TailorDBServiceInput,
} from "#/configure/services/tailordb/types";
import type { ExecutionPolicyInstance } from "#/configure/services/workflow/execution-policy.types";
import type { LogLevelEnum } from "#/types/app-config.generated";

export type LogLevel = LogLevelEnum;
export type LogLevelInput = LogLevel | (string & {});

/**
 * Node-only globals that installed packages may reference without failing
 * `deploy`, keyed by package name (e.g. `"@ai-sdk/gateway"`). List the globals, or set
 * `true` to allow every one of them — including any the package only starts
 * referencing in a later version.
 */
export type AllowedRuntimeGlobals = Record<string, true | string[]>;

/**
 * Switches that control how unused code is removed from bundled functions.
 *
 * Most of them ask whether something has side effects, so `true` keeps it and `false` lets
 * it be removed when its result is unused. `annotations` is the exception: it asks whether
 * to honor annotations, so `true` removes more. Each switch overrides the value the SDK
 * uses by default.
 */
export interface TreeshakeOptions {
  /**
   * `true` assumes that importing a module may have effects beyond its exports, so the
   * module is kept even when all of its exports are unused; `false` leaves such a module
   * out of the bundle.
   * @default false
   */
  moduleSideEffects?: boolean;
  /**
   * `true` honors `@__PURE__` and `@__NO_SIDE_EFFECTS__` comment annotations when deciding
   * whether a call can be removed; `false` ignores them.
   * @default true
   */
  annotations?: boolean;
  /**
   * `true` treats reading a global the bundle does not define as having an effect, so the
   * read is kept even when its result is unused; `false` lets it be removed.
   * @default false
   */
  unknownGlobalSideEffects?: boolean;
  /**
   * `true` treats reading a property (`config.db.company`) as having an effect, so the
   * read is kept even when its result is unused. `false` removes unused calls whose
   * arguments only read properties, which keeps modules a function never reaches out of
   * the bundle. It also removes a read that exists only for its effect, such as a getter
   * with a side effect or a read that throws when the object is `undefined`.
   * @default true
   */
  propertyReadSideEffects?: boolean;
}

/**
 * Which of your own source files embed their text in the inline sourcemap. Both fields
 * are globs relative to the directory containing the config file, without a leading `./`.
 */
export interface InlineSourcemapProjectSources {
  /**
   * Only files matching one of these keep their text. All files when omitted. In deployed
   * functions, the files that `kyselyTypePlugin` and `enumConstantsPlugin` generate never do.
   */
  include?: string[];
  /** Files matching one of these lose their text, even when `include` matches them. */
  exclude?: string[];
}

/** Options for how `defineConfig()` bundles functions. */
export interface BuildOptions {
  /**
   * Enable inline sourcemaps in bundled functions for better error stack traces.
   * @default true
   */
  inlineSourcemap?: boolean;
  /**
   * Embed the source text of installed packages (everything under `node_modules`) in
   * the inline sourcemap. By default only your own source text is embedded, which
   * makes bundled functions much smaller. Set `true` to embed all installed packages,
   * or list package names (such as `["kysely", "@scope/lib"]`) to embed only those.
   * A listed package's own dependencies are not embedded unless they are listed too.
   * Files under `node_modules` that belong to no package, such as `node_modules/.prisma`,
   * are embedded only with `true`. Error positions resolve to the same files and
   * lines either way; `tailor function run` shows a code snippet for a frame
   * inside an installed package only when that package's file exists locally.
   * Only applies when `inlineSourcemap` is enabled.
   * @default false
   */
  inlineSourcemapDependencySources?: boolean | string[];
  /**
   * Choose which of your own source files embed their text in the inline sourcemap.
   * `include` and `exclude` are globs relative to the directory containing the config
   * file, without a leading `./` (such as `["src/**"]` or `["src/vendor/**"]`). Only
   * files matching `include` (all files when omitted) and not matching `exclude` keep
   * their text. `**` does not match a dot-directory such as `src/.cache`. Files under
   * `node_modules` are controlled by `inlineSourcemapDependencySources` instead.
   * In deployed functions, the files that `kyselyTypePlugin` (`distPath`) and
   * `enumConstantsPlugin` of the same config generate are left out of the sourcemap even
   * when `include` matches them. Error positions in every other file still resolve to the
   * original files and lines; `tailor function run` shows no code snippet for a frame in a
   * file whose text is left out.
   * Only applies when `inlineSourcemap` is enabled.
   * @example inlineSourcemapProjectSources: { exclude: ["src/vendor/**"] }
   */
  inlineSourcemapProjectSources?: InlineSourcemapProjectSources;
  /**
   * Controls which `console.*` and `logger.*` (from `@tailor-platform/sdk/runtime`)
   * calls remain in bundled functions. `logger.setAttributes` has no severity and
   * is never dropped.
   * @default "DEBUG"
   */
  logLevel?: LogLevelInput;
  /**
   * Lets `deploy` continue when an installed package bundled into a resolver,
   * executor, workflow job, or auth before-login hook references a Node-only global such as `process` or
   * `Buffer`, which the Tailor Platform runtime does not define. Allow a global
   * only after confirming that the package's code referencing it never runs for
   * your use, since that code throws a `ReferenceError` at runtime. Only code
   * from installed packages is affected: a reference from the project's own
   * code always fails the build.
   * @example
   * allowedRuntimeGlobals: {
   *   "@ai-sdk/gateway": ["Buffer"],
   *   "some-trusted-package": true,
   * }
   */
  allowedRuntimeGlobals?: AllowedRuntimeGlobals;
  /**
   * Overrides how unused code is removed from bundled functions. Unset switches keep the
   * SDK's defaults.
   * @example
   * treeshake: { propertyReadSideEffects: false }
   */
  treeshake?: TreeshakeOptions;
}

/** Value an `env` entry resolves to at runtime. */
export type EnvValue = string | number | boolean;

/**
 * An `env` value that credential detection flags, allowed through together with
 * the reason it is safe to deploy as plaintext.
 *
 * Booleans are excluded: `true` and `false` match no credential format and are
 * far too short for the randomness heuristic, so they are never flagged.
 */
type AllowedSecretEnvValue = {
  value: Exclude<EnvValue, boolean>;
  /** Why this value is safe to deploy as plaintext even though it looks like a credential. */
  allowSecretReason: string;
};

/** An entry of `defineConfig({ env })`. */
export type EnvEntry = EnvValue | AllowedSecretEnvValue;

/** `files`/`ignores` patterns are resolved relative to this config's own directory, not the invocation directory. */
export type ExecutorServiceConfig = {
  /** Glob patterns for executor files. A pattern starting with `!` excludes the files it matches; for each file, the last matching pattern decides. Files ending in `.test.ts` or `.spec.ts` are excluded by default; v3 stops excluding them. */
  files: string[];
  /** @deprecated since 2.40.0 — write `!`-prefixed patterns in `files` instead. codemod: v3/files-ignores-to-negation */
  ignores?: string[];
};
export type ExecutorServiceInput = ExecutorServiceConfig;

/** `files`/`ignores` patterns are resolved relative to this config's own directory, not the invocation directory. */
export type HttpAdapterServiceInput = {
  /** Glob patterns for HTTP adapter files. A pattern starting with `!` excludes the files it matches; for each file, the last matching pattern decides. Files ending in `.test.ts` or `.spec.ts` are excluded by default; v3 stops excluding them. */
  files: string[];
  /** @deprecated since 2.40.0 — write `!`-prefixed patterns in `files` instead. codemod: v3/files-ignores-to-negation */
  ignores?: string[];
};

export type ResolverServiceConfig = {
  /**
   * Glob patterns for resolver files, resolved relative to this config's own directory, not the
   * invocation directory. A pattern starting with `!` excludes the files it matches; for each
   * file, the last matching pattern decides. Files ending in `.test.ts` or `.spec.ts` are
   * excluded by default; v3 stops excluding them.
   */
  files: string[];
  /** @deprecated since 2.40.0 — write `!`-prefixed patterns in `files` instead. codemod: v3/files-ignores-to-negation */
  ignores?: string[];
  /**
   * Access requirement applied to every resolver in this namespace that
   * declares no `permission` of its own. Takes the same values as a
   * resolver's `permission`, including `"allowAnonymous"` to record that the
   * namespace is public by design, except that it cannot use an `input`
   * operand: a namespace has no input to compare.
   *
   * A resolver's own `permission` replaces this default rather than merging
   * with it, so a single resolver opts out with `permission: "allowAnonymous"`.
   *
   * Without either, anonymous callers can reach a resolver in v2, but not in v3.
   */
  defaultPermission?: ResolverPermission;
};
export type ResolverExternalConfig = { external: true };
export type ResolverServiceInput = {
  [namespace: string]: ResolverServiceConfig | ResolverExternalConfig;
};

export type WorkflowServiceConfig = {
  /**
   * Resolved relative to this config's own directory, not the invocation directory. A pattern
   * starting with `!` excludes the files it matches; for each file, the last matching pattern
   * decides. Files ending in `.test.ts` or `.spec.ts` are excluded by default; v3 stops
   * excluding them.
   */
  files: string[];
  job_files?: string[];
  /** @deprecated since 2.40.0 — write `!`-prefixed patterns in `files` instead. codemod: v3/files-ignores-to-negation */
  ignores?: string[];
  job_ignores?: string[];
  /** Workspace-level execution policies for workflow job functions. */
  executionPolicies?: Record<string, ExecutionPolicyInstance>;
};
export type WorkflowServiceInput = WorkflowServiceConfig;

/**
 * Application configuration for `defineConfig()`.
 *
 * Key fields:
 * - `name` (required): Application name
 * - `cors`: Array of allowed origins, e.g. `["https://example.com"]`
 * - `auth`: Single auth config object (not an array)
 * - `idp`: Single IdP config, e.g. `myIdp`
 * - `staticWebsites`: Array of static website configs, e.g. `[website]`
 * - `aiGateways`: Array of AI Gateway configs, e.g. `[gateway]`
 * - `dbReplicationDestinations`: TailorDB replication destinations to keep while no replication uses them
 * - `db`, `resolver`, `executor`, `workflow`, `httpAdapter`: Service configs with file globs (resolved relative to this config file's own directory, not the invocation directory)
 */
export interface AppConfig<
  Auth extends AuthConfig = AuthConfig,
  Idp extends IdPConfig | IdPConfig[] = IdPConfig | IdPConfig[],
  StaticWebsites extends StaticWebsiteConfig[] = StaticWebsiteConfig[],
  AIGateways extends AIGatewayConfig[] = AIGatewayConfig[],
  Env extends Record<string, EnvEntry> = Record<string, EnvEntry>,
> {
  /**
   * Application name (required): 3 to 30 lowercase letters, digits, or hyphens, starting and
   * ending with a letter or digit. A `defineConfig()` name starts with a letter.
   */
  name: string;
  /**
   * Stable identifier used to track the application across renames.
   * Managed by the SDK and assigned on the first local `deploy`. Projects
   * that use `tailor setup` keep it in `.github/tailor.lock` under `appIds`
   * and leave this field unset; other projects get it written here. Delete
   * this field if you want the SDK to assign a new id on the next `deploy`
   * — typical case: `tailor.config.ts` was copied from another project and
   * the new application should not share the original's id. Existing
   * resources are re-tagged with the new id; data is preserved.
   */
  id?: string;
  /**
   * Environment variables accessible via `context.env` in resolvers and via the second argument `{ env }` in workflow job bodies.
   *
   * A value that looks like a credential is rejected, since `env` is deployed
   * as plaintext. When the detection is wrong about a value, wrap it as
   * `{ value, allowSecretReason }` to allow it and record why it is safe. Real
   * credentials belong in `defineSecretManager()`.
   */
  env?: Env;
  /** Allowed CORS origins. Must be an array of strings, e.g. `["https://example.com"]`. */
  cors?: string[];
  /** IP addresses allowed to access the application. */
  allowedIpAddresses?: string[];
  /** Disable GraphQL introspection in production. */
  disableIntrospection?: boolean;
  /**
   * Extra labels written to the deployed application's metadata, alongside the
   * labels the SDK writes itself. Use it to record information about the
   * application that tooling reads back from the platform, e.g. the version of
   * a framework the config is generated from.
   *
   * Keys must match `^[a-z][a-z0-9_-]{0,62}$` and must not start with `sdk-`.
   * Values must be empty or match `^[a-z][a-z0-9_-]{0,62}$`, so a version like
   * `1.2.3` is written as `v1-2-3`.
   *
   * Entries are only added or overwritten: an entry removed from this config
   * keeps its last deployed value on the platform. Those retained labels count
   * towards the platform's limit on labels per application. When the labels
   * exceed it, `deploy` applies the rest of its changes, runs plugins'
   * `onDeployed` hooks, and fails with `DEPLOY_LABEL_LIMIT_EXCEEDED`, writing
   * the SDK's own labels without these entries when those fit.
   */
  metadata?: Record<string, string>;
  /** TailorDB service configuration with table definition files. */
  db?: TailorDBServiceInput;
  /** Resolver service configuration with resolver files. */
  resolver?: ResolverServiceInput;
  /**
   * Identity Provider configuration: a single IdP, e.g. `myIdp`. An array of IdPs, e.g. `[myIdp]`, still works but is deprecated and removed in v3.
   */
  idp?: Idp;
  /** Auth configuration (single object, not an array). */
  auth?: Auth;
  /** Executor service configuration with executor files. */
  executor?: ExecutorServiceInput;
  /** Workflow service configuration with workflow files. */
  workflow?: WorkflowServiceInput;
  /** HTTP adapter service configuration with adapter files. */
  httpAdapter?: HttpAdapterServiceInput;
  /** Static website configurations. Must be an array, e.g. `[website]`. */
  staticWebsites?: StaticWebsites;
  /** AI Gateway configurations. Must be an array, e.g. `[gateway]`. */
  aiGateways?: AIGateways;
  /**
   * BigQuery datasets that TailorDB replications write into, e.g. `[warehouse]`.
   * A replication's `destination` is deployed without being listed here; list a
   * destination to keep it while no replication uses it, for example to grant
   * its service account access before adding replications.
   */
  dbReplicationDestinations?: TailorDBReplicationDestinationConfig[];
  /** Secret Manager vault configurations. Keys are vault names, values are records of secret names to values. */
  secrets?: SecretsConfig;
  /**
   * Enable inline sourcemaps in bundled functions for better error stack traces.
   * @default true
   * @deprecated since 2.24.0 — use `buildOptions.inlineSourcemap` instead. codemod: v3/define-config-build-options
   */
  inlineSourcemap?: boolean;
  /**
   * Controls which `console.*` and `logger.*` (from `@tailor-platform/sdk/runtime`)
   * calls remain in bundled functions.
   * @default "DEBUG"
   * @deprecated since 2.24.0 — use `buildOptions.logLevel` instead. codemod: v3/define-config-build-options
   */
  logLevel?: LogLevelInput;
  /** Options for how resolvers, executors, workflow jobs, and other functions are bundled. */
  buildOptions?: BuildOptions;
  /**
   * Value representation of `t.date()`, `t.datetime()`, and `t.time()` fields
   * that omit `as`. `"temporal"` gives them `Temporal.PlainDate`,
   * `Temporal.Instant`, and `Temporal.PlainTime` values; `"date"` gives them
   * `Date` values. Applied in every bundled function and in the
   * `tailor-runtime` Vitest environment. A field's own `as` takes precedence.
   * Run `tailor generate` after changing it so `tailor.d.ts` updates the field
   * types.
   * @example defaultDateRepresentation: "temporal"
   */
  defaultDateRepresentation?: "temporal" | "date";
  /**
   * Value representation of `t.decimal()` fields that omit `as`. `"decimal"`
   * gives them `Decimal` values from decimal.js; a field's own `as` takes
   * precedence, so `as: "string"` keeps one field a string. Applied in
   * resolvers, executors, workflow jobs, and auth hooks, and in the
   * `tailor-runtime` Vitest environment. TailorDB fields, hooks, and validators
   * are not affected. Run `tailor generate` after changing it so
   * `tailor.d.ts` updates the field types.
   * @example defaultDecimalRepresentation: "decimal"
   */
  defaultDecimalRepresentation?: "decimal";
  /**
   * Whether `deploy` puts the TailorDB namespaces that have pending migrations
   * into maintenance mode while it applies them. In maintenance mode, the
   * generated GraphQL create, update, delete, and bulk upsert operations of
   * every table in those namespaces are disabled and record events are not
   * published; `read` keeps its setting. Rows that resolvers, executors, and
   * workflows create, update, or delete meanwhile never publish an event, even
   * after maintenance mode ends.
   *
   * **Beta:** This API may change in future releases.
   *
   * - `false`: no maintenance mode. While migrations run, the SDK does
   *   not guarantee what concurrent requests observe: tables can be in an
   *   intermediate schema, and record writes made by migration scripts publish
   *   events to executors.
   * - `"migration"` (default): maintenance mode from the first pending migration
   *   until the last one completes.
   * - `"deploy"`: maintenance mode from the first pending migration until the
   *   deploy has applied every other change, including resolvers, executors,
   *   and workflows.
   *
   * A deploy without pending migrations never enters maintenance mode.
   * @example maintenanceMode: "migration"
   */
  maintenanceMode?: false | "migration" | "deploy";
}

/** Settings of an application apart from the services it exposes. */
export type ApplicationSettings = Pick<
  AppConfig,
  "cors" | "allowedIpAddresses" | "disableIntrospection" | "metadata"
>;

/** Settings that apply to a whole workspace, apart from its services and applications. */
export type WorkspaceSettings = Pick<
  AppConfig,
  | "httpAdapter"
  | "staticWebsites"
  | "aiGateways"
  | "secrets"
  | "buildOptions"
  | "defaultDateRepresentation"
  | "defaultDecimalRepresentation"
  | "maintenanceMode"
>;

/**
 * Values that a service namespace's functions receive in place of the root `env` values with the
 * same keys. Only keys of the root `env` can be overridden.
 */
type WorkspaceEnvOverride<Env> = [keyof Env] extends [never]
  ? Record<string, never>
  : { [Key in keyof Env]?: EnvEntry };

/** An application of `defineWorkspace()`: the workspace services it exposes, by name, and its own settings. */
export interface WorkspaceApplicationConfig<
  Db extends string,
  Resolver extends string,
  Auth extends string,
  Idp extends string,
> extends ApplicationSettings {
  /** TailorDB namespaces exposed in this application's GraphQL API. A namespace no application lists is reachable only through SQL. */
  db?: Db[];
  /** Resolver namespaces exposed in this application's GraphQL API. */
  resolver?: Resolver[];
  /** Auth service of this application. */
  auth?: Auth;
  /** IdP whose user management operations this application's GraphQL API exposes. At most one. */
  idp?: [] | [Idp];
}

/**
 * Workspace configuration for `defineWorkspace()`. The workspace owns every service, keyed by
 * name, and each entry of `apps` lists the services that application exposes.
 *
 * **Beta:** This API may change in future releases.
 */
export interface WorkspaceConfig<
  Env extends Record<string, EnvEntry> = Record<string, EnvEntry>,
  Db extends string = string,
  Resolver extends string = string,
  Auth extends string = string,
  Idp extends string = string,
> extends WorkspaceSettings {
  /**
   * Environment variables every function of the workspace receives, as `context.env` in
   * resolvers and the second argument `{ env }` in workflow job bodies. A resolver namespace,
   * the executors, and the workflows can override the value of a key declared here. The `Env`
   * type comes from the values here, so give an override the same type as the value it replaces.
   *
   * A value that looks like a credential is rejected, since `env` is deployed
   * as plaintext. When the detection is wrong about a value, wrap it as
   * `{ value, allowSecretReason }` to allow it and record why it is safe. Real
   * credentials belong in `defineSecretManager()`.
   */
  env?: Env;
  /** TailorDB namespaces with their table definition files. */
  db?: { [Namespace in Db]: TailorDBOwnServiceConfigInput };
  /** Resolver namespaces with their resolver files. */
  resolver?: {
    [Namespace in Resolver]: ResolverServiceConfig & { env?: WorkspaceEnvOverride<NoInfer<Env>> };
  };
  /** Executor files. */
  executor?: ExecutorServiceConfig & { env?: WorkspaceEnvOverride<NoInfer<Env>> };
  /** Workflow files. */
  workflow?: WorkflowServiceConfig & { env?: WorkspaceEnvOverride<NoInfer<Env>> };
  /** Auth services, each keyed by its name. */
  auth?: { [Name in Auth]: AuthOwnConfig & { name: Name } };
  /** IdPs, each keyed by its name. */
  idp?: { [Name in Idp]: IdPOwnConfig };
  /**
   * Applications, keyed by name: 3 to 30 lowercase letters, digits, or hyphens, starting and ending
   * with a letter or digit.
   */
  apps: {
    [name: string]: WorkspaceApplicationConfig<
      NoInfer<Db>,
      NoInfer<Resolver>,
      NoInfer<Auth>,
      NoInfer<Idp>
    >;
  };
}

/**
 * Single-application configuration for `defineApp()`: the shape of `defineConfig()` without
 * `id`, without services marked `external`, and with a single IdP.
 *
 * **Beta:** This API may change in future releases.
 */
export type AppDefinition = Omit<
  AppConfig,
  "id" | "db" | "resolver" | "auth" | "idp" | "inlineSourcemap" | "logLevel"
> & {
  /** TailorDB service configuration with table definition files. */
  db?: { [namespace: string]: TailorDBOwnServiceConfigInput };
  /** Resolver service configuration with resolver files. */
  resolver?: { [namespace: string]: ResolverServiceConfig };
  /** Auth configuration (single object, not an array). */
  auth?: AuthOwnConfig;
  /** Identity Provider configuration: a single IdP, e.g. `myIdp`. */
  idp?: IdPOwnConfig;
};
