import { arg } from "@politty/zod";
import { z } from "zod";
import { confirmationArgs, deploymentArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { ownedNamespaces } from "#/cli/config/config-file";
import { loadConfigFile } from "#/cli/config/config-loader";
import { CLIError } from "#/cli/errors/errors";
import { type CLIWarning, reportWarning, withCollectedWarnings } from "#/cli/errors/warnings";
import { type CallScope, withCallSignal } from "#/cli/platform/call-signal";
import { type initOperatorClient } from "#/cli/platform/client";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { resolveUniqueTableNamespaces } from "#/cli/tailordb/tailordb-namespace";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { guardProgressListener } from "#/cli/ui/progress-listener";
import { prompt } from "#/cli/ui/prompt";
import { assertDefined } from "#/utils/assert";

/**
 * What {@link truncate} reports while it runs, discriminated by `type`:
 * - `namespaceTruncated`: every table of `namespace` was truncated.
 * - `tableTruncated`: the table `name`, given by name, was truncated in `namespace`.
 * - `allNamespacesTruncated`: with `all`, every namespace was truncated, after their `namespaceTruncated` events; `workspaceConfig` is true for a workspace config, which owns every namespace it lists, and false for an application config, whose external namespaces were left out.
 */
export type TruncateProgressEvent =
  | { type: "namespaceTruncated"; namespace: string }
  | { type: "tableTruncated"; namespace: string; name: string }
  | { type: "allNamespacesTruncated"; workspaceConfig: boolean };

export interface TruncateOptions {
  workspaceId?: string | undefined;
  profile?: string | undefined;
  configPath?: string | undefined;
  all?: boolean | undefined;
  namespace?: string | undefined;
  tables?: string[] | undefined;
  /**
   * Receives each namespace and table as it is truncated. A promise it returns is not awaited. An
   * error it throws, or a rejection of that promise, is logged as a warning, once per call, and does
   * not change what the call does or returns.
   */
  onProgress?: ((event: TruncateProgressEvent) => void) | undefined;
  /**
   * Stops the call before it truncates the first namespace or table, rejecting with the signal's
   * reason; once the first truncation is sent, the call runs every remaining one.
   */
  signal?: AbortSignal | undefined;
}

/** What `tailor tailordb truncate` asks the user to confirm before truncating. */
type TruncateConfirmation =
  | { kind: "all"; namespaces: string[]; workspaceConfig: boolean }
  | { kind: "namespace"; namespace: string }
  | { kind: "tables"; tables: string[] };

interface TruncateHooks {
  /** Called once the targets are validated, before anything is truncated; throwing stops the truncate */
  confirm?: ((confirmation: TruncateConfirmation) => Promise<void>) | undefined;
}

interface TruncateSingleTypeOptions {
  workspaceId: string;
  namespaceName: string;
  tableName: string;
}

/** A table that {@link truncate} truncated by name. */
export type TruncatedTable = {
  namespace: string;
  name: string;
};

/** What {@link truncate} truncated. */
export type TruncateResult = {
  /** False when nothing was truncated, because the config has no namespace to truncate */
  changed: boolean;
  workspaceId: string;
  /** Namespaces whose tables were all truncated */
  namespaces: string[];
  /** Tables truncated by name */
  tables: TruncatedTable[];
  /** What the truncation warned about, in the order it warned; left out when there is nothing */
  warnings?: CLIWarning[];
};

async function truncateSingleType(
  options: TruncateSingleTypeOptions,
  client: Awaited<ReturnType<typeof initOperatorClient>>,
): Promise<void> {
  await client.truncateTailorDBType({
    workspaceId: options.workspaceId,
    namespaceName: options.namespaceName,
    tailordbTypeName: options.tableName,
  });
}

async function truncateNamespace(
  workspaceId: string,
  namespaceName: string,
  client: Awaited<ReturnType<typeof initOperatorClient>>,
): Promise<void> {
  await client.truncateTailorDBTypes({
    workspaceId,
    namespaceName,
  });
}

/**
 * Truncate TailorDB data based on the given options.
 * @param options - Truncate options (all, namespace, or tables)
 * @returns The namespaces and tables truncated
 */
export async function truncate(options?: TruncateOptions): Promise<TruncateResult> {
  return truncateWith(defaultCliDeps, options);
}

/**
 * {@link truncate} with the given Platform access.
 * @param deps - Platform access
 * @param options - Truncate options (all, namespace, or tables)
 * @returns The namespaces and tables truncated
 */
export async function truncateWith(
  deps: CliDeps,
  options?: TruncateOptions,
): Promise<TruncateResult> {
  return $truncate(deps, options);
}

async function $truncate(
  deps: CliDeps,
  options: TruncateOptions = {},
  hooks: TruncateHooks = {},
): Promise<TruncateResult> {
  return withCollectedWarnings(() =>
    withCallSignal(options.signal, (call) => truncateInScope(deps, options, hooks, call)),
  );
}

async function truncateInScope(
  deps: CliDeps,
  options: TruncateOptions,
  hooks: TruncateHooks,
  call: CallScope,
): Promise<TruncateResult> {
  const onProgress = guardProgressListener(options.onProgress);
  // Load and validate options
  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: options.profile,
    workspaceId: options.workspaceId,
    call,
  });

  // Validate arguments
  const hasTables = options.tables && options.tables.length > 0;
  const hasNamespace = !!options.namespace;
  const hasAll = !!options.all;

  if (!hasAll && !hasNamespace && !hasTables) {
    throw CLIError({
      code: "TRUNCATE_TARGET_REQUIRED",
      message:
        "Please specify one of: `all` / `--all`, `namespace` / `--namespace`, or `tables` / table names.",
      command: "tailordb truncate",
    });
  }
  if (hasAll && (hasNamespace || hasTables)) {
    throw CLIError({
      code: "TRUNCATE_OPTIONS_CONFLICT",
      message:
        "`all` / `--all` truncates every table, so it takes neither `namespace` / `--namespace` nor `tables` / table names.",
      suggestion:
        "Pass `all` / `--all` alone, or `namespace` / `--namespace` and `tables` / table names without it.",
      command: "tailordb truncate",
    });
  }

  // Validate config and get namespaces before confirmation
  const loaded = await loadConfigFile(options.configPath);
  const namespaces = ownedNamespaces(loaded);
  const isWorkspace = loaded.kind === "workspace";

  // Handle --all flag
  if (hasAll) {
    if (namespaces.length === 0) {
      reportWarning({
        type: "tailordbNamespacesNotFound",
        message: "No namespaces found in config file.",
        context: {},
      });
      return { changed: false, workspaceId, namespaces: [], tables: [] };
    }

    await hooks.confirm?.({ kind: "all", namespaces, workspaceConfig: isWorkspace });

    for (const namespace of namespaces) {
      await truncateNamespace(workspaceId, namespace, client);
      onProgress({ type: "namespaceTruncated", namespace });
    }
    onProgress({ type: "allNamespacesTruncated", workspaceConfig: isWorkspace });
    return { changed: true, workspaceId, namespaces, tables: [] };
  }

  const namespace = options.namespace;
  // Validate namespace exists in config and is not external
  if (namespace && !namespaces.includes(namespace)) {
    const dbConfig = loaded.kind === "config" ? loaded.config.db?.[namespace] : undefined;
    if (dbConfig && "external" in dbConfig) {
      throw CLIError({
        code: "TAILORDB_NAMESPACE_EXTERNAL",
        message: `Namespace "${namespace}" is declared as external in this app's config and cannot be truncated from here.`,
        suggestion: "Run truncate from the app that owns the namespace.",
      });
    }
    throw CLIError({
      code: "TAILORDB_NAMESPACE_NOT_FOUND",
      message: isWorkspace
        ? `Namespace "${namespace}" not found in config. Available namespaces: ${namespaces.join(", ")}`
        : `Namespace "${namespace}" not found in config. Available owned namespaces (external namespaces are excluded): ${namespaces.join(", ")}`,
    });
  }

  // Handle --namespace flag
  if (namespace && !hasTables) {
    await hooks.confirm?.({ kind: "namespace", namespace });

    await truncateNamespace(workspaceId, namespace, client);
    onProgress({ type: "namespaceTruncated", namespace });
    return { changed: true, workspaceId, namespaces: [namespace], tables: [] };
  }

  // Handle specific tables
  const truncatedTables: TruncatedTable[] = [];
  if (hasTables) {
    const tableNames = assertDefined(options.tables, "tables option missing");

    // Validate all tables exist and get their namespaces before confirmation
    const tableNamespaceMap = await resolveUniqueTableNamespaces({
      workspaceId,
      namespaces: namespace ? [namespace] : namespaces,
      tableNames,
      client,
    });
    const notFoundTables = tableNames.filter((tableName) => !tableNamespaceMap.has(tableName));

    if (notFoundTables.length > 0) {
      throw CLIError({
        code: "TAILORDB_TABLE_NOT_FOUND",
        message: namespace
          ? `The following tables were not found in namespace "${namespace}": ${notFoundTables.join(", ")}`
          : `The following tables were not found in any namespace: ${notFoundTables.join(", ")}`,
      });
    }

    await hooks.confirm?.({ kind: "tables", tables: tableNames });

    for (const tableName of tableNames) {
      const tableNamespace = tableNamespaceMap.get(tableName);
      if (!tableNamespace) {
        continue;
      }

      await truncateSingleType(
        {
          workspaceId,
          namespaceName: tableNamespace,
          tableName,
        },
        client,
      );
      onProgress({ type: "tableTruncated", namespace: tableNamespace, name: tableName });
      truncatedTables.push({ namespace: tableNamespace, name: tableName });
    }
  }
  return {
    changed: truncatedTables.length > 0,
    workspaceId,
    namespaces: [],
    tables: truncatedTables,
  };
}

export const truncateCommand = defineAppCommand({
  name: "truncate",
  description: "Truncate (delete all records from) TailorDB tables.",
  args: z.strictObject({
    ...deploymentArgs,
    ...confirmationArgs,
    tables: arg(z.string().array().optional(), {
      positional: { named: true },
      description: "Table names to truncate",
    }),
    all: arg(z.boolean().default(false), {
      alias: "a",
      description: "Truncate all tables in all owned namespaces (excludes external namespaces)",
    }),
    namespace: arg(z.string().optional(), {
      alias: "n",
      description:
        "Truncate all tables in specified namespace, or with table names, look them up in this namespace only",
    }),
  }),
  run: async (args) => {
    await assertWritable({ profile: args.profile });
    const tables = args.tables && args.tables.length > 0 ? args.tables : undefined;
    const truncated = await $truncate(
      cliDeps(args),
      {
        workspaceId: args["workspace-id"],
        profile: args.profile,
        configPath: args.config,
        all: args.all,
        namespace: args.namespace,
        tables,
        onProgress: printTruncateProgress,
      },
      { confirm: args.yes ? undefined : confirmTruncate },
    );
    printMutationResult(truncated);
  },
});

function confirmationMessage(confirmation: TruncateConfirmation): string {
  switch (confirmation.kind) {
    case "all": {
      const namespaceList = confirmation.namespaces.join(", ");
      return confirmation.workspaceConfig
        ? `This will truncate ALL tables in every namespace of the workspace: ${namespaceList}. Continue?`
        : `This will truncate ALL tables in the following owned namespaces (external namespaces are excluded): ${namespaceList}. Continue?`;
    }
    case "namespace":
      return `This will truncate ALL tables in namespace "${confirmation.namespace}". Continue?`;
    case "tables":
      return `This will truncate the following tables: ${confirmation.tables.join(", ")}. Continue?`;
  }
}

async function confirmTruncate(confirmation: TruncateConfirmation): Promise<void> {
  const confirmed = await prompt.confirm({
    message: confirmationMessage(confirmation),
    default: false,
  });
  if (!confirmed) {
    throw CLIError({ code: "TRUNCATE_CANCELLED", message: "Truncate cancelled." });
  }
}

/**
 * Print what `truncate()` reports, as `tailor tailordb truncate` prints it.
 * @param event - What `truncate()` truncated
 */
export function printTruncateProgress(event: TruncateProgressEvent): void {
  switch (event.type) {
    case "namespaceTruncated":
      logger.success(`Truncated all tables in namespace "${event.namespace}"`);
      return;
    case "tableTruncated":
      logger.success(`Truncated table "${event.name}" in namespace "${event.namespace}"`);
      return;
    case "allNamespacesTruncated":
      logger.success(
        event.workspaceConfig
          ? "Truncated all tables in every namespace"
          : "Truncated all tables in all owned namespaces",
      );
      return;
  }
}
