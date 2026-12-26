import type {
  Attributes,
  PermissionCondition,
  TailorTypeGqlPermission,
  TailorTypePermission,
} from "@tailor-platform/sdk";

const operations = [{ user: "role" }, "=", "OPERATIONS"] as const satisfies PermissionCondition;
const office = [{ user: "role" }, "=", "OFFICE"] as const satisfies PermissionCondition;
const branch = [{ user: "role" }, "=", "BRANCH"] as const satisfies PermissionCondition;

export const officeOnly = {
  create: [[operations], [office]],
  read: [[operations], [office]],
  update: [[operations], [office]],
  delete: [[operations], [office]],
} as const satisfies TailorTypePermission;

export const officeWrites = {
  ...officeOnly,
  read: [[operations], [office], [branch]],
} as const satisfies TailorTypePermission;

// The staff of a branch see and edit the rows of their own branch only.
export const branchEdits: TailorTypePermission<Attributes, { branchId: string }> = {
  ...officeOnly,
  read: [[operations], [office], [[{ record: "branchId" }, "=", { user: "branchId" }]]],
  update: [
    [operations],
    [office],
    [
      [{ oldRecord: "branchId" }, "=", { user: "branchId" }],
      [{ newRecord: "branchId" }, "=", { user: "branchId" }],
    ],
  ],
};

export const branchWrites: TailorTypePermission<Attributes, { branchId: string }> = {
  ...branchEdits,
  create: [[operations], [office], [[{ record: "branchId" }, "=", { user: "branchId" }]]],
  delete: [[operations], [office], [[{ record: "branchId" }, "=", { user: "branchId" }]]],
};

export const staffGql = [
  { conditions: [operations], actions: "all", permit: true },
  { conditions: [office], actions: "all", permit: true },
  { conditions: [branch], actions: "all", permit: true },
] as const satisfies TailorTypeGqlPermission;
