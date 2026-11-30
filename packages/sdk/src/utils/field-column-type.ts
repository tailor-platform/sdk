/** The Kysely column type a TailorDB field maps to, before array/null modifiers. */
export type FieldColumnType =
  | "string"
  | "number"
  | "boolean"
  | "Timestamp"
  | "TemporalDate"
  | "TemporalInstant"
  | "TemporalTime"
  | "DecimalValue";

/** The opt-in column representations generated code uses instead of the defaults. */
export type ColumnTypeOptions = {
  /** Resolve date/datetime/time fields to their Temporal column types. */
  temporal?: boolean | undefined;
  /** Resolve decimal fields to `Decimal` column types. */
  decimal?: boolean | undefined;
};

/**
 * Map a scalar TailorDB field type to the column type generated code uses for it.
 *
 * Without `options.temporal` (the default), `date`/`datetime` resolve to `Timestamp` and
 * `time` to `string`, because that's what the function runtime hands back for them by
 * default. With `options.temporal`, `date`/`datetime`/`time` resolve to their
 * `Temporal.PlainDate`/`Temporal.Instant`/`Temporal.PlainTime` counterparts instead,
 * matching a `getDB` created with `createGetDB({ temporal: true })`.
 *
 * `enum` and `nested` carry their own shape, so each generator resolves them
 * before reaching here; passing either is a caller bug rather than a `string`
 * column.
 * @param fieldType - TailorDB scalar field type name
 * @param options - Which opt-in representations to map to, such as Temporal column types
 * instead of the `Date`/`string` defaults
 * @returns The column type for the field, defaulting to `string`
 * @throws If given `enum` or `nested`
 */
export function mapFieldTypeToColumnType(
  fieldType: string,
  options: ColumnTypeOptions = {},
): FieldColumnType {
  const temporal = options.temporal === true;
  switch (fieldType) {
    case "uuid":
    case "string":
      return "string";
    case "decimal":
      return options.decimal === true ? "DecimalValue" : "string";
    case "integer":
    case "float":
      return "number";
    case "date":
      return temporal ? "TemporalDate" : "Timestamp";
    case "datetime":
      return temporal ? "TemporalInstant" : "Timestamp";
    case "time":
      return temporal ? "TemporalTime" : "string";
    case "bool":
    case "boolean":
      return "boolean";
    case "enum":
    case "nested":
      throw new Error(
        `Field type "${fieldType}" has no scalar column type; resolve it before mapping.`,
      );
    default:
      return "string";
  }
}

/** The select and write types a `ColumnType`-shaped alias expands to. */
export type ColumnTypeAliasExpansion = {
  /** Type the alias reads back as. */
  readonly select: string;
  /** Type the alias accepts on insert and update. */
  readonly write: string;
  /**
   * The type from `@tailor-platform/sdk/kysely` that the expansion names, which a file
   * spelling the expansion out instead of using the alias has to import itself.
   */
  readonly spelledType?: SpelledColumnType;
};

/** A type from `@tailor-platform/sdk/kysely` that an alias expansion names. */
export type SpelledColumnType = "Temporal" | "Decimal";

/**
 * Column types whose alias expands to a `ColumnType`, mapped to that expansion.
 *
 * Kysely only unwraps a `ColumnType` at the top level of a table property, so an
 * array of one of these stays wrapped in `ArrayColumnType<...>` rather than taking
 * a `[]` suffix, which would nest the `ColumnType` out of Kysely's reach. Where a
 * generator has to spell out the slots itself, it reads the expansion from here
 * rather than inlining the alias, which would nest just the same.
 *
 * Both type generators track alias usage per alias to decide which declarations to
 * emit, so adding an entry here also means teaching them to report the new alias.
 */
export const COLUMN_TYPE_ALIASES: ReadonlyMap<string, ColumnTypeAliasExpansion> = new Map<
  FieldColumnType,
  ColumnTypeAliasExpansion
>([
  ["Timestamp", { select: "Date", write: "Date | string" }],
  [
    "TemporalDate",
    {
      select: "Temporal.PlainDate",
      write: "Temporal.PlainDate | string",
      spelledType: "Temporal",
    },
  ],
  [
    "TemporalInstant",
    {
      select: "Temporal.Instant",
      write: "Temporal.Instant | string",
      spelledType: "Temporal",
    },
  ],
  [
    "TemporalTime",
    {
      select: "Temporal.PlainTime",
      write: "Temporal.PlainTime | string",
      spelledType: "Temporal",
    },
  ],
  ["DecimalValue", { select: "Decimal", write: "Decimal | string", spelledType: "Decimal" }],
]);

/** The settings of a TailorDB field that let the platform fill it on create. */
interface FilledOnCreateFieldConfig {
  hooks?: { create?: unknown } | undefined;
  default?: unknown;
  optionalOnCreate?: boolean | undefined;
}

/**
 * Whether the platform fills a field when a record is created without it, so
 * generated insert types can leave the field out.
 * @param field - Field configuration
 * @returns `true` for a field with a create hook or a default, or one the platform reports as optional on create
 */
export function isFilledOnCreate(field: FilledOnCreateFieldConfig): boolean {
  return (
    field.hooks?.create !== undefined ||
    field.default !== undefined ||
    field.optionalOnCreate === true
  );
}

/**
 * The options object a generated `getDB`, or a PGlite client, takes to read the column
 * representations `options` selects, as source text.
 * @param options - Which opt-in representations the generated types use
 * @returns The object literal, such as `{ temporal: true, decimal: Decimal }`, or an empty string
 * when no option is set
 */
export function columnTypeClientOptions(options: ColumnTypeOptions): string {
  const entries = [
    ...(options.temporal ? ["temporal: true"] : []),
    ...(options.decimal ? ["decimal: Decimal"] : []),
  ];
  return entries.length > 0 ? `{ ${entries.join(", ")} }` : "";
}
