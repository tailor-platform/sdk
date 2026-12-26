import { CLIError } from "#/cli/errors/errors";
import {
  assertSkippableSteps,
  type EarlierStepsRecord,
  readStepsOnNextDeploy,
} from "./migration-workflow";
import type { OperatorClient } from "#/cli/platform/client";
import type { MigrationCommandContext } from "#/cli/tailordb/migrate/hints";
import type {
  InProgressMigration,
  MigrationInProgress,
  PendingMigration,
} from "#/cli/tailordb/migrate/types";

/** The deploy option that skips steps, named for `deploy()` and the CLI alike. */
export const MIGRATION_SKIP_STEPS_OPTION = "`migrationSkipSteps` / `--migration-skip-steps`";

/**
 * Parse the `--migration-skip-steps` value into steps keyed by namespace.
 * @param value - Comma-separated `<namespace>/<step>` entries
 * @returns Steps to skip, keyed by namespace
 */
export function parseMigrationSkipSteps(value: string | undefined): Map<string, string[]> {
  const byNamespace = new Map<string, string[]>();
  if (value === undefined) return byNamespace;
  for (const entry of value.split(",")) {
    const separator = entry.indexOf("/");
    const namespace = entry.slice(0, separator);
    const step = entry.slice(separator + 1);
    if (separator <= 0 || step === "") {
      throw CLIError({
        code: "MIGRATION_SKIP_STEPS_FORMAT_INVALID",
        message: `'${entry}' is not a step to skip.`,
        suggestion:
          "Write each step as <namespace>/<step> and separate entries with commas, e.g. --migration-skip-steps main-db/backfillUser,main-db/backfillInvoice.",
        context: { entry },
      });
    }
    const steps = byNamespace.get(namespace) ?? [];
    if (!steps.includes(step)) steps.push(step);
    byNamespace.set(namespace, steps);
  }
  return byNamespace;
}

/**
 * Write skipped steps back as the `--migration-skip-steps` value.
 * @param steps - Steps to skip, keyed by namespace
 * @returns The option value, or undefined when there is nothing to skip
 */
export function formatMigrationSkipSteps(
  steps: ReadonlyMap<string, readonly string[]> | undefined,
): string | undefined {
  const entries = [...(steps ?? [])].flatMap(([namespace, names]) =>
    names.map((name) => `${namespace}/${name}`),
  );
  return entries.length > 0 ? entries.join(",") : undefined;
}

/**
 * Keep the requested skips that belong to the namespaces of one config.
 * @param requested - Steps to skip, keyed by namespace
 * @param namespaces - TailorDB namespaces of the config
 * @returns The requested skips for those namespaces
 */
export function selectSkipStepsOfNamespaces(
  requested: ReadonlyMap<string, readonly string[]> | undefined,
  namespaces: Iterable<string>,
): Map<string, readonly string[]> {
  const own = new Set(namespaces);
  return new Map([...(requested ?? [])].filter(([namespace]) => own.has(namespace)));
}

export interface MigrationSkipStepsCheck {
  client: OperatorClient;
  workspaceId: string;
  /** Steps to skip, keyed by namespace. */
  requested: ReadonlyMap<string, readonly string[]>;
  pendingMigrations: readonly Pick<PendingMigration, "namespace" | "number" | "scriptForm">[];
  /** Migrations an earlier deploy left in progress, by namespace. */
  inProgressByNamespace: Readonly<Record<string, MigrationInProgress>>;
  /** Executions of those migrations that this deploy waited for. */
  awaitedRuns?: ReadonlySet<string> | undefined;
  /** Config and workspace selection of the run, kept in the commands its errors suggest. */
  commandContext: MigrationCommandContext;
}

/**
 * Create the error for requested skips in a namespace that has no multi-step migration in progress.
 * @param namespace - TailorDB namespace of the entries
 * @param steps - Steps requested to skip in the namespace
 * @returns The error
 */
export function noStepsToSkipError(namespace: string, steps: readonly string[]): CLIError {
  return CLIError({
    code: "MIGRATION_SKIP_STEPS_INVALID",
    message: `Cannot skip steps in namespace '${namespace}': no multi-step migration of it is partially applied by an earlier deploy.`,
    suggestion: `Skipping applies only to a multi-step migration that an earlier deploy left partially applied. Remove these entries from ${MIGRATION_SKIP_STEPS_OPTION}.`,
    context: { namespace, requested: [...steps] },
  });
}

/**
 * Reject requested skips that cannot apply, before any migration runs.
 * @param check - The requested skips and the state they are checked against
 */
export async function assertMigrationSkipSteps(check: MigrationSkipStepsCheck): Promise<void> {
  const { client, workspaceId, requested, pendingMigrations, inProgressByNamespace } = check;
  for (const [namespace, steps] of requested) {
    const inProgress = inProgressByNamespace[namespace];
    const migration = pendingMigrations.find(
      (pending) =>
        pending.namespace === namespace &&
        pending.number === inProgress?.number &&
        pending.scriptForm?.kind === "steps",
    );
    if (!inProgress || migration?.scriptForm?.kind !== "steps") {
      throw noStepsToSkipError(namespace, steps);
    }
    await assertSkippableSteps({
      client,
      workspaceId,
      namespace,
      migrationNumber: migration.number,
      order: migration.scriptForm.order,
      inProgress,
      requested: steps,
      commandContext: check.commandContext,
    });
  }
}

/**
 * Add to a migration's record whether this deploy waited for the run it names.
 * @param inProgress - What an earlier deploy recorded
 * @param awaitedRuns - Executions the deploy waited for
 * @returns The record with `awaited`
 */
export function withAwaited(
  inProgress: MigrationInProgress,
  awaitedRuns: ReadonlySet<string> | undefined,
): EarlierStepsRecord {
  const { executionId } = inProgress;
  return {
    ...inProgress,
    awaited: executionId !== undefined && awaitedRuns?.has(executionId) === true,
  };
}

/**
 * Read what the next deploy does with each multi-step migration in progress. Requests nothing when
 * there is none.
 * @param check - The pending migrations, the requested skips, and what earlier deploys recorded
 * @returns One entry per multi-step migration in progress
 */
export async function readInProgressMigrations(
  check: MigrationSkipStepsCheck,
): Promise<InProgressMigration[]> {
  const reads = check.pendingMigrations.map(async ({ namespace, number, scriptForm }) => {
    const inProgress = check.inProgressByNamespace[namespace];
    if (inProgress?.number !== number || scriptForm?.kind !== "steps") return [];
    const { client, workspaceId, commandContext } = check;
    return await readStepsOnNextDeploy({
      client,
      workspaceId,
      namespace,
      migrationNumber: number,
      order: scriptForm.order,
      inProgress: withAwaited(inProgress, check.awaitedRuns),
      requested: check.requested.get(namespace) ?? [],
      commandContext,
    });
  });
  return (await Promise.all(reads)).flat();
}

/**
 * Reject requested skips for a namespace that no deployed config defines.
 * @param requested - Steps to skip, keyed by namespace
 * @param knownNamespaces - TailorDB namespaces of every config in this deploy
 */
export function assertSkipNamespacesKnown(
  requested: ReadonlyMap<string, readonly string[]>,
  knownNamespaces: ReadonlySet<string>,
): void {
  for (const [namespace, steps] of requested) {
    if (knownNamespaces.has(namespace)) continue;
    const namespaces = [...knownNamespaces];
    throw CLIError({
      code: "MIGRATION_SKIP_STEPS_INVALID",
      message: `Cannot skip steps in namespace '${namespace}': no deployed config defines a TailorDB namespace with that name.`,
      suggestion:
        namespaces.length > 0
          ? `Use one of the TailorDB namespaces: ${namespaces.join(", ")}.`
          : `The deployed config defines no TailorDB namespace. Remove ${MIGRATION_SKIP_STEPS_OPTION}.`,
      context: { namespace, requested: [...steps], namespaces },
    });
  }
}
