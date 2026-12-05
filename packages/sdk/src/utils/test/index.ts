import { t } from "#/configure/types/type";
import { formatDate, formatTime } from "#/runtime/date";
import { isNestedObject } from "#/runtime/field-parse";
import type { output } from "#/configure/index";
import type { TailorAnyDBField } from "#/configure/services/tailordb/schema";
import type { TailorAnyDBType } from "#/configure/services/tailordb/types";
import type { TailorField } from "#/configure/types/type";
import type { StandardSchemaV1 } from "@standard-schema/spec";

// Not `record[key] = value`: assigning to `__proto__` goes through the inherited
// setter, which mutates the prototype instead of recording the field and leaves
// no own property behind for the value to be read from.
function setField(record: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

const nowDefaults = new Map<string, (now: Date) => Date | string>([
  ["datetime", (now) => now],
  ["date", formatDate],
  ["time", formatTime],
]);

function withIsoDates(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(withIsoDates);
  if (isNestedObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, withIsoDates(v)]));
  }
  return value;
}

// The deployed script embeds a fixed default as JSON, except a whole Date, which it rebuilds.
function fixedDefault(value: unknown): unknown {
  return value instanceof Date ? value : withIsoDates(value);
}

/**
 * Creates a hook function that processes TailorDB table fields
 * - Uses existing id from data if provided, otherwise generates UUID for id fields
 * - Recursively processes nested types
 * - Executes hooks.create for fields with create hooks
 * - Fills a `"now"` default with the operation timestamp (`now`) on a datetime
 *   field, and with its UTC date (`YYYY-MM-DD`) or time (`HH:mm`) on a date or
 *   time field
 * - Returns Dates from field hooks, defaults, and the table's create hook as ISO
 *   strings, including those inside arrays and objects
 * - Calls the table's create hook with the input it receives once deployed: the
 *   data's own properties plus the values field hooks and defaults produce, with
 *   Dates from field hooks and whole-Date defaults kept as `Date` objects
 * - Takes each field from the data's own properties, so a field named after a
 *   member of `Object` such as `toString` is read from the record rather than
 *   from the prototype
 * @template T - The output type of the hook function
 * @param type - TailorDB table definition
 * @returns A function that transforms input data according to field hooks
 */
export function createTailorDBHook<T extends TailorAnyDBType>(type: T) {
  return (data: unknown, now: Date = new Date()) => {
    const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : undefined;
    const typeHookInput: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj ?? {})) {
      setField(typeHookInput, key, value);
    }
    const hooked = Object.entries(type.fields).reduce(
      (hooked, [key, value]) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const field = value as TailorField<any, any, any>;
        // `Object.hasOwn`, not `obj?.[key]`: a field named after an Object member
        // such as `toString` would otherwise read the inherited value.
        const input = obj && Object.hasOwn(obj, key) ? obj[key] : undefined;
        let hookedValue: unknown;
        let fromHookOrDefault = false;
        if (key === "id") {
          hookedValue = input ?? crypto.randomUUID();
        } else if (field.type === "nested") {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const nestedHook = createTailorDBHook({ fields: field.fields } as any);
          if (field.metadata.array) {
            hookedValue = Array.isArray(input)
              ? input.map((item) => (isNestedObject(item) ? nestedHook(item, now) : item))
              : input;
          } else {
            hookedValue = isNestedObject(input) ? nestedHook(input, now) : input;
          }
        } else if (field.metadata.hooks?.create) {
          hookedValue = field.metadata.hooks.create({ input, invoker: null, now });
          fromHookOrDefault = true;
        } else {
          hookedValue = input;
        }
        if (hookedValue == null && field.metadata.default !== undefined) {
          const nowDefault =
            field.metadata.default === "now" ? nowDefaults.get(field.type) : undefined;
          hookedValue = nowDefault ? nowDefault(now) : fixedDefault(field.metadata.default);
          fromHookOrDefault = true;
        }
        if (
          field.type !== "nested" &&
          (field.metadata.hooks?.create || field.metadata.default !== undefined)
        ) {
          setField(typeHookInput, key, hookedValue);
        }
        // Set even when there is no value: the key carrying `undefined` is what
        // tells a schema inferred from the record that the column is nullable,
        // and it shadows a same-named member of `Object.prototype`.
        setField(hooked, key, fromHookOrDefault ? withIsoDates(hookedValue) : hookedValue);
        return hooked;
      },
      {} as Record<string, unknown>,
    );

    // oxlint-disable-next-line typescript/no-unnecessary-condition -- metadata absent in recursive nested calls
    if (type.metadata?.typeHook?.create) {
      // oxlint-disable-next-line typescript/no-unsafe-function-type
      const overrides = type.metadata.typeHook.create({
        input: typeHookInput,
        invoker: null,
        now,
      });
      if (overrides && typeof overrides === "object") {
        for (const [key, value] of Object.entries(overrides as Record<string, unknown>)) {
          setField(hooked, key, withIsoDates(value));
        }
      }
    }

    return hooked as Partial<output<T>>;
  };
}

function withNulls(
  record: Record<string, unknown>,
  fields: DeclaredFields,
): Record<string, unknown> {
  const filled = { ...record };
  for (const [key, field] of Object.entries(fields)) {
    const value = record[key];
    const nestedFields = field.fields as DeclaredFields;
    let filledValue = value ?? null;
    if (Array.isArray(value)) {
      filledValue = value.map((item) => (isRecord(item) ? withNulls(item, nestedFields) : item));
    } else if (isRecord(value)) {
      filledValue = withNulls(value, nestedFields);
    }
    setField(filled, key, filledValue);
  }
  return filled;
}

// Collect the issues the table's own `validate` reports for a record, so they
// surface the same way a field's do instead of ending the run.
function typeLevelIssues(type: TailorAnyDBType | undefined, hooked: unknown) {
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- absent on a nested type
  const typeValidate = type?.metadata?.typeValidate;
  if (!typeValidate) {
    return [];
  }
  const newRecord = withNulls(hooked as Record<string, unknown>, type.fields as DeclaredFields);
  const issues: StandardSchemaV1.Issue[] = [];
  // oxlint-disable-next-line typescript/no-unsafe-function-type
  typeValidate({ newRecord, oldRecord: null, invoker: null }, (field: string, message: string) => {
    issues.push({ message, path: [field] });
  });
  return issues;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DeclaredFields = Record<string, TailorField<any, any, any>>;

function undeclaredFieldMessage(key: string): string {
  return `Field "${key}" is not declared by the table. Remove it from the row, or add it to the table definition and run \`tailor generate\`.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Reads the raw row, not the hooked one: the hook only copies the declared fields,
// so an undeclared key is gone by the time the field schema runs.
function collectUndeclaredFieldIssues(
  value: unknown,
  fields: DeclaredFields,
  path: string[],
  issues: StandardSchemaV1.Issue[],
): void {
  if (!isRecord(value)) {
    return;
  }
  for (const key of Object.keys(value)) {
    // `Object.hasOwn`, not `key in fields`: a key such as `constructor` would
    // otherwise resolve to a member of `Object.prototype`.
    if (!Object.hasOwn(fields, key)) {
      issues.push({ message: undeclaredFieldMessage(key), path: path.concat(key) });
      continue;
    }
    const field = fields[key];
    if (field?.type !== "nested") {
      continue;
    }
    const nested = value[key];
    const nestedFields = field.fields as DeclaredFields;
    if (field.metadata.array) {
      if (Array.isArray(nested)) {
        nested.forEach((item, index) => {
          collectUndeclaredFieldIssues(item, nestedFields, path.concat(key, `[${index}]`), issues);
        });
      }
    } else {
      collectUndeclaredFieldIssues(nested, nestedFields, path.concat(key), issues);
    }
  }
}

/** The fields {@link createSeedSchemaType} makes optional and the fields it leaves out. */
export interface SeedSchemaTypeOptions {
  /** Fields a seed row may leave out, such as `id` and the fields a create hook or default fills */
  optionalFields: readonly string[];
  /** Fields left out of the seed schema, such as serial fields */
  omitFields: readonly string[];
}

/**
 * Creates the field schema a seed row of the table is validated against: the fields named in
 * `optionalFields`, made optional, followed by the table's other fields except those named in
 * `omitFields`.
 * @param type - TailorDB table definition
 * @param options - Fields to make optional and fields to leave out
 * @returns Object field schema to pass to {@link createStandardSchema}
 */
export function createSeedSchemaType(type: TailorAnyDBType, options: SeedSchemaTypeOptions) {
  const fields: Record<string, TailorAnyDBField> = type.fields;
  const seedFields: Record<string, TailorAnyDBField> = {};
  for (const name of options.optionalFields) {
    const field = Object.hasOwn(fields, name) ? fields[name] : undefined;
    if (!field) {
      throw new Error(
        `Field "${name}" is not declared by table "${type.name}". Run \`tailor generate\` to regenerate the seed schema.`,
      );
    }
    setField(seedFields, name, field.clone({ optional: true }));
  }
  const excluded = new Set([...options.optionalFields, ...options.omitFields]);
  for (const [name, field] of Object.entries(fields)) {
    if (!excluded.has(name)) {
      setField(seedFields, name, field);
    }
  }
  return t.object(seedFields);
}

/**
 * Creates the standard schema definition used to validate seed rows.
 * Runs the hook, then the field schema, and the table's own `validate` only when
 * that reported nothing, so the table's `validate` sees the field types it declares
 * and both levels of validation report as issues rather than by throwing. When the
 * table is given, a key the row carries that the table does not declare is reported
 * as an issue as well, including keys inside nested objects, so a row that no
 * longer matches the table fails here instead of when it is applied.
 * @template T - The output type after validation
 * @param schemaType - TailorDB field schema for validation
 * @param hook - Hook function to transform data before validation
 * @param type - TailorDB table definition; runs its table-level `validate` on rows
 *   that pass the field schema, and rejects fields it does not declare
 * @returns Schema object with ~standard section for defineSchema
 */
export function createStandardSchema<T = Record<string, unknown>>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  schemaType: TailorField<any, T>,
  hook: (data: unknown) => Partial<T>,
  type?: TailorAnyDBType,
) {
  const validateHooked = (hooked: Partial<T>): StandardSchemaV1.Result<T> => {
    const result = schemaType.parse({
      value: hooked,
      data: hooked,
      invoker: null,
    });
    if (result.issues) {
      return result;
    }
    const issues = typeLevelIssues(type, hooked);
    if (issues.length > 0) {
      return { issues };
    }
    return { value: hooked as T };
  };

  return {
    "~standard": {
      version: 1,
      vendor: "@tailor-platform/sdk",
      types: {} as StandardSchemaV1.Types<T, T>,
      validate: (value: unknown) => {
        const hooked = hook(value);
        const undeclared: StandardSchemaV1.Issue[] = [];
        if (type) {
          collectUndeclaredFieldIssues(value, type.fields as DeclaredFields, [], undeclared);
        }
        const result = validateHooked(hooked);
        const issues = [...undeclared, ...(result.issues ?? [])];
        return issues.length > 0 ? { issues } : result;
      },
    },
  } as const satisfies StandardSchemaV1<T>;
}
