import {
  type AllowedValues,
  type AllowedValuesOutput,
  cloneNestedFields,
  createFieldMetadata,
  createFieldMethods,
  type FieldMethods,
} from "./field";
import type {
  DefinedFieldMetadata,
  TailorFieldType,
  TailorToTs,
  FieldMetadata,
  FieldOptions,
  DateFieldOptions,
  DateFieldValue,
  DecimalFieldOptions,
  DecimalFieldValue,
  DateTimeFieldOptions,
  DateTimeFieldValue,
  TimeFieldOptions,
  TimeFieldValue,
  FieldOutput,
  TailorField as TailorFieldBase,
  FieldValidateInput,
  DateDefaultConflictMessage,
  DateRepresentationOption,
  DecimalDefaultConflictMessage,
  DecimalRepresentationOption,
  HasDateDefaultConflict,
  HasDecimalDefaultConflict,
} from "#/configure/types/field.types";
import type { FieldParseArgs } from "#/runtime/field-parse";
import type { InferFieldsOutput, Prettify, TypeLevelError, output } from "#/types/helpers";
import type { StandardSchemaV1 } from "@standard-schema/spec";

// Erased fields stay assignable across builder method-state changes.
// oxlint-disable-next-line no-explicit-any
type AnyBuilderMethod = any;

// While the tailor.d.ts files in one program disagree on
// defaultDateRepresentation, a date builder called without `as` has no single
// type to give its value, so the call itself is rejected: the second parameter
// carries the message and cannot be supplied.
type DateBuilderArgs<Opt extends FieldOptions & { as?: DateRepresentationOption }> =
  HasDateDefaultConflict extends true
    ? Opt extends { as: DateRepresentationOption }
      ? [options: Opt]
      : [
          options: Opt & { as: DateRepresentationOption },
          conflict: TypeLevelError<DateDefaultConflictMessage>,
        ]
    : [options?: Opt];

// Like DateBuilderArgs, for a decimal builder called without `as`.
type DecimalBuilderArgs<Opt extends FieldOptions & { as?: DecimalRepresentationOption }> =
  HasDecimalDefaultConflict extends true
    ? Opt extends { as: DecimalRepresentationOption }
      ? [options: Opt]
      : [
          options: Opt & { as: DecimalRepresentationOption },
          conflict: TypeLevelError<DecimalDefaultConflictMessage>,
        ]
    : [options?: Opt];

/**
 * Any field that `t.object()` accepts, including `db.*` fields.
 * Use it as a generic constraint, such as `<F extends TailorAnyField>` or
 * `<F extends Record<string, TailorAnyField>>`, so a helper keeps each field's type.
 * Do not use it as a plain parameter type (`f: TailorAnyField`); when the helper
 * builds another field from it, the field's output type becomes `any`.
 */
export type TailorAnyField = Omit<
  TailorFieldBase<AnyBuilderMethod, AnyBuilderMethod, FieldMetadata, TailorFieldType>,
  "fields"
> & {
  readonly fields: Record<string, AnyBuilderMethod>;
  _metadata: FieldMetadata;
  description: AnyBuilderMethod;
  typeName: AnyBuilderMethod;
  validate: AnyBuilderMethod;
  parse: AnyBuilderMethod;
};

type IsAny<T> = 0 extends 1 & T ? true : false;
type WithFieldDescription<Defined> = Defined & { description: true };
type WithFieldTypeName<Defined> = Defined & { typeName: true };
type WithFieldValidate<Defined> = Defined & { validate: true };
type FieldDescriptionFn<Defined extends DefinedFieldMetadata, Output> = (
  description: string,
) => TailorField<WithFieldDescription<Defined>, Output>;
type FieldTypeNameFn<Defined extends DefinedFieldMetadata, Output> = (
  typeName: string,
) => TailorField<WithFieldTypeName<Defined>, Output>;
type FieldValidateFn<Defined extends DefinedFieldMetadata, Output> = (
  ...validate: FieldValidateInput<Output>[]
) => TailorField<WithFieldValidate<Defined>, Output>;
type FieldDescriptionMethod<Defined extends DefinedFieldMetadata, Output> =
  IsAny<Defined> extends true
    ? FieldDescriptionFn<Defined, Output>
    : Defined extends { description: unknown }
      ? TypeLevelError<".description() has already been set">
      : FieldDescriptionFn<Defined, Output>;
type FieldTypeNameMethod<Defined extends DefinedFieldMetadata, Output> =
  IsAny<Defined> extends true
    ? TypeLevelError<string>
    : Defined extends { typeName: unknown }
      ? TypeLevelError<".typeName() has already been set">
      : Defined extends { type: "enum" | "nested" }
        ? FieldTypeNameFn<Defined, Output>
        : TypeLevelError<"typeName can only be set on enum or object fields">;
type FieldValidateMethod<Defined extends DefinedFieldMetadata, Output> =
  IsAny<Defined> extends true
    ? FieldValidateFn<Defined, Output>
    : Defined extends { validate: unknown }
      ? TypeLevelError<".validate() has already been set">
      : FieldValidateFn<Defined, Output>;

/**
 * Full TailorField interface with builder methods.
 * Extends the minimal structural interface from types/ with fluent API methods.
 */
export interface TailorField<
  Defined extends DefinedFieldMetadata = DefinedFieldMetadata,
  // Generic default output type (kept loose on purpose for library ergonomics).
  // oxlint-disable-next-line no-explicit-any
  Output = any,
  M extends FieldMetadata = FieldMetadata,
  T extends TailorFieldType = TailorFieldType,
> extends TailorFieldBase<Defined, Output, M, T> {
  readonly fields: Record<string, TailorAnyField>;
  _metadata: M;

  /**
   * Set a description for the field
   * @param description - The description text
   * @returns The field with updated metadata
   */
  description: FieldDescriptionMethod<Defined, Output>;

  /**
   * Set a custom type name for enum or nested types
   * @param typeName - The custom type name
   * @returns The field with updated metadata
   */
  typeName: FieldTypeNameMethod<Defined, Output>;

  /**
   * Add validation functions to the field
   * @param validate - One or more validation functions
   * @returns The field with updated metadata
   */
  validate: FieldValidateMethod<Defined, Output>;

  /**
   * Parse and validate a value against this field's validation rules
   * Returns StandardSchema Result type with success or failure
   * @param args - Value, context data, and invoker
   * @returns Validation result
   */
  parse(args: FieldParseArgs): StandardSchemaV1.Result<Output>;
}

type TailorFieldRuntime<
  Defined extends DefinedFieldMetadata,
  Output,
  M extends FieldMetadata = FieldMetadata,
  T extends TailorFieldType = TailorFieldType,
> = TailorFieldBase<Defined, Output, M, T> &
  FieldMethods<Output> & {
    readonly fields: Record<string, TailorAnyField>;
    _metadata: M;
    clone(): TailorAnyField;
  };

/**
 * Creates a new TailorField instance.
 * @param type - Field type
 * @param options - Field options
 * @param fields - Nested fields for object-like types
 * @param values - Allowed values for enum-like fields
 * @param metadata - Pre-built metadata to clone from (used by `clone()`); when
 *   given, the mutable containers are deep-copied here and `options`/`values` are
 *   ignored for metadata construction
 * @returns A new TailorField
 */
function createTailorField<
  const T extends TailorFieldType,
  const TOptions extends FieldOptions,
  const OutputBase = TailorToTs[T],
>(
  type: T,
  options?: TOptions,
  fields?: Record<string, TailorAnyField>,
  values?: AllowedValues,
  metadata?: FieldMetadata,
): TailorField<
  { type: T; array: TOptions extends { array: true } ? true : false },
  FieldOutput<OutputBase, TOptions>
>;
function createTailorField<
  const T extends TailorFieldType,
  const TOptions extends FieldOptions,
  const OutputBase = TailorToTs[T],
>(
  type: T,
  options?: TOptions,
  fields?: Record<string, TailorAnyField>,
  values?: AllowedValues,
  metadata?: FieldMetadata,
): object {
  type FieldValue = FieldOutput<OutputBase, TOptions>;

  // When cloning, take ownership of the source metadata and deep-copy its mutable
  // containers (enum value objects and `[fn, message]` validator tuples; validator
  // functions are kept by reference) so no two instances share mutable state.
  // Copied by hand because `cloneDeep` would add to every resolver bundle.
  const _metadata: FieldMetadata = metadata
    ? {
        ...metadata,
        ...(metadata.allowedValues && {
          allowedValues: metadata.allowedValues.map((v) => ({ ...v })),
        }),
        ...(metadata.validate && {
          validate: metadata.validate.map((v) => (Array.isArray(v) ? ([...v] as typeof v) : v)),
        }),
      }
    : createFieldMetadata(options, values);

  const field: TailorFieldRuntime<
    { type: T; array: TOptions extends { array: true } ? true : false },
    FieldValue,
    FieldMetadata,
    T
  > = {
    type,
    fields: fields ?? {},
    _defined: undefined as unknown as {
      type: T;
      array: TOptions extends { array: true } ? true : false;
    },
    _output: undefined as FieldOutput<OutputBase, TOptions>,
    _metadata,

    get metadata() {
      return { ...this._metadata };
    },

    ...createFieldMethods<T, FieldValue>(() => field),

    clone() {
      // Rebuild via the factory, handing it this field's metadata so the
      // methods bind to the clone and the factory owns the metadata deep-copy.
      return createTailorField(type, options, cloneNestedFields(fields), values, this._metadata);
    },
  };

  return field;
}

/**
 * Create a UUID field for resolver input/output.
 * @param options - Field configuration options
 * @returns A UUID field
 * @example t.uuid()
 */
function uuid<const Opt extends FieldOptions>(options?: Opt) {
  return createTailorField("uuid", options);
}

/**
 * Create a string field for resolver input/output.
 * @param options - Field configuration options
 * @returns A string field
 * @example t.string()
 * @example t.string({ optional: true })
 * @example t.string({ array: true })
 */
function string<const Opt extends FieldOptions>(options?: Opt) {
  return createTailorField("string", options);
}

/**
 * Create a boolean field for resolver input/output.
 * @param options - Field configuration options
 * @returns A boolean field
 * @example t.bool()
 */
function bool<const Opt extends FieldOptions>(options?: Opt) {
  return createTailorField("boolean", options);
}

/**
 * Create an integer field for resolver input/output.
 * @param options - Field configuration options
 * @returns An integer field
 * @example t.int()
 */
function int<const Opt extends FieldOptions>(options?: Opt) {
  return createTailorField("integer", options);
}

/**
 * Create a float field for resolver input/output.
 * @param options - Field configuration options
 * @returns A float field
 * @example t.float()
 */
function float<const Opt extends FieldOptions>(options?: Opt) {
  return createTailorField("float", options);
}

/**
 * Create a decimal field for resolver input/output (a string unless `as: "decimal"` or `defaultDecimalRepresentation` is `"decimal"`).
 * @param args - Field configuration options; `as` is required while the included `tailor.d.ts` files disagree on `defaultDecimalRepresentation`
 * @returns A decimal field
 * @example t.decimal()
 * @example t.decimal({ optional: true })
 * @example t.decimal({ as: "decimal" })
 * @example t.decimal({ as: "string" })
 */
function decimal<const Opt extends DecimalFieldOptions = FieldOptions>(
  ...args: DecimalBuilderArgs<Opt>
) {
  const [options] = args;
  const field = createTailorField<"decimal", Opt, DecimalFieldValue<Opt["as"]>>("decimal", options);
  field._metadata.as = options?.as ?? "default";
  return field;
}

/**
 * Create a date field for resolver input/output.
 * @param args - Field configuration options; `as` is required while the included `tailor.d.ts` files disagree on `defaultDateRepresentation`
 * @returns A date field
 * @example t.date()
 * @example t.date({ as: "date" })
 * @example t.date({ as: "temporal" })
 */
function date<const Opt extends DateFieldOptions = FieldOptions>(...args: DateBuilderArgs<Opt>) {
  const [options] = args;
  const field = createTailorField<"date", Opt, DateFieldValue<Opt["as"]>>("date", options);
  field._metadata.as = options?.as ?? "default";
  return field;
}

/**
 * Create a datetime field for resolver input/output.
 * @param args - Field configuration options; `as` is required while the included `tailor.d.ts` files disagree on `defaultDateRepresentation`
 * @returns A datetime field
 * @example t.datetime()
 * @example t.datetime({ as: "date" })
 * @example t.datetime({ as: "temporal" })
 */
function datetime<const Opt extends DateTimeFieldOptions = FieldOptions>(
  ...args: DateBuilderArgs<Opt>
) {
  const [options] = args;
  const field = createTailorField<"datetime", Opt, DateTimeFieldValue<Opt["as"]>>(
    "datetime",
    options,
  );
  field._metadata.as = options?.as ?? "default";
  return field;
}

/**
 * Create a time field for resolver input/output.
 * @param args - Field configuration options; `as` is required while the included `tailor.d.ts` files disagree on `defaultDateRepresentation`
 * @returns A time field
 * @example t.time()
 * @example t.time({ as: "date" })
 * @example t.time({ as: "temporal" })
 */
function time<const Opt extends TimeFieldOptions = FieldOptions>(...args: DateBuilderArgs<Opt>) {
  const [options] = args;
  const field = createTailorField<"time", Opt, TimeFieldValue<Opt["as"]>>("time", options);
  field._metadata.as = options?.as ?? "default";
  return field;
}

/**
 * Create an enum field for resolver input/output.
 * @param values - Array of allowed string values
 * @param options - Field configuration options
 * @returns An enum field
 * @example t.enum(["active", "inactive"])
 */
function _enum<const V extends AllowedValues, const Opt extends FieldOptions>(
  values: V,
  options?: Opt,
): TailorField<
  { type: "enum"; array: Opt extends { array: true } ? true : false },
  FieldOutput<AllowedValuesOutput<V>, Opt>
> {
  return createTailorField<"enum", Opt, AllowedValuesOutput<V>>("enum", options, undefined, values);
}

type DefaultFieldKeys<F> = {
  [K in keyof F]: F[K] extends { _defined: { default: true } } ? K : never;
}[keyof F];

type InferFieldsOutputWithDefaults<F extends Record<string, { _output: unknown }>> = Prettify<
  Omit<InferFieldsOutput<F>, DefaultFieldKeys<F> & string> & {
    [K in DefaultFieldKeys<F> & keyof F]?: output<F[K]>;
  }
>;

/**
 * Create a nested object field for resolver input/output.
 * @param fields - Record of field definitions
 * @param options - Field options (optional, array)
 * @returns A nested object field
 * @example
 * // Single object:
 * output: t.object({ name: t.string(), email: t.string() })
 * @example
 * // Array of objects:
 * items: t.object({ name: t.string() }, { array: true })
 */
function object<const F extends Record<string, TailorAnyField>, const Opt extends FieldOptions>(
  fields: F,
  options?: Opt,
) {
  const objectField = createTailorField("nested", options, fields) as TailorField<
    { type: "nested"; array: Opt extends { array: true } ? true : false },
    FieldOutput<InferFieldsOutputWithDefaults<F>, Opt>
  >;
  return objectField;
}

export const t = {
  uuid,
  string,
  bool,
  int,
  float,
  decimal,
  date,
  datetime,
  time,
  enum: _enum,
  object,
};
