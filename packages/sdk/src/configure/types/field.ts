import { parseInternal, type FieldParseArgs, type FieldRuntime } from "#/runtime/field-parse";
import type {
  EnumValue,
  FieldMetadata,
  FieldOptions,
  FieldValidateInput,
  TailorFieldType,
} from "#/configure/types/field.types";
import type { StandardSchemaV1 } from "@standard-schema/spec";

export type AllowedValues = readonly [string | EnumValue, ...(string | EnumValue)[]];

/**
 * Normalize allowed values into EnumValue objects with descriptions.
 * @param values - Allowed values as strings or EnumValue objects
 * @returns Normalized allowed values
 */
function mapAllowedValues(values: AllowedValues): EnumValue[] {
  return values.map((value) => {
    if (typeof value === "string") {
      return { value, description: "" };
    }
    return { ...value, description: value.description ?? "" };
  });
}

export type AllowedValuesOutput<V extends AllowedValues> = V[number] extends infer T
  ? T extends string
    ? T
    : T extends { value: infer K }
      ? K
      : never
  : never;

/**
 * Build a new field's metadata from its builder options.
 * @param options - Field options
 * @param values - Allowed values for enum-like fields
 * @returns The field's initial metadata
 */
export function createFieldMetadata(options?: FieldOptions, values?: AllowedValues): FieldMetadata {
  return {
    required: options?.optional !== true,
    ...(options?.array === true && { array: true }),
    ...(values && { allowedValues: mapAllowedValues(values) }),
  };
}

type CloneableField = { _metadata: object; clone(): { _metadata: object } };

/**
 * Clone the field and apply metadata updates to the clone.
 * The original instance is never mutated, so a field shared across places
 * cannot leak metadata between them.
 * @param field - Field to clone
 * @param metadataUpdates - Metadata properties to overwrite on the clone
 * @returns A new field with the updated metadata
 */
export function cloneWith<F extends CloneableField>(
  field: F,
  metadataUpdates: Partial<F["_metadata"]>,
) {
  const cloned = field.clone();
  Object.assign(cloned._metadata, metadataUpdates);
  return cloned;
}

/** Runtime signatures of the methods `t` and `db` fields share. */
export type FieldMethods<Output> = {
  description(description: string): object;
  typeName(typeName: string): object;
  validate(...validate: FieldValidateInput<Output>[]): object;
  parse(args: FieldParseArgs): StandardSchemaV1.Result<Output>;
};

/**
 * Create the methods `t` and `db` fields share.
 * @param getField - Returns the field the methods belong to
 * @returns The methods to spread into the field
 */
export function createFieldMethods<T extends TailorFieldType, Output>(
  getField: () => FieldRuntime<T> & CloneableField,
): FieldMethods<Output> {
  return {
    description(description) {
      return cloneWith(getField(), { description });
    },

    typeName(typeName) {
      return cloneWith(getField(), { typeName });
    },

    validate(...validate) {
      return cloneWith(getField(), { validate });
    },

    parse(args) {
      return parseInternal<T, Output>({
        value: args.value,
        data: args.data,
        invoker: args.invoker,
        pathArray: [],
        field: getField(),
      });
    },
  };
}

/**
 * Clone each nested field, so the clone of an object field shares no mutable state.
 *
 * `clone()` is intentionally kept off the public `TailorField` interface:
 * adding it there would force `TailorDBField` (which has a differently-typed
 * `clone`) to stop being assignable to `TailorField`, breaking the supported
 * `t.object({ field: db.string() })` usage. Every `t.*` and `db.*` field carries
 * a `clone()` at runtime, so the cast is safe.
 * @param fields - Nested fields
 * @returns The cloned fields, or undefined without nested fields
 */
export function cloneNestedFields<F>(
  fields: Record<string, F> | undefined,
): Record<string, F> | undefined {
  return (
    fields &&
    Object.fromEntries(
      Object.entries(fields).map(([key, field]) => [key, (field as F & { clone(): F }).clone()]),
    )
  );
}
