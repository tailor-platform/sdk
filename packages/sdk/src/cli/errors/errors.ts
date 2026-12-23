import * as path from "pathe";
import { redactSecrets, styles } from "#/cli/ui/logger";
import { formatShellCommandLines } from "#/cli/ui/shell-quote";
import {
  type ErrorSourceLocation,
  getErrorDiagnostics,
  withErrorDiagnostics,
} from "./error-diagnostics";
import type { CLIErrorCode } from "./codes";
import type { Jsonifiable } from "type-fest";

/**
 * Options for creating a CLI error
 */
export interface CLIErrorOptions {
  /** Stable machine-readable failure code, such as `WORKSPACE_NOT_FOUND`. */
  code: CLIErrorCode;
  message: string;
  details?: string | undefined;
  suggestion?: string | undefined;
  command?: string | undefined;
  next?: CLIErrorNextAction | undefined;
  context?: Readonly<Record<string, Jsonifiable | undefined>> | undefined;
  cause?: unknown;
}

export type CLIErrorNextAction = {
  /** Executable name, such as `tailor`. */
  command: string;
  /** Arguments passed directly to the executable. */
  args: readonly string[];
};

/**
 * CLI error interface with formatted output
 */
export interface CLIError extends Error {
  readonly code: CLIErrorCode;
  readonly details?: string | undefined;
  readonly suggestion?: string | undefined;
  readonly command?: string | undefined;
  readonly next?: CLIErrorNextAction | undefined;
  readonly context?: Readonly<Record<string, Jsonifiable | undefined>> | undefined;
  format(): string;
}

type CLIErrorInternal = Error & {
  code: CLIErrorCode;
  details?: string | undefined;
  suggestion?: string | undefined;
  command?: string | undefined;
  next?: CLIErrorNextAction | undefined;
  context?: Readonly<Record<string, Jsonifiable | undefined>> | undefined;
  format(): string;
};

/**
 * Render a command as a user-facing hint that can be copied into the current platform's shells:
 * one backticked command line, or on Windows, when no single quoting suits both shells, a
 * PowerShell and a cmd.exe line (`` `…` in PowerShell or `…` in cmd.exe ``).
 * Registered secrets are redacted before quoting, which could otherwise split them.
 * @param {CLIErrorNextAction} action - Executable and arguments to suggest
 * @returns {string} The command part of the hint, to follow a verb such as "Run"
 */
export function formatCommandHint(action: CLIErrorNextAction): string {
  const commandLines = formatShellCommandLines(
    [action.command, ...action.args].map((arg) => redactSecrets(arg)),
  );
  if (commandLines.kind === "shared") {
    return `\`${commandLines.commandLine}\``;
  }
  return `\`${commandLines.powershell}\` in PowerShell or \`${commandLines.cmd}\` in cmd.exe`;
}

/**
 * Indent each line after the first 2 spaces deeper than the heading the text belongs to.
 * @param text - Text whose first line follows that heading, or a label under it, on the same line
 * @param leading - Indent of that heading
 * @returns The text with its continuation lines indented
 */
export function indentContinuation(text: string, leading = 0): string {
  return text.replaceAll("\n", `\n${" ".repeat(leading + 2)}`);
}

/**
 * Redact registered secrets, then indent every line after the first.
 * Redacting first keeps the indent from splitting a multi-line secret.
 * @param text - Details or suggestion text
 * @returns Redacted text with its continuation lines indented
 */
function redactAndIndent(text: string): string {
  return indentContinuation(redactSecrets(text));
}

/**
 * Format CLI error for output
 * @param error - CLIError instance to format
 * @returns Formatted error message
 */
function formatError(error: CLIError): string {
  const parts: string[] = [styles.error(`Error [${error.code}]: ${locatedMessage(error)}`)];

  if (error.details) {
    parts.push(`\n  ${styles.dim("Details:")} ${redactAndIndent(error.details)}`);
  }

  if (error.suggestion) {
    parts.push(`\n  ${styles.info("Suggestion:")} ${redactAndIndent(error.suggestion)}`);
  }

  if (error.command) {
    parts.push(
      `\n  ${styles.dim("Help:")} Run \`tailor ${error.command} --help\` for usage information.`,
    );
  }

  if (error.next) {
    parts.push(`\n  ${styles.info("Next:")} Run ${formatCommandHint(error.next)}.`);
  }

  return parts.join("");
}

/**
 * Create a CLI error with formatted output
 * @param options - Options to construct a CLIError
 * @returns Constructed CLIError instance
 */
export function CLIError(options: CLIErrorOptions): CLIError {
  const error = new Error(
    options.message,
    options.cause === undefined ? undefined : { cause: options.cause },
  ) as CLIErrorInternal;
  error.name = "CLIError";
  error.code = options.code;
  error.details = options.details;
  error.suggestion = options.suggestion;
  error.command = options.command;
  error.next = options.next;
  error.context = options.context;
  error.format = () => formatError(error);
  return error;
}

/**
 * Create a CLI error that points at a file, carried as its `context.file` (and `context.line`)
 * and its source location.
 * @param location - File, and line when known, the failure points at
 * @param options - Options to construct the CLIError
 * @returns Constructed CLIError instance
 */
export function locatedCLIError(location: ErrorSourceLocation, options: CLIErrorOptions): CLIError {
  const { file, line } = location;
  const context = { ...options.context, file, ...(line === undefined ? {} : { line }) };
  return withErrorDiagnostics(CLIError({ ...options, context }), { location: { file, line } });
}

/**
 * Type guard to check if an error is a CLIError
 * @param error - Error to check
 * @returns True if the error is a CLIError
 */
export function isCLIError(error: unknown): error is CLIError {
  return error instanceof Error && error.name === "CLIError";
}

/**
 * Read the report an error other than a CLIError lays out itself, as the seed
 * plugin's validate error does.
 * @param error - Failure being rendered
 * @returns The string its own `format()` returns, or undefined when it has no
 * `format()` or its `format()` returns something else, as a ZodError's does
 */
export function formattedReport(error: Error): string | undefined {
  if (isCLIError(error)) return undefined;
  const format = (error as { format?: unknown }).format;
  if (typeof format !== "function") return undefined;
  const formatted: unknown = format.call(error);
  return typeof formatted === "string" ? formatted : undefined;
}

/**
 * Prefix a failure's message with the source location it points at.
 *
 * An error with a report of its own (see `formattedReport`) lays that report
 * out itself, so its message is returned as-is.
 * @param error - Failure being rendered
 * @returns `<file>[:<line>]: <message>`, with the file relative to the working
 * directory, or the message alone when the failure has no source location
 */
export function locatedMessage(error: Error): string {
  const { location } = getErrorDiagnostics(error);
  if (!location || formattedReport(error) !== undefined) return error.message;
  const line = location.line === undefined ? "" : `:${location.line}`;
  return `${path.relative(process.cwd(), location.file)}${line}: ${error.message}`;
}

/**
 * Read the recovery guidance shown with a failure.
 * @param error - Failure being rendered
 * @returns The suggestion of a CLI error, or the one known for any other error
 */
export function errorSuggestion(error: Error): string | undefined {
  if (isCLIError(error)) return error.suggestion;
  return getErrorDiagnostics(error).suggestion ?? typeOnlyImportHint(error);
}

/**
 * Summarize a failure as plain text for reports that carry a single error string.
 * Details and suggestion are kept so the remediation survives.
 * @param error - Failure to summarize
 * @returns Message, after the source location the failure points at, followed by
 * any details and suggestion, one per line
 */
export function errorSummary(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return [
    locatedMessage(error),
    isCLIError(error) ? error.details : undefined,
    errorSuggestion(error),
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Create an error for an SDK invariant violation that no user action can fix.
 * The result is a plain Error, so JSON output reports it as `UNEXPECTED_ERROR`
 * and crash reporting treats it like any other unexpected failure.
 * @param message - Description of the violated invariant
 * @param options - Standard Error options, such as `cause`
 * @returns Plain Error instance
 */
export function internalError(message: string, options?: ErrorOptions): Error {
  return new Error(message, options);
}

/**
 * Create the error for a profile name that the platform config does not define.
 * @param profile - Requested profile name
 * @returns CLIError with code `PROFILE_NOT_FOUND`
 */
export function profileNotFoundError(profile: string): CLIError {
  return CLIError({
    code: "PROFILE_NOT_FOUND",
    message: `Profile "${profile}" not found`,
    suggestion: `Run ${formatCommandHint({ command: "tailor", args: ["profile", "list"] })} to see the configured profiles.`,
  });
}

/**
 * Convert a caught value into an Error, keeping Error instances as-is
 * @param value - Caught value
 * @returns The value itself when it is an Error, otherwise an Error of its string form with the value as `cause`
 */
export function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value), { cause: value });
}

const MISSING_NAMED_EXPORT_PATTERN = /does not provide an export named '(?!default')([^']+)'/;

/**
 * Suggest `import type` when importing user code fails on a missing named
 * export. The CLI strips types from each file in isolation, so a type-only
 * export does not exist at runtime and a plain import of it fails to link.
 * @param error - Error thrown while importing user modules
 * @returns Suggestion text, or undefined when the error is not that failure
 */
export function typeOnlyImportHint(error: unknown): string | undefined {
  if (!(error instanceof SyntaxError)) return undefined;
  const name = MISSING_NAMED_EXPORT_PATTERN.exec(error.message)?.[1];
  if (!name) return undefined;
  return (
    `If '${name}' is a type, import it with \`import type\` (or the inline \`type\` modifier). ` +
    "The CLI runs TypeScript by stripping types from each file in isolation, so type-only exports do not exist at runtime. " +
    'Set "verbatimModuleSyntax": true in tsconfig.json to catch this at typecheck.'
  );
}
