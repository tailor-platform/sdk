import {
  createPermissionNormalizer,
  hasOmittedPermit,
  TAILORDB_PERMISSION_OPERATORS,
} from "@tailor-platform/shared/permission";
import type {
  StandardTailorTypePermission,
  StandardTailorTypeGqlPermission,
  StandardActionPermission,
  StandardPermissionCondition,
  StandardGqlPermissionPolicy,
  Permissions,
} from "#/parser/service/tailordb/types";
import type { GqlOperations, RawPermissions } from "#/types/tailordb.generated";

// Raw permission types for normalize function parameters
type PermissionOperator = NonNullable<RawPermissions["gql"]>[number]["conditions"][number][1];

type PermissionCondition = readonly [unknown, PermissionOperator, unknown];

const {
  normalizeActionPermission: normalizeRawActionPermission,
  normalizeGqlPolicy: normalizeGqlConditions,
} = createPermissionNormalizer<PermissionOperator, StandardPermissionCondition>(
  TAILORDB_PERMISSION_OPERATORS satisfies Record<
    PermissionOperator,
    StandardPermissionCondition[1]
  >,
);
const { normalizeActionPermission: normalizeRecordPermission } = createPermissionNormalizer<
  PermissionOperator,
  StandardPermissionCondition<"record", false>
>(TAILORDB_PERMISSION_OPERATORS);
const { normalizeActionPermission: normalizeRecordUpdatePermission } = createPermissionNormalizer<
  PermissionOperator,
  StandardPermissionCondition<"record", true>
>(TAILORDB_PERMISSION_OPERATORS);

type GqlPermissionPolicy = {
  conditions: readonly PermissionCondition[];
  actions: "all" | readonly GqlPermissionAction[];
  permit?: boolean | undefined;
  description?: string | undefined;
};

type GqlPermissionAction = "read" | "create" | "update" | "delete" | "aggregate" | "bulkUpsert";

/**
 * Normalize record-level permissions into a standard structure.
 * @param permission - Tailor table permission
 * @returns Normalized record permissions
 */
function normalizePermission(
  permission: NonNullable<RawPermissions["record"]>,
): StandardTailorTypePermission {
  return {
    create: permission.create.map((p) => normalizeRecordPermission(p)),
    read: permission.read.map((p) => normalizeRecordPermission(p)),
    update: permission.update.map((p) => normalizeRecordUpdatePermission(p)),
    delete: permission.delete.map((p) => normalizeRecordPermission(p)),
  };
}

/**
 * Normalize GraphQL permissions into a standard structure.
 * @param permission - Tailor GQL permission
 * @returns Normalized GQL permissions
 */
export function normalizeGqlPermission(
  permission: NonNullable<RawPermissions["gql"]>,
): StandardTailorTypeGqlPermission {
  return (permission as readonly GqlPermissionPolicy[]).map((policy) => normalizeGqlPolicy(policy));
}

function normalizeGqlPolicy(policy: GqlPermissionPolicy): StandardGqlPermissionPolicy {
  return {
    ...normalizeGqlConditions(policy),
    actions: policy.actions === "all" ? ["all"] : policy.actions,
    description: policy.description,
  } as StandardGqlPermissionPolicy;
}

/**
 * Parse raw permissions into normalized permissions.
 * This is the main entry point for permission parsing in the parser layer.
 * @param rawPermissions - Raw permissions definition
 * @returns Normalized permissions
 */
export function parsePermissions(rawPermissions: RawPermissions): Permissions {
  return {
    ...(rawPermissions.record && {
      record: normalizePermission(rawPermissions.record),
    }),
    ...(rawPermissions.gql && {
      gql: normalizeGqlPermission(rawPermissions.gql),
    }),
  };
}

/**
 * Normalize a single action permission into the standard format.
 * @param permission - Raw permission definition
 * @returns Normalized action permission
 */
export function normalizeActionPermission(permission: unknown): StandardActionPermission {
  return normalizeRawActionPermission(permission);
}

/**
 * Find object-format permission rules that omit `permit` (which defaults to
 * `deny` there, unlike the array shorthand), so the CLI can warn about them.
 * @param rawPermissions - Raw permissions definition
 * @returns Dotted locations of offending rules, e.g. `record.read[0]`, `gql[1]`
 */
export function findOmittedPermitRules(rawPermissions: RawPermissions): string[] {
  const locations: string[] = [];

  const record = rawPermissions.record;
  if (record) {
    for (const action of Object.keys(record) as Array<keyof typeof record>) {
      record[action].forEach((rule: unknown, index: number) => {
        if (hasOmittedPermit(rule)) {
          locations.push(`record.${String(action)}[${index}]`);
        }
      });
    }
  }

  // GQL policies are always object form, so no isObjectFormat guard is needed.
  const gql = rawPermissions.gql;
  if (gql) {
    (gql as readonly GqlPermissionPolicy[]).forEach((policy, index) => {
      if (policy.permit === undefined) {
        locations.push(`gql[${index}]`);
      }
    });
  }

  return locations;
}

/**
 * Check whether GraphQL exposure is fully disabled for a table, given its
 * effective gqlOperations (the table's own setting, falling back to the
 * TailorDB namespace default). `undefined` means the default of all
 * operations enabled, so it is never considered fully disabled.
 * @param gqlOperations - Effective, normalized gqlOperations configuration
 * @returns Whether create, update, delete, and read are all explicitly disabled
 */
export function isGqlOperationsFullyDisabled(gqlOperations: GqlOperations | undefined): boolean {
  if (!gqlOperations) {
    return false;
  }
  return (
    gqlOperations.create === false &&
    gqlOperations.update === false &&
    gqlOperations.delete === false &&
    gqlOperations.read === false
  );
}

/**
 * Missing permission configuration detected for a TailorDB table.
 */
export interface MissingTypePermissionConfig {
  /** Whether record-level permission (`.permission()`) is missing */
  missingPermission: boolean;
  /** Whether GraphQL permission (`.gqlPermission()`) is missing while GraphQL exposure is enabled */
  missingGqlPermission: boolean;
}

/**
 * Find missing permission configuration for a TailorDB table.
 *
 * Record-level permission is always required: TailorDB denies all record
 * operations for a table without it, regardless of whether the table is
 * exposed via GraphQL. GraphQL permission is required whenever GraphQL
 * exposure is enabled for the table (the default, unless every operation is
 * explicitly disabled via `gqlOperations`).
 * @param rawPermissions - Raw permissions definition for the table
 * @param effectiveGqlOperations - The table's own gqlOperations, falling back to the namespace default
 * @returns Which permission configuration, if any, is missing
 */
export function findMissingPermissionConfig(
  rawPermissions: RawPermissions,
  effectiveGqlOperations: GqlOperations | undefined,
): MissingTypePermissionConfig {
  return {
    missingPermission: !rawPermissions.record,
    missingGqlPermission:
      !rawPermissions.gql && !isGqlOperationsFullyDisabled(effectiveGqlOperations),
  };
}
