import { describe, expect, test } from "vitest";
import { createAuthService } from "./service";
import type { TailorDBService } from "#/cli/services/tailordb/service";

type AuthConfig = Parameters<typeof createAuthService>[0];

function tailorDBService(namespace: string, typeNames: string[]): TailorDBService {
  let types: Record<string, unknown> = {};
  return {
    namespace,
    get types() {
      return types;
    },
    loadTypes: async () => {
      types = Object.fromEntries(typeNames.map((typeName) => [typeName, {}]));
      return types;
    },
  } as unknown as TailorDBService;
}

function authConfig(config: Record<string, unknown>): AuthConfig {
  return { name: "corp-auth", ...config };
}

function userProfile(fields: Record<string, unknown> = {}) {
  return { type: { name: "Customer" }, usernameField: "email", ...fields };
}

function tenantRelation(table = "Tenant", key?: string, relationType = "n-1") {
  return {
    type: "uuid",
    metadata: {},
    rawRelation: { type: relationType, toward: key ? { table, key } : { table } },
  };
}

function tenantUserProfile(
  tenantIdField: Record<string, unknown> = tenantRelation(),
  fields: Record<string, unknown> = {},
) {
  return userProfile({
    type: { name: "Customer", fields: { tenantId: tenantIdField } },
    tenantIdField: "tenantId",
    ...fields,
  });
}

async function resolvedNamespace(
  config: AuthConfig,
  tailorDBServices: TailorDBService[],
  externalTailorDBNamespaces: string[] = [],
): Promise<string | undefined> {
  const auth = createAuthService(
    config,
    tailorDBServices,
    externalTailorDBNamespaces,
    "/project/tailor.config.ts",
    ["auth", "corp-auth"],
  );
  await auth.resolveNamespaces();
  return auth.userProfile?.namespace;
}

const sharedNamespaces = () => [
  tailorDBService("shop-db", ["Customer", "Order"]),
  tailorDBService("crm-db", ["Customer"]),
];
const usersAndAudit = () => [
  tailorDBService("users-db", ["Customer"]),
  tailorDBService("audit-db", ["AuditLog"]),
];

describe("createAuthService userProfile namespace", () => {
  test("asks for userProfile.namespace when several namespaces define the table", async () => {
    await expect(
      resolvedNamespace(authConfig({ userProfile: userProfile() }), sharedNamespaces()),
    ).rejects.toMatchObject({
      suggestion: "Set `userProfile.namespace` to the namespace that owns the user profile table.",
      context: {
        exportName: "default",
        issues: [
          {
            path: ["auth", "corp-auth", "userProfile", "namespace"],
            message: 'Type "Customer" is defined in several TailorDB namespaces: shop-db, crm-db',
          },
        ],
      },
    });
  });

  test("keeps an explicit namespace that defines the table among several", async () => {
    await expect(
      resolvedNamespace(
        authConfig({ userProfile: userProfile({ namespace: "crm-db" }) }),
        sharedNamespaces(),
      ),
    ).resolves.toBe("crm-db");
  });

  test("rejects an explicit local namespace that does not define the table", async () => {
    await expect(
      resolvedNamespace(
        authConfig({ userProfile: userProfile({ namespace: "audit-db" }) }),
        usersAndAudit(),
      ),
    ).rejects.toMatchObject({
      code: "CONFIG_INVALID",
      suggestion:
        "Set each namespace to the TailorDB namespace that defines the table, or define the table in that namespace.",
      context: {
        issues: [
          {
            path: ["auth", "corp-auth", "userProfile", "namespace"],
            message:
              'Type "Customer" is not defined in TailorDB namespace "audit-db", only in users-db',
          },
        ],
      },
    });
  });

  test("keeps an explicit external namespace", async () => {
    await expect(
      resolvedNamespace(
        authConfig({ userProfile: userProfile({ namespace: "shared-db" }) }),
        [tailorDBService("audit-db", ["AuditLog"])],
        ["shared-db"],
      ),
    ).resolves.toBe("shared-db");
  });

  test.each([
    { case: "a sole local namespace", local: ["audit-db"], external: [] },
    { case: "no namespace", local: [], external: [] },
    { case: "several external namespaces", local: [], external: ["shared-db", "partner-db"] },
  ])("rejects $case that does not define the table", async ({ local, external }) => {
    await expect(
      resolvedNamespace(
        authConfig({ userProfile: userProfile() }),
        local.map((namespace) => tailorDBService(namespace, ["AuditLog"])),
        external,
      ),
    ).rejects.toMatchObject({
      code: "CONFIG_INVALID",
      suggestion:
        "Define the type in a TailorDB namespace of this config, or set `userProfile.namespace` to the namespace that owns it.",
      context: {
        issues: [
          {
            path: ["auth", "corp-auth", "userProfile", "type"],
            message: 'Type "Customer" not found in any TailorDB namespace',
          },
        ],
      },
    });
  });

  test("resolves a sole external namespace", async () => {
    await expect(
      resolvedNamespace(authConfig({ userProfile: userProfile() }), [], ["shared-db"]),
    ).resolves.toBe("shared-db");
  });

  test("looks the table up when local namespaces sit beside a sole external one", async () => {
    await expect(
      resolvedNamespace(authConfig({ userProfile: userProfile() }), usersAndAudit(), ["shared-db"]),
    ).resolves.toBe("users-db");
  });
});

describe("createAuthService table references", () => {
  test("rejects tenantProvider and SCIM tables their local namespace does not define", async () => {
    const config = authConfig({
      tenantProvider: { namespace: "audit-db", type: "Tenant", signatureField: "signature" },
      userProfile: tenantUserProfile(tenantRelation(), { namespace: "users-db" }),
      scim: {
        resources: [
          { name: "User", tailorDBNamespace: "users-db", tailorDBType: "Customer" },
          { name: "Auditor", tailorDBNamespace: "audit-db", tailorDBType: "Customer" },
        ],
      },
    });

    await expect(
      resolvedNamespace(config, [...usersAndAudit(), tailorDBService("crm-db", ["Customer"])]),
    ).rejects.toMatchObject({
      code: "CONFIG_INVALID",
      context: {
        issues: [
          {
            path: ["auth", "corp-auth", "tenantProvider", "type"],
            message: 'Type "Tenant" is not defined in TailorDB namespace "audit-db"',
          },
          {
            path: ["auth", "corp-auth", "scim", "resources", 1, "tailorDBType"],
            message:
              'Type "Customer" is not defined in TailorDB namespace "audit-db", only in users-db, crm-db',
          },
        ],
      },
    });
  });
});

describe("createAuthService tenantIdField", () => {
  const tenantProvider = { namespace: "users-db", type: "Tenant", signatureField: "signature" };
  const services = () => [tailorDBService("users-db", ["Customer", "Tenant"])];

  test("asks for userProfile.tenantIdField when tenantProvider is set", async () => {
    await expect(
      resolvedNamespace(authConfig({ tenantProvider, userProfile: userProfile() }), services()),
    ).rejects.toMatchObject({
      code: "CONFIG_INVALID",
      context: {
        issues: [
          {
            path: ["auth", "corp-auth", "userProfile", "tenantIdField"],
            message: "tenantProvider is set, but userProfile.tenantIdField is missing",
          },
        ],
      },
    });
  });

  test("asks for userProfile when tenantProvider is set without one", async () => {
    await expect(
      resolvedNamespace(authConfig({ tenantProvider }), services()),
    ).rejects.toMatchObject({
      code: "CONFIG_INVALID",
      context: {
        issues: [
          {
            path: ["auth", "corp-auth", "userProfile"],
            message: "tenantProvider is set, but userProfile is missing",
          },
        ],
      },
    });
  });

  test("accepts tenantProvider with userProfile.tenantIdField", async () => {
    await expect(
      resolvedNamespace(
        authConfig({ tenantProvider, userProfile: tenantUserProfile() }),
        services(),
      ),
    ).resolves.toBe("users-db");
  });

  test.each([
    {
      name: "not a relation",
      field: { type: "uuid", metadata: {} },
    },
    {
      name: "a relation to another table",
      field: tenantRelation("Customer"),
    },
    {
      name: "a relation to a key other than id",
      field: tenantRelation("Tenant", "signature"),
    },
  ])("rejects a tenantIdField that is $name", async ({ field }) => {
    await expect(
      resolvedNamespace(
        authConfig({ tenantProvider, userProfile: tenantUserProfile(field) }),
        services(),
      ),
    ).rejects.toMatchObject({
      code: "CONFIG_INVALID",
      context: {
        issues: [
          {
            path: ["auth", "corp-auth", "userProfile", "tenantIdField"],
            message:
              'userProfile.tenantIdField "tenantId" must be a relation to the id of "Tenant", the table of tenantProvider',
          },
        ],
      },
    });
  });

  test.each([
    { name: "a 1-1 relation", field: tenantRelation("Tenant", undefined, "1-1") },
    { name: "a oneToOne relation", field: tenantRelation("Tenant", undefined, "oneToOne") },
    {
      name: "a unique keyOnly relation",
      field: { ...tenantRelation("Tenant", undefined, "keyOnly"), metadata: { unique: true } },
    },
  ])("rejects a tenantIdField with $name", async ({ field }) => {
    await expect(
      resolvedNamespace(
        authConfig({ tenantProvider, userProfile: tenantUserProfile(field) }),
        services(),
      ),
    ).rejects.toMatchObject({
      code: "CONFIG_INVALID",
      context: {
        issues: [
          {
            path: ["auth", "corp-auth", "userProfile", "tenantIdField"],
            message:
              'userProfile.tenantIdField "tenantId" must not be unique or a one-to-one relation, since many users belong to one tenant',
          },
        ],
      },
    });
  });

  test("rejects userProfile.tenantIdField without tenantProvider", async () => {
    await expect(
      resolvedNamespace(authConfig({ userProfile: tenantUserProfile() }), services()),
    ).rejects.toMatchObject({
      code: "CONFIG_INVALID",
      context: {
        issues: [
          {
            path: ["auth", "corp-auth", "userProfile", "tenantIdField"],
            message: "userProfile.tenantIdField is set, but tenantProvider is missing",
          },
        ],
      },
    });
  });

  test.each([
    { name: "optional", field: { ...tenantRelation(), metadata: { required: false } } },
    { name: "an array", field: { ...tenantRelation(), metadata: { array: true } } },
    { name: "not a uuid", field: { ...tenantRelation(), type: "string" } },
  ])("rejects a tenantIdField that is $name", async ({ field }) => {
    await expect(
      resolvedNamespace(
        authConfig({ tenantProvider, userProfile: tenantUserProfile(field) }),
        services(),
      ),
    ).rejects.toMatchObject({
      code: "CONFIG_INVALID",
      context: {
        issues: [
          {
            path: ["auth", "corp-auth", "userProfile", "tenantIdField"],
            message:
              'userProfile.tenantIdField "tenantId" must be a required, non-array uuid field',
          },
        ],
      },
    });
  });

  test("rejects a tenantIdField that relates to a same-named table of another namespace", async () => {
    await expect(
      resolvedNamespace(
        authConfig({
          tenantProvider: { ...tenantProvider, namespace: "audit-db" },
          userProfile: tenantUserProfile(tenantRelation(), { namespace: "users-db" }),
        }),
        [
          tailorDBService("users-db", ["Customer", "Tenant"]),
          tailorDBService("audit-db", ["Tenant"]),
        ],
      ),
    ).rejects.toMatchObject({
      code: "CONFIG_INVALID",
      context: {
        issues: [
          {
            path: ["auth", "corp-auth", "userProfile", "tenantIdField"],
            message:
              'userProfile.tenantIdField "tenantId" relates to "Tenant" in TailorDB namespace "users-db", but tenantProvider uses "Tenant" in "audit-db"',
          },
        ],
      },
    });
  });

  test("accepts a tenantIdField that is a self relation when the user table is the tenant table", async () => {
    await expect(
      resolvedNamespace(
        authConfig({
          tenantProvider,
          userProfile: userProfile({
            type: { name: "Tenant", fields: { tenantId: tenantRelation("self") } },
            tenantIdField: "tenantId",
          }),
        }),
        services(),
      ),
    ).resolves.toBe("users-db");
  });

  test.each([
    {
      name: "tenantProvider without userProfile",
      config: () => authConfig({ tenantProvider }),
      suggestion: "Set `userProfile` with `tenantIdField`, or remove `tenantProvider`.",
    },
    {
      name: "tenantProvider without tenantIdField",
      config: () => authConfig({ tenantProvider, userProfile: userProfile() }),
      suggestion:
        "Set `userProfile.tenantIdField` to the user table field that holds the tenant ID.",
    },
    {
      name: "tenantIdField without tenantProvider",
      config: () => authConfig({ userProfile: tenantUserProfile() }),
      suggestion: "Set `tenantProvider`, or remove `userProfile.tenantIdField`.",
    },
    {
      name: "a tenantIdField that is optional",
      config: () =>
        authConfig({
          tenantProvider,
          userProfile: tenantUserProfile({
            ...tenantRelation(),
            metadata: { required: false },
          }),
        }),
      suggestion: "Declare the field as a required, non-array uuid, such as `db.uuid()`.",
    },
    {
      name: "a unique tenantIdField",
      config: () =>
        authConfig({
          tenantProvider,
          userProfile: tenantUserProfile(tenantRelation("Tenant", undefined, "1-1")),
        }),
      suggestion: 'Declare the relation as `{ type: "n-1" }` and remove `unique` from the field.',
    },
    {
      name: "a tenantIdField that is not a relation to the tenant table",
      config: () =>
        authConfig({
          tenantProvider,
          userProfile: tenantUserProfile({ type: "uuid", metadata: {} }),
        }),
      suggestion:
        'Declare the field as a relation to "Tenant", such as `db.uuid().relation({ type: "n-1", toward: { table: tenant } })`.',
    },
    {
      name: "tenantId in attributes next to tenantIdField",
      config: () =>
        authConfig({
          tenantProvider,
          userProfile: tenantUserProfile(tenantRelation(), { attributes: { tenantId: true } }),
        }),
      suggestion: "Remove `tenantId` from `userProfile.attributes`.",
    },
  ])("suggests how to fix $name", async ({ config, suggestion }) => {
    await expect(resolvedNamespace(config(), services())).rejects.toMatchObject({
      code: "CONFIG_INVALID",
      suggestion,
    });
  });

  test("rejects an attributes key tenantId next to tenantIdField", async () => {
    await expect(
      resolvedNamespace(
        authConfig({
          tenantProvider,
          userProfile: tenantUserProfile(tenantRelation(), { attributes: { tenantId: true } }),
        }),
        services(),
      ),
    ).rejects.toMatchObject({
      code: "CONFIG_INVALID",
      context: {
        issues: [
          {
            path: ["auth", "corp-auth", "userProfile", "attributes", "tenantId"],
            message: "attributes.tenantId is reserved for userProfile.tenantIdField",
          },
        ],
      },
    });
  });
});
