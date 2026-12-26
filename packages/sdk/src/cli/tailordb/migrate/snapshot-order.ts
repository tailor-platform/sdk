import {
  indexDifferences,
  type SnapshotFieldConfig,
  type TailorDBSnapshotType,
} from "./snapshot-types";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { TailorDBTypeSchema } from "@tailor-platform/tailor-proto/tailordb_resource_pb";

type TableManifest = MessageInitShape<typeof TailorDBTypeSchema>;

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

/**
 * Give the indexes of a manifest the field order they have in the deployed table, in place. The
 * Platform names an index after its fields in order, so writing the same index in another order
 * rebuilds it. An index that differs from the deployed one in more than order stays as it is.
 * @param manifest - Manifest to write to the table
 * @param deployed - The table as the workspace has it, when it does
 */
export function applyDeployedIndexOrder(
  manifest: TableManifest,
  deployed: TableManifest | undefined,
): void {
  for (const [name, index] of Object.entries(manifest.schema?.indexes ?? {})) {
    const { fieldNames = [], unique } = deployed?.schema?.indexes?.[name] ?? {};
    const differences = indexDifferences(
      { fields: index.fieldNames ?? [], unique: index.unique },
      { fields: fieldNames, unique },
    );
    if (differences.length === 0) index.fieldNames = [...fieldNames];
  }
}
