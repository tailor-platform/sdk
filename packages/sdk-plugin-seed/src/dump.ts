import {
  buildOptionsOf,
  bundleSeedDumpScript,
  executeScript,
  initOperatorClient,
  loadAccessToken,
  loadSeedContext,
  loadWorkspaceId,
  deploymentArgs,
  defineAppCommand,
  logger,
  styles,
  arg,
  printTypeDefinitions,
} from "@tailor-platform/sdk/cli";
import * as path from "pathe";
import { z } from "zod";
import { datasetDumpDirectory } from "./datasets";
import { isIdpUserEntity, selectEntities } from "./entities";
import { entityNameOf, namespaceEntityNames, selectedTables } from "./entity-names";
import { parseExecutionResult } from "./execution-result";
import { resolveSeedInvoker } from "./invoker";
import {
  appendSeedDataRows,
  beginSeedDataWrite,
  commitSeedDataWrite,
  discardSeedDataWrite,
  existingSeedDataFiles,
} from "./jsonl";
import { topologicalSort } from "./topo-sort";
import type { OperatorClient, SeedData } from "@tailor-platform/sdk/cli";

/** Rows read per script execution, kept well inside the operator message size limit. */
const DEFAULT_PAGE_SIZE = 200;

/** Pages a single table can take before the run gives up rather than loop forever. */
const MAX_PAGES_PER_TABLE = 10_000;

interface DumpExecutionContext {
  operatorClient: OperatorClient;
  workspaceId: string;
  authNamespace: string;
  machineUserName: string;
}

interface DumpTableParams {
  execution: DumpExecutionContext;
  scriptCode: string;
  namespace: string;
  table: string;
  pageSize: number;
  omitFields: string[];
}

interface DumpPage {
  rows: Record<string, unknown>[];
  cursor: string | null;
}

/**
 * Drop the fields a seed row must not carry, so a dumped row reads back the
 * way a hand-written one does. An explicit `null` is kept: `apply`'s insert
 * sets the column to NULL for a key present with a `null` value, but leaves
 * it to a column default or `hooks.create` when the key is absent entirely.
 * @param row - Row as the table returned it
 * @param omitFields - Fields the platform assigns rather than the seed row
 * @returns The row reduced to the fields seed data carries
 */
function toSeedRow(row: Record<string, unknown>, omitFields: string[]): SeedData[string][number] {
  // A null-prototype object is used because field names are user-defined and
  // this repository allows a field named `__proto__`: assigning that key on
  // a plain `{}` would invoke `Object.prototype`'s `__proto__` setter instead
  // of creating an enumerable own property, silently dropping the column.
  const seedRow: Record<string, unknown> = Object.create(null);
  for (const [field, value] of Object.entries(row)) {
    if (omitFields.includes(field) || value === undefined) continue;
    seedRow[field] = value;
  }
  return seedRow as SeedData[string][number];
}

/**
 * Read one page of a table through the bundled dump script.
 * @param params - Execution context, script, and the table to read
 * @param after - Id to page after, or null for the first page
 * @returns The page's rows and the cursor for the next page
 */
async function dumpPage(params: DumpTableParams, after: string | null): Promise<DumpPage> {
  const { execution, scriptCode, namespace, table, pageSize } = params;

  const result = await executeScript({
    client: execution.operatorClient,
    workspaceId: execution.workspaceId,
    name: `seed-dump-${namespace}.ts`,
    code: scriptCode,
    arg: { table, limit: pageSize, after },
    invoker: {
      namespace: execution.authNamespace,
      machineUserName: execution.machineUserName,
    },
  });

  const { success, parsed, errors } = parseExecutionResult(result, "    ");
  if (!success) {
    throw new Error(`${table}: ${errors.join("; ")}`);
  }

  const rows = Array.isArray(parsed.rows) ? (parsed.rows as Record<string, unknown>[]) : [];
  const cursor = typeof parsed.cursor === "string" ? parsed.cursor : null;
  return { rows, cursor };
}

/**
 * Read every row of one table, paging by id until the table is exhausted.
 * Each page is handed to `onRows` as soon as it arrives instead of being
 * held in memory for the whole table, so memory use stays bounded by the
 * page size rather than the table's row count.
 * @param params - Execution context, script, and the table to read
 * @param onRows - Called with each page's rows, in seed row form
 * @returns The number of rows read
 */
async function dumpTable(
  params: DumpTableParams,
  onRows: (rows: SeedData[string]) => void,
): Promise<number> {
  let cursor: string | null = null;
  let count = 0;

  for (let page = 0; page < MAX_PAGES_PER_TABLE; page++) {
    const result: DumpPage = await dumpPage(params, cursor);
    const rows = result.rows.map((row) => toSeedRow(row, params.omitFields));
    if (rows.length > 0) onRows(rows);
    count += rows.length;
    if (result.cursor === null) return count;
    cursor = result.cursor;
  }

  throw new Error(
    `${params.table}: stopped after ${String(MAX_PAGES_PER_TABLE)} pages. ` +
      "Increase --page-size, or narrow the dump to fewer tables.",
  );
}

export const seedDumpCommand = defineAppCommand({
  name: "dump",
  description: "Write the current TailorDB rows out as JSONL seed data.",
  notes:
    "The output is the same format `tailor seed apply` reads, so a dump taken before a change is " +
    "what restores the tables after it: `tailor seed apply --truncate --skip-idp` puts the dumped " +
    "rows back. `--skip-idp` matters here: this command never dumps `_User`, so without it a " +
    "truncating apply also wipes the app's current IdP users and reseeds `_User` from whatever " +
    "`_User.jsonl` already has on disk, which is stale the moment real users have signed up since " +
    "that file was last written. " +
    "A dump written into a dataset with --dataset holds every row of the tables it covers, so it " +
    "is restored on its own: `tailor seed apply --truncate --skip-idp --no-base --dataset <name>`, " +
    "with the same `--namespace` or table names as the dump. " +
    "Fields the platform assigns rather than the row — `serial` fields — are left out, unless " +
    "another table's relation is keyed to that field: it is kept then, so the relation still " +
    "resolves instead of breaking once `apply --truncate` assigns the field a fresh value. " +
    "Explicit nulls are kept as-is, so the result reads back the way hand-written seed data does. " +
    "IdP `_User` records are never dumped: their credentials do not survive the round trip. " +
    "Rows are paged by id, which is a UUID rather than a monotonic value, so a row written to " +
    "a table while it is being dumped can be missed; pause writes to the app (or dump from a " +
    "replica/snapshot) before relying on the result as a restore point. " +
    "TailorDB `read` permission conditions filter rows per record, so a machine user without " +
    "unconditional read access on a table gets back a smaller result that still reports success; " +
    "the dump then treats that subset as the whole table, and `apply --truncate` permanently " +
    "drops the rows the machine user could not see. Give the machine user unconditional read " +
    "access to every table being dumped.",
  args: z.strictObject({
    ...deploymentArgs,
    "machine-user": arg(z.string().optional(), {
      alias: "m",
      description:
        "Machine user name for authentication, or `<auth>/<name>` to name its Auth service too (required unless machineUserName is configured in seedPlugin options)",
    }),
    namespace: arg(z.string().optional(), {
      alias: "n",
      description: "Dump every table in the specified TailorDB namespace",
    }),
    out: arg(z.string().optional(), {
      alias: "o",
      description:
        "Directory to write the JSONL files into (default: the data directory under the seedPlugin distPath)",
      completion: { type: "directory" },
    }),
    dataset: arg(z.string().optional(), {
      description:
        "Dataset directory under the seed data directory to write the JSONL files into, created if missing",
      completion: { type: "none" },
    }),
    force: arg(z.boolean().default(false), {
      alias: "f",
      description: "Overwrite JSONL files that already exist in the output directory",
    }),
    "page-size": arg(z.coerce.number().int().positive().default(DEFAULT_PAGE_SIZE), {
      description: "Rows read per request",
      completion: { type: "none" },
    }),
    entities: arg(z.array(z.string()).default([]), {
      positional: true,
      description: "Entity names to dump (default: all)",
    }),
  }),
  run: async (args) => {
    if (args.dataset !== undefined && args.out !== undefined) {
      throw new Error("--dataset and --out cannot be combined.");
    }
    if (args.entities.some(isIdpUserEntity)) {
      throw new Error(
        "IdP `_User` records cannot be dumped: the export would carry authentication data " +
          "that does not survive the round trip through seed JSONL. " +
          "Dump the TailorDB tables and keep the `_User` data under version control.",
      );
    }

    const context = await loadSeedContext({
      configPath: args.config,
      allowSharedTableNames: true,
      allowSeveralIdps: true,
    });
    printTypeDefinitions(context.typeDefinitions);
    const datasetDir =
      args.dataset !== undefined ? datasetDumpDirectory(context, args.dataset) : undefined;

    const namespaceTables = namespaceEntityNames(context);
    const selection = selectEntities({
      namespaceTables,
      idpEntities: [],
      namespace: args.namespace,
      entities: args.entities,
      skipIdp: false,
    });
    for (const warning of selection.warnings) {
      logger.warn(warning);
    }
    if (args.namespace) {
      logger.info(`Filtering by namespace: ${args.namespace}`);
    } else if (args.entities.length > 0) {
      logger.info(`Filtering by entities: ${(selection.entitiesToProcess ?? []).join(", ")}`);
    }

    if (!selection.hasEntitiesToProcess) {
      if (logger.jsonMode) {
        logger.out({ success: true, dumped: {} });
      }
      logger.success("No dump targets found.");
      return;
    }

    const machineUserName = args["machine-user"] ?? context.machineUserName;
    if (!machineUserName) {
      throw new Error(
        "Machine user name is required. " +
          "Specify --machine-user <name> or configure machineUserName in seedPlugin options.",
      );
    }

    const dataDir = args.out
      ? path.resolve(process.cwd(), args.out)
      : (datasetDir ?? path.join(context.distPath, "data"));

    const namespacesToDump = args.namespace
      ? context.namespaces.filter((ns) => ns.namespace === args.namespace)
      : context.namespaces;
    const plan = namespacesToDump
      .map((ns) => ({
        config: ns,
        tables: topologicalSort(selectedTables(ns, selection.entitiesToProcess), ns.dependencies),
      }))
      .filter((entry) => entry.tables.length > 0);

    if (!args.force) {
      const existing = existingSeedDataFiles(
        dataDir,
        plan.flatMap((entry) => entry.tables.map((table) => entityNameOf(entry.config, table))),
      );
      if (existing.length > 0) {
        throw new Error(
          `${String(existing.length)} JSONL file(s) already exist in ${dataDir}: ` +
            `${existing.join(", ")}. Pass --force to overwrite them, or ` +
            (args.dataset !== undefined
              ? "--dataset with another name."
              : "--out to write elsewhere."),
        );
      }
    }

    const { invoker } = await resolveSeedInvoker({
      context,
      machineUser: machineUserName,
      configPath: args.config,
      profile: args.profile,
      workspaceId: args["workspace-id"],
    });
    const execution: DumpExecutionContext = {
      operatorClient: await initOperatorClient(await loadAccessToken({ profile: args.profile })),
      workspaceId: await loadWorkspaceId({
        workspaceId: args["workspace-id"],
        profile: args.profile,
      }),
      authNamespace: invoker.namespace,
      machineUserName: invoker.machineUserName,
    };

    logger.info(`Dumping seed data to ${dataDir}...`);

    const dumped: Record<string, number> = {};
    try {
      for (const entry of plan) {
        const { namespace } = entry.config;
        logger.info(`  [${namespace}] Dumping ${String(entry.tables.length)} tables...`, {
          mode: "plain",
        });

        const bundled = await bundleSeedDumpScript(
          namespace,
          path.dirname(context.config.path),
          buildOptionsOf(context.config),
        );

        for (const table of entry.tables) {
          const entity = entityNameOf(entry.config, table);
          const tmpPath = beginSeedDataWrite(dataDir, entity);
          let rowCount: number;
          try {
            rowCount = await dumpTable(
              {
                execution,
                scriptCode: bundled.bundledCode,
                namespace,
                table,
                pageSize: args["page-size"],
                omitFields: entry.config.omitFields?.[table] ?? [],
              },
              (rows) => {
                appendSeedDataRows(tmpPath, rows);
              },
            );
            commitSeedDataWrite(dataDir, entity, tmpPath, args.force);
          } catch (error) {
            discardSeedDataWrite(tmpPath);
            throw error;
          }
          dumped[entity] = rowCount;
          logger.log(styles.success(`    ✓ ${entity}: ${String(rowCount)} rows`));
        }
      }
    } catch (error) {
      const writtenTables = Object.keys(dumped);
      if (writtenTables.length > 0) {
        logger.warn(
          `Dump failed after writing ${String(writtenTables.length)} table(s) to ${dataDir}: ` +
            `${writtenTables.join(", ")}. The rest of ${dataDir} still holds files from before ` +
            "this run (or none, for tables never dumped); re-run with --force once the failure " +
            "is fixed so every file reflects the same point in time.",
          { mode: "plain" },
        );
      }
      throw error;
    }

    logger.newline();
    if (logger.jsonMode) {
      logger.out({
        success: true,
        path: dataDir,
        ...(args.dataset !== undefined ? { dataset: args.dataset } : {}),
        dumped,
      });
    }
    logger.success("Seed data dump completed successfully");
  },
});
