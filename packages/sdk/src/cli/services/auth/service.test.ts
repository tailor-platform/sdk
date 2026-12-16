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

  test("accepts tenantProvider with userProfile.tenantIdField", async () => {
    await expect(
      resolvedNamespace(
        authConfig({ tenantProvider, userProfile: userProfile({ tenantIdField: "tenantId" }) }),
        services(),
      ),
    ).resolves.toBe("users-db");
  });

  test("rejects an attributes key tenantId next to tenantIdField", async () => {
    await expect(
      resolvedNamespace(
        authConfig({
          tenantProvider,
          userProfile: userProfile({ tenantIdField: "tenantId", attributes: { tenantId: true } }),
        }),
        services(),
      ),
    ).rejects.toMatchObject({
      code: "CONFIG_INVALID",
      context: {
        issues: [
          {
            path: ["auth", "corp-auth", "userProfile", "attributes", "tenantId"],
            message:
              "attributes.tenantId is reserved for userProfile.tenantIdField; remove it from attributes",
          },
        ],
      },
    });
  });
});
