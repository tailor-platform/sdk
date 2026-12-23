import { create } from "@bufbuild/protobuf";
import {
  AuthInvokerSchema,
  type AuthInvoker,
  type MachineUser,
} from "@tailor-platform/tailor-proto/auth_resource_pb";
import { createPrompt } from "@toiroakr/read-multiline";
import * as path from "pathe";
import { parse as parseSql, type Statement } from "pgsql-ast-parser";
import { z } from "zod";
import { parseOptions, signalOption } from "#/cli/args/parse-options";
import { loadAuthApplication } from "#/cli/config/auth-applications";
import { configApplications, requireApplication } from "#/cli/config/config-applications";
import {
  assertDeclaredNamespace,
  configOf,
  declaredNamespaces,
  machineUserAuths,
} from "#/cli/config/config-file";
import {
  loadConfigFile,
  type LoadedConfig,
  type LoadedConfigFile,
  type LoadedWorkspaceConfig,
} from "#/cli/config/config-loader";
import {
  CLIError,
  errorSuggestion,
  indentContinuation,
  internalError,
  isCLIError,
  locatedMessage,
} from "#/cli/errors/errors";
import { executeScript } from "#/cli/function/script-executor";
import { fetchMachineUserToken, getOrThrow } from "#/cli/platform/client";
import { platformConfigDir } from "#/cli/platform/config-dir";
import { loadAccessToken, loadMachineUserName, loadWorkspaceId } from "#/cli/platform/context";
import { type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { parseMachineUserRef, resolveMachineUser } from "#/cli/platform/machine-user";
import { sendUntilAborted } from "#/cli/platform/wait-error";
import { resolveUniqueTableNamespaces } from "#/cli/tailordb/tailordb-namespace";
import { logger, styles } from "#/cli/ui/logger";
import { assertDefined } from "#/utils/assert";
import { mapQueryExecutionError, queryInputRequiredError, sqlParseError } from "./errors";
import { isGraphQLInputComplete } from "./graphql-repl";
import { bundleQueryScript } from "./query-bundler";
import { isSqlInputComplete } from "./sql-repl";
import {
  extractColumnTemplate,
  extractTableNamesFromSql,
  type ColumnSlot,
} from "./sql-type-extractor";
import { loadTypeFieldOrder } from "./type-field-order";
import { queryEngines, type QueryEngine } from "./types";
import type { AuthInvokerObject } from "#/types/auth.generated";
import type { Application } from "@tailor-platform/tailor-proto/application_resource_pb";

export type { QueryEngine } from "./types";

export const queryEngineSchema = z.enum(queryEngines);
const queryBaseFields = {
  workspaceId: z.string().optional(),
  profile: z.string().optional(),
  configPath: z.string().optional(),
  engine: queryEngineSchema,
  machineUser: z.string().optional(),
  /**
   * @deprecated since 2.58.0 — leave it out: it only changes which source an error about the profile's pinned machine user names. codemod: none (the option is deleted, with nothing to replace it)
   */
  machineUserSource: z.enum(["option", "env"]).optional(),
  /** TailorDB namespace a SQL query runs in, in place of the one its tables give. */
  namespace: z.string().optional(),
  /** Application a GraphQL query runs against; needed when the config deploys several. */
  app: z.string().optional(),
};

type EngineOptions = {
  engine: QueryEngine;
  namespace?: string | undefined;
  app?: string | undefined;
};

function checkEngineOptions(options: EngineOptions, ctx: z.RefinementCtx): void {
  if (options.engine === "sql" && options.app !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["app"],
      message:
        "`app` / `--app` applies to the gql engine only; a SQL query takes `namespace` / `--namespace`.",
    });
  }
  if (options.engine === "gql" && options.namespace !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["namespace"],
      message:
        "`namespace` / `--namespace` applies to the sql engine only; a GraphQL query takes `app` / `--app`.",
    });
  }
}

// strip unknown keys
const queryBaseOptionsSchema = z.object(queryBaseFields).superRefine(checkEngineOptions);
// strip unknown keys
const queryOptionsSchema = z
  .object({
    ...queryBaseFields,
    query: z.string(),
    /** Stops waiting for the query when it aborts; the call then rejects with its reason. A statement the Platform already started keeps running. */
    signal: signalOption(),
  })
  .superRefine(checkEngineOptions);

/** Options for {@link query}. */
export type QueryOptions = z.input<typeof queryOptionsSchema>;
export type QueryBaseOptions = z.input<typeof queryBaseOptionsSchema>;
type Client = Awaited<ReturnType<CliDeps["initOperatorClient"]>>;

type SQLQueryDispatchResult = {
  engine: "sql";
  namespace: string;
  query: string;
  result: unknown;
};

type GQLQueryDispatchResult = {
  engine: "gql";
  query: string;
  result: unknown;
};

/** What {@link query} returns: the engine it ran on, the query, and the result. */
export type QueryDispatchResult = SQLQueryDispatchResult | GQLQueryDispatchResult;

type SQLResultRow = Record<string, unknown>;
type SQLExecutionResult = {
  rows: SQLResultRow[];
  rowCount: number;
  affectedRows?: number | undefined;
};

type ReplCommand = "quit" | "help" | "clear" | "unknown";

async function getNamespaceFromSqlQuery(
  workspaceId: string,
  query: string,
  client: Client,
  namespaces: string[],
  signal: AbortSignal | undefined,
): Promise<string> {
  if (namespaces.length === 0) {
    throw CLIError({
      code: "TAILORDB_NAMESPACE_NOT_CONFIGURED",
      message: "No TailorDB namespace is defined in the config.",
    });
  }

  if (namespaces.length === 1) {
    return assertDefined(namespaces[0], "namespace missing");
  }

  const tableNames = extractTableNamesFromSql(query);
  if (tableNames.length === 0) {
    throw CLIError({
      code: "QUERY_NAMESPACE_UNRESOLVED",
      message: `Could not infer namespace from query. Detected namespaces: ${namespaces.join(", ")}.`,
      suggestion:
        "Reference a TailorDB table in the query, whose namespace is resolved from it, or pass `namespace` / `--namespace`.",
      context: { namespaces },
    });
  }

  const tableNamespaceMap = await resolveUniqueTableNamespaces({
    workspaceId,
    namespaces,
    tableNames,
    client,
    signal,
  });

  const notFoundTables = tableNames.filter((tableName) => !tableNamespaceMap.has(tableName));
  if (notFoundTables.length > 0) {
    throw CLIError({
      code: "QUERY_NAMESPACE_UNRESOLVED",
      message: `Could not find namespace for tables in query: ${notFoundTables.join(", ")}.`,
      suggestion: `Check the table names against the types deployed in namespaces: ${namespaces.join(", ")}, or pass \`namespace\` / \`--namespace\`.`,
      context: { tables: notFoundTables, namespaces },
    });
  }

  const namespacesFromTables = new Set(tableNamespaceMap.values());
  if (namespacesFromTables.size === 1) {
    return assertDefined([...namespacesFromTables][0], "namespace from types missing");
  }

  throw CLIError({
    code: "QUERY_NAMESPACE_AMBIGUOUS",
    message: `Query references tables from multiple namespaces: ${[...namespacesFromTables].join(", ")}.`,
    suggestion: "Query the tables of one namespace at a time.",
    context: { namespaces: [...namespacesFromTables] },
  });
}

async function loadOptions(
  deps: CliDeps,
  options: QueryBaseOptions,
  signal: AbortSignal | undefined,
) {
  const validated = parseOptions(queryBaseOptionsSchema, options);

  const machineUser = await loadMachineUserName({
    machineUser: validated.machineUser,
    // oxlint-disable-next-line typescript/no-deprecated -- kept working until v3 removes it
    machineUserSource: validated.machineUserSource,
    profile: validated.profile,
  });
  if (!machineUser) {
    throw CLIError({
      code: "MACHINE_USER_REQUIRED",
      message: "Machine user is required.",
      suggestion:
        "Specify `machineUser` / `--machine-user`, set TAILOR_PLATFORM_MACHINE_USER_NAME, or set a profile default with 'tailor profile update <profile> --machine-user <name>'.",
    });
  }

  const accessToken = await loadAccessToken({
    profile: validated.profile,
    signal,
  });
  const client = await deps.initOperatorClient(accessToken);
  const workspaceId = await loadWorkspaceId({
    workspaceId: validated.workspaceId,
    profile: validated.profile,
  });
  const loaded = await loadConfigFile(options.configPath);
  const namespaces = declaredNamespaces(loaded);
  if (validated.namespace !== undefined) assertDeclaredNamespace(loaded, validated.namespace);

  const application =
    validated.engine === "gql" || loaded.kind === "config"
      ? await loadAuthApplication({
          client,
          workspaceId,
          name: requireApplication({
            config: configApplications(loaded),
            name: validated.app,
            option: "`app` / `--app`",
          }).name,
          signal,
        })
      : undefined;
  const invoker = resolveQueryInvoker({ loaded, application, machineUser });

  const machineUserRequest = {
    workspaceId: workspaceId,
    authNamespace: invoker.namespace,
    name: invoker.machineUserName,
  };
  const machineUserResource = await getOrThrow(
    async () =>
      (
        await (signal
          ? client.getAuthMachineUser(machineUserRequest, { signal })
          : client.getAuthMachineUser(machineUserRequest))
      ).machineUser,
    {
      code: "MACHINE_USER_NOT_FOUND",
      message: `Machine user ${invoker.machineUserName} not found.`,
      context: { authNamespace: invoker.namespace, machineUser: invoker.machineUserName },
    },
  );

  return {
    engine: validated.engine,
    client,
    workspaceId,
    config: configOf(loaded),
    application,
    invoker,
    machineUserResource,
    namespaces: validated.namespace === undefined ? namespaces : [validated.namespace],
  };
}

type ResolveQueryInvokerParams = {
  loaded: LoadedConfigFile;
  /** Application the query runs against; its Auth service is the only one the invoker may use. */
  application: Application | undefined;
  machineUser: string;
};

function resolveQueryInvoker(params: ResolveQueryInvokerParams): AuthInvokerObject {
  const { loaded, application, machineUser } = params;
  if (!application)
    return resolveMachineUser({ value: machineUser, auths: machineUserAuths(loaded) });
  const { authNamespace: requested } = parseMachineUserRef(machineUser);
  if (requested !== undefined && requested !== application.authNamespace) {
    throw CLIError({
      code: "QUERY_MACHINE_USER_AUTH_MISMATCH",
      message: `Machine user "${machineUser}" belongs to Auth service "${requested}", but application ${application.name} uses "${application.authNamespace}".`,
      suggestion: `Use a machine user of Auth service "${application.authNamespace}", or pass the application that uses "${requested}" as \`app\` / \`--app\`.`,
      context: { machineUser, authNamespace: application.authNamespace, app: application.name },
    });
  }
  const auth = machineUserAuths(loaded).find(({ name }) => name === application.authNamespace);
  return resolveMachineUser({
    value: machineUser,
    auths: [{ name: application.authNamespace, machineUsers: auth?.machineUsers }],
  });
}

function queryExecutionFailedError(reason: string | undefined): CLIError {
  return CLIError({
    code: "QUERY_EXECUTION_FAILED",
    message: reason ?? "Query execution failed.",
  });
}

type SqlQueryArgs = {
  workspaceId: string;
  namespace: string;
  bundledCode: string;
  query: string;
  signal: AbortSignal | undefined;
};

async function sqlQuery(
  client: Client,
  invoker: AuthInvoker,
  args: SqlQueryArgs,
): Promise<SQLQueryDispatchResult> {
  const queries = splitSqlStatements(args.query);
  const executed = await executeScript({
    client,
    workspaceId: args.workspaceId,
    name: `query-sql-${args.namespace}.js`,
    code: args.bundledCode,
    arg: {
      namespace: args.namespace,
      queries,
    },
    invoker,
    signal: args.signal,
  });

  if (!executed.success) {
    throw queryExecutionFailedError(executed.error);
  }

  return {
    engine: "sql" as const,
    namespace: args.namespace,
    query: args.query,
    result: parseExecutionResult(executed.result),
  };
}

type GqlQueryArgs = {
  workspaceId: string;
  bundledCode: string;
  query: string;
  signal: AbortSignal | undefined;
};

async function gqlQuery(
  client: Client,
  invoker: AuthInvoker,
  application: Application,
  machineUser: MachineUser,
  args: GqlQueryArgs,
): Promise<GQLQueryDispatchResult> {
  const { access_token: accessToken } = await fetchMachineUserToken(
    application.url,
    machineUser.clientId,
    machineUser.clientSecret,
    args.signal,
  );

  const executed = await executeScript({
    client,
    workspaceId: args.workspaceId,
    name: `query-gql.js`,
    code: args.bundledCode,
    arg: {
      endpoint: `${application.url}/query`,
      accessToken,
      query: args.query,
    },
    invoker,
    signal: args.signal,
  });

  if (!executed.success) {
    throw queryExecutionFailedError(executed.error);
  }

  return {
    engine: "gql" as const,
    query: args.query,
    result: parseExecutionResult(executed.result),
  };
}

function parseExecutionResult(result: string): unknown {
  if (!result) {
    return null;
  }

  try {
    return JSON.parse(result);
  } catch {
    return result;
  }
}

/**
 * Dispatch query execution.
 * @param options - Query command options
 * @returns Dispatch result
 */
export async function query(options: QueryOptions): Promise<QueryDispatchResult> {
  return await queryWith(defaultCliDeps, options);
}

/**
 * {@link query} with the given Platform access.
 * @param deps - Platform access
 * @param options - Query command options
 * @returns Dispatch result
 */
export async function queryWith(
  deps: CliDeps,
  options: QueryOptions,
): Promise<QueryDispatchResult> {
  const validated = parseOptions(queryOptionsSchema, options);
  validated.signal?.throwIfAborted();

  const executor = await sendUntilAborted(
    () => prepareQueryExecutor(deps, validated, validated.signal),
    validated.signal,
  );
  return await executor(validated.query);
}

async function prepareQueryExecutor(
  deps: CliDeps,
  options: QueryBaseOptions,
  signal?: AbortSignal,
): Promise<(query: string) => Promise<QueryDispatchResult>> {
  const loadedOptions = await loadOptions(deps, options, signal);
  const { client, workspaceId, config, application, machineUserResource, engine, namespaces } =
    loadedOptions;
  const bundledCode = await bundleQueryScript(engine, path.dirname(config.path));
  const invoker = create(AuthInvokerSchema, loadedOptions.invoker);

  return async (queryString: string) => {
    let namespace: string | undefined;

    try {
      switch (engine) {
        case "sql": {
          namespace = await getNamespaceFromSqlQuery(
            workspaceId,
            queryString,
            client,
            namespaces,
            signal,
          );
          const result = await sqlQuery(client, invoker, {
            workspaceId,
            namespace,
            bundledCode,
            query: queryString,
            signal,
          });
          return reorderSqlColumns(result, config, namespace, queryString);
        }
        case "gql":
          return await gqlQuery(
            client,
            invoker,
            assertDefined(application, "gql application missing"),
            machineUserResource,
            {
              workspaceId,
              bundledCode,
              query: queryString,
              signal,
            },
          );
        default:
          throw internalError(`Unsupported query engine: ${engine satisfies never}`);
      }
    } catch (error) {
      signal?.throwIfAborted();
      throw mapQueryExecutionError({
        error,
        engine,
        namespace,
        machineUser: machineUserResource.name,
      });
    }
  };
}

/**
 * Resolve a backslash REPL command into its normalized action.
 * @param input - Raw user input
 * @returns Normalized REPL command, or null for non-command input
 */
export function resolveReplCommand(input: string): ReplCommand | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith("\\")) {
    return null;
  }

  if (trimmed === "\\q" || trimmed === "\\quit") {
    return "quit";
  }

  if (trimmed === "\\help" || trimmed === "\\h" || trimmed === "\\?") {
    return "help";
  }

  if (trimmed === "\\clear" || trimmed === "\\c") {
    return "clear";
  }

  return "unknown";
}

/**
 * Clear the interactive terminal screen and move the cursor to the top-left.
 */
function clearReplScreen(): void {
  process.stdout.write("\u001Bc");
}

function sanitizeHistoryScope(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function getReplHistoryPath(
  engine: QueryEngine,
  profile: string | undefined,
  workspaceId: string | undefined,
): string | undefined {
  const configDir = platformConfigDir();
  if (!configDir) {
    return undefined;
  }
  const scope = [profile, workspaceId]
    .filter((value): value is string => Boolean(value))
    .map(sanitizeHistoryScope)
    .join("-");
  const engineSlug = engine === "sql" ? "sql" : "gql";
  const suffix = scope ? `-${scope}` : "";
  return path.join(configDir, `query-history-${engineSlug}${suffix}.json`);
}

// TODO: Empty input and REPL commands (e.g. \help, \q) are treated as valid by
// the validator, so read-multiline saves them to history on submit. The library
// does not expose a history filter hook; a clean fix requires upstream support.
function createReplValidator(engine: QueryEngine): (value: string) => string | undefined {
  return (value: string) => {
    const trimmed = value.trim();
    if (trimmed === "") {
      return undefined;
    }
    if (resolveReplCommand(trimmed) !== null) {
      return undefined;
    }
    if (engine === "sql") {
      return isSqlInputComplete(value) ? undefined : "SQL statement is incomplete (missing ';').";
    }
    return isGraphQLInputComplete(value) ? undefined : "GraphQL document is incomplete.";
  };
}

type ReplOptions = QueryBaseOptions & {
  newlineOnEnter: boolean;
};

/**
 * Run the interactive query REPL until the user quits.
 * @param deps - Platform access
 * @param options - Query target and key binding options
 */
export async function runRepl(deps: CliDeps, options: ReplOptions): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw queryInputRequiredError();
  }

  const execute = await prepareQueryExecutor(deps, options);
  const historyPath = getReplHistoryPath(options.engine, options.profile, options.workspaceId);
  const validate = createReplValidator(options.engine);
  // Lazy-load the editor module so the `@enlumine/*` highlighters are
  // only pulled in when the REPL is actually entered, not on every CLI startup.
  const { highlightSqlLines, highlightGraphqlLines, replTransform } = await import("./repl-editor");
  const highlightLines = options.engine === "sql" ? highlightSqlLines : highlightGraphqlLines;

  // NOTE: Each prompt() call reloads history from the file synchronously while the
  // previous call's async save may still be in-flight. In practice the race window
  // is only visible on fast paths (\help, \clear) whose entries are already non-ideal
  // for history (see createReplValidator TODO). Actual queries include network latency
  // that closes the window. A clean fix requires the library to export history utilities.
  const prompt = createPrompt({
    prefix: "",
    preferNewlineOnEnter: options.newlineOnEnter,
    validate,
    highlightLines,
    transform: replTransform,
    theme: { submitRender: "preserve" },
    history: historyPath ? { filePath: historyPath, maxEntries: 100 } : [],
    helpFooter: { items: ["submit", "newline"], maxLines: 1 },
  });

  logger.info(`Entering ${options.engine.toUpperCase()} REPL mode.`);
  logger.info("Type \\help for usage, \\q to quit.");

  while (true) {
    const [value, error] = await prompt(`${options.engine}> `);

    if (error?.kind === "cancel") {
      if (value.length === 0) {
        return;
      }
      continue;
    }

    if (error?.kind === "eof") {
      return;
    }

    const trimmed = value.trim();
    if (trimmed === "") {
      continue;
    }

    const command = resolveReplCommand(trimmed);
    if (command === "quit") {
      return;
    }
    if (command === "help") {
      printReplHelp(options.engine);
      continue;
    }
    if (command === "clear") {
      clearReplScreen();
      continue;
    }
    if (command === "unknown") {
      logger.warn(`Unknown command: ${trimmed}`);
      continue;
    }

    try {
      printQueryResult(await execute(trimmed));
    } catch (error) {
      if (isCLIError(error)) {
        logger.log(error.format());
        continue;
      }
      if (error instanceof Error) {
        logger.error(locatedMessage(error));
        const suggestion = errorSuggestion(error);
        if (suggestion) {
          logger.log(`  ${styles.info("Suggestion:")} ${indentContinuation(suggestion)}`);
        }
        continue;
      }
      logger.error(String(error));
    }
  }
}

function printReplHelp(engine: QueryEngine): void {
  logger.log("REPL commands:");
  logger.log("  \\help, \\h, \\?              Show this help");
  logger.log("  \\q, \\quit                  Exit REPL");
  logger.log("  \\clear, \\c                 Clear the screen");
  logger.log("");
  logger.log("Key bindings (see footer for terminal-specific submit/newline keys):");
  logger.log("  Ctrl+J                     Insert newline (always available)");
  logger.log("  Ctrl+C                     Cancel current input");
  logger.log("  Ctrl+D                     Exit REPL (on empty input)");
  logger.log("  Ctrl+Z / Ctrl+Y            Undo / Redo");
  logger.log("  Up/Down (first/last line)  Navigate history");
  logger.log("");
  logger.log("Editing aids:");
  logger.log("  Syntax highlighting        Enabled for the current engine");
  logger.log("  ( [ {                      Auto-inserts the matching closing bracket");
  logger.log("  Enter after open bracket   Adds one indent level and closes the block");
  logger.log("");
  logger.log(
    engine === "sql"
      ? "Input must end with ';' to submit."
      : "Input must be a complete GraphQL document to submit.",
  );
}

async function reorderSqlColumns(
  result: SQLQueryDispatchResult,
  config: LoadedConfig | LoadedWorkspaceConfig,
  namespace: string,
  sqlQuery: string,
): Promise<SQLQueryDispatchResult> {
  if (!isSQLExecutionResult(result.result) || result.result.rows.length === 0) {
    return result;
  }

  const template = extractColumnTemplate(sqlQuery);
  if (!template) {
    return result;
  }

  try {
    const fieldOrder = await loadTypeFieldOrder(config, namespace);
    const expectedOrder = buildExpectedColumnOrder(template, fieldOrder);
    if (expectedOrder.length === 0) {
      return result;
    }

    const orderedRows = result.result.rows.map((row) => reorderRowByTemplate(row, expectedOrder));

    return {
      ...result,
      result: {
        ...result.result,
        rows: orderedRows,
      },
    };
  } catch {
    return result;
  }
}

const SYSTEM_FIELD_ORDER = ["id"];

function buildExpectedColumnOrder(
  template: ColumnSlot[],
  fieldOrder: Map<string, string[]>,
): string[] {
  const order: string[] = [];

  for (const slot of template) {
    if (slot.type === "explicit") {
      order.push(slot.name);
    } else {
      for (const tableName of slot.tableNames) {
        order.push(...SYSTEM_FIELD_ORDER);
        order.push(...(fieldOrder.get(tableName) ?? []));
      }
    }
  }

  return order;
}

function reorderRowByTemplate(row: SQLResultRow, expectedOrder: string[]): SQLResultRow {
  const ordered: SQLResultRow = {};
  const rowKeys = new Set(Object.keys(row));

  // Build case-insensitive lookup: lowercased key → original key in row.
  // pgsql-ast-parser lowercases unquoted identifiers (PostgreSQL standard),
  // but TailorDB preserves the original case, so we need case-insensitive matching.
  const lowerToOriginal = new Map<string, string>();
  for (const key of rowKeys) {
    lowerToOriginal.set(key.toLowerCase(), key);
  }

  for (const key of expectedOrder) {
    const original = lowerToOriginal.get(key.toLowerCase());
    if (original != null && rowKeys.has(original)) {
      ordered[original] = row[original];
      rowKeys.delete(original);
      lowerToOriginal.delete(key.toLowerCase());
    }
  }

  for (const key of rowKeys) {
    ordered[key] = row[key];
  }

  return ordered;
}

function isSQLExecutionResult(value: unknown): value is SQLExecutionResult {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<SQLExecutionResult>;
  return (
    Array.isArray(candidate.rows) &&
    typeof candidate.rowCount === "number" &&
    (candidate.affectedRows === undefined || typeof candidate.affectedRows === "number")
  );
}

function toSqlJsonResult(execResult: SQLExecutionResult) {
  const { rows, rowCount, affectedRows } = execResult;
  return { results: rows, rowCount, affectedRows };
}

function printSingleSqlResult(execResult: SQLExecutionResult): void {
  if (logger.jsonMode) {
    logger.out(toSqlJsonResult(execResult));
    return;
  }

  if (execResult.rows.length === 0) {
    const { affectedRows } = execResult;
    logger.info(
      affectedRows === undefined
        ? "No rows returned."
        : `${affectedRows} ${affectedRows === 1 ? "row" : "rows"} affected.`,
    );
    return;
  }

  logger.out(execResult.rows, { showNull: true });
  logger.info(`rows: ${execResult.rowCount}`);
}

function parseSqlStatements(query: string): Statement[] {
  try {
    return parseSql(query, { locationTracking: true });
  } catch (error) {
    throw sqlParseError(error);
  }
}

function splitSqlStatements(query: string): string[] {
  const statements = parseSqlStatements(query);
  // Extract original SQL text using AST location info instead of re-serializing
  // to preserve the user's original casing and syntax.
  // _location.end is unreliable for INSERT/UPDATE statements (https://github.com/oguimbal/pgsql-ast-parser/issues/135),
  // so we use the next statement's start (or end of string) as the boundary.
  return statements.map((s, i) => {
    const start = assertDefined(s._location, "SQL statement location missing").start;
    const nextStmt = statements[i + 1];
    const end =
      nextStmt !== undefined
        ? assertDefined(nextStmt._location, "SQL statement location missing").start
        : query.length;
    return query.substring(start, end);
  });
}

function isSQLExecutionResultArray(value: unknown): value is SQLExecutionResult[] {
  return Array.isArray(value) && value.length > 0 && value.every(isSQLExecutionResult);
}

function printSqlResult(result: SQLQueryDispatchResult): void {
  if (isSQLExecutionResultArray(result.result)) {
    if (logger.jsonMode) {
      logger.out(result.result.map(toSqlJsonResult));
      return;
    }
    const queries = splitSqlStatements(result.query);
    for (let i = 0; i < result.result.length; i++) {
      if (i > 0) logger.log("");
      logger.info(queries[i] ?? `Statement ${i + 1}`);
      printSingleSqlResult(assertDefined(result.result[i], `SQL result at index ${i} missing`));
    }
    return;
  }

  if (isSQLExecutionResult(result.result)) {
    printSingleSqlResult(result.result);
    return;
  }

  logger.out({
    engine: result.engine,
    query: result.query,
    result: result.result,
  });
}

function printGqlResult(result: GQLQueryDispatchResult): void {
  logger.out({ result: result.result }, { text: (data) => JSON.stringify(data.result, null, 2) });
}

/**
 * Print a query's result in its engine's format.
 * @param result - Result of a query
 */
export function printQueryResult(result: QueryDispatchResult): void {
  if (result.engine === "sql") {
    printSqlResult(result);
  } else {
    printGqlResult(result);
  }
}
