import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { create } from "@bufbuild/protobuf";
import { arg } from "@politty/zod";
import {
  AuthInvokerSchema,
  type AuthInvoker,
  type MachineUser,
} from "@tailor-platform/tailor-proto/auth_resource_pb";
import { createPrompt } from "@toiroakr/read-multiline";
import * as path from "pathe";
import { parse as parseSql, type Statement } from "pgsql-ast-parser";
import { xdgConfig } from "xdg-basedir";
import { z } from "zod";
import { appArg, deploymentArgs, resolveMachineUserInputSource } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseBoolean } from "#/cli/args/parse-boolean";
import { parseOptions } from "#/cli/args/parse-options";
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
import { fetchMachineUserToken, initOperatorClient } from "#/cli/platform/client";
import { loadAccessToken, loadMachineUserName, loadWorkspaceId } from "#/cli/platform/context";
import { parseMachineUserRef, resolveMachineUser } from "#/cli/platform/machine-user";
import { resolveUniqueTableNamespaces } from "#/cli/tailordb/tailordb-namespace";
import { getEditorCommand, openInEditor } from "#/cli/ui/editor";
import { logger, styles } from "#/cli/ui/logger";
import { assertDefined } from "#/utils/assert";
import { mapQueryExecutionError, sqlParseError } from "./errors";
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

const queryEngineSchema = z.enum(queryEngines);
const queryBaseFields = {
  workspaceId: z.string().optional(),
  profile: z.string().optional(),
  configPath: z.string().optional(),
  engine: queryEngineSchema,
  machineUser: z.string().optional(),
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
      message: "--app applies to --engine gql only; a SQL query takes --namespace.",
    });
  }
  if (options.engine === "gql" && options.namespace !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["namespace"],
      message: "--namespace applies to --engine sql only; a GraphQL query takes --app.",
    });
  }
}

// strip unknown keys
const queryBaseOptionsSchema = z.object(queryBaseFields).superRefine(checkEngineOptions);
// strip unknown keys
const queryOptionsSchema = z
  .object({ ...queryBaseFields, query: z.string() })
  .superRefine(checkEngineOptions);

type QueryOptions = z.input<typeof queryOptionsSchema>;
type QueryBaseOptions = z.input<typeof queryBaseOptionsSchema>;
type QuerySharedOptions = Omit<QueryOptions, "engine">;
type Client = Awaited<ReturnType<typeof initOperatorClient>>;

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

type QueryDispatchResult = SQLQueryDispatchResult | GQLQueryDispatchResult;

type SQLResultRow = Record<string, unknown>;
type SQLExecutionResult = {
  rows: SQLResultRow[];
  rowCount: number;
  affectedRows?: number | undefined;
};

type QueryCommandInput =
  | {
      mode: "query";
      query: string;
    }
  | {
      mode: "repl";
    }
  | {
      mode: "abort";
    };

type ReplCommand = "quit" | "help" | "clear" | "unknown";

async function getNamespaceFromSqlQuery(
  workspaceId: string,
  query: string,
  client: Client,
  namespaces: string[],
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
        "Reference a TailorDB table in the query, whose namespace is resolved from it, or pass --namespace.",
      context: { namespaces },
    });
  }

  const tableNamespaceMap = await resolveUniqueTableNamespaces({
    workspaceId,
    namespaces,
    tableNames,
    client,
  });

  const notFoundTables = tableNames.filter((tableName) => !tableNamespaceMap.has(tableName));
  if (notFoundTables.length > 0) {
    throw CLIError({
      code: "QUERY_NAMESPACE_UNRESOLVED",
      message: `Could not find namespace for tables in query: ${notFoundTables.join(", ")}.`,
      suggestion: `Check the table names against the types deployed in namespaces: ${namespaces.join(", ")}, or pass --namespace.`,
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

async function loadOptions(options: QueryBaseOptions) {
  const validated = parseOptions(queryBaseOptionsSchema, options);

  const machineUser = await loadMachineUserName({
    machineUser: validated.machineUser,
    machineUserSource: validated.machineUserSource,
    profile: validated.profile,
  });
  if (!machineUser) {
    throw CLIError({
      code: "MACHINE_USER_REQUIRED",
      message: "Machine user is required.",
      suggestion:
        "Specify --machine-user, set TAILOR_PLATFORM_MACHINE_USER_NAME, or set a profile default with 'tailor profile update <profile> --machine-user <name>'.",
    });
  }

  const accessToken = await loadAccessToken({
    profile: validated.profile,
  });
  const client = await initOperatorClient(accessToken);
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
            option: "--app",
          }).name,
        })
      : undefined;
  const invoker = resolveQueryInvoker({ loaded, application, machineUser });

  const { machineUser: machineUserResource } = await client.getAuthMachineUser({
    workspaceId: workspaceId,
    authNamespace: invoker.namespace,
    name: invoker.machineUserName,
  });

  if (!machineUserResource) {
    throw CLIError({
      code: "MACHINE_USER_NOT_FOUND",
      message: `Machine user ${invoker.machineUserName} not found.`,
    });
  }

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
      suggestion: `Use a machine user of Auth service "${application.authNamespace}", or pass the application that uses "${requested}" to --app.`,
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

function queryInputRequiredError(): CLIError {
  return CLIError({
    code: "QUERY_INPUT_REQUIRED",
    message: "Non-interactive terminals are not supported.",
    suggestion: "Pass -q/--query or -f/--file to run a query.",
  });
}

type SqlQueryArgs = {
  workspaceId: string;
  namespace: string;
  bundledCode: string;
  query: string;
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
 * Resolve query input mode from CLI args.
 * @param args - Query input flags
 * @param args.query - Direct query string
 * @param args.file - File path containing query text
 * @param args.edit - Open a query editor instead of REPL
 * @param args.engine - Query engine used to choose temp file extension
 * @returns Normalized input mode
 */
export async function resolveQueryCommandInput(args: {
  query?: string | undefined;
  file?: string | undefined;
  edit?: boolean | undefined;
  engine: QueryEngine;
}): Promise<QueryCommandInput> {
  if (args.query != null) {
    return {
      mode: "query",
      query: args.query,
    };
  }

  if (args.file != null) {
    return {
      mode: "query",
      query: await fs.readFile(args.file, "utf-8"),
    };
  }

  if (args.edit) {
    return await resolveEditedQueryInput(args.engine);
  }

  return {
    mode: "repl",
  };
}

async function resolveEditedQueryInput(engine: QueryEngine): Promise<QueryCommandInput> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw queryInputRequiredError();
  }

  const editor = getEditorCommand();

  const tempDir = await fs.mkdtemp(path.join(tmpdir(), "tailor-query-"));
  const fileExtension = engine === "sql" ? "sql" : "graphql";
  const filePath = path.join(tempDir, `query.${fileExtension}`);
  const initialQuery = "";

  try {
    await fs.writeFile(filePath, initialQuery, "utf-8");
    try {
      await openInEditor(filePath, editor);
    } catch (error) {
      if (isCLIError(error)) {
        throw error;
      }
      throw CLIError({
        code: "EDITOR_FAILED",
        message: `Failed to open query editor "${editor}": ${error instanceof Error ? error.message : String(error)}`,
        cause: error,
      });
    }

    const editedQuery = await fs.readFile(filePath, "utf-8");
    if (editedQuery.trim().length === 0 || editedQuery === initialQuery) {
      return {
        mode: "abort",
      };
    }

    return {
      mode: "query",
      query: editedQuery,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

/**
 * Dispatch query execution.
 * @param options - Query command options
 * @returns Dispatch result
 */
export async function query(options: QueryOptions): Promise<QueryDispatchResult> {
  const validated = parseOptions(queryOptionsSchema, options);

  const executor = await prepareQueryExecutor(validated);
  return await executor(validated.query);
}

async function prepareQueryExecutor(
  options: QueryBaseOptions,
): Promise<(query: string) => Promise<QueryDispatchResult>> {
  const loadedOptions = await loadOptions(options);
  const { client, workspaceId, config, application, machineUserResource, engine, namespaces } =
    loadedOptions;
  const bundledCode = await bundleQueryScript(engine, path.dirname(config.path));
  const invoker = create(AuthInvokerSchema, loadedOptions.invoker);

  return async (queryString: string) => {
    let namespace: string | undefined;

    try {
      switch (engine) {
        case "sql": {
          namespace = await getNamespaceFromSqlQuery(workspaceId, queryString, client, namespaces);
          const result = await sqlQuery(client, invoker, {
            workspaceId,
            namespace,
            bundledCode,
            query: queryString,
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
            },
          );
        default:
          throw internalError(`Unsupported query engine: ${engine satisfies never}`);
      }
    } catch (error) {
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
  if (!xdgConfig) {
    return undefined;
  }
  const scope = [profile, workspaceId]
    .filter((value): value is string => Boolean(value))
    .map(sanitizeHistoryScope)
    .join("-");
  const engineSlug = engine === "sql" ? "sql" : "gql";
  const suffix = scope ? `-${scope}` : "";
  return path.join(xdgConfig, "tailor-platform", `query-history-${engineSlug}${suffix}.json`);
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

async function runRepl(
  options: QueryBaseOptions & {
    json?: boolean | undefined;
    newlineOnEnter: boolean;
  },
): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw queryInputRequiredError();
  }

  const execute = await prepareQueryExecutor(options);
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

  // loop exits when the user types the quit command
  // oxlint-disable-next-line typescript/no-unnecessary-condition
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
      const result = await execute(trimmed);
      if (result.engine === "sql") {
        printSqlResult(result, { json: options.json });
      } else {
        printGqlResult(result, { json: options.json });
      }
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

/**
 * Execute SQL query directly.
 * @param options - Shared query options
 * @returns SQL query result
 */
async function querySql(options: QuerySharedOptions): Promise<SQLQueryDispatchResult> {
  const result = await query({
    ...options,
    engine: "sql",
  });

  if (result.engine !== "sql") {
    throw internalError(`Expected sql engine result but got: ${result.engine}`);
  }

  return result;
}

/**
 * Execute GraphQL query directly.
 * @param options - Shared query options
 * @returns GraphQL query result
 */
async function queryGql(options: QuerySharedOptions): Promise<GQLQueryDispatchResult> {
  const result = await query({
    ...options,
    engine: "gql",
  });

  if (result.engine !== "gql") {
    throw internalError(`Expected gql engine result but got: ${result.engine}`);
  }

  return result;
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

export const queryCommand = defineAppCommand({
  name: "query",
  description: "Run SQL/GraphQL query.",
  args: z
    .strictObject({
      ...deploymentArgs,
      engine: arg(queryEngineSchema, {
        description: "Query engine (sql or gql)",
      }),
      query: arg(z.string().optional(), {
        alias: "q",
        description: "Query string to execute directly; omit to start REPL mode",
      }),
      file: arg(z.string().optional(), {
        alias: "f",
        description: "Read query string from file; omit to start REPL mode",
      }),
      edit: arg(z.boolean().default(false), {
        description: "Open a temporary file in your editor; omit to start REPL mode",
      }),
      "machine-user": arg(z.string().optional(), {
        alias: "m",
        description:
          "Machine user name for query execution, or `<auth>/<name>` to name its Auth service too. Falls back to the active profile's default machine user.",
        env: "TAILOR_PLATFORM_MACHINE_USER_NAME",
      }),
      namespace: arg(z.string().optional(), {
        alias: "n",
        description:
          "TailorDB namespace a SQL query runs in; omit to infer it from the tables the query references",
      }),
      ...appArg("required", "Application a GraphQL query runs against"),
      "newline-on-enter": arg(z.boolean().optional(), {
        description:
          "REPL: when true, Enter inserts a newline and Shift+Enter submits. Use --no-newline-on-enter to swap.",
      }),
    })
    .superRefine((args, ctx) => {
      if (args.query != null && args.file != null) {
        ctx.addIssue({
          code: "custom",
          path: ["file"],
          message: "Pass either -q/--query or -f/--file, not both.",
        });
      }

      if (args.edit && args.query != null) {
        ctx.addIssue({
          code: "custom",
          path: ["edit"],
          message: "Pass only one of --edit, -q/--query, or -f/--file.",
        });
      }

      if (args.edit && args.file != null) {
        ctx.addIssue({
          code: "custom",
          path: ["edit"],
          message: "Pass only one of --edit, -q/--query, or -f/--file.",
        });
      }
    }),
  run: async (args) => {
    const mode = await resolveQueryCommandInput({
      query: args.query,
      file: args.file,
      edit: args.edit,
      engine: args.engine,
    });

    const sharedOptions: QueryBaseOptions = {
      workspaceId: args["workspace-id"],
      profile: args.profile,
      configPath: args.config,
      engine: args.engine,
      machineUser: args["machine-user"],
      machineUserSource: resolveMachineUserInputSource(args["machine-user"]),
      namespace: args.namespace,
      app: args.app,
    };

    if (mode.mode === "abort") {
      logger.info("Editor closed without a query. Nothing was executed.");
      return;
    }

    if (mode.mode === "repl") {
      const newlineOnEnter =
        args["newline-on-enter"] ?? parseBoolean(process.env.TAILOR_QUERY_NEWLINE_ON_ENTER) ?? true;
      await runRepl({
        ...sharedOptions,
        json: args.json,
        newlineOnEnter,
      });
      return;
    }

    const directQuery = mode.query;

    if (args.engine === "sql") {
      const result = await querySql({
        ...sharedOptions,
        query: directQuery,
      });
      printSqlResult(result, { json: args.json });
      return;
    }

    const result = await queryGql({
      ...sharedOptions,
      query: directQuery,
    });
    printGqlResult(result, { json: args.json });
  },
});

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

type PrintResultOptions = { json?: boolean | undefined };

function printSingleSqlResult(
  execResult: SQLExecutionResult,
  options: PrintResultOptions = {},
): void {
  if (options.json) {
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

function printSqlResult(result: SQLQueryDispatchResult, options: PrintResultOptions = {}): void {
  if (isSQLExecutionResultArray(result.result)) {
    if (options.json) {
      logger.out(result.result.map(toSqlJsonResult));
      return;
    }
    const queries = splitSqlStatements(result.query);
    for (let i = 0; i < result.result.length; i++) {
      if (i > 0) logger.log("");
      logger.info(queries[i] ?? `Statement ${i + 1}`);
      printSingleSqlResult(
        assertDefined(result.result[i], `SQL result at index ${i} missing`),
        options,
      );
    }
    return;
  }

  if (isSQLExecutionResult(result.result)) {
    printSingleSqlResult(result.result, options);
    return;
  }

  logger.out({
    engine: result.engine,
    query: result.query,
    result: result.result,
  });
}

function printGqlResult(result: GQLQueryDispatchResult, options: PrintResultOptions = {}): void {
  if (options.json) {
    logger.out({
      result: result.result,
    });
    return;
  }

  logger.out(JSON.stringify(result.result, null, 2));
}
