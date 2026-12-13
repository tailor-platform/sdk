import type {
  PermissionCondition,
  TailorTypeGqlPermission,
  TailorTypePermission,
} from "@tailor-platform/sdk";

const loggedIn = [{ user: "_loggedIn" }, "=", true] as const satisfies PermissionCondition;

export const signedIn = {
  create: [loggedIn],
  read: [loggedIn],
  update: [loggedIn],
  delete: [loggedIn],
} as const satisfies TailorTypePermission;

export const signedInGql = [
  { conditions: [loggedIn], actions: "all", permit: true },
] as const satisfies TailorTypeGqlPermission;
