import type {
  PermissionCondition,
  TailorTypeGqlPermission,
  TailorTypePermission,
} from "@tailor-platform/sdk";

const operations = [{ user: "role" }, "=", "OPERATIONS"] as const satisfies PermissionCondition;
const office = [{ user: "role" }, "=", "OFFICE"] as const satisfies PermissionCondition;
const surveyor = [{ user: "role" }, "=", "SURVEYOR"] as const satisfies PermissionCondition;

export const officeWrites = {
  create: [[operations], [office]],
  read: [[operations], [office], [surveyor]],
  update: [[operations], [office]],
  delete: [[operations], [office]],
} as const satisfies TailorTypePermission;

export const staffWrites = {
  create: [[operations], [office], [surveyor]],
  read: [[operations], [office], [surveyor]],
  update: [[operations], [office], [surveyor]],
  delete: [[operations], [office], [surveyor]],
} as const satisfies TailorTypePermission;

export const staffGql = [
  { conditions: [operations], actions: "all", permit: true },
  { conditions: [office], actions: "all", permit: true },
  { conditions: [surveyor], actions: "all", permit: true },
] as const satisfies TailorTypeGqlPermission;
