/**
 * PostgreSQL DDL derived from TailorDB table definitions, for creating the
 * tables a PGlite-backed test needs. The columns match the flat shape the
 * Kysely type generators emit, not TailorDB's storage layout.
 */

/** The field shape the DDL generator reads; parsed and snapshot field configs are both assignable. */
export interface DDLFieldConfig {
  type: string;
  required?: boolean | undefined;
  array?: boolean | undefined;
  unique?: boolean | undefined;
  serial?:
    | { start: number; maxValue?: number | undefined; format?: string | undefined }
    | undefined;
  scale?: number | undefined;
  default?: unknown;
  optionalOnCreate?: boolean | undefined;
  foreignKey?: boolean | undefined;
  foreignKeyType?: string | undefined;
  foreignKeyField?: string | undefined;
  hooks?: { create?: unknown; update?: unknown } | undefined;
  fields?: Record<string, DDLFieldConfig> | undefined;
}

/** A table to emit DDL for. */
export interface DDLTableConfig {
  name: string;
  fields: Record<string, DDLFieldConfig>;
  indexes?: Record<string, { fields: string[]; unique?: boolean | undefined }> | undefined;
}

const MAX_IDENTIFIER_BYTES = 63;
// The platform rounds single decimals to their scale (6 unless configured); numeric
// needs a precision to carry a scale, and the maximum leaves it unconstrained.
const DECIMAL_PRECISION = 1000;
const DEFAULT_DECIMAL_SCALE = 6;
const utf8 = new TextEncoder();

/**
 * Map a TailorDB field type to the PostgreSQL column type PGlite tests use for it.
 * @param fieldType - TailorDB field type name
 * @returns The PostgreSQL type name
 * @throws If the type is not a TailorDB field type
 */
export function mapFieldTypeToPostgresType(fieldType: string): string {
  switch (fieldType) {
    case "uuid":
      return "uuid";
    case "string":
    case "enum":
      return "text";
    case "boolean":
    case "bool":
      return "boolean";
    case "integer":
      return "integer";
    case "float":
      return "double precision";
    case "decimal":
      return "numeric";
    case "date":
      return "date";
    case "datetime":
      return "timestamptz";
    case "time":
      return "time";
    case "nested":
      return "jsonb";
    default:
      throw new Error(`Field type "${fieldType}" has no PostgreSQL column type.`);
  }
}

function identifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function fnv1aHex(value: string): string {
  let hash = 0x811c9dc5;
  for (const byte of utf8.encode(value)) {
    hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

type DerivedNameKind = "seq" | "idx" | "nested_idx" | "fk";

function derivedName(tableName: string, memberName: string, kind: DerivedNameKind): string {
  const suffix = `_${fnv1aHex(JSON.stringify([tableName, memberName, kind]))}_${kind}`;
  let head = `${tableName}_${memberName}`;
  while (utf8.encode(head + suffix).length > MAX_IDENTIFIER_BYTES) head = head.slice(0, -1);
  return head + suffix;
}

function derivedIdentifier(tableName: string, memberName: string, kind: DerivedNameKind): string {
  return identifier(derivedName(tableName, memberName, kind));
}

function dollarQuoted(body: string): string {
  let tag = "$fk$";
  while (body.includes(tag)) tag = `${tag.slice(0, -1)}_$`;
  return `${tag}\n${body}\n${tag}`;
}

function stringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function columnType(field: DDLFieldConfig): string {
  const base =
    field.type === "decimal"
      ? `numeric(${DECIMAL_PRECISION}, ${field.scale ?? DEFAULT_DECIMAL_SCALE})`
      : mapFieldTypeToPostgresType(field.type);
  return field.array && field.type !== "nested" ? `${base}[]` : base;
}

function scalarLiteral(value: unknown, field: DDLFieldConfig, label: string): string {
  const pgType = mapFieldTypeToPostgresType(field.type);
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error(`Default of field ${label} is an invalid Date.`);
    }
    return `${stringLiteral(value.toISOString())}::${pgType}`;
  }
  switch (typeof value) {
    case "string":
      return pgType === "text" ? stringLiteral(value) : `${stringLiteral(value)}::${pgType}`;
    case "number":
      if (!Number.isFinite(value)) {
        throw new Error(`Default of field ${label} is not a finite number.`);
      }
      return String(value);
    case "boolean":
      return value ? "TRUE" : "FALSE";
    default:
      throw new Error(`Default of field ${label} cannot be rendered as a SQL literal.`);
  }
}

const CURRENT_TIME_EXPRESSIONS = new Map([
  ["datetime", "now()"],
  ["date", "CURRENT_DATE"],
  ["time", "to_char(LOCALTIME, 'HH24:MI')::time"],
]);

function defaultExpression(field: DDLFieldConfig, label: string): string {
  const value = field.default;
  const currentTime = CURRENT_TIME_EXPRESSIONS.get(field.type);
  if (value === "now" && currentTime !== undefined) {
    return currentTime;
  }
  if (field.array) {
    if (!Array.isArray(value)) {
      throw new Error(`Default of array field ${label} must be an array.`);
    }
    const pgType = columnType(field);
    if (value.length === 0) return `'{}'::${pgType}`;
    return `ARRAY[${value.map((v) => scalarLiteral(v, field, label)).join(", ")}]::${pgType}`;
  }
  return scalarLiteral(value, field, label);
}

const OCTAL_FUNCTION_NAME = "tailor_to_oct";

// to_oct() needs Postgres 17; PGlite 0.2 runs Postgres 16.
const OCTAL_FUNCTION_DDL = `CREATE OR REPLACE FUNCTION ${OCTAL_FUNCTION_NAME}(n bigint) RETURNS text LANGUAGE sql IMMUTABLE AS ${dollarQuoted(
  [
    "WITH RECURSIVE o(q, s) AS (",
    "  SELECT n / 8, (n % 8)::text",
    "  UNION ALL SELECT q / 8, (q % 8)::text || s FROM o WHERE q > 0",
    ")",
    "SELECT s FROM o WHERE q = 0",
  ].join("\n"),
)}`;

// The path is set before any CREATE, which lands in its first schema; avg(integer) wins only with pg_catalog after that schema.
const INTEGER_AVERAGE_DDL = [
  "SELECT set_config('search_path', (SELECT string_agg(quote_ident(s), ', ') FROM unnest(current_schemas(false)) s WHERE s <> 'pg_catalog') || ', pg_catalog', false)",
  `CREATE OR REPLACE FUNCTION tailor_int_avg(bigint[]) RETURNS double precision LANGUAGE sql IMMUTABLE AS ${dollarQuoted(
    "SELECT pg_catalog.int8_avg($1)::double precision",
  )}`,
  "CREATE OR REPLACE AGGREGATE avg(integer) (SFUNC = pg_catalog.int4_avg_accum, STYPE = bigint[], FINALFUNC = tailor_int_avg, COMBINEFUNC = pg_catalog.int4_avg_combine, INITCOND = '{0,0}')",
];

interface SerialConversion {
  /** Expression rendering the sequence's next value in this conversion's base */
  render: (nextval: string) => string;
  /** Statements creating the functions `render` calls */
  functions: readonly string[];
}

const SERIAL_CONVERSIONS = {
  d: { render: (nextval) => nextval, functions: [] },
  o: {
    render: (nextval) => `${OCTAL_FUNCTION_NAME}(${nextval})`,
    functions: [OCTAL_FUNCTION_DDL],
  },
  x: { render: (nextval) => `to_hex(${nextval})`, functions: [] },
  X: { render: (nextval) => `upper(to_hex(${nextval}))`, functions: [] },
} satisfies Record<string, SerialConversion>;

type SerialConversionName = keyof typeof SERIAL_CONVERSIONS;

function isSerialConversion(name: string): name is SerialConversionName {
  return Object.hasOwn(SERIAL_CONVERSIONS, name);
}

interface SerialFormat {
  prefix: string;
  width: number;
  zeroPad: boolean;
  conversion: SerialConversionName;
  suffix: string;
}

// printf-style with exactly one conversion specifier.
function parseSerialFormat(format: string, label: string): SerialFormat {
  const match =
    /^(?<prefix>(?:%%|[^%])*)%(?<zero>0?)(?<width>\d*)(?<conversion>[a-zA-Z])(?<suffix>(?:%%|[^%])*)$/.exec(
      format,
    );
  const groups = match?.groups;
  const conversion = groups?.conversion;
  if (!groups || conversion === undefined || !isSerialConversion(conversion)) {
    throw new Error(
      `Serial format "${format}" of field ${label} is not supported; use a single %d, %o, %x, or %X specifier with an optional width (e.g. "INV-%05d"), and %% for a literal %.`,
    );
  }
  return {
    prefix: (groups.prefix ?? "").replaceAll("%%", "%"),
    zeroPad: groups.zero === "0",
    width: groups.width ? Number(groups.width) : 0,
    conversion,
    suffix: (groups.suffix ?? "").replaceAll("%%", "%"),
  };
}

function sequenceName(tableName: string, fieldName: string): string {
  return derivedIdentifier(tableName, fieldName, "seq");
}

// A sequence's minimum defaults to 1, which rejects a start of 0.
function sequenceRange(serial: NonNullable<DDLFieldConfig["serial"]>): string {
  const range = [`START WITH ${serial.start}`, `MINVALUE ${serial.start}`];
  if (serial.maxValue !== undefined) range.push(`MAXVALUE ${serial.maxValue}`);
  return range.join(" ");
}

// An identity column is always NOT NULL, so only a required integer serial can be one.
function isIdentitySerial(field: DDLFieldConfig): boolean {
  return field.type === "integer" && field.required === true;
}

interface SqlWithFunctions {
  sql: string;
  /** Statements creating the functions `sql` calls */
  functions: readonly string[];
}

function serialStringDefault(
  nextval: string,
  format: string | undefined,
  label: string,
): SqlWithFunctions {
  if (format === undefined) return { sql: `(${nextval}::text)`, functions: [] };
  const { prefix, width, zeroPad, conversion, suffix } = parseSerialFormat(format, label);
  const { render, functions } = SERIAL_CONVERSIONS[conversion];
  const number = render(nextval);
  let value = conversion === "d" ? `${number}::text` : number;
  if (width > 0) {
    value = `format('%${width}s', ${number})`;
    if (zeroPad) value = `translate(${value}, ' ', '0')`;
  }
  const parts = [
    ...(prefix ? [stringLiteral(prefix)] : []),
    value,
    ...(suffix ? [stringLiteral(suffix)] : []),
  ];
  return { sql: `(${parts.join(" || ")})`, functions };
}

function columnDefinition(
  tableName: string,
  fieldName: string,
  field: DDLFieldConfig,
): SqlWithFunctions {
  const column = identifier(fieldName);
  const label = `${identifier(tableName)}.${column}`;
  const parts = [column, columnType(field)];

  if (field.serial) {
    if (isIdentitySerial(field)) {
      parts.push(`GENERATED BY DEFAULT AS IDENTITY (${sequenceRange(field.serial)})`);
      if (field.unique) parts.push("UNIQUE");
      return { sql: parts.join(" "), functions: [] };
    }
    if (field.required) parts.push("NOT NULL");
    if (field.unique) parts.push("UNIQUE");
    const nextval = `nextval(${stringLiteral(sequenceName(tableName, fieldName))})`;
    const serialDefault =
      field.type === "integer"
        ? { sql: nextval, functions: [] }
        : serialStringDefault(nextval, field.serial.format, label);
    parts.push(`DEFAULT ${serialDefault.sql}`);
    return { sql: parts.join(" "), functions: serialDefault.functions };
  }

  const hasDefault = field.default !== undefined;
  const filledOnCreate = field.hooks?.create !== undefined || field.optionalOnCreate === true;
  if (field.required && (hasDefault || !filledOnCreate)) parts.push("NOT NULL");
  if (field.unique) parts.push("UNIQUE");
  if (hasDefault) parts.push(`DEFAULT ${defaultExpression(field, label)}`);
  return { sql: parts.join(" "), functions: [] };
}

interface Reference {
  /** Column holding the reference */
  column: string;
  /** JSONPath from the column value to each referencing value; `$` for a scalar column */
  path: string;
  table: string;
  field: string;
  /** TailorDB type of the referencing value */
  type: string;
}

function jsonPathKey(key: string): string {
  return `"${key.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function referencesWithin(column: string, field: DDLFieldConfig, path: string): Reference[] {
  const here = field.array ? `${path}[*]` : path;
  if (field.type === "nested") {
    return Object.entries(field.fields ?? {}).flatMap(([key, child]) =>
      referencesWithin(column, child, `${here}.${jsonPathKey(key)}`),
    );
  }
  if (!field.foreignKey || field.foreignKeyType === undefined) return [];
  return [
    {
      column,
      path: here,
      table: field.foreignKeyType,
      field: field.foreignKeyField ?? "id",
      type: field.type,
    },
  ];
}

// The platform indexes a unique member of a nested object by the value at its
// path, cast to the member's type. Members inside an array have no single value
// to index, so they are left out.
const CASTABLE_UNIQUE_TYPES = new Set(["integer", "float", "decimal", "boolean", "bool", "uuid"]);

interface NestedUniqueMember {
  column: string;
  path: string[];
  field: DDLFieldConfig;
}

function nestedUniqueMembers(
  column: string,
  field: DDLFieldConfig,
  path: string[],
): NestedUniqueMember[] {
  if (field.array) return [];
  if (field.type === "nested") {
    return Object.entries(field.fields ?? {}).flatMap(([key, child]) =>
      nestedUniqueMembers(column, child, [...path, key]),
    );
  }
  return field.unique && path.length > 0 ? [{ column, path, field }] : [];
}

function nestedUniqueIndex(tableName: string, member: NestedUniqueMember): string {
  const keys = member.path.map(stringLiteral).join(", ");
  const value = `${identifier(member.column)} #>> ARRAY[${keys}]`;
  const indexed = CASTABLE_UNIQUE_TYPES.has(member.field.type)
    ? `CAST(${value} AS ${mapFieldTypeToPostgresType(member.field.type)})`
    : value;
  const name = derivedIdentifier(
    tableName,
    `${member.column}.${member.path.join(".")}`,
    "nested_idx",
  );
  return `CREATE UNIQUE INDEX IF NOT EXISTS ${name} ON ${identifier(tableName)} ((${indexed}))`;
}

function tableReferences(table: DDLTableConfig): Reference[] {
  return Object.entries(table.fields)
    .filter(([fieldName]) => fieldName !== "id")
    .flatMap(([fieldName, field]) => referencesWithin(fieldName, field, "$"));
}

// Postgres cannot reference from an array or jsonb column, so only a plain
// column's reference becomes a FOREIGN KEY constraint.
function isConstraintReference(reference: Reference): boolean {
  return reference.path === "$";
}

function referenceClause(reference: Reference): string {
  return `REFERENCES ${identifier(reference.table)} (${identifier(reference.field)})`;
}

function declaredType(type: string): string {
  return type === "bool" ? "boolean" : type;
}

type ReferenceCheck = { pgType: string } | { problem: string };

function checkReference(
  reference: Reference,
  tables: ReadonlyMap<string, DDLTableConfig>,
): ReferenceCheck {
  const target = tables.get(reference.table);
  if (!target) return { problem: `references unknown table "${reference.table}".` };
  const targetField =
    reference.field === "id" ? { type: "uuid", unique: true } : target.fields[reference.field];
  if (!targetField) {
    return {
      problem: `references unknown field "${reference.field}" of table "${reference.table}".`,
    };
  }
  if (!targetField.unique || declaredType(targetField.type) !== declaredType(reference.type)) {
    return {
      problem: `references "${reference.table}"."${reference.field}", which must be unique and of the same type as the referencing field.`,
    };
  }
  return { pgType: mapFieldTypeToPostgresType(targetField.type) };
}

function referencedColumnType(
  reference: Reference,
  tables: ReadonlyMap<string, DDLTableConfig>,
  label: string,
): string {
  const check = checkReference(reference, tables);
  if ("problem" in check) throw new Error(`Field ${label} ${check.problem}`);
  return check.pgType;
}

/**
 * The field without the relation it declares.
 * @param field - A field config
 * @returns The field with its foreign key settings removed
 */
function withoutReference(field: DDLFieldConfig): DDLFieldConfig {
  const {
    foreignKey: _foreignKey,
    foreignKeyType: _type,
    foreignKeyField: _field,
    ...rest
  } = field;
  return rest;
}

function withoutUnresolvableReference(
  field: DDLFieldConfig,
  tables: ReadonlyMap<string, DDLTableConfig>,
): DDLFieldConfig {
  if (field.fields) {
    return {
      ...field,
      fields: Object.fromEntries(
        Object.entries(field.fields).map(([name, child]) => [
          name,
          withoutUnresolvableReference(child, tables),
        ]),
      ),
    };
  }
  if (!field.foreignKey || field.foreignKeyType === undefined) return field;
  const reference = {
    column: "",
    path: "$",
    table: field.foreignKeyType,
    field: field.foreignKeyField ?? "id",
    type: field.type,
  };
  return "problem" in checkReference(reference, tables) ? withoutReference(field) : field;
}

/**
 * Remove the references the given tables cannot satisfy: a target table or
 * field that is missing, not unique, or of another type than the referencing
 * field. {@link generateSchemaDDL} rejects such references, so this lets a
 * schema that is only partly consistent still render, minus those references.
 * @param tables - Tables of one schema
 * @returns The tables, with unsatisfiable references removed from their fields
 */
export function dropUnresolvableReferences(tables: readonly DDLTableConfig[]): DDLTableConfig[] {
  const byName = new Map(tables.map((table) => [table.name, table]));
  return tables.map((table) => ({
    ...table,
    fields: Object.fromEntries(
      Object.entries(table.fields).map(([name, field]) => [
        name,
        withoutUnresolvableReference(field, byName),
      ]),
    ),
  }));
}

function referenceCheck(
  reference: Reference,
  tables: ReadonlyMap<string, DDLTableConfig>,
  label: string,
): string {
  const pgType = referencedColumnType(reference, tables, label);
  const target = `${identifier(reference.table)}.${identifier(reference.field)}`;
  const message = `violates foreign key constraints: % not found in ${target.replaceAll("%", "%%")}`;
  return [
    `  FOR v IN SELECT jsonb_path_query(to_jsonb(NEW.${identifier(reference.column)}), ${stringLiteral(reference.path)}) LOOP`,
    `    IF jsonb_typeof(fk_check.v) <> 'null' AND NOT EXISTS (SELECT 1 FROM ${identifier(reference.table)} AS parent WHERE parent.${identifier(reference.field)} = (fk_check.v #>> '{}')::${pgType}) THEN`,
    `      RAISE EXCEPTION ${stringLiteral(message)}, fk_check.v #>> '{}' USING ERRCODE = 'foreign_key_violation';`,
    "    END IF;",
    "  END LOOP;",
  ].join("\n");
}

function referenceTrigger(
  table: DDLTableConfig,
  references: readonly Reference[],
  tables: ReadonlyMap<string, DDLTableConfig>,
): string[] {
  if (references.length === 0) return [];
  const name = derivedIdentifier(table.name, "references", "fk");
  const checks = references.map((reference) =>
    referenceCheck(reference, tables, `${table.name}.${reference.column}`),
  );
  const body = [
    "<<fk_check>>",
    "DECLARE v jsonb;",
    "BEGIN",
    ...checks,
    "  RETURN NULL;",
    "END",
  ].join("\n");
  return [
    `CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS ${dollarQuoted(body)}`,
    `CREATE OR REPLACE TRIGGER ${name} AFTER INSERT OR UPDATE ON ${identifier(table.name)} FOR EACH ROW EXECUTE FUNCTION ${name}()`,
  ];
}

interface IncomingReference extends Reference {
  /** Table whose array or nested column holds the reference */
  child: string;
  pgType: string;
}

function incomingReferences(
  table: DDLTableConfig,
  tables: ReadonlyMap<string, DDLTableConfig>,
): IncomingReference[] {
  return [...tables.values()].flatMap((child) =>
    tableReferences(child)
      .filter((reference) => !isConstraintReference(reference) && reference.table === table.name)
      .flatMap((reference) => {
        const check = checkReference(reference, tables);
        return "pgType" in check ? [{ ...reference, child: child.name, pgType: check.pgType }] : [];
      }),
  );
}

function holdsParent(reference: IncomingReference): string {
  const column = `child.${identifier(reference.column)}`;
  const parentValue = `OLD.${identifier(reference.field)}`;
  if (reference.path === "$[*]") return `${parentValue} = ANY(${column})`;
  return `EXISTS (SELECT 1 FROM jsonb_path_query(to_jsonb(${column}), ${stringLiteral(reference.path)}) AS held(v) WHERE CASE WHEN jsonb_typeof(held.v) = 'null' THEN false WHEN NOT pg_input_is_valid(held.v #>> '{}', ${stringLiteral(reference.pgType)}) THEN false ELSE (held.v #>> '{}')::${reference.pgType} = ${parentValue} END)`;
}

const DELETED_ROWS = "old_rows";

function holds(reference: IncomingReference, source: string): string {
  return `EXISTS (SELECT 1 FROM ${source} AS child WHERE ${holdsParent(reference)})`;
}

function refuseWhen(
  table: DDLTableConfig,
  reference: IncomingReference,
  condition: string,
): string {
  const message = `update or delete on table \`${table.name}\` violates foreign key constraint: some record is still referenced from table \`${reference.child}\``;
  return [
    `  IF ${condition} THEN`,
    `    RAISE EXCEPTION ${stringLiteral(message.replaceAll("%", "%%"))} USING ERRCODE = 'foreign_key_violation';`,
    "  END IF;",
  ].join("\n");
}

function referencedDeleteCheck(table: DDLTableConfig, reference: IncomingReference): string {
  const remaining = holds(reference, identifier(reference.child));
  const condition =
    reference.child === table.name
      ? `${remaining} OR ${holds(reference, DELETED_ROWS)}`
      : remaining;
  return refuseWhen(table, reference, condition);
}

function referencedUpdateCheck(table: DDLTableConfig, reference: IncomingReference): string {
  const field = identifier(reference.field);
  return refuseWhen(
    table,
    reference,
    `NEW.${field} IS DISTINCT FROM OLD.${field} AND ${holds(reference, identifier(reference.child))}`,
  );
}

function referencedTrigger(
  table: DDLTableConfig,
  tables: ReadonlyMap<string, DDLTableConfig>,
): string[] {
  const references = incomingReferences(table, tables);
  if (references.length === 0) return [];
  const selfReferencing = references.some((reference) => reference.child === table.name);
  const deletedRows = selfReferencing ? ` REFERENCING OLD TABLE AS ${DELETED_ROWS}` : "";
  return (
    [
      ["referenced_delete", "DELETE", deletedRows, referencedDeleteCheck],
      ["referenced_update", "UPDATE", "", referencedUpdateCheck],
    ] as const
  ).flatMap(([member, event, transition, check]) => {
    const name = derivedIdentifier(table.name, member, "fk");
    const body = [
      "BEGIN",
      ...references.map((reference) => check(table, reference)),
      "  RETURN NULL;",
      "END",
    ].join("\n");
    return [
      `CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS ${dollarQuoted(body)}`,
      `CREATE OR REPLACE TRIGGER ${name} AFTER ${event} ON ${identifier(table.name)}${transition} FOR EACH ROW EXECUTE FUNCTION ${name}()`,
    ];
  });
}

/** What {@link generateTableDDL} needs to know about the other tables of the schema. */
export interface TableDDLOptions {
  /** Every table of the schema, to resolve the types referenced columns point at */
  tables?: readonly DDLTableConfig[] | undefined;
  /** Columns whose FOREIGN KEY is added after all tables exist, because the target is created later */
  deferredReferences?: ReadonlySet<string> | undefined;
}

/** DDL statements of one table, without trailing semicolons. */
interface TableDDL {
  /** Statements creating the functions that the table's statements call, to run before them */
  functions: readonly string[];
  /** Statements creating the table and everything it owns, in execution order */
  statements: string[];
}

/**
 * DDL statements that create one table: the functions its string serial
 * formats call, any sequences its serial fields draw from (a required integer
 * serial is an identity column instead), the table, the sequences' ownership
 * of their columns, its unique indexes, then the triggers that enforce the
 * references Postgres cannot express as a FOREIGN KEY (inside array and nested
 * columns): one checking the references the table holds, one refusing to
 * delete a row, and one refusing to change the key of a row, that another
 * table's array or nested value still points at. Every
 * statement is `IF NOT EXISTS` or otherwise idempotent, so re-applying the
 * script on a database that already has the table is a no-op. Owning a
 * sequence makes `DROP TABLE` drop it and `TRUNCATE ... RESTART IDENTITY`
 * reset it to the configured start. Index names end in `_idx` so they cannot
 * take the `<table>_<column>_key` name Postgres gives a UNIQUE column, which
 * `IF NOT EXISTS` would otherwise silently skip.
 * @param table - Table name, fields, and indexes
 * @param options - The schema's other tables, and references to leave to later statements
 * @returns The functions apart from the other statements, so a schema creates each function once
 * @throws If a field type, default, or serial format cannot be expressed
 */
export function generateTableDDL(table: DDLTableConfig, options: TableDDLOptions = {}): TableDDL {
  const tableIdentifier = identifier(table.name);
  const tables = new Map((options.tables ?? [table]).map((t) => [t.name, t]));
  const functions = new Set<string>();
  const sequences: string[] = [];
  const ownerships: string[] = [];
  const columns = [`  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid()`];
  const references = tableReferences(table);
  const constraintReferences = new Map(
    references.filter(isConstraintReference).map((r) => [r.column, r]),
  );

  for (const [fieldName, field] of Object.entries(table.fields)) {
    if (fieldName === "id") continue;
    if (field.serial && !isIdentitySerial(field)) {
      const sequence = sequenceName(table.name, fieldName);
      sequences.push(`CREATE SEQUENCE IF NOT EXISTS ${sequence} ${sequenceRange(field.serial)}`);
      ownerships.push(
        `ALTER SEQUENCE ${sequence} OWNED BY ${tableIdentifier}.${identifier(fieldName)}`,
      );
    }
    const constraint = constraintReferences.get(fieldName);
    const inline =
      constraint && !options.deferredReferences?.has(fieldName)
        ? ` ${referenceClause(constraint)}`
        : "";
    const column = columnDefinition(table.name, fieldName, field);
    for (const statement of column.functions) functions.add(statement);
    columns.push(`  ${column.sql}${inline}`);
  }

  const indexes = [
    ...Object.entries(table.indexes ?? {})
      .filter(([, index]) => index.unique)
      .map(
        ([name, index]) =>
          `CREATE UNIQUE INDEX IF NOT EXISTS ${derivedIdentifier(table.name, name, "idx")} ON ${tableIdentifier} (${index.fields.map(identifier).join(", ")})`,
      ),
    ...Object.entries(table.fields)
      .filter(([fieldName]) => fieldName !== "id")
      .flatMap(([fieldName, field]) => nestedUniqueMembers(fieldName, field, []))
      .map((member) => nestedUniqueIndex(table.name, member)),
  ];

  for (const reference of constraintReferences.values()) {
    referencedColumnType(reference, tables, `${table.name}.${reference.column}`);
  }

  return {
    functions: [...functions],
    statements: [
      ...sequences,
      `CREATE TABLE IF NOT EXISTS ${tableIdentifier} (\n${columns.join(",\n")}\n)`,
      ...ownerships,
      ...indexes,
      ...referenceTrigger(
        table,
        references.filter((r) => !isConstraintReference(r)),
        tables,
      ),
      ...referencedTrigger(table, tables),
    ],
  };
}

function addForeignKey(table: DDLTableConfig, reference: Reference): string {
  const name = derivedName(table.name, reference.column, "fk");
  const tableIdentifier = identifier(table.name);
  const body = [
    "BEGIN",
    `IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = ${stringLiteral(name)} AND conrelid = ${stringLiteral(tableIdentifier)}::regclass) THEN`,
    `ALTER TABLE ${tableIdentifier} ADD CONSTRAINT ${identifier(name)} FOREIGN KEY (${identifier(reference.column)}) ${referenceClause(reference)};`,
    "END IF;",
    "END",
  ].join("\n");
  return `DO ${dollarQuoted(body)}`;
}

// Tables come after the tables they reference. Where references form a cycle,
// the first table of the cycle is created without the constraint that points
// at a table not yet created, and the constraint is added once all tables exist.
function planCreation(tables: readonly DDLTableConfig[]): {
  ordered: DDLTableConfig[];
  deferred: Map<DDLTableConfig, Reference[]>;
} {
  const names = new Set(tables.map((table) => table.name));
  const created = new Set<string>();
  const remaining = [...tables];
  const ordered: DDLTableConfig[] = [];
  const deferred = new Map<DDLTableConfig, Reference[]>();
  const pendingOf = (table: DDLTableConfig) =>
    tableReferences(table)
      .filter(isConstraintReference)
      .filter((r) => names.has(r.table) && r.table !== table.name && !created.has(r.table));
  while (remaining.length > 0) {
    const index = remaining.findIndex((table) => pendingOf(table).length === 0);
    const [table] = remaining.splice(Math.max(index, 0), 1) as [DDLTableConfig];
    const pending = pendingOf(table);
    if (pending.length > 0) deferred.set(table, pending);
    created.add(table.name);
    ordered.push(table);
  }
  return { ordered, deferred };
}

/**
 * A single SQL script creating every given table, for `pglite.exec()`. When a
 * table has an integer column, the script first makes `avg()` over an integer
 * return `double precision` on the whole instance, as the platform does. The
 * functions that serial formats call are created next, once, and tables are
 * created after the tables they reference.
 * @param tables - Tables to create
 * @returns The script, empty when there are no tables
 * @throws If a field references a table or field that is not among the tables
 */
export function generateSchemaDDL(tables: readonly DDLTableConfig[]): string {
  const { ordered, deferred } = planCreation(tables);
  const tableDDLs = ordered.map((table) =>
    generateTableDDL(table, {
      tables,
      deferredReferences: new Set(deferred.get(table)?.map((r) => r.column)),
    }),
  );
  const functions = [...new Set(tableDDLs.flatMap((ddl) => ddl.functions))];
  const hasIntegerColumn = tables.some((table) =>
    Object.values(table.fields).some((field) => columnType(field) === "integer"),
  );
  const constraints = ordered.flatMap((table) =>
    (deferred.get(table) ?? []).map((reference) => addForeignKey(table, reference)),
  );
  return [
    hasIntegerColumn ? INTEGER_AVERAGE_DDL : [],
    functions,
    ...tableDDLs.map((ddl) => ddl.statements),
    constraints,
  ]
    .filter((group) => group.length > 0)
    .map((group) => group.map((statement) => `${statement};`).join("\n"))
    .join("\n\n");
}

/** One namespace's tables, as the schema module groups them. */
export interface PgliteSchemaNamespace {
  namespace: string;
  tables: readonly DDLTableConfig[];
}

/** Options for {@link generatePgliteSchemaModule}. */
export interface PgliteSchemaModuleOptions {
  /** Named in the generated header as the producer users must not edit around. */
  generatedBy: string;
}

// A template literal keeps line feeds but folds a carriage return into one.
function templateLiteral(value: string): string {
  const escaped = value
    .replaceAll("\\", "\\\\")
    .replaceAll("`", "\\`")
    .replaceAll("${", "\\${")
    .replaceAll("\r", "\\r");
  return `\`${escaped}\``;
}

/**
 * Render the module that exports each namespace's `CREATE TABLE` script for
 * `pglite.exec()`.
 * @param namespaces - Namespaces with the tables to create
 * @param options - Header wording
 * @returns TypeScript source of the schema module
 */
export function generatePgliteSchemaModule(
  namespaces: readonly PgliteSchemaNamespace[],
  options: PgliteSchemaModuleOptions,
): string {
  const entries = namespaces.map(
    ({ namespace, tables }) =>
      `  ${JSON.stringify(namespace)}: ${templateLiteral(generateSchemaDDL(tables))},`,
  );
  return [
    "/**",
    " * Auto-generated PGlite schema for TailorDB tables.",
    " * Create a namespace's tables in a test with `pglite.exec(pgliteSchema[namespace])`.",
    " *",
    ` * DO NOT EDIT - This file is auto-generated by ${options.generatedBy}.`,
    " */",
    "",
    "export const pgliteSchema = {",
    ...entries,
    "} as const;",
    "",
  ].join("\n");
}
