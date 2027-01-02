import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { logger } from "#/cli/ui/logger";
import { getErrorDiagnostics, withErrorDiagnostics } from "./error-diagnostics";
import { plainRedactedCopy, type ErrorEnvelope } from "./error-json";
import { isCLIError } from "./errors";
import type { ScriptExprKind } from "#/parser/service/tailordb/types";
import type { CLIWarningType } from "./warning-types";
import type { Jsonifiable } from "type-fest";

/** The types whose warnings carry their facts as fields of their own, which a deploy plan lists. */
type FieldWarningType = "missingDependentApp" | "skippedSecret" | "unmanaged";

type MessageWarningType = Exclude<CLIWarningType, FieldWarningType>;

/** A failure behind a warning, in the form `--json` prints an error. */
export type WarningError = ErrorEnvelope["error"];

/** The migration a warning is about. */
type MigrationContext = { namespace: string; migrationNumber: number };

/** The tables a migration left restricted, by namespace. */
type RestrictedTablesContext = { restrictedTables: { namespace: string; tables: string[] }[] };

/** The `name:url[/path]` placeholder a warning is about. */
type StaticWebsiteUrlContext = {
  staticWebsite: string;
  /** The placeholder as the config declares it. */
  value: string;
};

/** Why the functions of a deploy that failed keep the code it gave them. */
export type FunctionsKeptReason =
  | "checkpointChanged"
  | "checkpointUnreadable"
  | "deployStopped"
  | "earlierDeploy"
  | "tablesChanged"
  | "uploadFailed";

/** A table that has an entry for every type, each a context JSON can hold. */
type CheckedWarningContexts<
  T extends Record<MessageWarningType, Readonly<Record<string, Jsonifiable | undefined>>>,
> = T;

/** Who holds a workspace's deploy lock, as the holder and the Platform describe it. */
export type DeployLockHolder = {
  lockId: string;
  /** Email address of the user, or the user ID when a machine user holds the lock. */
  user: string;
  /** Command that holds the lock, without `tailor`, such as `deploy`. */
  operation: string;
  /** What the holder added, such as the URL of its CI run. */
  description?: string | undefined;
  /** ISO 8601. */
  acquiredAt?: string | undefined;
  /** ISO 8601; the holder extends it while it runs. */
  expiresAt?: string | undefined;
};

/** The facts the warnings of each type carry in `context`. */
type WarningContexts = CheckedWarningContexts<{
  appIdMissing: { configPath: string; lockKey?: string | undefined };
  applicationNotShown: { application: string };
  authConnectionUnauthorized: { name: string };
  authServiceNotDeployed: { namespace: string };
  configIdAlsoInLock: { lockKey: string; configPath: string };
  configIdNotInLock: { lockKey: string; configPath: string };
  configIdNotRemoved: { lockKey: string; configPath: string };
  deleteSkippedStillReferenced: { resourceType: string; name: string };
  deployAborted: { error: WarningError };
  deployLockHeld: { workspaceId: string; holder: DeployLockHolder };
  deployLockNotReleased: { workspaceId: string };
  deployLockRequestFailed: { workspaceId: string; error: string };
  deployLockUnknown: { workspaceId: string; error: string };
  downstreamExecutionNotTracked: {
    executor: string;
    jobId: string;
    target: "workflow" | "function";
    executionId: string;
    error: WarningError;
  };
  envStaticWebsiteUrlPending: StaticWebsiteUrlContext & { envKey: string };
  envStaticWebsiteUrlUnresolved: StaticWebsiteUrlContext & { envKey: string };
  envValueLooksLikeCredential: { path: string; configPath: string };
  executorCallbackNamesUnavailable: {
    executor: string;
    file: string;
    callback: "condition" | "response.body" | "url" | "requestBody" | "variables" | "args";
    names: string[];
    reason: "unavailable" | "tooLong" | "buildFailed";
    blockedBy?: string[] | undefined;
  };
  executorTriggerNamespaceAmbiguous: {
    executor: string;
    resourceType: string;
    resource: string;
    namespaces: string[];
    namespace: string;
  };
  filePatternGlobFailed: { pattern: string; baseDir: string; error: string };
  functionArgumentIgnored: { functionName?: string | undefined };
  filePatternsCwdFallback: { baseDir: string; patterns: string[] };
  functionsKeepNewCode: {
    reason: FunctionsKeptReason;
    application?: string | undefined;
    configPath: string;
    functions: string[];
    error?: WarningError | undefined;
    errors?: Record<string, WarningError> | undefined;
  };
  httpAdapterBundleLarge: {
    name: string;
    kind: "input" | "output";
    file: string;
    byteLength: number;
    recommendedBytes: number;
  };
  idpAllowedEmailDomainsEmpty: { namespace: string };
  idpClientNotDeletable: { namespace: string; client: string };
  idpClientSecretReplaced: { namespace: string; client: string };
  idpClientVaultNotWritten: { namespace: string; client: string };
  idpPermissionMissing: { namespace: string };
  idpPermitOmitted: { namespace: string; rules: string[] };
  idpPermitsAnyLoggedInUser: { namespace: string; rules: string[] };
  keyringStoreFailed: { error: WarningError };
  keyringUnavailable: Record<string, never>;
  migrationCheckpointOutsideHistory: { namespace: string; remoteCheckpoint: number | null };
  migrationCheckpointUnconfirmed: MigrationContext &
    Partial<RestrictedTablesContext> & {
      remoteCheckpoint?: number | null | undefined;
      error?: WarningError | undefined;
    };
  migrationCleanupFailed: MigrationContext;
  migrationInProgressRecordNotCleared: MigrationContext & { error: WarningError };
  migrationNotice: MigrationContext;
  migrationPartiallyApplied: MigrationContext &
    RestrictedTablesContext & { error?: WarningError | undefined };
  migrationRecordEventsNotPublished: { namespace: string; tables: string[] };
  migrationRecordNotRemoved: {
    namespace: string;
    record: "maintenanceMode" | "pendingDeletion" | "startedMigration";
    error: WarningError;
  };
  migrationRestorationFailed: Partial<RestrictedTablesContext> & {
    application?: string | undefined;
    configPath?: string | undefined;
    error?: WarningError | undefined;
  };
  migrationRestorationSkipped: {
    code: string;
    namespace: string;
    expectedCheckpoint?: number | null | undefined;
    remoteCheckpoint?: number | null | undefined;
    tables?: string[] | undefined;
  };
  migrationRollbackFailed: MigrationContext & {
    table?: string | undefined;
    permission?: string | undefined;
    error?: WarningError | undefined;
  };
  migrationRollbackIncomplete: MigrationContext &
    Partial<RestrictedTablesContext> & {
      tables?: string[] | undefined;
      permissions?: string[] | undefined;
      error?: WarningError | undefined;
    };
  migrationRolledBack: MigrationContext;
  migrationStepsIgnored: MigrationContext;
  migrationTablesLeftToDelete: MigrationContext & { tables: string[] };
  nestedStartCall: { file: string; call: string; parentCall: string };
  newerConfigVersionAvailable: {
    latestVersion?: number | undefined;
    latestMinSdkVersion: string;
  };
  oauth2ClientsNotListed: { namespace: string };
  onAppLabelsDropped: { resourceType: string; name: string; applications: string[] };
  preMigrationSchemaNotRestored: MigrationContext & { error: WarningError };
  profileWorkspaceConflict: {
    profile: string;
    profileWorkspaceId: string;
    variableWorkspaceId: string;
    envFile?: string | undefined;
  };
  replicationDestinationNotWritable: {
    name: string;
    dataset: string;
    serviceAccountEmail?: string | undefined;
    reason?: string | undefined;
  };
  requestNotValidated: {
    application?: string | undefined;
    resourceType: string;
    name: string;
    action: string;
    error: string;
  };
  reservedVaultNamePrefix: { vault: string; prefix: string };
  resolverPermissionMissing: { namespace: string; resolvers: string[] };
  serviceFilesNotFound: {
    service: "executor" | "resolver";
    namespace?: string | undefined;
    patterns: string[];
  };
  startedJobsNotRun: { job?: string | undefined };
  staticWebsiteFilesNotFound: { name: string; directory: string };
  staticWebsiteLookupFailed: StaticWebsiteUrlContext & { error: string };
  staticWebsiteNotFound: StaticWebsiteUrlContext;
  staticWebsiteUrlNotAssigned: StaticWebsiteUrlContext;
  tailordbNamespacesNotFound: Record<string, never>;
  tailordbPermitOmitted: { namespace: string; table: string; rules: string[] };
  tailordbScriptNamesUnavailable: {
    table: string;
    file: string;
    script: ScriptExprKind;
    names: string[];
  };
  temporaryResourcesRemain: {
    subject: string;
    resources?: { kind: string; name: string }[] | undefined;
    namespace?: string | undefined;
    migrationNumber?: number | undefined;
    error?: WarningError | undefined;
  };
  tsconfigCwdFallback: { baseDir: string };
  typeDefinitionsFailed: { configPath: string; error: WarningError };
  typeDefinitionsStale: { configPath: string; path: string };
  unlabeledRunResourcesKept: { resources: { kind: string; name: string }[] };
  workflowExecutionsNotCounted: { name: string; error: WarningError };
  workflowFileNotParsed: { file: string; errors: string[] };
  workflowRunStartUnconfirmed: { runId: string };
  workflowLogsNotFetched: {
    workflowExecutionId: string;
    functionExecutionId?: string | undefined;
    error: WarningError;
  };
  workspaceFolderNameUnresolved: { organizationId: string; folderId: string; error: string };
  workspaceSdkVersionNotRecorded: { workspaceId: string; error: string };
  workspaceSelectionNotSaved: {
    workspaceId: string;
    configPaths?: string[] | undefined;
    error: string;
  };
}>;

/** The fields the warnings of a type keep beside `context` from the shape they had before it. */
interface FieldsKeptBesideContext {
  workspaceSdkVersionNotRecorded: {
    /**
     * The failure's message.
     * @deprecated since 2.58.0 — read `context.error` instead. codemod: v3/workspace-sdk-version-warning-details
     */
    details: string;
  };
}

/**
 * Something a call went on despite, which the caller may want to act on.
 *
 * `type` names what happened; the warning type reference in the CLI docs lists every type and the
 * keys of its `context`. The types whose warnings carry their facts as fields of their own, in
 * place of a `message`, are not this shape.
 */
export type CLIWarning<T extends MessageWarningType = MessageWarningType> = T extends unknown
  ? {
      type: T;
      /** What happened. */
      message: string;
      /** What to do about it, when there is something to do. */
      suggestion?: string | undefined;
      /** The facts behind it, such as the names of the resources it is about. */
      context: WarningContexts[T];
    } & (T extends keyof FieldsKeptBesideContext ? FieldsKeptBesideContext[T] : unknown)
  : never;

/** How {@link reportWarning} reports a warning. */
export interface ReportWarningOptions {
  /**
   * Print the warning once per process for this key, and record it once in each
   * {@link collectWarnings} call, for a warning that loading the same input again repeats.
   */
  onceKey?: string | undefined;
}

/** What {@link collectWarnings} returns: the value of the call and what it warned about. */
export interface CollectedWarnings<T> {
  value: T;
  warnings: CLIWarning[];
}

/** A warning a call reported, with the key it was reported once for. */
export interface ReportedWarning {
  warning: CLIWarning;
  onceKey?: string | undefined;
}

/** What {@link captureWarnings} returns: the value of the call and what it warned about. */
export interface CapturedWarnings<T> {
  value: T;
  reported: ReportedWarning[];
}

interface WarningScope {
  reported: ReportedWarning[];
  recordedKeys: Set<string>;
  parent: WarningScope | undefined;
  forward?: ((warning: CLIWarning) => void) | undefined;
}

const scopes = new AsyncLocalStorage<WarningScope>();
const printedKeys = new Set<string>();

/**
 * Print a warning to stderr, and record it in each enclosing {@link collectWarnings} call.
 * @param warning - The warning
 * @param options - Whether to print and record it once
 */
export function reportWarning(warning: CLIWarning, options?: ReportWarningOptions): void {
  const key = options?.onceKey;
  if (key === undefined || !printedKeys.has(key)) {
    if (key !== undefined) printedKeys.add(key);
    logger.warn(warning.message);
    if (warning.suggestion) logger.log(warning.suggestion);
  }
  recordWarning(warning, options);
}

/**
 * Record a warning in each enclosing {@link collectWarnings} call without printing it, for a
 * warning that reaches the user another way, such as a progress event the command prints.
 * @param warning - The warning
 * @param options - Whether to record it once
 */
export function recordWarning(warning: CLIWarning, options?: ReportWarningOptions): void {
  const key = options?.onceKey;
  const recorded = plainWarning(warning);
  for (let scope = scopes.getStore(); scope; scope = scope.parent) {
    if (key !== undefined) {
      if (scope.recordedKeys.has(key)) continue;
      scope.recordedKeys.add(key);
    }
    scope.reported.push({ warning: recorded, onceKey: key });
    scope.forward?.(recorded);
  }
}

/**
 * Run a call and collect the warnings it reports, so the caller can read them instead of stderr.
 * Calls running at once collect their own warnings. When the call throws, the error carries the
 * warnings in its JSON `context.warnings` (see `errorToJson`); an error that several calls throw,
 * such as one abort reason, carries the warnings of each.
 * @param run - The call, such as `() => listMachineUsers()`
 * @returns What the call returned, and its warnings in the order they were reported
 */
export async function collectWarnings<T>(run: () => T | Promise<T>): Promise<CollectedWarnings<T>> {
  const scope = newScope();
  try {
    const value = await scopes.run(scope, run);
    return { value, warnings: scopeWarnings(scope) };
  } catch (error) {
    throw withWarnings(error, scopeWarnings(scope));
  }
}

/**
 * Run a call and return the warnings it reports with their `onceKey`, so they can be reported
 * again with {@link reportWarning}, such as when a cached build is restored. They still reach each
 * enclosing {@link collectWarnings} call, and an error the call throws passes through unchanged.
 * @param run - The call
 * @returns What the call returned, and its warnings in the order they were reported
 */
export async function captureWarnings<T>(run: () => Promise<T>): Promise<CapturedWarnings<T>> {
  const scope = newScope();
  const value = await scopes.run(scope, run);
  return { value, reported: scope.reported };
}

/**
 * Run a call and hand each warning it reports to a listener as soon as it is recorded, for a call
 * whose warnings reach the caller as events rather than in a result. They still reach each
 * enclosing {@link collectWarnings} call, and an error the call throws passes through unchanged.
 * @param onWarning - Receives each warning
 * @param run - The call
 * @returns What the call returned
 */
export async function forwardWarnings<T>(
  onWarning: (warning: CLIWarning) => void,
  run: () => Promise<T>,
): Promise<T> {
  return await scopes.run({ ...newScope(), forward: onWarning }, run);
}

/**
 * Run a call that returns an object, and add the warnings it reports to that object.
 * @param run - The call
 * @returns What the call returned, with `warnings` when it reported any
 */
export async function withCollectedWarnings<T extends object>(
  run: () => Promise<T>,
): Promise<T & { warnings?: CLIWarning[] }> {
  const { value, warnings } = await collectWarnings(run);
  return warnings.length > 0 ? { ...value, warnings } : value;
}

/**
 * Add warnings to the JSON `context` of an error, keeping the context it already has.
 * @param error - The error
 * @param warnings - The warnings reported before it
 * @returns The same error
 */
function withWarnings(error: unknown, warnings: readonly CLIWarning[]): unknown {
  if (warnings.length === 0 || !(error instanceof Error)) return error;
  const { context } = getErrorDiagnostics(error);
  const attached = (context?.warnings ?? []) as readonly CLIWarning[];
  const listed = (list: readonly CLIWarning[], warning: CLIWarning) =>
    list.some((other) => isDeepStrictEqual(other, warning));
  const merged = [...attached.filter((earlier) => !listed(warnings, earlier)), ...warnings];
  return withErrorDiagnostics(error, {
    context: {
      ...(isCLIError(error) ? error.context : {}),
      ...context,
      warnings: merged.map((warning) => ({ ...warning })),
    },
  });
}

function newScope(): WarningScope {
  return { reported: [], recordedKeys: new Set(), parent: scopes.getStore() };
}

function scopeWarnings(scope: WarningScope): CLIWarning[] {
  return scope.reported.map(({ warning }) => warning);
}

/** Forget which warnings were printed once, for tests. */
export function resetPrintedWarnings(): void {
  printedKeys.clear();
}

function plainWarning(warning: CLIWarning): CLIWarning {
  return plainRedactedCopy(warning);
}
