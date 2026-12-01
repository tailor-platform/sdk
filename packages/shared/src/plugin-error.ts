type ErrorToJson = (
  error: unknown,
  options?: { includeStack?: boolean },
) => { error: Readonly<Record<string, unknown>> };

interface PluginErrorOutput {
  logger: {
    readonly jsonMode: boolean;
    readonly verbose: boolean;
    log(message: string): void;
    error(message: string): void;
    debug(message: string): void;
  };
  errorToJson: ErrorToJson;
  annotateTerminalError(error: unknown, options: { jsonMode: boolean }): void;
}

function formattedText(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const format = (error as { format?: unknown }).format;
  if (typeof format !== "function") return undefined;
  const formatted: unknown = format.call(error);
  return typeof formatted === "string" ? formatted : undefined;
}

/**
 * Prefix a failure's message with the file it points at, as the host CLI prints it.
 * @param error - Failure to print
 * @param errorToJson - The host CLI's `errorToJson`
 * @returns The message of the failure's JSON error envelope
 */
export function locatedMessage(error: Error, errorToJson: ErrorToJson): string {
  const { message } = errorToJson(error).error;
  return typeof message === "string" ? message : error.message;
}

/** Render a plugin's terminal failure using the host CLI's output facilities. */
export function reportPluginError(error: unknown, output: PluginErrorOutput): void {
  if (!error) return;
  const { logger } = output;
  const formatted = formattedText(error);
  if (logger.jsonMode) {
    logger.log(JSON.stringify(output.errorToJson(error, { includeStack: logger.verbose })));
  } else if (formatted !== undefined) {
    logger.log(formatted);
  } else if (error instanceof Error) {
    logger.error(locatedMessage(error, output.errorToJson));
  } else {
    // oxlint-disable-next-line typescript/no-base-to-string -- Preserve the fallback for non-Error thrown values.
    logger.error(`Unknown error: ${String(error)}`);
  }
  if (!logger.jsonMode && error instanceof Error && error.stack) {
    logger.debug(`\nStack trace:\n${error.stack}`);
  }
  output.annotateTerminalError(error, { jsonMode: logger.jsonMode });
}
