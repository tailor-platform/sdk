import {
  indexDifferences,
  type SnapshotFieldConfig,
  type TailorDBSnapshotType,
} from "./snapshot-types";

function inLocalOrder<T>(
  recorded: readonly T[],
  local: readonly T[],
  keyOf: (entry: T) => string,
): T[] {
  const positions = new Map(local.map((entry, index) => [keyOf(entry), index]));
  const positionOf = (entry: T) => positions.get(keyOf(entry)) ?? local.length;
  return recorded.toSorted((a, b) => positionOf(a) - positionOf(b));
}

function fieldsInLocalOrder(
  recorded: Record<string, SnapshotFieldConfig>,
  local: Record<string, SnapshotFieldConfig>,
): Record<string, SnapshotFieldConfig> {
  const ordered = inLocalOrder(Object.entries(recorded), Object.entries(local), ([name]) => name);
  return Object.fromEntries(
    ordered.map(([name, field]) => {
      const { fields, allowedValues } = field;
      const localField = local[name];
      return [
        name,
        {
          ...field,
          ...(fields && { fields: fieldsInLocalOrder(fields, localField?.fields ?? {}) }),
          ...(allowedValues && {
            allowedValues: inLocalOrder(
              allowedValues,
              localField?.allowedValues ?? [],
              ({ value }) => value,
            ),
          }),
        },
      ];
    }),
  );
}

/**
 * Order a recorded table like its local definition. A migration does not record a change of order,
 * while the request that writes a table holds its scripts, enum values, and index fields in order.
 * @param recorded - Table as the migration history recorded it
 * @param local - The same table from the local definitions, when they define it
 * @returns The recorded table, with the fields and enum values the local table lacks last, and an
 * index that differs from the local one in more than order as it was recorded
 */
export function withLocalOrder(
  recorded: TailorDBSnapshotType,
  local: TailorDBSnapshotType | undefined,
): TailorDBSnapshotType {
  if (!local) return recorded;
  const { fields, indexes } = recorded;
  return {
    ...recorded,
    fields: fieldsInLocalOrder(fields, local.fields),
    ...(indexes && {
      indexes: Object.fromEntries(
        Object.entries(indexes).map(([name, index]) => {
          const localIndex = local.indexes?.[name];
          const sameIndex = localIndex && indexDifferences(index, localIndex).length === 0;
          return [name, sameIndex ? localIndex : index];
        }),
      ),
    }),
  };
}
