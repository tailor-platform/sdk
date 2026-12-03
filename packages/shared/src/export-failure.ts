/**
 * Read the failure an export child process reported on stderr: the message, details and
 * suggestion of the JSON error envelope on its last line, or the whole output when there is no envelope.
 * @param stderr - Standard error of the export child
 * @returns The failure text, or undefined when stderr is empty
 */
export function exportFailureMessage(stderr: string): string | undefined {
  const output = stderr.trim();
  if (!output) return undefined;
  let envelope: unknown;
  try {
    envelope = JSON.parse(output.split(/\r?\n/).at(-1) ?? "");
  } catch {
    return output;
  }
  const error = (
    envelope as { error?: { message?: unknown; details?: unknown; suggestion?: unknown } } | null
  )?.error;
  if (typeof error?.message !== "string") return output;
  return [error.message, error.details, error.suggestion]
    .filter((part): part is string => typeof part === "string")
    .join("\n");
}
