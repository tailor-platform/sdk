import { StaticWebsiteSchema } from "@tailor-platform/tailor-proto/staticwebsite_resource_pb";
import { z } from "zod";
import { requestFieldViolations, withRequestFieldRules } from "#/parser/proto-rules";
import type { DescField } from "@bufbuild/protobuf";

// Use `z.custom` instead of `z.function`, since `z.function` changes `toString` representation.
// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type
export const functionSchema: z.ZodType<Function, Function> = z.custom<Function>(
  (val) => typeof val === "function",
);

/**
 * Drop the entries of a record whose value is `null` or `undefined`.
 * @param record - Record to filter
 * @returns The record without those entries
 */
export function omitNullishValues<V>(
  record: Record<string, V | null | undefined>,
): Record<string, V> {
  return Object.fromEntries(
    Object.entries(record).filter((entry): entry is [string, V] => entry[1] != null),
  );
}

/**
 * Schema of a string the Platform takes in a request field.
 * @param field - The request field the string is sent in
 * @returns A string schema with the field's rules
 */
export function requestStringSchema(field: DescField): z.ZodString {
  return withRequestFieldRules(z.string(), [field]);
}

const PLACEHOLDER_SUFFIX = ":url";

/**
 * The static website a `<name>:url` origin placeholder names.
 * @param origin - An origin from the config
 * @returns The website name, or undefined when the origin is not such a placeholder
 */
export function staticWebsitePlaceholderName(origin: string): string | undefined {
  if (!origin.endsWith(PLACEHOLDER_SUFFIX)) {
    return undefined;
  }
  const name = origin.slice(0, -PLACEHOLDER_SUFFIX.length);
  return requestFieldViolations([StaticWebsiteSchema.field.name], name).length === 0
    ? name
    : undefined;
}

/**
 * Replace each static-website placeholder with an origin of its own, so the Platform's origin
 * rules, uniqueness included, can check the list before the placeholders resolve at apply time.
 * @param origins - Origins from the config
 * @returns The origins with each placeholder replaced
 */
export function withPlaceholderOriginsStandIn(origins: readonly string[]): string[] {
  return origins.map((origin) => {
    const name = staticWebsitePlaceholderName(origin);
    return name === undefined ? origin : `https://${name}.placeholder.invalid`;
  });
}
