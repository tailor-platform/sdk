import type {
  PermissionCondition,
  TailorTypeGqlPermission,
  TailorTypePermission,
} from "@tailor-platform/sdk";

const operations = [{ user: "role" }, "=", "OPERATIONS"] as const satisfies PermissionCondition;
const office = [{ user: "role" }, "=", "OFFICE"] as const satisfies PermissionCondition;
const loggedIn = [{ user: "_loggedIn" }, "=", true] as const satisfies PermissionCondition;

export const officeWrites = {
  create: [[operations], [office]],
  read: [loggedIn],
  update: [[operations], [office]],
  delete: [[operations], [office]],
} as const satisfies TailorTypePermission;

export const officeGql = [
  { conditions: [operations], actions: "all", permit: true },
  { conditions: [office], actions: "all", permit: true },
  { conditions: [loggedIn], actions: ["read"], permit: true },
] as const satisfies TailorTypeGqlPermission;
