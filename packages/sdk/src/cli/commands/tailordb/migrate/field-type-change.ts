import { supportsInPlaceTypeChange } from "./field-change-model";
import { DEFAULT_DECIMAL_SCALE } from "./snapshot-normalization";
import type { SnapshotFieldConfig } from "./snapshot-types";

export { IN_PLACE_TYPE_CHANGES } from "./field-change-model";

/**
 * Determine whether a field type change can use a single phased migration.
 * @param before - Previous field configuration
 * @param after - Target field configuration
 * @returns Whether the migration can normalize data before applying the type
 */
export function supportsInPlaceFieldTypeChange(
  before: SnapshotFieldConfig,
  after: SnapshotFieldConfig,
): boolean {
  return supportsInPlaceTypeChange(before, after);
}

/**
 * Field type with its array marker, as a user would write it.
 * @param field - Field configuration
 * @returns The type name, suffixed with `[]` for an array field
 */
export function formatFieldShape(field: SnapshotFieldConfig): string {
  return field.array ? `${field.type}[]` : field.type;
}

/**
 * Whether a field change alters the shape its values must take.
 * @param before - Previous field configuration
 * @param after - Target field configuration
 * @returns Whether the type or the array-ness differs
 */
export function hasFieldShapeChange(
  before: SnapshotFieldConfig,
  after: SnapshotFieldConfig,
): boolean {
  return before.type !== after.type || (before.array ?? false) !== (after.array ?? false);
}

/**
 * Whether a change turns a single value into an array whose elements accept
 * every stored value, which the generated conversion completes on its own by
 * wrapping each value. Narrowing enum values or decimal scale still needs the
 * stored value converted before it is wrapped.
 * @param before - Previous field configuration
 * @param after - Target field configuration
 * @returns Whether the element domain is unchanged and only the array-ness differs
 */
export function isSingleValueToArrayChange(
  before: SnapshotFieldConfig,
  after: SnapshotFieldConfig,
): boolean {
  if (before.type !== after.type || before.array || !after.array) return false;
  if (
    before.type === "decimal" &&
    (after.scale ?? DEFAULT_DECIMAL_SCALE) < (before.scale ?? DEFAULT_DECIMAL_SCALE)
  ) {
    return false;
  }
  const afterValues = new Set((after.allowedValues ?? []).map((v) => v.value));
  return (before.allowedValues ?? []).every((v) => afterValues.has(v.value));
}

/** Result of checking whether a field type change can use expand-contract. */
export type ExpandContractFieldChangeEligibility =
  | { eligible: true }
  | { eligible: false; reason: string };

/**
 * Explain whether a field type change can be carried by a pair of migrations
 * that move values through a temporary field.
 *
 * The copy is a whole-value overwrite, so it can only carry a field whose value
 * stands on its own: a serial number belongs to a sequence the copy cannot
 * reproduce, a foreign key would dangle while both fields exist, a vector
 * belongs to an index built from it, and a nested value would need its members
 * converted individually. A field that is already an array is excluded because
 * collapsing it into a single value has no answer the generated script could
 * choose, while a single value becomes a one-element array. Unique fields are
 * excluded because the duplicate-resolution scaffold the rename half would emit
 * only produces string values.
 * @param before - Previous field configuration
 * @param after - Target field configuration
 * @returns Eligibility and, when ineligible, the reason
 */
export function getExpandContractFieldChangeEligibility(
  before: SnapshotFieldConfig,
  after: SnapshotFieldConfig,
): ExpandContractFieldChangeEligibility {
  if (!hasFieldShapeChange(before, after))
    return { eligible: false, reason: "the field type did not change" };
  if (supportsInPlaceFieldTypeChange(before, after)) {
    return {
      eligible: false,
      reason: `the ${before.type} to ${after.type} change is already supported in place`,
    };
  }
  if (before.unique || after.unique) return { eligible: false, reason: "the field is unique" };
  if (before.array) return { eligible: false, reason: "the field is an array" };
  if (before.type === "nested" || after.type === "nested") {
    return { eligible: false, reason: "the field is nested" };
  }
  if (before.serial || after.serial) {
    return { eligible: false, reason: "the field uses a serial sequence" };
  }
  if (before.vector || after.vector) return { eligible: false, reason: "the field is a vector" };
  if (before.foreignKey || after.foreignKey) {
    return { eligible: false, reason: "the field is a foreign key" };
  }

  return { eligible: true };
}
