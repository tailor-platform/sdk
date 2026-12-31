import type { Jsonifiable } from "type-fest";

export type ParsedArg =
  | { ok: true; value: Jsonifiable | undefined }
  | { ok: false; message: string };

/**
 * Read the text of a job argument.
 * @param text - JSON text; blank passes no argument
 * @returns The argument, or why it cannot be passed
 */
export function parseJobArg(text: string): ParsedArg {
  if (text.trim() === "") return { ok: true, value: undefined };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      message: `The argument is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, message: "The argument must be a JSON object or null." };
  }
  return { ok: true, value: value as Jsonifiable };
}
