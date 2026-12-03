export interface TailorErrorItem {
  message: string;
  path: (string | number)[];
}

const MARKER = "TailorErrors: ";

function isItem(value: unknown): value is TailorErrorItem {
  if (typeof value !== "object" || value === null) return false;
  const { message, path } = value as { message?: unknown; path?: unknown };
  return (
    typeof message === "string" &&
    Array.isArray(path) &&
    path.every((segment) => typeof segment === "string" || typeof segment === "number")
  );
}

/**
 * Read the items of a `TailorErrors` out of the error text of a function run, where the
 * platform serializes them as `TailorErrors: {"errors":[{"message":…,"path":[…]}]}`.
 * @param text - The `error` of a run record
 * @returns The items, or an empty list when the text holds no `TailorErrors`
 */
export function parseTailorErrors(text: string | undefined): TailorErrorItem[] {
  const start = text?.indexOf(MARKER) ?? -1;
  if (text === undefined || start < 0) return [];
  const payload = text.slice(start + MARKER.length).split("\n", 1)[0] ?? "";
  try {
    const { errors } = JSON.parse(payload) as { errors?: unknown };
    return Array.isArray(errors) ? errors.filter(isItem) : [];
  } catch {
    return [];
  }
}

const PERMISSION_DENIAL = /^access denied/;

/**
 * Read the items of a `TailorErrors` that are about the argument. A resolver that denies the
 * caller throws a `TailorErrors` too, with an empty path and an "access denied" message, and
 * that says nothing about the argument.
 * @param text - The `error` of a run record
 * @returns The items that belong to the argument, or an empty list when there are none
 */
export function parseArgumentErrors(text: string | undefined): TailorErrorItem[] {
  return parseTailorErrors(text).filter(
    (item) => !(item.path.length === 0 && PERMISSION_DENIAL.test(item.message)),
  );
}
