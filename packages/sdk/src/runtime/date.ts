import { Decimal } from "./decimal";
import { isStorableDecimal } from "./decimal-range";
import { getTemporal } from "./temporal";
import type { FieldMetadata, TailorFieldType } from "#/configure/types/field.types";
import type { EffectiveDateDefault, EffectiveDecimalDefault } from "./types";
import type { Temporal } from "temporal-spec";

/**
 * Format a Date using its UTC calendar date.
 * @param date - Date to format
 * @returns Date string in YYYY-MM-DD format
 */
export function formatDate(date: Date): string {
  return formatDateTime(date).slice(0, 10);
}

function formatDateTime(date: Date): string {
  const year = date.getUTCFullYear();
  if (!Number.isFinite(year) || year < 0 || year > 9999) {
    const received = Number.isNaN(date.getTime()) ? "an invalid Date" : `year ${year}`;
    throw new RangeError(
      `Expected a Date with a 4-digit year (0000-9999), but received ${received}`,
    );
  }
  return date.toISOString();
}

function formatHoursMinutes(hour: number, minute: number): string {
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/**
 * Format a Date using its UTC hours and minutes.
 * @param date - Date to format
 * @returns Time string in HH:mm format
 */
export function formatTime(date: Date): string {
  if (!Number.isFinite(date.getTime())) {
    throw new RangeError("Expected a valid Date, but received an invalid Date");
  }
  return formatHoursMinutes(date.getUTCHours(), date.getUTCMinutes());
}

function formatTemporal(value: Temporal.PlainDate | Temporal.Instant | Temporal.PlainTime): string {
  const Temporal = getTemporal();
  if (value instanceof Temporal.PlainTime) return formatHoursMinutes(value.hour, value.minute);
  const iso = value.toString({ calendarName: "never" });
  if (!/^\d{4}-/.test(iso)) {
    const isInstant = value instanceof Temporal.Instant;
    throw new RangeError(
      `Expected a Temporal.${isInstant ? "Instant" : "PlainDate"} with a 4-digit ${isInstant ? "UTC " : ""}year (0000-9999), but received ${iso}`,
    );
  }
  return iso;
}

type DateField = {
  readonly type: TailorFieldType;
  readonly metadata: FieldMetadata;
  readonly fields: Record<string, DateField>;
};

type ValueRepresentationField = {
  readonly type: TailorFieldType;
  readonly metadata: Pick<FieldMetadata, "as">;
  readonly fields: Record<string, ValueRepresentationField>;
};

function serialize(field: DateField, value: unknown, path: string): unknown {
  if (field.metadata.array) {
    if (!Array.isArray(value)) return value;
    const converted = value.map((item, index) => serializeValue(field, item, `${path}[${index}]`));
    return converted.every((item, index) => item === value[index]) ? value : converted;
  }
  return serializeValue(field, value, path);
}

function describePathTarget(path: string): string {
  return path || "the top-level value";
}

const MAX_DESCRIBED_VALUE_LENGTH = 100;
const MAX_DESCRIBED_ARRAY_SAMPLE = 100;

function truncateForDescription(text: string): string {
  return text.length > MAX_DESCRIBED_VALUE_LENGTH
    ? `${text.slice(0, MAX_DESCRIBED_VALUE_LENGTH)}...`
    : text;
}

function describeReceivedValue(value: unknown): string {
  if (Array.isArray(value)) {
    const sample = value.slice(0, MAX_DESCRIBED_ARRAY_SAMPLE);
    const elementTypes = [...new Set(Array.from(sample, (item) => typeof item))];
    return elementTypes.length > 0 ? `an array of ${elementTypes.join("/")}` : "an empty array";
  }
  if (typeof value === "string")
    return `a string (${JSON.stringify(truncateForDescription(value))})`;
  const type = typeof value;
  if (type === "object") return "an object";
  if (type === "function") return "a function";
  return `a ${type} (${truncateForDescription(String(value))})`;
}

type ValueRepresentation = "date" | "temporal" | "decimal";

type MaybeProcessGlobal = { process?: { env: Record<string, string | undefined> } };

// Read per call rather than at module load: the Vitest setup file sets the gate
// after the runtime modules are evaluated. Bundles fold it to a literal.
function bundledDateDefault(): EffectiveDateDefault {
  const gate = (globalThis as MaybeProcessGlobal).process?.env
    .__TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT;
  return gate === "temporal" || gate === "date" ? gate : "legacy";
}

function bundledDecimalDefault(): EffectiveDecimalDefault {
  const gate = (globalThis as MaybeProcessGlobal).process?.env
    .__TAILOR_PLATFORM_BUNDLE_DECIMAL_DEFAULT;
  return gate === "decimal" ? gate : "legacy";
}

/**
 * Get the Date, Temporal, or Decimal representation a field converts its values to.
 * @param type - Field type
 * @param as - The field's `as` option
 * @param defaultRepresentation - Representation for date fields whose `as` is `"default"`; read from the bundle when omitted
 * @param decimalDefault - Representation for decimal fields whose `as` is `"default"`; read from the bundle when omitted
 * @returns The representation, or undefined when values stay strings
 * @internal
 */
export function valueRepresentationOf(
  type: TailorFieldType,
  as: FieldMetadata["as"],
  defaultRepresentation: EffectiveDateDefault = bundledDateDefault(),
  decimalDefault: EffectiveDecimalDefault = bundledDecimalDefault(),
): ValueRepresentation | undefined {
  if (type === "decimal") {
    return (as === "default" ? decimalDefault : as) === "decimal" ? "decimal" : undefined;
  }
  if (type !== "date" && type !== "datetime" && type !== "time") return undefined;
  const resolved = as === "default" ? defaultRepresentation : as;
  return resolved === "date" || resolved === "temporal" ? resolved : undefined;
}

function isValueRepresentationField(
  field: ValueRepresentationField,
  representation?: ValueRepresentation,
  defaultRepresentation?: EffectiveDateDefault,
  decimalDefault?: EffectiveDecimalDefault,
): boolean {
  const as = valueRepresentationOf(
    field.type,
    field.metadata.as,
    defaultRepresentation,
    decimalDefault,
  );
  return as !== undefined && (representation === undefined || as === representation);
}

type DateSerializer = (type: TailorFieldType, value: unknown, path: string) => string;

function throwInvalidDate(error: unknown, path: string): never {
  const reason = error instanceof Error ? error.message : String(error);
  throw new RangeError(`Invalid date at ${describePathTarget(path)}: ${reason}`, {
    cause: error,
  });
}

function serializeAsDate(type: TailorFieldType, value: unknown, path: string): string {
  if (!(value instanceof Date)) {
    throw new TypeError(
      `Expected a Date instance at ${describePathTarget(path)}, but received ${describeReceivedValue(value)}`,
    );
  }
  try {
    if (type === "datetime") return formatDateTime(value);
    if (type === "time") return formatTime(value);
    return formatDate(value);
  } catch (error) {
    return throwInvalidDate(error, path);
  }
}

function serializeAsTemporal(type: TailorFieldType, value: unknown, path: string): string {
  const Temporal = getTemporal();
  const expected =
    type === "date"
      ? Temporal.PlainDate
      : type === "datetime"
        ? Temporal.Instant
        : Temporal.PlainTime;
  if (!(value instanceof expected)) {
    throw new TypeError(
      `Expected a Temporal.${expected.name} instance at ${describePathTarget(path)}, but received ${describeReceivedValue(value)}`,
    );
  }
  try {
    return formatTemporal(value);
  } catch (error) {
    return throwInvalidDate(error, path);
  }
}

// toFixed() prints plain notation, never an exponent, so the Platform receives the digits as written.
function serializeAsDecimal(_type: TailorFieldType, value: unknown, path: string): string {
  if (!Decimal.isDecimal(value)) {
    throw new TypeError(
      `Expected a Decimal instance at ${describePathTarget(path)}, but received ${describeReceivedValue(value)}`,
    );
  }
  if (!value.isFinite()) {
    throw new RangeError(
      `Expected a finite Decimal at ${describePathTarget(path)}, but received ${value.toString()}`,
    );
  }
  if (!isStorableDecimal(value)) {
    throw new RangeError(
      `Expected a Decimal at ${describePathTarget(path)} with at most 131072 digits before and 16383 digits after the decimal point, but the value is out of range`,
    );
  }
  return value.toFixed();
}

const dateSerializers: Record<ValueRepresentation, DateSerializer | undefined> = {
  date: (globalThis as MaybeProcessGlobal).process?.env.__TAILOR_PLATFORM_BUNDLE_WITHOUT_DATE
    ? undefined
    : serializeAsDate,
  temporal: (globalThis as MaybeProcessGlobal).process?.env
    .__TAILOR_PLATFORM_BUNDLE_WITHOUT_TEMPORAL
    ? undefined
    : serializeAsTemporal,
  decimal: (globalThis as MaybeProcessGlobal).process?.env.__TAILOR_PLATFORM_BUNDLE_WITHOUT_DECIMAL
    ? undefined
    : serializeAsDecimal,
};

function serializeValue(field: DateField, value: unknown, path: string): unknown {
  if (value === null || value === undefined) return value;
  const { type } = field;
  const as = valueRepresentationOf(type, field.metadata.as);
  if (as) {
    const serializeAs = dateSerializers[as];
    if (!serializeAs) {
      throw new Error(
        `Serializing fields declared with as: "${as}" is not included in this bundle.`,
      );
    }
    return serializeAs(type, value, path);
  }
  if (type !== "nested" || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  let result = record;
  for (const [key, child] of Object.entries(field.fields)) {
    const converted = serialize(child, record[key], path ? `${path}.${key}` : key);
    if (converted !== record[key]) {
      if (result === record) result = { ...record };
      Object.defineProperty(result, key, {
        value: converted,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return result;
}

/**
 * Check whether a field or any of its nested fields uses a Date, Temporal, or Decimal representation.
 * @param field - Field to inspect
 * @param representation - Only match fields using this representation
 * @param defaultRepresentation - Representation for date fields whose `as` is `"default"`; read from the bundle when omitted
 * @param decimalDefault - Representation for decimal fields whose `as` is `"default"`; read from the bundle when omitted
 * @returns Whether serializeDateFields would convert any value of the field
 * @internal
 */
export function hasValueRepresentationFields(
  field: ValueRepresentationField,
  representation?: ValueRepresentation,
  defaultRepresentation?: EffectiveDateDefault,
  decimalDefault?: EffectiveDecimalDefault,
): boolean {
  return (
    isValueRepresentationField(field, representation, defaultRepresentation, decimalDefault) ||
    Object.values(field.fields).some((child) =>
      hasValueRepresentationFields(child, representation, defaultRepresentation, decimalDefault),
    )
  );
}

/**
 * Convert fields using Date, Temporal, or Decimal representations to their date, datetime, time, or decimal strings.
 * @param field - Field defining the value's shape
 * @param value - Value to serialize
 * @returns Value with Date, Temporal, and Decimal fields converted to strings
 * @internal
 */
export function serializeDateFields(field: DateField, value: unknown): unknown {
  return serialize(field, value, "");
}
