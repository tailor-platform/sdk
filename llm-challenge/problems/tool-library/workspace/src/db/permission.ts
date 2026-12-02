import type {
  PermissionCondition,
  TailorTypeGqlPermission,
  TailorTypePermission,
} from "@tailor-platform/sdk";

const loggedIn = [{ user: "_loggedIn" }, "=", true] as const satisfies PermissionCondition;
const staff = [{ user: "role" }, "=", "STAFF"] as const satisfies PermissionCondition;

export const memberPermission = {
  create: [loggedIn],
  read: [loggedIn],
  update: [loggedIn],
  delete: [staff],
} as const satisfies TailorTypePermission;

export const staffWritePermission = {
  create: [staff],
  read: [loggedIn],
  update: [loggedIn],
  delete: [staff],
} as const satisfies TailorTypePermission;

export const readOnlyGql = [
  { conditions: [staff], actions: "all", permit: true },
  { conditions: [loggedIn], actions: ["read"], permit: true },
] as const satisfies TailorTypeGqlPermission;
