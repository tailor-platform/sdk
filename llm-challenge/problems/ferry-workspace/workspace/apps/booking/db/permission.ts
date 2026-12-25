import type {
  PermissionCondition,
  TailorTypeGqlPermission,
  TailorTypePermission,
} from "@tailor-platform/sdk";

type Role = "DESK" | "YARD" | "OFFICE";

const oneOf = (...roles: Role[]) =>
  [{ user: "role" }, "in", roles] as const satisfies PermissionCondition;
const crew = oneOf("DESK", "YARD", "OFFICE");

/** Everyone in the company reads the rows; only these roles write them. */
export const writtenBy = (...roles: Role[]) =>
  ({
    create: [oneOf(...roles)],
    read: [crew],
    update: [oneOf(...roles)],
    delete: [oneOf(...roles)],
  }) as const satisfies TailorTypePermission;

export const writtenByGql = (...roles: Role[]) =>
  [
    { conditions: [crew], actions: ["read"], permit: true },
    { conditions: [oneOf(...roles)], actions: "all", permit: true },
  ] as const satisfies TailorTypeGqlPermission;
