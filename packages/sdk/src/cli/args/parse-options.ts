import { z } from "zod";
import { CLIError } from "#/cli/errors/errors";
import { flattenZodIssues } from "#/cli/errors/zod-issues";

export function formatIssues(issues: z.ZodError["issues"]): string {
  return issues.map((issue) => issue.message).join("; ") || "Invalid options";
}

/**
 * Schema of an option that takes a UUID, whose message names the option beside its flag.
 * @param option - Name of the option in the function's options
 * @param flag - Flag of the CLI command that sets it, without its leading `--`
 * @returns The schema
 */
export function uuidOption(option: string, flag: string) {
  return z.uuid({ message: `\`${option}\` / \`--${flag}\` must be a valid UUID` });
}

/**
 * Schema of an optional `signal` option, which keeps the caller's `AbortSignal` itself.
 * @returns The schema
 */
export function signalOption() {
  return z
    .custom<AbortSignal>((value) => value instanceof AbortSignal, "`signal` must be an AbortSignal")
    .optional();
}

export function parseOptions<Schema extends z.ZodType>(
  schema: Schema,
  options: z.input<Schema>,
): z.output<Schema> {
  const result = schema.safeParse(options);
  if (!result.success) {
    throw CLIError({
      code: "OPTIONS_INVALID",
      message: formatIssues(result.error.issues),
      context: { issues: flattenZodIssues(result.error.issues) },
      cause: result.error,
    });
  }
  return result.data;
}
