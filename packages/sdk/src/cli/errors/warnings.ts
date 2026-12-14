import { AsyncLocalStorage } from "node:async_hooks";
import { logger } from "#/cli/ui/logger";
import { getErrorDiagnostics, withErrorDiagnostics } from "./error-diagnostics";
import { plainRedactedCopy, type ErrorEnvelope } from "./error-json";
import { isCLIError } from "./errors";
import type { CLIWarningType } from "./warning-types";
import type { Jsonifiable } from "type-fest";

/** The types whose warnings carry their facts as fields of their own, which a deploy result lists. */
type FieldWarningType =
  | "missingDependentApp"
  | "onAppLabelsDropped"
  | "skippedSecret"
  | "unmanaged"
  | "workspaceSdkVersionNotRecorded";

type MessageWarningType = Exclude<CLIWarningType, FieldWarningType>;

/** The context the warnings of these types always have. */
interface RequiredWarningContexts {
  migrationNotice: { namespace: string; migrationNumber: number };
  typeDefinitionsFailed: {
    /** The config whose type definitions were not written. */
    configPath: string;
    /** The failure, as `--json` prints an error. */
    error: ErrorEnvelope["error"];
  };
}

/**
 * Something a call went on despite, which the caller may want to act on.
 *
 * `type` names what happened; the warning type reference in the CLI docs lists every type. The
 * types whose warnings carry their facts as fields of their own, in place of a `message`, are not
 * this shape.
 */
export type CLIWarning<T extends MessageWarningType = MessageWarningType> = T extends unknown
  ? {
      type: T;
      /** What happened. */
      message: string;
      /** What to do about it, when there is something to do. */
      suggestion?: string | undefined;
    } & (T extends keyof RequiredWarningContexts
      ? {
          /** The facts behind it, such as the names of the resources it is about. */
          context: RequiredWarningContexts[T];
        }
      : {
          /** The facts behind it, such as the names of the resources it is about. */
          context?: Readonly<Record<string, Jsonifiable | undefined>> | undefined;
        })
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

interface WarningScope {
  warnings: CLIWarning[];
  recordedKeys: Set<string>;
  parent: WarningScope | undefined;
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
    scope.warnings.push(recorded);
  }
}

/**
 * Run a call and collect the warnings it reports, so the caller can read them instead of stderr.
 * Calls running at once collect their own warnings. When the call throws, the error carries the
 * warnings in its JSON `context.warnings` (see `errorToJson`).
 * @param run - The call, such as `() => listMachineUsers()`
 * @returns What the call returned, and its warnings in the order they were reported
 */
export async function collectWarnings<T>(run: () => T | Promise<T>): Promise<CollectedWarnings<T>> {
  const scope: WarningScope = {
    warnings: [],
    recordedKeys: new Set(),
    parent: scopes.getStore(),
  };
  try {
    const value = await scopes.run(scope, run);
    return { value, warnings: scope.warnings };
  } catch (error) {
    throw withWarnings(error, scope.warnings);
  }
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
  return withErrorDiagnostics(error, {
    context: {
      ...(isCLIError(error) ? error.context : {}),
      ...getErrorDiagnostics(error).context,
      warnings: warnings.map((warning) => ({ ...warning })),
    },
  });
}

/** Forget which warnings were printed once, for tests. */
export function resetPrintedWarnings(): void {
  printedKeys.clear();
}

function plainWarning(warning: CLIWarning): CLIWarning {
  return plainRedactedCopy(warning);
}
