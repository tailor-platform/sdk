import { CLIError, isCLIError, toError } from "#/cli/errors/errors";
import { RESULT_TOO_LARGE } from "#/cli/function/function-execution";
import type { QueryEngine } from "./types";

function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

const INVALID_SQL = "INVALID_SQL";

/**
 * Build the error for SQL the local parser rejects, under the code of the server's parse failure.
 * @param cause - What the parser threw
 * @returns CLIError carrying the parser's message
 */
export function sqlParseError(cause: unknown): CLIError {
  return CLIError({
    code: INVALID_SQL,
    message: `SQL parse error: ${toErrorMessage(cause)}`,
    suggestion:
      'If your table name is a reserved keyword (e.g. User), wrap it in double quotes: SELECT * FROM "User"',
    cause,
  });
}

/**
 * Build the error for a query that needs an interactive terminal (the REPL or the editor) but runs without one.
 * @returns CLIError pointing at -q/--query and -f/--file
 */
export function queryInputRequiredError(): CLIError {
  return CLIError({
    code: "QUERY_INPUT_REQUIRED",
    message: "Non-interactive terminals are not supported.",
    suggestion: "Pass -q/--query or -f/--file to run a query.",
  });
}

type MapQueryExecutionErrorArgs = {
  error: unknown;
  engine: QueryEngine;
  namespace: string | undefined;
  machineUser?: string | undefined;
};

/**
 * Maps errors from query execution to user-friendly CLI errors with suggestions when possible.
 * @param args - The error and context information for mapping
 * @returns A CLIError with a user-friendly message
 */
export function mapQueryExecutionError(args: MapQueryExecutionErrorArgs): Error {
  if (isCLIError(args.error) && args.error.code === INVALID_SQL) {
    return args.error;
  }

  const message = toErrorMessage(args.error);

  if (message === RESULT_TOO_LARGE) {
    return CLIError({
      code: "QUERY_RESULT_TOO_LARGE",
      message: "The query ran, but its result is larger than the 4 MiB that one call can return.",
      suggestion:
        args.engine === "gql"
          ? "Select fewer rows or fields at once. Errors of individual fields are not shown here, so check what is stored before you send a write again."
          : "Select fewer rows or fields at once, and leave out any write that is already stored.",
    });
  }

  if (message.includes("machine user does not exist")) {
    return CLIError({
      code: "MACHINE_USER_NOT_FOUND",
      message: `Machine user '${args.machineUser ?? "unknown"}' was not found.`,
      suggestion: "Run `tailor machineuser list` and use an existing name.",
    });
  }

  if (
    args.engine === "sql" &&
    message.includes(
      "sqlaccess error: failed to fetch schema: query returned an unexpected number of rows",
    )
  ) {
    return CLIError({
      code: "QUERY_SCHEMA_LOAD_FAILED",
      message: `Failed to load TailorDB schema for namespace '${args.namespace}'.`,
      suggestion:
        "Ensure the query references TailorDB tables from a single namespace and re-apply if needed.",
    });
  }

  if (args.engine === "sql" && message.includes("sqlaccess error: failed to parse:")) {
    const parserReason = message
      .split("sqlaccess error: failed to parse:")
      .at(1)
      ?.split("\n")
      .at(0)
      ?.trim();

    return CLIError({
      code: INVALID_SQL,
      message: "SQL parse error.",
      suggestion: parserReason ?? "The SQL query contains unsupported syntax.",
    });
  }

  return toError(args.error);
}
