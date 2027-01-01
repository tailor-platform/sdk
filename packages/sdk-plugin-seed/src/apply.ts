import {
  assertNoActiveScriptWorkflow,
  buildOptionsOf,
  bundleSeedScript,
  chunkSeedData,
  initOperatorClient,
  loadAccessToken,
  loadSeedContext,
  loadWorkspaceId,
  truncate,
  withScriptWorkflow,
  deploymentArgs,
  defineAppCommand,
  logger,
  prompt,
  styles,
  arg,
  withSourceLocation,
  printTypeDefinitions,
  printTruncateProgress,
} from "@tailor-platform/sdk/cli";
import { sortBySelfReference } from "@tailor-platform/shared/seed-order";
import * as path from "pathe";
import { z } from "zod";
import {
  allDatasetsArg,
  assertDatasetSelection,
  datasetArg,
  noBaseArg,
  groupByUpsert,
  resolveNoBase,
  selectDatasets,
  upsertResolver,
} from "./datasets";
import { seededIdps, selectEntities } from "./entities";
import {
  entityNameOf,
  keyedByEntityName,
  namespaceEntityNames,
  selectedTables,
} from "./entity-names";
import { parseExecutionResult } from "./execution-result";
import { resolveSeedInvoker } from "./invoker";
import {
  assertSeedDataDirectory,
  loadLocatedSeedRows,
  loadSeedData,
  relativeRowLocation,
} from "./jsonl";
import { topologicalSort } from "./topo-sort";
import { IDP_SEED_WORKFLOW_KINDS, seedWorkflowName } from "./workflow-name";
import type { UpsertRun } from "./datasets";
import type { EntitySelection, SeedIdp } from "./entities";
import type { LocatedSeedRow } from "./jsonl";
import type { SeedWorkflowKind } from "./workflow-name";
import type {
  OperatorClient,
  RunScript,
  SeedBundleBuildOptions,
  SeedData,
  SeedContext,
  SeedNamespaceConfig,
} from "@tailor-platform/sdk/cli";

interface SeedExecutionContext {
  operatorClient: OperatorClient;
  workspaceId: string;
  authNamespace: string;
  machineUserName: string;
  appName: string | undefined;
  profile: string | undefined;
}

interface SeedWorkflowParams {
  execution: SeedExecutionContext;
  /** What the script seeds. */
  kind: SeedWorkflowKind;
  namespace: string;
  description: string;
  code: string;
}

/**
 * Run a seed script as a temporary workflow named `tailor-seed-<kind>--<namespace>`.
 * @param params - Script and the namespace it seeds
 * @param use - Receives the function that starts the script
 * @returns What `use` returned
 */
function withSeedWorkflow<T>(
  params: SeedWorkflowParams,
  use: (run: RunScript) => Promise<T>,
): Promise<T> {
  const { execution, kind, namespace, description, code } = params;
  const { profile } = execution;
  return withScriptWorkflow(
    {
      client: execution.operatorClient,
      workspaceId: execution.workspaceId,
      name: seedWorkflowName(kind, namespace),
      description,
      code,
      invoker: {
        namespace: execution.authNamespace,
        machineUserName: execution.machineUserName,
      },
      appName: execution.appName,
      leftoverNote: "It is removed by the next run of the same seed script for this namespace.",
      profile,
    },
    use,
  );
}

interface UpsertRunData {
  upsert: boolean;
  data: SeedData;
}

interface NamespaceSeedPlan {
  namespace: string;
  sortedTypes: string[];
  /** Entity name of each table, as data files and results name it. */
  entityNames: Record<string, string>;
  /** Rows of each run of directories that share an upsert setting, in the order the runs apply. */
  runs: UpsertRunData[];
  selfRefTypes: string[];
  selfRefFields: Record<string, string[]>;
  selfRefKeys: Record<string, Record<string, string>>;
}

interface SeedNamespaceParams {
  execution: SeedExecutionContext;
  plan: NamespaceSeedPlan;
  configDir: string;
  buildOptions: SeedBundleBuildOptions;
}

interface NamespaceSeedPlanParams {
  nsConfig: SeedNamespaceConfig;
  typesToSeed: string[];
  upsertRuns: UpsertRun[];
}

interface SeedResult {
  success: boolean;
  processed: Record<string, number>;
}

function createChunkProgressLogger(
  total: number,
  indent = "    ",
): (index: number, details: string) => void {
  if (total > 1) {
    logger.log(styles.dim(`${indent}Split into ${total} chunks`));
  }
  return (index, details) => {
    if (total > 1) {
      logger.log(styles.dim(`${indent}Chunk ${index + 1}/${total}: ${details}`));
    }
  };
}

function buildNamespaceSeedPlan(params: NamespaceSeedPlanParams): NamespaceSeedPlan {
  const { nsConfig, typesToSeed, upsertRuns } = params;
  const selfRefFields = nsConfig.selfRefFields ?? {};
  const selfRefKeys = nsConfig.selfRefKeys ?? {};
  const sortedTypes = topologicalSort(typesToSeed, nsConfig.dependencies);
  const entityNames = Object.fromEntries(
    sortedTypes.map((type) => [type, entityNameOf(nsConfig, type)]),
  );
  const runs = upsertRuns.map(({ dirs, upsert }) => {
    const entityData = loadSeedData(
      dirs,
      sortedTypes.map((type) => entityNames[type] ?? type),
      {
        requireId: upsert,
        requiredFieldsByType: upsert ? keyedByEntityName(nsConfig, nsConfig.requiredFields) : {},
      },
    );
    const data = Object.fromEntries(
      sortedTypes.map((type) => [type, entityData[entityNames[type] ?? type] ?? []]),
    );
    return { upsert, data };
  });
  return {
    namespace: nsConfig.namespace,
    sortedTypes,
    entityNames,
    runs,
    selfRefTypes: nsConfig.selfRefTypes,
    selfRefFields,
    selfRefKeys,
  };
}

/**
 * Order the rows of a plan by table first and by run second, so a table is seeded before the
 * tables that reference it whichever directory each row comes from. Neighbouring steps with the
 * same upsert setting share one step.
 * @param plan - Plan of one namespace
 * @returns Steps in the order they are seeded
 */
function seedSteps(plan: NamespaceSeedPlan): UpsertRunData[] {
  const steps: UpsertRunData[] = [];
  for (const type of plan.sortedTypes) {
    // A self-referencing table is sorted across every run before chunkSeedData splits it by
    // byte size, so a parent is applied before its children whichever directory each is in.
    const upsertOf = new Map<object, boolean>();
    let records = plan.runs.flatMap(({ upsert, data }) =>
      (data[type] ?? []).map((row) => {
        upsertOf.set(row, upsert);
        return row;
      }),
    );
    const fields = plan.selfRefFields[type];
    if (plan.selfRefTypes.includes(type) && fields && fields.length > 0) {
      records = sortBySelfReference(records, fields, plan.selfRefKeys[type]);
    }
    for (const row of records) {
      const upsert = upsertOf.get(row) ?? false;
      const last = steps.at(-1);
      if (last?.upsert === upsert) {
        (last.data[type] ??= []).push(row);
      } else {
        steps.push({ upsert, data: { [type]: [row] } });
      }
    }
  }
  return steps;
}

async function seedNamespace(params: SeedNamespaceParams): Promise<SeedResult> {
  const { execution, plan, configDir, buildOptions } = params;
  const { namespace, sortedTypes, entityNames, selfRefTypes, selfRefFields, selfRefKeys } = plan;
  const processedTotals: Record<string, number> = {};

  const steps = seedSteps(plan);
  const typesWithData = sortedTypes.filter((type) =>
    steps.some((step) => step.data[type] !== undefined),
  );
  if (typesWithData.length === 0) {
    logger.log(styles.dim(`  [${namespace}] No data to seed`));
    return { success: true, processed: processedTotals };
  }

  const upserts = new Set(steps.map((step) => step.upsert));
  const mode = upserts.size > 1 ? "upsert and insert" : upserts.has(true) ? "upsert" : "insert";
  logger.info(
    `  [${namespace}] Seeding ${typesWithData.length} tables via Kysely batch ${mode}...`,
    { mode: "plain" },
  );

  const bundled = await bundleSeedScript(namespace, typesWithData, configDir, buildOptions);
  const chunks = steps.flatMap(({ upsert, data }) =>
    chunkSeedData({ data, order: sortedTypes, codeByteSize: 0 }).map((chunk) => ({
      ...chunk,
      upsert,
    })),
  );

  if (chunks.length === 0) {
    logger.log(styles.dim(`  [${namespace}] No data to seed`));
    return { success: true, processed: processedTotals };
  }
  const logChunkProgress = createChunkProgressLogger(chunks.length);

  let success = true;
  await withSeedWorkflow(
    {
      execution,
      kind: "tailordb",
      namespace,
      description: `Temporary function for seeding TailorDB namespace ${namespace}`,
      code: bundled.bundledCode,
    },
    async (runScript) => {
      for (const [index, chunk] of chunks.entries()) {
        const { upsert } = chunk;
        logChunkProgress(index, chunk.order.join(", "));

        const result = await runScript({
          data: chunk.data,
          order: chunk.order,
          selfRefTypes,
          selfRefFields,
          selfRefKeys,
          upsert,
        });

        const { success: chunkSuccess, parsed, errors } = parseExecutionResult(result, "    ");
        const processed = (parsed.processed ?? {}) as Record<
          string,
          { inserted: number; updated: number; skipped: number }
        >;
        for (const [type, counts] of Object.entries(processed)) {
          const entity = entityNames[type] ?? type;
          processedTotals[entity] =
            (processedTotals[entity] ?? 0) + counts.inserted + counts.updated;
          const skippedSuffix = counts.skipped > 0 ? `, ${counts.skipped} skipped` : "";
          const message = upsert
            ? `${counts.inserted} inserted, ${counts.updated} updated${skippedSuffix}`
            : `${counts.inserted} rows inserted`;
          logger.log(styles.success(`    ✓ ${entity}: ${message}`));
        }
        if (!chunkSuccess) {
          logger.error(`  Seed failed:\n      ${errors.join("\n      ")}`, {
            mode: "plain",
          });
          success = false;
          break;
        }
      }
    },
  );
  return { success, processed: processedTotals };
}

type IdpUserRef = { id: string; name: string };

interface IdpScriptRun {
  runScript: RunScript;
  arg: {
    users?: SeedData[string] | IdpUserRef[];
    upsert?: boolean;
    offset?: number;
    total?: number;
  };
  indent: string;
  reportSuccess?: (parsed: Record<string, unknown>) => void;
}

async function runIdpScript(
  params: IdpScriptRun,
): Promise<{ success: boolean; parsed: Record<string, unknown>; outcomeUnknown: boolean }> {
  const { runScript, arg, indent, reportSuccess } = params;

  const result = await runScript(arg);

  const { success, parsed, errors, outcomeUnknown } = parseExecutionResult(result, indent);
  reportSuccess?.(parsed);
  if (!success) {
    for (const error of errors) {
      logger.error(`${indent}${error}`, { mode: "plain" });
    }
  }
  return { success, parsed, outcomeUnknown };
}

// The generated IdP scripts upsert or delete users with a bounded number of
// concurrent calls (about a second per call), so each script execution must
// carry few enough rows to finish well within a workflow job's execution time
// limit, and to keep the rows an interrupted chunk may have applied few.
// Byte-size chunking cannot capture this.
const IDP_USER_CHUNK_SIZE = 25;

function chunkIdpUsers<T>(rows: T[]): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < rows.length; i += IDP_USER_CHUNK_SIZE) {
    chunks.push(rows.slice(i, i + IDP_USER_CHUNK_SIZE));
  }
  return chunks;
}

function readCount(result: Record<string, unknown>, key: string): number {
  const value = result[key];
  return typeof value === "number" ? value : 0;
}

interface SeedIdpUserParams {
  execution: SeedExecutionContext;
  idp: SeedIdp;
  rows: SeedData[string];
  upsert: boolean;
}

interface DuplicateIdCheckParams {
  nsConfig: SeedNamespaceConfig;
  typesToSeed: string[];
  dataDirs: string[];
  upsertRuns: UpsertRun[];
}

function assertNoDuplicateIdsAcrossRuns(params: DuplicateIdCheckParams): void {
  const { nsConfig, typesToSeed, dataDirs, upsertRuns } = params;
  if (upsertRuns.length <= 1) return;
  loadSeedData(
    dataDirs,
    typesToSeed.map((type) => entityNameOf(nsConfig, type)),
  );
}

interface RunFlagArgs {
  "skip-idp"?: boolean;
  truncate?: boolean;
}

function resolveRunFlags(
  args: RunFlagArgs,
  defaults: SeedContext["defaults"],
): { skipIdp: boolean; shouldTruncate: boolean } {
  return {
    skipIdp: args["skip-idp"] ?? defaults?.skipIdp ?? false,
    shouldTruncate: args.truncate ?? defaults?.truncate ?? false,
  };
}

interface SeedIdpUserRunsParams {
  execution: SeedExecutionContext;
  idp: SeedIdp;
  rows: LocatedSeedRow[];
  upsertRuns: UpsertRun[];
}

interface IdpSeedResult {
  success: boolean;
  processed: number;
  interrupted?: true;
  transportError?: unknown;
}

async function seedIdpUserRuns(params: SeedIdpUserRunsParams): Promise<IdpSeedResult> {
  const { rows, upsertRuns, ...target } = params;
  const rowsByRun = upsertRuns
    .map((run) => ({
      upsert: run.upsert,
      rows: rows
        .filter(({ location }) => run.dirs.includes(path.dirname(location.file)))
        .map(({ row }) => row),
    }))
    .filter((run) => run.rows.length > 0);
  const idpRuns = rowsByRun.length > 0 ? rowsByRun : [{ upsert: false, rows: [] }];
  const total: IdpSeedResult = {
    success: true,
    processed: 0,
  };
  for (const run of idpRuns) {
    const seeded = await seedIdpUser({ ...target, ...run });
    total.processed += seeded.processed;
    total.success &&= seeded.success;
    if ("transportError" in seeded) {
      total.transportError = seeded.transportError;
    }
    if (seeded.interrupted) break;
  }
  return total;
}

async function hookIdpUserRows(
  schemaDir: string,
  entityName: string,
  source: LocatedSeedRow[],
): Promise<LocatedSeedRow[]> {
  const { hookSeedRows } = await import("./seed-data");
  const hooked = (await hookSeedRows({
    schemaDir,
    table: entityName,
    rows: source.map(({ row }) => row),
  })) as SeedData[string];
  // A password the schema hook supplied (not one written in the data file) only applies when the
  // user is created, so --upsert does not reset the password of a user that already exists.
  return hooked.map((row, index) => {
    const { row: written, location } = source[index];
    if (written.password !== undefined && written.password !== null) return { row, location };
    const { password, ...rest } = row;
    return {
      row: password === undefined ? row : { ...rest, initialPassword: password },
      location,
    };
  });
}

function assertUniqueIdpUserNames(entityName: string, rows: LocatedSeedRow[]): void {
  const firstLocationByName = new Map<string, LocatedSeedRow["location"]>();
  const duplicates: string[] = [];
  let firstRepeatLocation: LocatedSeedRow["location"] | undefined;
  for (const { row, location } of rows) {
    if (typeof row.name !== "string") continue;
    const first = firstLocationByName.get(row.name);
    if (first === undefined) {
      firstLocationByName.set(row.name, location);
    } else {
      firstRepeatLocation ??= location;
      duplicates.push(
        `${relativeRowLocation(location)} (${row.name}): duplicate of ${relativeRowLocation(first)}`,
      );
    }
  }
  if (firstRepeatLocation) {
    throw withSourceLocation(
      new Error(
        `${entityName} has rows that repeat a name, so nothing was applied. ` +
          `Remove the repeated rows and run the command again.\n${duplicates.join("\n")}`,
      ),
      firstRepeatLocation,
    );
  }
}

async function seedIdpUser(params: SeedIdpUserParams): Promise<IdpSeedResult> {
  const { execution, idp, rows, upsert } = params;
  const { entityName, idpNamespace } = idp;
  logger.info(`  Seeding ${entityName} via tailor.idp.Client...`, { mode: "plain" });

  if (rows.length === 0) {
    logger.log(styles.dim(`    No ${entityName} data to seed`));
    return { success: true, processed: 0 };
  }
  logger.log(styles.dim(`    Processing ${rows.length} ${entityName} records...`));

  const chunks = chunkIdpUsers(rows);
  const logChunkProgress = createChunkProgressLogger(chunks.length);

  const reportChunkCounts = (result: Record<string, unknown>) => {
    const created = readCount(result, "created");
    const updated = readCount(result, "updated");
    const skipped = readCount(result, "skipped");
    const processed = readCount(result, "processed");
    if (created === 0 && updated === 0 && skipped === 0) {
      return;
    }
    const skippedSuffix = skipped > 0 ? `, ${skipped} skipped` : "";
    const message = upsert
      ? `${created} created, ${updated} updated${skippedSuffix}`
      : `${processed} rows processed`;
    logger.log(styles.success(`    ✓ ${entityName}: ${message}`));
  };

  let success = true;
  const totals = { processed: 0, created: 0, updated: 0 };
  const warnInterruptedChunk = () => {
    logger.warn(
      `    ${entityName}: ${totals.processed}/${rows.length} rows confirmed processed before the failure ` +
        `(${totals.created} created, ${totals.updated} updated). ` +
        "The interrupted chunk may still have been applied server-side; " +
        `re-run the same command narrowed to \`${entityName}\` with \`--upsert\` to retry safely.`,
      { mode: "plain" },
    );
  };
  let interrupted: { transportError?: unknown } | undefined;
  try {
    interrupted = await withSeedWorkflow(
      {
        execution,
        kind: "idp-seed",
        namespace: idpNamespace,
        description: `Temporary function for seeding IdP namespace ${idpNamespace}`,
        code: idp.seedScriptCode,
      },
      async (runScript) => {
        for (const [index, chunk] of chunks.entries()) {
          logChunkProgress(index, `${chunk.length} rows`);
          let run: { success: boolean; parsed: Record<string, unknown>; outcomeUnknown: boolean };
          try {
            run = await runIdpScript({
              runScript,
              arg: {
                users: chunk,
                upsert,
                offset: index * IDP_USER_CHUNK_SIZE,
                total: rows.length,
              },
              indent: "    ",
              reportSuccess: reportChunkCounts,
            });
          } catch (error) {
            warnInterruptedChunk();
            return { transportError: error };
          }
          if (run.outcomeUnknown) {
            warnInterruptedChunk();
            return {};
          }
          totals.processed += readCount(run.parsed, "processed");
          totals.created += readCount(run.parsed, "created");
          totals.updated += readCount(run.parsed, "updated");
          if (!run.success) {
            success = false;
          }
        }
        return undefined;
      },
    );
  } catch (error) {
    return {
      success: false,
      processed: totals.processed,
      interrupted: true,
      transportError: error,
    };
  }
  if (interrupted) {
    return { success: false, processed: totals.processed, interrupted: true, ...interrupted };
  }
  return { success, processed: totals.processed };
}

function isIdpUserRef(user: unknown): user is IdpUserRef {
  return (
    typeof user === "object" &&
    user !== null &&
    typeof (user as { id?: unknown }).id === "string" &&
    typeof (user as { name?: unknown }).name === "string"
  );
}

function readListedUsers(parsed: Record<string, unknown>): IdpUserRef[] | undefined {
  if (!Array.isArray(parsed.users) || !parsed.users.every(isIdpUserRef)) {
    return undefined;
  }
  return parsed.users;
}

async function truncateIdpUser(execution: SeedExecutionContext, idp: SeedIdp): Promise<boolean> {
  const { entityName } = idp;
  logger.info(`Truncating ${entityName} via tailor.idp.Client...`, { mode: "plain" });

  // Only an older @tailor-platform/sdk omits the listing script.
  if (!idp.listScriptCode) {
    throw new Error(
      "The installed @tailor-platform/sdk does not provide the IdP user listing script. " +
        "Update it to the version @tailor-platform/sdk-plugin-seed requires.",
    );
  }

  const listed = await withSeedWorkflow(
    {
      execution,
      kind: "idp-list",
      namespace: idp.idpNamespace,
      description: `Temporary function for listing the users of IdP namespace ${idp.idpNamespace}`,
      code: idp.listScriptCode,
    },
    (runScript) => runIdpScript({ runScript, arg: {}, indent: "  " }),
  );
  if (!listed.success) {
    return false;
  }
  const users = readListedUsers(listed.parsed);
  if (!users) {
    logger.error("  list-idp-user.ts returned no user list.", { mode: "plain" });
    return false;
  }
  if (users.length === 0) {
    logger.log(styles.dim(`  No ${entityName} records to delete`));
    return true;
  }
  logger.log(styles.dim(`  Deleting ${users.length} ${entityName} records...`));

  const chunks = chunkIdpUsers(users);
  const logChunkProgress = createChunkProgressLogger(chunks.length, "  ");

  let success = true;
  const totals = { deleted: 0, notFound: 0 };
  const warnInterruptedChunk = () => {
    const confirmed = totals.deleted + totals.notFound;
    logger.warn(
      `  ${entityName}: ${confirmed}/${users.length} users confirmed deleted before the failure ` +
        `(${totals.deleted} deleted, ${totals.notFound} already deleted). ` +
        "The interrupted chunk may still have been applied server-side; " +
        "re-run the same command to retry safely.",
      { mode: "plain" },
    );
  };
  const completed = await withSeedWorkflow(
    {
      execution,
      kind: "idp-truncate",
      namespace: idp.idpNamespace,
      description: `Temporary function for deleting the users of IdP namespace ${idp.idpNamespace}`,
      code: idp.truncateScriptCode,
    },
    async (runScript) => {
      for (const [index, chunk] of chunks.entries()) {
        logChunkProgress(index, `${chunk.length} users`);
        let run: { success: boolean; parsed: Record<string, unknown>; outcomeUnknown: boolean };
        try {
          run = await runIdpScript({
            runScript,
            arg: { users: chunk, offset: index * IDP_USER_CHUNK_SIZE, total: users.length },
            indent: "  ",
          });
        } catch (error) {
          warnInterruptedChunk();
          throw error;
        }
        if (run.outcomeUnknown) {
          warnInterruptedChunk();
          return false;
        }
        totals.deleted += readCount(run.parsed, "deleted");
        totals.notFound += readCount(run.parsed, "notFound");
        if (!run.success) {
          success = false;
        }
      }
      return true;
    },
  );
  if (!completed) return false;
  const notFoundSuffix = totals.notFound > 0 ? `, ${totals.notFound} already deleted` : "";
  const summary = `${totals.deleted} users deleted${notFoundSuffix}`;
  if (success) {
    logger.log(styles.success(`  ✓ ${entityName}: ${summary}`));
  } else {
    const failed = users.length - totals.deleted - totals.notFound;
    logger.warn(`  ${entityName}: ${summary}, ${failed} failed; re-run the command to retry.`, {
      mode: "plain",
    });
  }
  return success;
}

interface EntityFilterArgs {
  namespace?: string;
  entities: string[];
}

function logSelection(args: EntityFilterArgs, selection: EntitySelection): void {
  for (const warning of selection.warnings) {
    logger.warn(warning);
  }
  const selected = (selection.entitiesToProcess ?? []).join(", ");
  if (args.namespace) {
    logger.info(`Filtering by namespace: ${args.namespace}`);
    logger.log(styles.dim(`Entities: ${selected}`));
  } else if (args.entities.length > 0) {
    logger.info(`Filtering by entities: ${selected}`);
  }
}

interface TruncateArgs extends EntityFilterArgs {
  config?: string;
  profile?: string;
  "workspace-id"?: string;
  yes: boolean;
}

interface TruncateParams {
  args: TruncateArgs;
  context: SeedContext;
  selection: EntitySelection;
}

async function truncateTables(params: TruncateParams): Promise<void> {
  const { args, context, selection } = params;
  const options = {
    configPath: args.config,
    profile: args.profile,
    workspaceId: args["workspace-id"],
    onProgress: printTruncateProgress,
  };
  if (args.namespace) {
    await truncate({ ...options, namespace: args.namespace });
    return;
  }
  if (args.entities.length === 0) {
    await truncate({ ...options, all: true });
    return;
  }

  const tablesToTruncate = context.namespaces
    .map((ns) => ({
      namespace: ns.namespace,
      tables: selectedTables(ns, selection.entitiesToProcess),
    }))
    .filter(({ tables }) => tables.length > 0);
  const sharesTableName = context.namespaces.some((ns) =>
    selectedTables(ns, selection.entitiesToProcess).some(
      (table) => ns.entityNames?.[table] !== undefined,
    ),
  );
  if (tablesToTruncate.length === 0) {
    logger.log(styles.dim("No TailorDB tables to truncate (only IdP users were specified)."));
  } else if (!sharesTableName) {
    // One call checks every table before truncating any.
    await truncate({ ...options, tables: tablesToTruncate.flatMap(({ tables }) => tables) });
  } else {
    for (const { namespace, tables } of tablesToTruncate) {
      await truncate({ ...options, namespace, tables });
    }
  }
}

interface TruncateBeforeSeedingParams extends TruncateParams {
  execution: SeedExecutionContext;
  /** TailorDB namespaces whose tables are truncated. */
  namespaces: string[];
  skipIdp: boolean;
}

async function truncateBeforeSeeding(params: TruncateBeforeSeedingParams): Promise<void> {
  const { args, context, selection, execution, namespaces, skipIdp } = params;
  const idpUsers =
    skipIdp || args.namespace
      ? []
      : seededIdps(context).filter(
          ({ entityName }) =>
            args.entities.length === 0 || selection.entitiesToProcess?.includes(entityName),
        );
  await assertNoActiveScriptWorkflow({
    client: execution.operatorClient,
    workspaceId: execution.workspaceId,
    profile: args.profile,
    names: [
      ...namespaces.map((namespace) => seedWorkflowName("tailordb", namespace)),
      ...idpUsers.flatMap(({ idpNamespace }) =>
        IDP_SEED_WORKFLOW_KINDS.map((kind) => seedWorkflowName(kind, idpNamespace)),
      ),
    ],
  });

  const confirmed =
    args.yes ||
    (await prompt.confirm({ message: "Are you sure you want to truncate?", default: false }));
  if (!confirmed) {
    throw new Error("Truncate cancelled.");
  }

  logger.info("Truncating tables...");
  await truncateTables(params);
  for (const idpUser of idpUsers) {
    if (!(await truncateIdpUser(execution, idpUser))) {
      throw new Error("IdP user truncation failed.");
    }
  }
  logger.success("Truncate completed.");
}

interface IdpUserSeedPlan {
  idp: SeedIdp;
  rows: LocatedSeedRow[];
}

interface SeedEntitiesParams {
  execution: SeedExecutionContext;
  context: SeedContext;
  plans: NamespaceSeedPlan[];
  idpUserPlans: IdpUserSeedPlan[];
  upsertRuns: UpsertRun[];
}

interface SeedEntitiesResult extends SeedResult {
  /** Set when the request that ran the _User script failed, rather than the script. */
  transportFailure?: { error: unknown };
}

async function seedEntities(params: SeedEntitiesParams): Promise<SeedEntitiesResult> {
  const { execution, context, plans, idpUserPlans, upsertRuns } = params;
  const result: SeedEntitiesResult = { success: true, processed: {} };
  for (const plan of plans) {
    const seeded = await seedNamespace({
      execution,
      plan,
      configDir: path.dirname(context.config.path),
      buildOptions: buildOptionsOf(context.config),
    });
    for (const [type, count] of Object.entries(seeded.processed)) {
      result.processed[type] = (result.processed[type] ?? 0) + count;
    }
    result.success &&= seeded.success;
  }

  for (const { idp, rows } of idpUserPlans) {
    const seededUsers = await seedIdpUserRuns({ execution, idp, rows, upsertRuns });
    result.success &&= seededUsers.success;
    if (seededUsers.processed > 0) {
      result.processed[idp.entityName] = seededUsers.processed;
    }
    if ("transportError" in seededUsers) {
      result.transportFailure = { error: seededUsers.transportError };
      break;
    }
  }
  return result;
}

function reportSeedResult(result: SeedEntitiesResult, datasetNames: string[]): void {
  logger.newline();
  if (logger.jsonMode) {
    logger.out({
      success: result.success,
      processed: result.processed,
      ...(datasetNames.length > 0 ? { datasets: datasetNames } : {}),
    });
  }
  if (result.transportFailure) {
    throw result.transportFailure.error;
  }
  if (!result.success) {
    throw new Error("Seed data generation completed with errors");
  }
  logger.success("Seed data generation completed successfully");
}

export const seedApplyCommand = defineAppCommand({
  name: "apply",
  description: "Seed TailorDB (and IdP `_User`) data from generated JSONL files.",
  args: z.strictObject({
    ...deploymentArgs,
    "machine-user": arg(z.string().optional(), {
      alias: "m",
      description:
        "Machine user name for authentication, or `<auth>/<name>` to name its Auth service too (required unless machineUserName is configured in seedPlugin options)",
    }),
    namespace: arg(z.string().optional(), {
      alias: "n",
      description: "Seed all tables in the specified TailorDB namespace (excludes _User)",
    }),
    "skip-idp": arg(z.boolean().optional(), {
      description:
        "Skip the IdP user (_User) entities (default: the seedPlugin options; --skip-idp=false turns it off)",
    }),
    truncate: arg(z.boolean().optional(), {
      description:
        "Truncate target tables before seeding (default: the seedPlugin options; --truncate=false turns it off)",
    }),
    upsert: arg(z.boolean().optional(), {
      description:
        "Update existing rows instead of failing on duplicate ids (default: the seedPlugin options; --upsert=false turns it off)",
    }),
    yes: arg(z.boolean().default(false), {
      alias: "y",
      description: "Skip confirmation prompts (for --truncate)",
    }),
    ...datasetArg,
    ...allDatasetsArg,
    ...noBaseArg,
    entities: arg(z.array(z.string()).default([]), {
      positional: true,
      description:
        "Entity names to seed, including _User, or <idp>._User when several IdPs are seeded (default: all)",
    }),
  }),
  run: async (args) => {
    assertDatasetSelection(args.dataset, args["all-datasets"]);
    const context = await loadSeedContext({
      configPath: args.config,
      allowSharedTableNames: true,
      allowSeveralIdps: true,
    });
    printTypeDefinitions(context.typeDefinitions);
    const datasets = selectDatasets(context, args.dataset, args["all-datasets"]);
    const noBase = resolveNoBase(args["no-base"], context.defaults, datasets, "apply");
    const { skipIdp: configuredSkipIdp, shouldTruncate } = resolveRunFlags(args, context.defaults);
    const idps = seededIdps(context);
    const idpEntities = idps.map(({ entityName }) => entityName);
    const skipIdp =
      args["skip-idp"] ??
      (args.entities.some((entity) => idpEntities.includes(entity)) ? false : configuredSkipIdp);

    const namespaceTables = namespaceEntityNames(context);
    const selection = selectEntities({
      namespaceTables,
      idpEntities,
      namespace: args.namespace,
      entities: args.entities,
      skipIdp,
      skipIdpWasExplicit: args["skip-idp"] === true,
    });
    logSelection(args, selection);

    if (!selection.hasEntitiesToProcess) {
      if (logger.jsonMode) {
        logger.out({ success: true, processed: {} });
      }
      logger.success("No seed targets found.");
      return;
    }

    const machineUserName = args["machine-user"] ?? context.machineUserName;
    if (!machineUserName) {
      throw new Error(
        "Machine user name is required. " +
          "Specify --machine-user <name> or configure machineUserName in seedPlugin options.",
      );
    }

    const dataDir = path.join(context.distPath, "data");
    assertSeedDataDirectory(dataDir);
    const dataDirs = [...(noBase ? [] : [dataDir]), ...datasets.dirs];
    const upsertIn = upsertResolver(context, args.upsert, datasets);
    const upsertRuns = groupByUpsert(dataDirs, upsertIn);
    if (datasets.names.length > 0) {
      logger.info(
        `Datasets: ${datasets.names.join(", ")}` + (noBase ? " (without the base seed data)" : ""),
      );
    }

    const namespacesToProcess = args.namespace
      ? [args.namespace]
      : context.namespaces.map((ns) => ns.namespace);
    const plans = namespacesToProcess.flatMap((namespace) => {
      const nsConfig = context.namespaces.find((ns) => ns.namespace === namespace);
      if (!nsConfig) return [];
      const typesToSeed = selectedTables(nsConfig, selection.entitiesToProcess);
      if (typesToSeed.length === 0) return [];
      assertNoDuplicateIdsAcrossRuns({ nsConfig, typesToSeed, dataDirs, upsertRuns });
      return [buildNamespaceSeedPlan({ nsConfig, typesToSeed, upsertRuns })];
    });
    const idpUserPlans: IdpUserSeedPlan[] = [];
    for (const idp of skipIdp ? [] : idps) {
      const { entityName } = idp;
      if (selection.entitiesToProcess && !selection.entitiesToProcess.includes(entityName)) {
        continue;
      }
      const rows = await hookIdpUserRows(
        dataDir,
        entityName,
        loadLocatedSeedRows(dataDirs, entityName, { keyField: "name" }),
      );
      assertUniqueIdpUserNames(entityName, rows);
      idpUserPlans.push({ idp, rows });
    }

    const { invoker, appName } = await resolveSeedInvoker({
      context,
      machineUser: machineUserName,
      configPath: args.config,
      profile: args.profile,
      workspaceId: args["workspace-id"],
    });
    const execution: SeedExecutionContext = {
      operatorClient: await initOperatorClient(await loadAccessToken({ profile: args.profile })),
      workspaceId: await loadWorkspaceId({
        workspaceId: args["workspace-id"],
        profile: args.profile,
      }),
      authNamespace: invoker.namespace,
      machineUserName: invoker.machineUserName,
      appName,
      profile: args.profile,
    };

    if (shouldTruncate) {
      await truncateBeforeSeeding({
        args,
        context,
        selection,
        execution,
        namespaces:
          args.entities.length > 0 && !args.namespace
            ? plans.map((plan) => plan.namespace)
            : namespacesToProcess,
        skipIdp,
      });
    }

    logger.newline();
    logger.info("Starting seed data generation...");
    if (skipIdp) {
      logger.log(styles.dim("  Skipping IdP user (_User)"));
    }

    const result = await seedEntities({
      execution,
      context,
      plans,
      idpUserPlans,
      upsertRuns,
    });
    reportSeedResult(result, datasets.names);
  },
});
