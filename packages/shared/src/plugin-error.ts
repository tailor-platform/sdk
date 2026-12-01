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
  styles: { info(text: string): string };
  errorToJson: ErrorToJson;
  annotateTerminalError(
    error: unknown,
    options: { jsonMode: boolean; suggestion?: string | undefined },
  ): void;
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
  return envelopeText(error, errorToJson).message;
}

function envelopeText(
  error: Error,
  errorToJson: ErrorToJson,
): { message: string; suggestion: string | undefined } {
  const { message, suggestion } = errorToJson(error).error;
  return {
    message: typeof message === "string" ? message : error.message,
    suggestion: typeof suggestion === "string" ? suggestion : undefined,
  };
}

/** Render a plugin's terminal failure using the host CLI's output facilities. */
export function reportPluginError(error: unknown, output: PluginErrorOutput): void {
  if (!error) return;
  const { logger } = output;
  const formatted = formattedText(error);
  let suggestion: string | undefined;
  if (logger.jsonMode) {
    logger.log(JSON.stringify(output.errorToJson(error, { includeStack: logger.verbose })));
  } else if (formatted !== undefined) {
    logger.log(formatted);
  } else if (error instanceof Error) {
    const text = envelopeText(error, output.errorToJson);
    logger.error(text.message);
    suggestion = text.suggestion;
    if (suggestion) {
      logger.log(`  ${output.styles.info("Suggestion:")} ${suggestion}`);
    }
  } else {
    // oxlint-disable-next-line typescript/no-base-to-string -- Preserve the fallback for non-Error thrown values.
    logger.error(`Unknown error: ${String(error)}`);
  }
  if (!logger.jsonMode && error instanceof Error && error.stack) {
    logger.debug(`\nStack trace:\n${error.stack}`);
  }
  output.annotateTerminalError(error, { jsonMode: logger.jsonMode, suggestion });
}
