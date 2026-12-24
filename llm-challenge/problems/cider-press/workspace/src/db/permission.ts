import type {
  PermissionCondition,
  TailorTypeGqlPermission,
  TailorTypePermission,
} from "@tailor-platform/sdk";

const office = [{ user: "role" }, "=", "OFFICE"] as const satisfies PermissionCondition;

export const officeOnly = {
  create: [office],
  read: [office],
  update: [office],
  delete: [office],
} as const satisfies TailorTypePermission;

export const officeOnlyGql = [
  { conditions: [office], actions: "all", permit: true },
] as const satisfies TailorTypeGqlPermission;
