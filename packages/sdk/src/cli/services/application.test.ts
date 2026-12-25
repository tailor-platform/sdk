import * as fs from "node:fs";
import { Code, ConnectError } from "@connectrpc/connect";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { afterEach, describe, expect, test } from "vitest";
import { loadConfig, loadConfigFile } from "#/cli/config/config-loader";
import { getErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { errorToJson } from "#/cli/errors/error-json";
import { collectWarnings } from "#/cli/errors/warnings";
import { extractInlineSourcemap } from "#/cli/function/stack-trace";
import { importBundleMain } from "#/cli/test-helpers/consumer-project";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { brandedDefault, loadedWorkspace } from "#/cli/test-helpers/workspace-config";
import { defineConfig, definePlugins } from "#/configure/config/index";
import { defineApp, defineWorkspace } from "#/configure/config/workspace";
import { defineAIGateway } from "#/configure/services/aigateway/index";
import { defineAuth } from "#/configure/services/auth/index";
import { defineIdp } from "#/configure/services/idp/index";
import { defineSecretManager } from "#/configure/services/secrets/index";
import { defineStaticWebSite } from "#/configure/services/staticwebsite/index";
import { db } from "#/configure/services/tailordb/schema";
import { enumConstantsPlugin } from "#/plugin/builtin/enum-constants/index";
import { kyselyTypePlugin } from "#/plugin/builtin/kysely-type/index";
import { PluginManager } from "#/plugin/manager";
import { assertDefined } from "#/utils/assert";
import { getRegisteredWaitPoints, restoreWaitPointRegistry } from "#/utils/wait-point-registry";
import { injectMocks } from "#/vitest/mock";
import {
  defineApplication,
  defineWorkspaceServices,
  loadApplication,
  loadWorkspace,
} from "./application";
import type { BundleCache } from "#/cli/cache/bundle-cache";
import type { OperatorClient } from "#/cli/platform/client";

describe("defineWorkspaceServices", () => {
  test("defines every namespace the workspace declares, including one no application lists", () => {
    const corpAuth = defineAuth("corp-auth", { machineUserAttributes: {}, machineUsers: {} });
    const workspace = loadedWorkspace(
      defineWorkspace({
        db: {
          "customer-db": { files: [] },
          "order-db": { files: [] },
          "ledger-db": { files: [] },
        },
        resolver: {
          "shop-api": { files: [] },
          "backoffice-api": { files: [] },
        },
        auth: { "corp-auth": corpAuth },
        apps: {
          shop: { db: ["customer-db", "order-db"], resolver: ["shop-api"], auth: "corp-auth" },
          backoffice: {
            db: ["customer-db", "order-db"],
            resolver: ["backoffice-api"],
            auth: "corp-auth",
          },
        },
      }),
    );

    const services = defineWorkspaceServices({ workspace });

    expect(services.tailorDBServices.map((service) => service.namespace)).toEqual([
      "customer-db",
      "order-db",
      "ledger-db",
    ]);
    expect(services.externalTailorDBNamespaces).toEqual([]);
    expect(services.resolverServices.map((service) => service.namespace)).toEqual([
      "shop-api",
      "backoffice-api",
    ]);
    expect(services.authServices.map((service) => service.config.name)).toEqual(["corp-auth"]);
    expect(services.settings.path).toBe("/project/tailor.config.ts");
  });

  test("defines one Auth service per auth, each resolving its user profile, and every IdP", async () => {
    // Inside the package, so the table files can resolve `@tailor-platform/sdk`.
    const tmpDir = tempDirForTest(".application-", { parent: import.meta.dirname });
    fs.mkdirSync(path.join(tmpDir, "people"));
    for (const name of ["Employee", "Partner"]) {
      fs.writeFileSync(
        path.join(tmpDir, "people", `${name}.ts`),
        `import { db, unsafeAllowAllGqlPermission, unsafeAllowAllTypePermission } from "@tailor-platform/sdk";
export const table = db
  .table(${JSON.stringify(name)}, { email: db.string().unique() })
  .permission(unsafeAllowAllTypePermission)
  .gqlPermission(unsafeAllowAllGqlPermission);
`,
      );
    }
    const employee = db.table("Employee", { email: db.string().unique() });
    const partner = db.table("Partner", { email: db.string().unique() });
    const corpAuth = defineAuth("corp-auth", {
      userProfile: { type: employee, usernameField: "email" },
      machineUsers: {},
    });
    const partnerAuth = defineAuth("partner-auth", {
      userProfile: { type: partner, usernameField: "email" },
      machineUsers: {},
    });
    const workspace = loadedWorkspace(
      defineWorkspace({
        db: { "people-db": { files: ["./people/*.ts"] } },
        auth: { "corp-auth": corpAuth, "partner-auth": partnerAuth },
        idp: {
          "corp-idp": defineIdp("corp-idp", { clients: ["default"] }),
          "partner-idp": defineIdp("partner-idp", { clients: ["default"] }),
        },
        apps: {},
      }),
      path.join(tmpDir, "tailor.config.ts"),
    );

    const services = defineWorkspaceServices({ workspace });
    for (const authService of services.authServices) {
      await authService.resolveNamespaces();
    }

    expect(
      services.authServices.map((service) => ({
        name: service.config.name,
        userProfile: service.userProfile?.type.name,
        namespace: service.userProfile?.namespace,
      })),
    ).toEqual([
      { name: "corp-auth", userProfile: "Employee", namespace: "people-db" },
      { name: "partner-auth", userProfile: "Partner", namespace: "people-db" },
    ]);
    expect(services.idpServices.map((idp) => idp.name)).toEqual(["corp-idp", "partner-idp"]);
  });

  test("reports an invalid auth of a defineWorkspace() config under its key", () => {
    const invalidAuth = Object.assign(
      defineAuth("corp-auth", { machineUserAttributes: {}, machineUsers: {} }),
      {
        machineUser: {},
      },
    );
    const workspace = loadedWorkspace(
      defineWorkspace({ auth: { "corp-auth": invalidAuth }, apps: {} }),
    );

    expect(() => defineWorkspaceServices({ workspace })).toThrow(
      expect.objectContaining({
        context: expect.objectContaining({
          issues: [{ path: ["auth", "corp-auth"], message: 'Unrecognized key: "machineUser"' }],
        }),
      }),
    );
  });

  test("reports an invalid auth of a defineApp() config where the config writes it", () => {
    const invalidAuth = Object.assign(
      defineAuth("corp-auth", { machineUserAttributes: {}, machineUsers: {} }),
      {
        machineUser: {},
      },
    );
    const workspace = loadedWorkspace(defineApp({ name: "shop", auth: invalidAuth }));

    expect(() => defineWorkspaceServices({ workspace })).toThrow(
      expect.objectContaining({
        context: expect.objectContaining({
          issues: [{ path: ["auth"], message: 'Unrecognized key: "machineUser"' }],
        }),
      }),
    );
  });

  test("reports a user profile table no namespace defines under the auth's key", async () => {
    const user = db.table("User", { email: db.string().unique() });
    const workspace = loadedWorkspace(
      defineWorkspace({
        db: { "customer-db": { files: [] }, "order-db": { files: [] } },
        auth: {
          "corp-auth": defineAuth("corp-auth", {
            userProfile: { type: user, usernameField: "email" },
            machineUsers: {},
          }),
        },
        apps: {},
      }),
    );
    const [authService] = defineWorkspaceServices({ workspace }).authServices;

    await expect(authService!.resolveNamespaces()).rejects.toMatchObject({
      context: {
        issues: [
          {
            path: ["auth", "corp-auth", "userProfile", "type"],
            message: 'Type "User" not found in any TailorDB namespace',
          },
        ],
      },
    });
  });

  test("keeps env overrides apart from the root env", () => {
    const workspace = loadedWorkspace(
      defineWorkspace({
        env: { CHECKOUT_URL: "https://example.com", REGION: "us" },
        resolver: { "shop-api": { files: [], env: { CHECKOUT_URL: "https://shop.example.com" } } },
        executor: { files: [], env: { REGION: "eu" } },
        apps: {},
      }),
    );

    const services = defineWorkspaceServices({ workspace });

    expect(services.env).toEqual({ CHECKOUT_URL: "https://example.com", REGION: "us" });
    expect(services.envOverrides).toEqual({
      resolver: { "shop-api": { CHECKOUT_URL: "https://shop.example.com" } },
      executor: { REGION: "eu" },
      auth: {},
    });
  });

  test("defaults an omitted AI Gateway authNamespace to the only Auth service", () => {
    const workspace = loadedWorkspace(
      defineWorkspace({
        auth: {
          "corp-auth": defineAuth("corp-auth", { machineUserAttributes: {}, machineUsers: {} }),
        },
        aiGateways: [defineAIGateway("assistant", {})],
        apps: {},
      }),
    );

    const services = defineWorkspaceServices({ workspace });

    expect(services.aiGatewayServices[0]?.authNamespace).toBe("corp-auth");
  });

  test("requires an AI Gateway authNamespace when the workspace has several Auth services", () => {
    const workspace = loadedWorkspace(
      defineWorkspace({
        auth: {
          "corp-auth": defineAuth("corp-auth", { machineUserAttributes: {}, machineUsers: {} }),
          "partner-auth": defineAuth("partner-auth", {
            machineUserAttributes: {},
            machineUsers: {},
          }),
        },
        aiGateways: [defineAIGateway("assistant", {})],
        apps: {},
      }),
    );

    expect(() => defineWorkspaceServices({ workspace })).toThrow(
      expect.objectContaining({
        code: "CONFIG_INVALID",
        message:
          "Invalid Tailor config:\n  - aiGateways.0.authNamespace: Several Auth services are configured (corp-auth, partner-auth), so there is none to default to",
        suggestion: 'Set "authNamespace" to one of the Auth services.',
        context: expect.objectContaining({ configKey: "aiGateways", name: "assistant" }),
      }),
    );
  });
});

describe("defineAuth parse wiring", () => {
  test("preserves an explicit userProfile.namespace through AuthConfigSchema.parse", async () => {
    const userType = db.table("User", {
      email: db.string().unique(),
      role: db.string(),
    });

    const config = {
      ...defineConfig({
        name: "testApp",
        // A single TailorDB namespace ("main"). Without the fix the explicit
        // namespace is stripped by parse and auto-resolution rejects "User", which "main" lacks.
        db: { main: { files: [] } },
        auth: defineAuth("my-auth", {
          userProfile: {
            namespace: "external-ns",
            type: userType,
            usernameField: "email",
            attributes: { role: true },
          },
          machineUsers: {
            admin: { attributes: { role: "ADMIN" } },
          },
        }),
      }),
      path: "tailor.config.ts",
    };

    const [authService] = defineApplication({ config }).authServices;
    expect(authService).toBeDefined();

    await authService!.resolveNamespaces();

    expect(authService!.userProfile?.namespace).toBe("external-ns");
  });

  test("accepts defineIdp helper objects when parsing IdP services", () => {
    const idp = defineIdp("my-idp", {
      clients: ["default-client"],
    });

    const config = {
      // oxlint-disable-next-line typescript/no-deprecated -- Verify the deprecated array form still works until it is removed.
      ...defineConfig({
        name: "testApp",
        idp: [idp],
      }),
      path: "tailor.config.ts",
    };

    const application = defineApplication({ config });

    expect(application.idpServices).toHaveLength(1);
    expect(application.idpServices[0]?.name).toBe("my-idp");
  });

  test("accepts a single IdP config instead of an array", () => {
    const idp = defineIdp("my-idp", {
      clients: ["default-client"],
    });

    const config = {
      ...defineConfig({
        name: "testApp",
        idp,
      }),
      path: "tailor.config.ts",
    };

    const application = defineApplication({ config });

    expect(application.idpServices.map((service) => service.name)).toEqual(["my-idp"]);
    expect(application.subgraphs).toContainEqual({ Type: "idp", Name: "my-idp" });
  });

  test("accepts a single external IdP config", () => {
    const config = {
      ...defineConfig({
        name: "testApp",
        idp: { name: "shared-idp", external: true },
      }),
      path: "tailor.config.ts",
    };

    const application = defineApplication({ config });

    expect(application.idpServices).toEqual([]);
    expect(application.subgraphs).toContainEqual({ Type: "idp", Name: "shared-idp" });
  });

  test("accepts defineStaticWebSite helper objects when parsing static websites", () => {
    const website = defineStaticWebSite("my-site", {
      description: "my website",
    });

    const config = {
      ...defineConfig({
        name: "testApp",
        staticWebsites: [website],
      }),
      path: "tailor.config.ts",
    };

    const application = defineApplication({ config });

    expect(application.staticWebsiteServices).toHaveLength(1);
    expect(application.staticWebsiteServices[0]?.name).toBe("my-site");
  });
});

describe("AI Gateway authNamespace default", () => {
  test("defaults an omitted authNamespace to the local auth service's name", () => {
    const auth = defineAuth("my-auth", { machineUserAttributes: {}, machineUsers: {} });
    const aiGateway = defineAIGateway("my-aigateway", {});

    const config = {
      ...defineConfig({ name: "testApp", auth, aiGateways: [aiGateway] }),
      path: "tailor.config.ts",
    };

    const application = defineApplication({ config });

    expect(application.aiGatewayServices[0]?.authNamespace).toBe("my-auth");
  });

  test("defaults an omitted authNamespace to an external auth service's name", () => {
    const aiGateway = defineAIGateway("my-aigateway", {});

    const config = {
      ...defineConfig({
        name: "testApp",
        auth: { name: "shared-auth", external: true },
        aiGateways: [aiGateway],
      }),
      path: "tailor.config.ts",
    };

    const application = defineApplication({ config });

    expect(application.aiGatewayServices[0]?.authNamespace).toBe("shared-auth");
  });

  test("treats an external auth reference carrying machine users as another app's auth", () => {
    const coreAuth = defineAuth("core-auth", {
      machineUserAttributes: {},
      machineUsers: { portal: {} },
    });
    const aiGateway = defineAIGateway("my-aigateway", {});

    const config = {
      ...defineConfig({ name: "portalApp", auth: coreAuth.asExternal(), aiGateways: [aiGateway] }),
      path: "tailor.config.ts",
    };

    const application = defineApplication({ config });

    expect(application.authServices).toEqual([]);
    expect(application.aiGatewayServices[0]?.authNamespace).toBe("core-auth");
  });

  test("keeps an explicit authNamespace even when it differs from the local auth service", () => {
    const auth = defineAuth("my-auth", { machineUserAttributes: {}, machineUsers: {} });
    const aiGateway = defineAIGateway("my-aigateway", { authNamespace: "other-apps-auth" });

    const config = {
      ...defineConfig({ name: "testApp", auth, aiGateways: [aiGateway] }),
      path: "tailor.config.ts",
    };

    const application = defineApplication({ config });

    expect(application.aiGatewayServices[0]?.authNamespace).toBe("other-apps-auth");
  });

  test("throws when authNamespace is omitted and no Auth service is configured", () => {
    const aiGateway = defineAIGateway("my-aigateway", {});

    const config = {
      ...defineConfig({ name: "testApp", aiGateways: [aiGateway] }),
      path: "tailor.config.ts",
    };

    expect(() => defineApplication({ config })).toThrow(
      expect.objectContaining({
        code: "CONFIG_INVALID",
        message:
          "Invalid Tailor config:\n  - aiGateways.0.authNamespace: No Auth service is configured to default to",
        suggestion: 'Define an Auth service, or set "authNamespace" explicitly.',
        context: expect.objectContaining({ configKey: "aiGateways", name: "my-aigateway" }),
      }),
    );
  });

  test("reports secrets without a value as CONFIG_INVALID", () => {
    const config = {
      ...defineConfig({
        name: "testApp",
        secrets: defineSecretManager({
          vault: {
            first: undefined,
            second: "set",
            third: null,
            fourth: { create: undefined },
            fifth: { create: "set" },
          },
        } as never),
      }),
      path: "tailor.config.ts",
    };

    expect(() => defineApplication({ config })).toThrow(
      expect.objectContaining({
        code: "CONFIG_INVALID",
        message:
          "Invalid Tailor config:\n  - secrets.vaults.vault.first: Has no value\n  - secrets.vaults.vault.third: Has no value\n  - secrets.vaults.vault.fourth: Has no value",
        suggestion: expect.stringContaining("ignoreNullishValues: true"),
        context: expect.objectContaining({ configKey: "secrets" }),
      }),
    );
  });

  test("marks secrets declared as { create } as create-only", () => {
    const config = {
      ...defineConfig({
        name: "testApp",
        secrets: defineSecretManager(
          {
            vault: { plain: "value", created: { create: "key" }, missing: { create: undefined } },
          },
          { ignoreNullishValues: true },
        ),
      }),
      path: "tailor.config.ts",
    };

    expect(defineApplication({ config }).secrets).toEqual([
      {
        vaultName: "vault",
        secrets: [
          { name: "plain", value: "value", createOnly: false },
          { name: "created", value: "key", createOnly: true },
          { name: "missing", value: undefined, createOnly: true },
        ],
      },
    ]);
  });

  test("reports a userProfile type no TailorDB namespace defines as CONFIG_INVALID", async () => {
    const userType = db.table("User", { email: db.string().unique() });
    const config = {
      ...defineConfig({
        name: "testApp",
        db: { main: { files: [] }, other: { files: [] } },
        auth: defineAuth("my-auth", {
          userProfile: { type: userType, usernameField: "email" },
          machineUsers: {},
        }),
      }),
      path: "tailor.config.ts",
    };

    await expect(
      defineApplication({ config }).authServices[0]!.resolveNamespaces(),
    ).rejects.toMatchObject({
      code: "CONFIG_INVALID",
      message:
        'Invalid Tailor config:\n  - auth.userProfile.type: Type "User" not found in any TailorDB namespace',
      context: { file: "tailor.config.ts", configKey: "auth", name: "my-auth" },
    });
  });
});

describe("service config validation", () => {
  function defineInvalidApplication(serviceConfig: Record<string, unknown>): unknown {
    const config = {
      ...defineConfig({ name: "testApp", ...serviceConfig }),
      path: "tailor.config.ts",
    };
    try {
      defineApplication({ config });
    } catch (error) {
      return error;
    }
    throw new Error("expected defineApplication to throw");
  }

  test.each([
    {
      configKey: "idp",
      kind: "idp",
      label: "IdP",
      entries: [
        defineIdp("duplicate", { clients: ["client"] }),
        { name: "distinct", external: true },
        { name: "duplicate", external: true },
        defineIdp("duplicate", { clients: ["other-client"] }),
      ],
    },
    {
      configKey: "staticWebsites",
      kind: "staticwebsite",
      label: "static website",
      entries: [
        defineStaticWebSite("duplicate", {}),
        defineStaticWebSite("distinct", {}),
        defineStaticWebSite("duplicate", {}),
        defineStaticWebSite("duplicate", {}),
      ],
    },
    {
      configKey: "aiGateways",
      kind: "aigateway",
      label: "AI Gateway",
      entries: [
        defineAIGateway("duplicate", { authNamespace: "my-auth" }),
        defineAIGateway("distinct", { authNamespace: "my-auth" }),
        defineAIGateway("duplicate", { authNamespace: "my-auth" }),
        defineAIGateway("duplicate", { authNamespace: "my-auth" }),
      ],
    },
  ])(
    "reports all duplicate $configKey entries with their config paths",
    ({ configKey, kind, label, entries }) => {
      const error = defineInvalidApplication({ [configKey]: entries });
      expect(errorToJson(error).error).toMatchObject({
        code: "DEFINITION_NAME_DUPLICATE",
        message: [
          `Duplicate ${label} name "duplicate" found:`,
          `  - tailor.config.ts (path: ${configKey}.0)`,
          `  - tailor.config.ts (path: ${configKey}.2)`,
          `  - tailor.config.ts (path: ${configKey}.3)`,
        ].join("\n"),
        context: {
          kind,
          duplicates: [
            {
              name: "duplicate",
              definitions: [0, 2, 3].map((index) => ({
                file: "tailor.config.ts",
                exportName: "default",
                path: [configKey, index],
              })),
            },
          ],
        },
      });
    },
  );

  describe.each([
    { configKey: "idp", entry: { clients: ["client"] } },
    { configKey: "staticWebsites", entry: {} },
    { configKey: "aiGateways", entry: { authNamespace: "my-auth" } },
  ])("invalid $configKey names", ({ configKey, entry }) => {
    test.each([{}, { name: null }, { name: 123 }])(
      "reports repeated invalid names %j as CONFIG_INVALID",
      (invalidName) => {
        const invalidEntry = { ...entry, ...invalidName };
        const error = defineInvalidApplication({ [configKey]: [invalidEntry, invalidEntry] });
        expect(errorToJson(error).error).toMatchObject({
          code: "CONFIG_INVALID",
          context: {
            file: "tailor.config.ts",
            configKey,
            issues: [
              { path: [configKey, 0, "name"], message: expect.stringContaining("expected string") },
            ],
          },
        });
      },
    );

    test("preserves duplicate entry positions after an invalid name", () => {
      const duplicate = { ...entry, name: "duplicate" };
      const error = defineInvalidApplication({ [configKey]: [entry, duplicate, duplicate] });
      expect(errorToJson(error).error).toMatchObject({
        code: "DEFINITION_NAME_DUPLICATE",
        context: {
          duplicates: [
            {
              name: "duplicate",
              definitions: [{ path: [configKey, 1] }, { path: [configKey, 2] }],
            },
          ],
        },
      });
    });
  });

  test("names the offending auth field when a machine user attribute is not a db field", () => {
    const error = defineInvalidApplication({
      auth: defineAuth("my-auth", {
        machineUserAttributes: { role: { type: "string" } } as never,
      }),
    });

    expect(error).toMatchObject({
      name: "CLIError",
      code: "CONFIG_INVALID",
      message:
        'Invalid config for Auth service "my-auth":\n' +
        "  - auth.machineUserAttributes.role.metadata: Invalid input: expected object, received undefined\n" +
        "  - auth.machineUserAttributes.role.fields: Invalid input: expected record, received undefined",
      context: {
        file: "tailor.config.ts",
        exportName: "default",
        configKey: "auth",
        name: "my-auth",
        issues: [
          {
            path: ["auth", "machineUserAttributes", "role", "metadata"],
            message: "Invalid input: expected object, received undefined",
          },
          {
            path: ["auth", "machineUserAttributes", "role", "fields"],
            message: "Invalid input: expected record, received undefined",
          },
        ],
      },
    });
    expect(getErrorDiagnostics(error as Error).location).toEqual({ file: "tailor.config.ts" });
  });

  test.each([
    {
      label: "an OAuth2 client name",
      serviceConfig: {
        auth: defineAuth("my-auth", {
          machineUserAttributes: {},
          oauth2Clients: { c1: { redirectURIs: ["https://example.com/callback"] } },
        }),
      },
      path: ["auth", "oauth2Clients", "c1"],
    },
    {
      label: "a secret manager vault name",
      serviceConfig: { secrets: defineSecretManager({ My_Vault: { key: "value" } }) },
      path: ["secrets", "vaults", "My_Vault"],
    },
    {
      label: "a secret manager secret name",
      serviceConfig: { secrets: defineSecretManager({ "my-vault": { My_Key: "value" } }) },
      path: ["secrets", "vaults", "my-vault", "My_Key"],
    },
    {
      label: "an AI Gateway authNamespace",
      serviceConfig: {
        aiGateways: [defineAIGateway("my-gateway", { authNamespace: "My_Auth" })],
      },
      path: ["aiGateways", 0, "authNamespace"],
    },
    {
      label: "an Auth service name",
      serviceConfig: { auth: defineAuth("Main_Auth", { machineUserAttributes: {} }) },
      path: ["auth", "name"],
    },
    ...(
      [
        {
          kind: "OIDC",
          name: "Google_OIDC",
          clientID: "client-id",
          clientSecret: { vaultName: "my-vault", secretKey: "client-secret" },
          providerURL: "https://accounts.example.com",
        },
        { kind: "SAML", name: "Okta_SAML", metadataURL: "https://idp.example.com/metadata" },
        {
          kind: "IDToken",
          name: "Firebase_Token",
          providerURL: "https://idp.example.com",
          clientID: "client-id",
        },
        { kind: "BuiltInIdP", name: "Builtin_IdP", namespace: "my-idp", clientName: "default" },
      ] as const
    ).map((idProvider) => ({
      label: `an Auth ${idProvider.kind} identity provider name`,
      serviceConfig: { auth: defineAuth("my-auth", { machineUserAttributes: {}, idProvider }) },
      path: ["auth", "idProvider", "name"],
    })),
    {
      label: "a machine user name",
      serviceConfig: {
        auth: defineAuth("my-auth", { machineUserAttributes: {}, machineUsers: { Admin: {} } }),
      },
      path: ["auth", "machineUsers", "Admin"],
    },
    {
      label: "an Auth connection name",
      serviceConfig: {
        auth: defineAuth("my-auth", {
          machineUserAttributes: {},
          connections: {
            google_oauth: {
              type: "oauth2",
              providerUrl: "https://accounts.example.com",
              issuerUrl: "https://accounts.example.com",
              clientId: "client-id",
              clientSecret: "client-secret",
            },
          },
        }),
      },
      path: ["auth", "connections", "google_oauth"],
    },
    {
      label: "an IdP name",
      serviceConfig: { idp: [defineIdp("Main_IdP", { clients: ["default"] })] },
      path: ["idp", 0, "name"],
    },
    {
      label: "a static website name",
      serviceConfig: { staticWebsites: [defineStaticWebSite("My_Site", {})] },
      path: ["staticWebsites", 0, "name"],
    },
  ])("names $label the platform rejects", ({ serviceConfig, path }) => {
    const error = defineInvalidApplication(serviceConfig);

    expect(error).toMatchObject({
      code: "CONFIG_INVALID",
      context: {
        issues: [
          {
            path,
            message:
              "must be 3-63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit",
          },
        ],
      },
    });
  });

  test("keeps the auth message for setting both userProfile and machineUserAttributes", () => {
    const userType = db.table("User", { email: db.string().unique() });
    const error = defineInvalidApplication({
      auth: defineAuth("my-auth", {
        userProfile: { type: userType, usernameField: "email" },
        machineUserAttributes: { role: db.string() },
      } as never),
    });

    expect(error).toMatchObject({
      context: {
        issues: [
          {
            path: ["auth"],
            message: "Specify either `userProfile` or `machineUserAttributes`, not both.",
          },
        ],
      },
    });
  });

  test("reports only an unknown auth key next to a valid userProfile", () => {
    const userType = db.table("User", { email: db.string().unique() });
    const error = defineInvalidApplication({
      auth: {
        ...defineAuth("my-auth", { userProfile: { type: userType, usernameField: "email" } }),
        machineUser: {},
      },
    });

    expect(error).toMatchObject({
      context: { issues: [{ path: ["auth"], message: 'Unrecognized key: "machineUser"' }] },
    });
  });

  test("reports an unknown auth idProvider kind with the accepted kinds", () => {
    const error = defineInvalidApplication({
      auth: defineAuth("my-auth", {
        machineUserAttributes: {},
        idProvider: { kind: "OAuth", name: "provider" },
      } as never),
    });

    expect(error).toMatchObject({
      context: {
        issues: [
          {
            path: ["auth", "idProvider", "kind"],
            message:
              "Invalid discriminator value. Expected 'OIDC' | 'SAML' | 'IDToken' | 'BuiltInIdP'",
          },
        ],
      },
    });
  });

  test("reports every invalid auth field when both machine user settings are wrong", () => {
    const error = defineInvalidApplication({
      auth: defineAuth("my-auth", {
        machineUserAttributes: { role: { type: "string" } },
        machineUsers: { admin: { attributes: { role: 1 } } },
      } as never),
    });

    expect(error).toMatchObject({
      context: {
        issues: [
          {
            path: ["auth", "machineUsers", "admin", "attributes", "role"],
            message: "Invalid input: expected string | boolean | array",
          },
          {
            path: ["auth", "machineUserAttributes", "role", "metadata"],
            message: "Invalid input: expected object, received undefined",
          },
          {
            path: ["auth", "machineUserAttributes", "role", "fields"],
            message: "Invalid input: expected record, received undefined",
          },
        ],
      },
    });
  });

  test.each([
    {
      serviceConfig: { db: { main: { files: "tailordb/*.ts" } } },
      heading: 'TailorDB service "main"',
      configKey: "db",
      name: "main",
      path: ["db", "main", "files"],
    },
    {
      serviceConfig: {
        resolver: {
          main: {
            files: [],
            defaultPermission: [{ conditions: [[{ user: "role" }, "=", "BANNED"]], permit: false }],
          },
        },
      },
      heading: 'resolver namespace "main"',
      configKey: "resolver",
      name: "main",
      path: ["resolver", "main", "defaultPermission"],
    },
    {
      serviceConfig: {
        idp: [
          defineIdp("other-idp", { clients: ["default"] }),
          { ...defineIdp("my-idp", { clients: ["default"] }), clients: "default" },
        ],
      },
      heading: 'IdP "my-idp"',
      configKey: "idp",
      name: "my-idp",
      path: ["idp", 1, "clients"],
    },
    {
      serviceConfig: {
        idp: { ...defineIdp("my-idp", { clients: ["default"] }), clients: "default" },
      },
      heading: 'IdP "my-idp"',
      configKey: "idp",
      name: "my-idp",
      path: ["idp", "clients"],
    },
    {
      serviceConfig: {
        staticWebsites: [{ ...defineStaticWebSite("my-site", {}), customDomains: "example.com" }],
      },
      heading: 'static website "my-site"',
      configKey: "staticWebsites",
      name: "my-site",
      path: ["staticWebsites", 0, "customDomains"],
    },
    {
      serviceConfig: { aiGateways: [defineAIGateway("my-gateway", { cors: "*" } as never)] },
      heading: 'AI Gateway "my-gateway"',
      configKey: "aiGateways",
      name: "my-gateway",
      path: ["aiGateways", 0, "cors"],
    },
    {
      serviceConfig: { secrets: defineSecretManager({ "my-vault": { key: 1 } } as never) },
      heading: "secret manager",
      configKey: "secrets",
      name: undefined,
      path: ["secrets", "vaults", "my-vault", "key"],
    },
  ])(
    "reports an invalid $configKey config as CONFIG_INVALID",
    ({ serviceConfig, heading, configKey, name, path }) => {
      const error = defineInvalidApplication(serviceConfig) as Error;
      const expectedStart = `Invalid config for ${heading}:\n  - ${path.join(".")}: `;

      expect(error.message.slice(0, expectedStart.length)).toBe(expectedStart);
      expect(error).toMatchObject({
        code: "CONFIG_INVALID",
        context: { file: "tailor.config.ts", configKey, name, issues: [{ path }] },
      });
    },
  );
});

describe("loadApplication wait point key check", () => {
  // The registry is process-wide, so the key this fixture declares would
  // otherwise reach the check another test file runs.
  const mark = getRegisteredWaitPoints().length;

  afterEach(() => {
    restoreWaitPointRegistry(mark);
  });

  test("rejects a key declared only by an executor, with no workflow files to load", async () => {
    // Place the fixture inside the SDK package so its dynamic import can
    // resolve `@tailor-platform/sdk` through the workspace node_modules tree.
    const tmpDir = tempDirForTest(".application-", { parent: import.meta.dirname });
    const executorFile = path.join(tmpDir, "executor.ts");
    fs.writeFileSync(
      executorFile,
      `
import { createExecutor, createWaitPoint, incomingWebhookTrigger } from "@tailor-platform/sdk";

export const review = createWaitPoint("needsReview");

export default createExecutor({
  name: "webhook-executor",
  trigger: incomingWebhookTrigger({ response: () => ({}) }),
  operation: { kind: "function", body: () => {} },
});
`,
    );

    const config = {
      ...defineConfig({
        name: "testApp",
        executor: { files: [executorFile] },
      }),
      path: path.join(tmpDir, "tailor.config.ts"),
    };

    await expect(loadApplication({ config })).rejects.toMatchObject({
      code: "WORKFLOW_WAIT_POINT_KEY_INVALID",
      message: expect.stringMatching(/Invalid wait point key "needsReview"/),
      context: { failures: [expect.stringMatching(/Invalid wait point key "needsReview"/)] },
    });
  });
});

describe("loadApplication static website env resolution", () => {
  function makeClient(url: string): OperatorClient {
    return mockOperatorClient({ getStaticWebsite: { staticwebsite: { url } } });
  }

  test("resolves a name:url placeholder before bundling a workflow job", async () => {
    const tmpDir = tempDirForTest(".application-", { parent: import.meta.dirname });
    const workflowFile = path.join(tmpDir, "workflow.ts");
    fs.writeFileSync(
      workflowFile,
      `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: (_input: undefined, { env }) => ({ siteUrl: env.siteUrl }),
});

export default createWorkflow({ name: "main-workflow", mainJob });
`,
    );

    const website = defineStaticWebSite("my-site", { description: "my website" });
    const config = {
      ...defineConfig({
        name: "testApp",
        staticWebsites: [website],
        workflow: { files: [workflowFile] },
        env: { siteUrl: website.url },
      }),
      path: path.join(tmpDir, "tailor.config.ts"),
    };

    const { application, workflowBuildResult } = await loadApplication({
      config,
      client: makeClient("https://site.example.com"),
      workspaceId: "ws-1",
    });

    expect(application.env.siteUrl).toBe("https://site.example.com");
    const bundledCode = [...(workflowBuildResult?.bundledCode.values() ?? [])].join("\n");
    expect(bundledCode).toContain("https://site.example.com");
    expect(bundledCode).not.toContain("my-site:url");
  });

  test("keeps env unresolved without a client, e.g. --build-only", async () => {
    const website = defineStaticWebSite("my-site", { description: "my website" });
    const config = {
      ...defineConfig({
        name: "testApp",
        staticWebsites: [website],
        env: { siteUrl: website.url },
      }),
      path: "tailor.config.ts",
    };

    const { application } = await loadApplication({ config });

    expect(application.env.siteUrl).toBe("my-site:url");
  });

  test("keeps the placeholder with a warning when the site is created later in the same deploy run", async () => {
    const client = mockOperatorClient({
      getStaticWebsite: () => Promise.reject(new ConnectError("not found", Code.NotFound)),
    });

    const config = {
      ...defineConfig({
        name: "testApp",
        env: { siteUrl: "sibling-site:url" },
      }),
      path: "tailor.config.ts",
    };

    const { application } = await loadApplication({
      config,
      client,
      workspaceId: "ws-1",
      expectedLocalStaticWebsiteNames: new Set(["sibling-site"]),
    });

    expect(application.env.siteUrl).toBe("sibling-site:url");
  });

  test("fails instead of shipping an unresolved placeholder when the lookup fails unexpectedly", async () => {
    const error = new ConnectError("service unavailable", Code.Unavailable);
    const client = mockOperatorClient({
      getStaticWebsite: () => Promise.reject(error),
    });

    const config = {
      ...defineConfig({
        name: "testApp",
        env: { siteUrl: "my-site:url" },
      }),
      path: "tailor.config.ts",
    };

    await expect(loadApplication({ config, client, workspaceId: "ws-1" })).rejects.toThrow(error);
  });
});

describe("loadApplication previous reuse", () => {
  test("rebundles the functions that embed env, reusing everything else", async () => {
    const tmpDir = tempDirForTest(".application-", { parent: import.meta.dirname });
    const workflowFile = path.join(tmpDir, "workflow.ts");
    fs.writeFileSync(
      workflowFile,
      `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: (_input: undefined, { env }) => ({ siteUrl: env.siteUrl }),
});

export default createWorkflow({ name: "main-workflow", mainJob });
`,
    );
    const executorFile = path.join(tmpDir, "executor.ts");
    fs.writeFileSync(
      executorFile,
      `
import { createExecutor, incomingWebhookTrigger } from "@tailor-platform/sdk";

export default createExecutor({
  name: "webhook-executor",
  trigger: incomingWebhookTrigger({ response: () => ({}) }),
  operation: { kind: "function", body: ({ env }) => console.log(env.siteUrl) },
});
`,
    );
    const resolverFile = path.join(tmpDir, "resolver.ts");
    fs.writeFileSync(
      resolverFile,
      `
import { createResolver, t } from "@tailor-platform/sdk";

export default createResolver({
  name: "site",
  operation: "query",
  permission: "allowAnonymous",
  body: ({ env }) => env.siteUrl,
  output: t.string(),
});
`,
    );

    const website = defineStaticWebSite("my-site", { description: "my website" });
    const config = {
      ...defineConfig({
        name: "testApp",
        staticWebsites: [website],
        resolver: { main: { files: [resolverFile] } },
        workflow: { files: [workflowFile] },
        executor: { files: [executorFile] },
        env: { siteUrl: website.url },
      }),
      path: path.join(tmpDir, "tailor.config.ts"),
    };

    const notFoundClient = mockOperatorClient({
      getStaticWebsite: () => Promise.reject(new ConnectError("not found", Code.NotFound)),
    });

    const first = await loadApplication({
      config,
      client: notFoundClient,
      workspaceId: "ws-1",
      expectedLocalStaticWebsiteNames: new Set(["my-site"]),
    });
    expect(first.application.env.siteUrl).toBe("my-site:url");

    const resolvedClient = mockOperatorClient({
      getStaticWebsite: { staticwebsite: { url: "https://site.example.com" } },
    });

    const second = await loadApplication({
      config,
      client: resolvedClient,
      workspaceId: "ws-1",
      previous: first,
    });

    // env re-resolved, and each function that embeds it rebuilt with the real URL.
    expect(second.application.env.siteUrl).toBe("https://site.example.com");
    for (const code of [
      second.bundledScripts.resolvers.get("main:site"),
      second.bundledScripts.executors.get("webhook-executor"),
      second.bundledScripts.workflowJobs.get("main-job"),
    ]) {
      expect(code).toContain("https://site.example.com");
      expect(code).not.toContain("my-site:url");
    }

    // Config parsing, TailorDB loading, and service definitions are reused too.
    expect(second.application.executorService).toBe(first.application.executorService);
    expect(second.application.tailorDBServices).toBe(first.application.tailorDBServices);
    expect(second.reusableBuildState).toBe(first.reusableBuildState);
  });

  test("bundles through the bundle cache each load passes", async () => {
    const tmpDir = tempDirForTest(".application-", { parent: import.meta.dirname });
    const workflowFile = path.join(tmpDir, "workflow.ts");
    fs.writeFileSync(
      workflowFile,
      `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

export const mainJob = createWorkflowJob({ name: "main-job", body: () => "done" });

export default createWorkflow({ name: "main-workflow", mainJob });
`,
    );
    const executorFile = path.join(tmpDir, "executor.ts");
    fs.writeFileSync(
      executorFile,
      `
import { createExecutor, incomingWebhookTrigger } from "@tailor-platform/sdk";

export default createExecutor({
  name: "webhook-executor",
  trigger: incomingWebhookTrigger({ response: () => ({}) }),
  operation: { kind: "function", body: () => {} },
});
`,
    );
    const config = {
      ...defineConfig({
        name: "testApp",
        workflow: { files: [workflowFile] },
        executor: { files: [executorFile] },
      }),
      path: path.join(tmpDir, "tailor.config.ts"),
    };
    const firstCache = recordingBundleCache();
    const reloadCache = recordingBundleCache();

    const first = await loadApplication({ config, bundleCache: firstCache.cache });
    await loadApplication({ config, bundleCache: reloadCache.cache, previous: first });

    expect(firstCache.saved).toEqual(["executor:webhook-executor", "workflow-job:main-job"]);
    expect(reloadCache.saved).toEqual(["executor:webhook-executor", "workflow-job:main-job"]);
  });

  test("does not repeat the warning about executor patterns that match no file", async () => {
    using _logger = silenceLogger("warn");
    const tmpDir = tempDirForTest(".application-", { parent: import.meta.dirname });
    const config = {
      ...defineConfig({ name: "testApp", executor: { files: ["./executors/*.ts"] } }),
      path: path.join(tmpDir, "tailor.config.ts"),
    };

    const { warnings } = await collectWarnings(async () => {
      const first = await loadApplication({ config });
      await loadApplication({ config, previous: first });
    });

    expect(warnings.filter(({ type }) => type === "serviceFilesNotFound")).toHaveLength(1);
  });

  test("rebundles with the bundle settings of the first load", async () => {
    const tmpDir = tempDirForTest(".application-", { parent: import.meta.dirname });
    const libDir = path.join(tmpDir, "node_modules", "application-buffer-lib");
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(libDir, "package.json"),
      JSON.stringify({ name: "application-buffer-lib", type: "module", main: "index.js" }),
    );
    fs.writeFileSync(
      path.join(libDir, "index.js"),
      `export const encode = (value) => Buffer.from(value).toString("base64");\n`,
    );
    const workflowFile = path.join(tmpDir, "workflow.ts");
    fs.writeFileSync(
      workflowFile,
      `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
import { encode } from "application-buffer-lib";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: () => {
    unknownGlobalMarker;
    return {
      encoded: encode("value"),
      dateDefault: globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT,
      kyselyTemporal: globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_KYSELY_TEMPORAL,
    };
  },
});

export default createWorkflow({ name: "main-workflow", mainJob });
`,
    );
    const config = {
      ...defineConfig({
        name: "testApp",
        workflow: { files: [workflowFile] },
        defaultDateRepresentation: "temporal",
        buildOptions: {
          inlineSourcemap: true,
          inlineSourcemapProjectSources: { exclude: ["workflow.ts"] },
          treeshake: { unknownGlobalSideEffects: true },
          allowedRuntimeGlobals: { "application-buffer-lib": ["Buffer"] },
        },
      }),
      path: path.join(tmpDir, "tailor.config.ts"),
    };
    const pluginManager = new PluginManager(
      definePlugins(kyselyTypePlugin({ distPath: "./db.ts", temporal: true })),
    );

    const first = await loadApplication({ config, pluginManager });
    const reloaded = await loadApplication({ config, pluginManager, previous: first });

    const firstBundle = first.workflowBuildResult?.bundledCode.get("main-job");
    expect(firstBundle).toContain("unknownGlobalMarker");
    expect(reloaded.workflowBuildResult?.bundledCode.get("main-job")).toBe(firstBundle);
  });
});

function recordingBundleCache() {
  const saved: string[] = [];
  const cache: BundleCache = {
    tryRestore: () => undefined,
    save: (params) => {
      saved.push(`${params.kind}:${params.name}`);
    },
  };
  return { cache, saved };
}

describe("loadApplication kysely temporal", () => {
  const GATE = "__TAILOR_PLATFORM_BUNDLE_KYSELY_TEMPORAL";
  let tmpDir: string | undefined;

  afterEach(() => {
    tmpDir = undefined;
  });

  interface BundledExecutorOptions {
    temporal?: boolean;
  }

  async function bundledExecutor(options: BundledExecutorOptions): Promise<string> {
    tmpDir ??= tempDirForTest(".application-", { parent: import.meta.dirname });
    const executorFile = path.join(tmpDir, "executor.ts");
    fs.writeFileSync(
      executorFile,
      `
import { createExecutor, incomingWebhookTrigger } from "@tailor-platform/sdk";

const temporal = globalThis.process?.env.${GATE} === "true";

export default createExecutor({
  name: "webhook-executor",
  trigger: incomingWebhookTrigger({ response: () => ({}) }),
  operation: { kind: "function", body: () => temporal },
});
`,
    );
    const config = {
      ...defineConfig({ name: "testApp", executor: { files: [executorFile] } }),
      path: path.join(tmpDir, "tailor.config.ts"),
    };
    const { bundledScripts } = await loadApplication({
      config,
      pluginManager: new PluginManager(
        definePlugins(kyselyTypePlugin({ distPath: "./db.ts", ...options })),
      ),
    });
    return [...bundledScripts.executors.values()].join("\n");
  }

  test("bundles getDB of @tailor-platform/sdk/plugin/kysely-type/db with the plugin's temporal option", async () => {
    const tmpDir = tempDirForTest(".application-", { parent: import.meta.dirname });
    const executorFile = path.join(tmpDir, "executor.ts");
    fs.writeFileSync(
      executorFile,
      `
import { createExecutor, incomingWebhookTrigger } from "@tailor-platform/sdk";
import { getDB } from "@tailor-platform/sdk/plugin/kysely-type/db";

export default createExecutor({
  name: "webhook-executor",
  trigger: incomingWebhookTrigger({ response: () => ({}) }),
  operation: { kind: "function", body: () => getDB },
});
`,
    );
    const config = {
      ...defineConfig({ name: "testApp", executor: { files: [executorFile] } }),
      path: path.join(tmpDir, "tailor.config.ts"),
    };
    const bundle = async (temporal: boolean) =>
      [
        ...(
          await loadApplication({
            config,
            pluginManager: new PluginManager(
              definePlugins(kyselyTypePlugin({ distPath: "./db.ts", temporal })),
            ),
          })
        ).bundledScripts.executors.values(),
      ].join("\n");

    const withTemporal = await bundle(true);
    const withoutTemporal = await bundle(false);

    expect(withTemporal).not.toContain(GATE);
    expect(withTemporal).toMatch(/temporal:\s*(?:true|!0)/);
    expect(withoutTemporal).not.toContain(GATE);
    expect(withoutTemporal).toMatch(/temporal:\s*(?:false|!1)/);
  });

  test("bundles decimal.js into getDB only when the plugin's decimal option is on", async () => {
    const tmpDir = tempDirForTest(".application-", { parent: import.meta.dirname });
    const executorFile = path.join(tmpDir, "executor.ts");
    fs.writeFileSync(
      executorFile,
      `
import { createExecutor, incomingWebhookTrigger } from "@tailor-platform/sdk";
import { getDB } from "@tailor-platform/sdk/plugin/kysely-type/db";

export default createExecutor({
  name: "webhook-executor",
  trigger: incomingWebhookTrigger({ response: () => ({}) }),
  operation: { kind: "function", body: () => getDB },
});
`,
    );
    const config = {
      ...defineConfig({ name: "testApp", executor: { files: [executorFile] } }),
      path: path.join(tmpDir, "tailor.config.ts"),
    };
    const bundle = async (decimal: boolean) =>
      [
        ...(
          await loadApplication({
            config,
            pluginManager: new PluginManager(
              definePlugins(kyselyTypePlugin({ distPath: "./db.ts", decimal })),
            ),
          })
        ).bundledScripts.executors.values(),
      ].join("\n");

    const withDecimal = await bundle(true);
    const withoutDecimal = await bundle(false);

    expect(withDecimal).toContain("[DecimalError]");
    expect(withoutDecimal).not.toContain("[DecimalError]");
  });

  test("folds the gate to follow the plugin's temporal option in what it bundles", async () => {
    const withTemporal = await bundledExecutor({ temporal: true });
    const withoutTemporal = await bundledExecutor({});

    expect(withTemporal).not.toContain(GATE);
    expect(withTemporal).toMatch(/=>\s*(?:true|!0)/);
    expect(withoutTemporal).not.toContain(GATE);
    expect(withoutTemporal).toMatch(/=>\s*(?:false|!1)/);
  });
});

describe("loadApplication source text in inline sourcemaps", () => {
  const INSTALLED_MARKER = "APPLICATION_INSTALLED_LIB_SOURCE";
  function embeddedSourceText(code: string): string {
    const traceMap = extractInlineSourcemap(code);
    if (!traceMap) throw new Error("Expected the bundle to carry an inline sourcemap");
    return (traceMap.sourcesContent ?? []).filter((text) => text != null).join("\n");
  }

  function projectSources(code: string): string[] {
    const traceMap = extractInlineSourcemap(code);
    if (!traceMap) throw new Error("Expected the bundle to carry an inline sourcemap");
    return traceMap.sources.flatMap((source) =>
      source?.includes("/.application-") && !source.includes("/node_modules/")
        ? [source.replace(/^.*\/\.application-[^/]*\//, "")]
        : [],
    );
  }

  async function loadBundles(inlineSourcemapDependencySources: boolean | undefined) {
    const tmpDir = tempDirForTest(".application-", { parent: import.meta.dirname });
    const libDir = path.join(tmpDir, "node_modules", "application-sourcemap-lib");
    fs.mkdirSync(libDir, { recursive: true });
    fs.writeFileSync(
      path.join(libDir, "package.json"),
      JSON.stringify({ name: "application-sourcemap-lib", type: "module", main: "index.js" }),
    );
    fs.writeFileSync(
      path.join(libDir, "index.js"),
      `export const marker = () => "${INSTALLED_MARKER}";\n`,
    );
    fs.mkdirSync(path.join(tmpDir, "generated"));
    fs.writeFileSync(
      path.join(tmpDir, "generated/db.ts"),
      `const createGetDB = () => (name: string) => name.toLowerCase();\nexport const getDB = createGetDB();\n`,
    );
    fs.writeFileSync(
      path.join(tmpDir, "generated/enums.ts"),
      `export const Status = { open: "OPEN", closed: "CLOSED" } as const;\n`,
    );
    const workflowFile = path.join(tmpDir, "workflow.ts");
    fs.writeFileSync(
      workflowFile,
      `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
import { marker } from "application-sourcemap-lib";
import { getDB } from "./generated/db";
import { Status } from "./generated/enums";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: () => ({ value: marker() + getDB(JSON.stringify(Status)) }),
});

export default createWorkflow({ name: "main-workflow", mainJob });
`,
    );
    const executorFile = path.join(tmpDir, "executor.ts");
    fs.writeFileSync(
      executorFile,
      `
import { createExecutor, incomingWebhookTrigger } from "@tailor-platform/sdk";
import { marker } from "application-sourcemap-lib";
import { getDB } from "./generated/db";
import { Status } from "./generated/enums";

export default createExecutor({
  name: "webhook-executor",
  trigger: incomingWebhookTrigger({ response: () => ({}) }),
  operation: { kind: "function", body: () => { console.log(marker(), getDB(JSON.stringify(Status))); } },
});
`,
    );
    const resolverFile = path.join(tmpDir, "resolver.ts");
    fs.writeFileSync(
      resolverFile,
      `
import { createResolver, t } from "@tailor-platform/sdk";
import { marker } from "application-sourcemap-lib";
import { getDB } from "./generated/db";
import { Status } from "./generated/enums";

export default createResolver({
  name: "marker",
  operation: "query",
  body: () => marker() + getDB(JSON.stringify(Status)),
  output: t.string(),
});
`,
    );
    const config = {
      ...defineConfig({
        name: "testApp",
        resolver: { main: { files: [resolverFile] } },
        workflow: { files: [workflowFile] },
        executor: { files: [executorFile] },
        buildOptions: { inlineSourcemapDependencySources },
      }),
      path: path.join(tmpDir, "tailor.config.ts"),
    };

    const pluginManager = new PluginManager(
      definePlugins(
        kyselyTypePlugin({ distPath: "./generated/db.ts" }),
        enumConstantsPlugin({ distPath: "./generated/enums.ts" }),
      ),
    );
    const first = await loadApplication({ config, pluginManager });
    const second = await loadApplication({ config, pluginManager, previous: first });
    return {
      resolver: [...first.bundledScripts.resolvers.values()].join("\n"),
      executor: [...first.bundledScripts.executors.values()].join("\n"),
      workflowJob: [...(first.workflowBuildResult?.bundledCode.values() ?? [])].join("\n"),
      rebundledWorkflowJob: [...(second.workflowBuildResult?.bundledCode.values() ?? [])].join(
        "\n",
      ),
    };
  }

  test("leaves out the source text of installed packages by default", async () => {
    const bundles = await loadBundles(undefined);

    expect(embeddedSourceText(bundles.resolver)).not.toContain(INSTALLED_MARKER);
    expect(embeddedSourceText(bundles.executor)).not.toContain(INSTALLED_MARKER);
    expect(embeddedSourceText(bundles.workflowJob)).not.toContain(INSTALLED_MARKER);
    expect(embeddedSourceText(bundles.rebundledWorkflowJob)).not.toContain(INSTALLED_MARKER);
  });

  test("embeds the source text of installed packages when buildOptions asks for it", async () => {
    const bundles = await loadBundles(true);

    expect(embeddedSourceText(bundles.resolver)).toContain(INSTALLED_MARKER);
    expect(embeddedSourceText(bundles.executor)).toContain(INSTALLED_MARKER);
    expect(embeddedSourceText(bundles.workflowJob)).toContain(INSTALLED_MARKER);
    expect(embeddedSourceText(bundles.rebundledWorkflowJob)).toContain(INSTALLED_MARKER);
  });

  test("leaves the files that kyselyTypePlugin and enumConstantsPlugin generate out of the sourcemap", async () => {
    const bundles = await loadBundles(undefined);

    expect(Object.values(bundles).map(projectSources)).toEqual([
      ["resolver.ts"],
      ["executor.ts"],
      ["workflow.ts"],
      ["workflow.ts"],
    ]);
  });
});

describe("loadApplication workflow start rewriting", () => {
  function workflowConfig(callerBody: string) {
    const tmpDir = tempDirForTest(".application-", { parent: import.meta.dirname });
    fs.writeFileSync(
      path.join(tmpDir, "sync.ts"),
      `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

const defineSync = (mainJob: typeof syncStep) =>
  createWorkflow({ name: "sync-gl-balances", mainJob });
export const syncStep = createWorkflowJob({ name: "sync-step", body: async () => "synced" });
export default defineSync(syncStep);
`,
    );
    fs.writeFileSync(
      path.join(tmpDir, "caller.ts"),
      `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
import syncWorkflow from "./sync";

export const callerJob = createWorkflowJob({
  name: "caller-job",
  body: async () => ${callerBody},
});
export default createWorkflow({ name: "caller-workflow", mainJob: callerJob });
`,
    );
    return {
      ...defineConfig({ name: "testApp", workflow: { files: ["sync.ts", "caller.ts"] } }),
      path: path.join(tmpDir, "tailor.config.ts"),
    };
  }

  test("rewrites .start() on a default-exported workflow created through a helper function", async () => {
    const config = workflowConfig("await syncWorkflow.start({})");

    const { workflowBuildResult } = await loadApplication({ config });

    expect(workflowBuildResult?.bundledCode.get("caller-job")).toMatch(
      /startWorkflow\([`'"]sync-gl-balances/,
    );
  });

  test("stops at a string invoker when the config has no Auth service", async () => {
    const config = workflowConfig('await syncWorkflow.start({}, { invoker: "admin" })');

    await expect(loadApplication({ config })).rejects.toMatchObject({
      code: "WORKFLOW_START_INVOKER_AUTH_REQUIRED",
    });
  });
});

async function runHook(dir: string, code: string | undefined): Promise<unknown> {
  const main = await importBundleMain({ dir, code: assertDefined(code, "hook bundle missing") });
  return main({ claims: {}, idpConfigName: "idp" });
}

describe("loadApplication before-login hook", () => {
  let tmpDir: string | undefined;

  async function writeConfig() {
    tmpDir = tempDirForTest(".application-", { parent: import.meta.dirname });
    const configFile = path.join(tmpDir, "tailor.config.ts");
    fs.writeFileSync(
      configFile,
      `
import { db, defineAuth, defineConfig, defineStaticWebSite } from "@tailor-platform/sdk";

const site = defineStaticWebSite("shop-site", { description: "shop" });

export default defineConfig({
  name: "shop",
  env: { region: "jp", siteUrl: site.url },
  staticWebsites: [site],
  auth: defineAuth("shop-auth", {
    machineUserAttributes: { role: db.string() },
    machineUsers: { admin: { attributes: { role: "ADMIN" } } },
    hooks: {
      beforeLogin: { handler: async ({ env }) => ({ hook: "shop-auth", env }), invoker: "admin" },
    },
  }),
});
`,
    );
    return (await loadConfig(configFile)).config;
  }

  test("bundles the Auth service's hook with the config's env", async () => {
    const config = await writeConfig();

    const { bundledScripts } = await loadApplication({ config });

    await expect(
      runHook(tmpDir!, bundledScripts.authHooks.get("auth-hook--shop-auth--before-login")),
    ).resolves.toEqual({ hook: "shop-auth", env: { region: "jp", siteUrl: "shop-site:url" } });
  });

  test("rebundles the hook with the URL a reload resolves", async () => {
    const config = await writeConfig();
    const first = await loadApplication({
      config,
      client: mockOperatorClient({
        getStaticWebsite: () => Promise.reject(new ConnectError("not found", Code.NotFound)),
      }),
      workspaceId: "ws-1",
    });

    const second = await loadApplication({
      config,
      client: mockOperatorClient({
        getStaticWebsite: { staticwebsite: { url: "https://shop.example.com" } },
      }),
      workspaceId: "ws-1",
      previous: first,
    });

    await expect(
      runHook(tmpDir!, second.bundledScripts.authHooks.get("auth-hook--shop-auth--before-login")),
    ).resolves.toEqual({
      hook: "shop-auth",
      env: { region: "jp", siteUrl: "https://shop.example.com" },
    });
  });
});

describe("loadWorkspace", () => {
  let tmpDir: string | undefined;

  async function writeWorkspace(kind: "workspace-config" | "app-config" = "workspace-config") {
    tmpDir = tempDirForTest(".application-", { parent: import.meta.dirname });
    fs.writeFileSync(
      path.join(tmpDir, "workflow.ts"),
      `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: (_input: undefined, { env }) => env,
});

export default createWorkflow({ name: "main-workflow", mainJob });
`,
    );
    fs.writeFileSync(
      path.join(tmpDir, "resolver.ts"),
      `
import { createResolver, t } from "@tailor-platform/sdk";

export default createResolver({
  name: "read-env",
  operation: "query",
  permission: "allowAnonymous",
  body: ({ env }) => JSON.stringify(env),
  output: t.string(),
});
`,
    );
    fs.writeFileSync(
      path.join(tmpDir, "executor.ts"),
      `
import { createExecutor, incomingWebhookTrigger } from "@tailor-platform/sdk";

export default createExecutor({
  name: "read-env",
  trigger: incomingWebhookTrigger({ response: () => ({}) }),
  operation: { kind: "function", body: ({ env }) => JSON.stringify(env) },
});
`,
    );
    const auth = (name: string, tier: string) => `{
      ...defineAuth(${JSON.stringify(name)}, {
        machineUserAttributes: { role: db.string() },
        machineUsers: { admin: { attributes: { role: "ADMIN" } } },
        hooks: {
          beforeLogin: {
            handler: async ({ env }) => ({ hook: ${JSON.stringify(name)}, env }),
            invoker: "admin",
          },
        },
      }),
      env: { tier: ${JSON.stringify(tier)} },
    }`;
    const workspace =
      kind === "workspace-config"
        ? `{
  env: { region: "jp-region", tier: "root-tier", siteUrl: site.url },
  staticWebsites: [site],
  workflow: { files: ["./workflow.ts"], env: { tier: "workflow-tier" } },
  resolver: {
    "shop-api": { files: ["./resolver.ts"], env: { tier: "resolver-tier" } },
    "admin-api": { files: ["./resolver.ts"] },
  },
  executor: { files: ["./executor.ts"], env: { tier: "executor-tier" } },
  auth: {
    "shop-auth": ${auth("shop-auth", "shop-auth-tier")},
    "admin-auth": ${auth("admin-auth", "admin-auth-tier")},
  },
  apps: { shop: { resolver: ["shop-api"], auth: "shop-auth" } },
}`
        : `{
  name: "shop",
  env: { region: "jp-region", tier: "root-tier", siteUrl: site.url },
  staticWebsites: [site],
  auth: ${auth("shop-auth", "shop-auth-tier")},
}`;
    const configFile = path.join(tmpDir, "tailor.config.ts");
    fs.writeFileSync(
      configFile,
      `
import { db, defineAuth, defineStaticWebSite } from "@tailor-platform/sdk";

const site = defineStaticWebSite("shop-site", { description: "shop" });

${brandedDefault(kind, workspace)}
`,
    );
    const loaded = await loadConfigFile(configFile);
    if (loaded.kind !== "workspace") throw new Error("expected a workspace config");
    return loaded.workspace;
  }

  async function embeddedEnv(code: string | undefined): Promise<unknown> {
    using _mocks = injectMocks(globalThis);
    const main = await importBundleMain({
      dir: tmpDir!,
      code: assertDefined(code, "bundle missing"),
    });
    return JSON.parse(String(await main({ env: { tier: "previous deploy" } })));
  }

  function siteClient(found: boolean): OperatorClient {
    return mockOperatorClient({
      getStaticWebsite: (request) =>
        found
          ? Promise.resolve({ staticwebsite: { url: `https://${request.name}.example.com` } })
          : Promise.reject(new ConnectError("not found", Code.NotFound)),
    });
  }

  test("bundles the workflow jobs with the root env and the workflow overrides", async () => {
    const workspace = await writeWorkspace();

    const { workflowBuildResult } = await loadWorkspace({ workspace });

    const code = [...(workflowBuildResult?.bundledCode.values() ?? [])].join("\n");
    expect(code).toContain("jp-region");
    expect(code).toContain("workflow-tier");
    expect(code).not.toContain("root-tier");
    expect(code).not.toContain("resolver-tier");
  });

  test("bundles the hook of every Auth service with its own overrides", async () => {
    const workspace = await writeWorkspace();

    const { bundledScripts } = await loadWorkspace({ workspace });

    await expect(
      runHook(tmpDir!, bundledScripts.authHooks.get("auth-hook--shop-auth--before-login")),
    ).resolves.toEqual({
      hook: "shop-auth",
      env: { region: "jp-region", tier: "shop-auth-tier", siteUrl: "shop-site:url" },
    });
    await expect(
      runHook(tmpDir!, bundledScripts.authHooks.get("auth-hook--admin-auth--before-login")),
    ).resolves.toEqual({
      hook: "admin-auth",
      env: { region: "jp-region", tier: "admin-auth-tier", siteUrl: "shop-site:url" },
    });
  });

  test("bundles the hook of a defineApp() config's Auth service", async () => {
    const workspace = await writeWorkspace("app-config");

    const { bundledScripts } = await loadWorkspace({ workspace });

    await expect(
      runHook(tmpDir!, bundledScripts.authHooks.get("auth-hook--shop-auth--before-login")),
    ).resolves.toEqual({
      hook: "shop-auth",
      env: { region: "jp-region", tier: "shop-auth-tier", siteUrl: "shop-site:url" },
    });
  });

  test("resolves static website URLs in the overrides and keeps them apart", async () => {
    const workspace = await writeWorkspace();
    workspace.env = { ...workspace.env, api: "none", hook: "none" };
    workspace.envOverrides.resolver["shop-api"] = { tier: "resolver-tier", api: "shop-site:url" };
    workspace.envOverrides.executor = { hook: "shop-site:url/executor" };
    workspace.envOverrides.workflow = { tier: "workflow-tier", hook: "shop-site:url/workflow" };

    const { services } = await loadWorkspace({
      workspace,
      client: siteClient(true),
      workspaceId: "ws-1",
    });

    expect(services.env).toEqual({
      region: "jp-region",
      tier: "root-tier",
      siteUrl: "https://shop-site.example.com",
      api: "none",
      hook: "none",
    });
    expect(services.envOverrides).toEqual({
      resolver: { "shop-api": { tier: "resolver-tier", api: "https://shop-site.example.com" } },
      executor: { hook: "https://shop-site.example.com/executor" },
      workflow: { tier: "workflow-tier", hook: "https://shop-site.example.com/workflow" },
      auth: { "shop-auth": { tier: "shop-auth-tier" }, "admin-auth": { tier: "admin-auth-tier" } },
    });
  });

  test("looks up a static website once for the root env and every override", async () => {
    const workspace = await writeWorkspace();
    workspace.envOverrides.resolver = {
      "shop-api": { api: "shop-site:url" },
      "admin-api": { api: "shop-site:url" },
    };
    workspace.envOverrides.auth = {
      "shop-auth": { hook: "shop-site:url" },
      "admin-auth": { hook: "shop-site:url" },
    };
    const client = siteClient(true);

    await loadWorkspace({ workspace, client, workspaceId: "ws-1" });

    expect(client.getStaticWebsite).toHaveBeenCalledTimes(1);
  });

  test("names the only Auth service as the invoker of a workflow a resolver starts", async () => {
    const tmpDir = tempDirForTest(".application-", { parent: import.meta.dirname });
    fs.writeFileSync(
      path.join(tmpDir, "workflow.ts"),
      `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

export const mainJob = createWorkflowJob({ name: "main-job", body: () => undefined });

export default createWorkflow({ name: "main-workflow", mainJob });
`,
    );
    fs.mkdirSync(path.join(tmpDir, "resolvers"));
    fs.writeFileSync(
      path.join(tmpDir, "resolvers", "start.ts"),
      `
import { createResolver, t } from "@tailor-platform/sdk";
import workflow from "../workflow";

export default createResolver({
  name: "start",
  operation: "mutation",
  permission: "allowAnonymous",
  output: t.string(),
  body: async () => workflow.start(undefined, { invoker: "admin" }),
});
`,
    );
    const workspace = loadedWorkspace(
      defineWorkspace({
        workflow: { files: ["./workflow.ts"] },
        resolver: { "shop-api": { files: ["./resolvers/*.ts"] } },
        auth: {
          "shop-auth": defineAuth("shop-auth", {
            machineUserAttributes: { role: db.string() },
            machineUsers: { admin: { attributes: { role: "ADMIN" } } },
          }),
        },
        apps: { shop: { resolver: ["shop-api"], auth: "shop-auth" } },
      }),
      path.join(tmpDir, "tailor.config.ts"),
    );

    const { bundledScripts } = await loadWorkspace({ workspace });

    expect(bundledScripts.resolvers.get("shop-api:start")).toContain(
      "authInvoker:{namespace:`shop-auth`,machineUserName:",
    );
  });

  test("names the Auth service that defines the string invoker of a workflow a resolver starts", async () => {
    const tmpDir = tempDirForTest(".application-", { parent: import.meta.dirname });
    fs.writeFileSync(
      path.join(tmpDir, "workflow.ts"),
      `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

export const mainJob = createWorkflowJob({ name: "main-job", body: () => undefined });

export default createWorkflow({ name: "main-workflow", mainJob });
`,
    );
    fs.mkdirSync(path.join(tmpDir, "resolvers"));
    fs.writeFileSync(
      path.join(tmpDir, "resolvers", "start.ts"),
      `
import { createResolver, t } from "@tailor-platform/sdk";
import workflow from "../workflow";

export default createResolver({
  name: "start",
  operation: "mutation",
  permission: "allowAnonymous",
  output: t.string(),
  body: async () => workflow.start(undefined, { invoker: "batch" }),
});
`,
    );
    const workspace = loadedWorkspace(
      defineWorkspace({
        workflow: { files: ["./workflow.ts"] },
        resolver: { "shop-api": { files: ["./resolvers/*.ts"] } },
        auth: {
          "shop-auth": defineAuth("shop-auth", {
            machineUserAttributes: { role: db.string() },
            machineUsers: { admin: { attributes: { role: "ADMIN" } } },
          }),
          "admin-auth": defineAuth("admin-auth", {
            machineUserAttributes: { role: db.string() },
            machineUsers: { batch: { attributes: { role: "ADMIN" } } },
          }),
        },
        apps: { shop: { resolver: ["shop-api"], auth: "shop-auth" } },
      }),
      path.join(tmpDir, "tailor.config.ts"),
    );

    const { bundledScripts } = await loadWorkspace({ workspace });

    expect(bundledScripts.resolvers.get("shop-api:start")).toContain(
      "invoker:{namespace:`admin-auth`,machineUserName:`batch`}",
    );
  });

  test("asks for table names unique across the namespaces of an application", async () => {
    const tmpDir = tempDirForTest(".application-", { parent: import.meta.dirname });
    for (const namespace of ["customer", "ledger"]) {
      fs.mkdirSync(path.join(tmpDir, namespace));
      fs.writeFileSync(
        path.join(tmpDir, namespace, "table.ts"),
        `import { db, unsafeAllowAllGqlPermission, unsafeAllowAllTypePermission } from "@tailor-platform/sdk";
export const customer = db
  .table("Customer", { name: db.string() })
  .permission(unsafeAllowAllTypePermission)
  .gqlPermission(unsafeAllowAllGqlPermission);
`,
      );
    }
    const workspace = loadedWorkspace(
      defineWorkspace({
        db: {
          "customer-db": { files: ["./customer/*.ts"] },
          "ledger-db": { files: ["./ledger/*.ts"] },
        },
        apps: { shop: { db: ["customer-db", "ledger-db"] } },
      }),
      path.join(tmpDir, "tailor.config.ts"),
    );

    await expect(loadWorkspace({ workspace })).rejects.toMatchObject({
      suggestion:
        'Give each TailorDB type a name that is unique across all TailorDB namespaces of application "shop".',
    });
  });

  test("rebundles every function with the URLs a reload resolves in its env", async () => {
    const workspace = await writeWorkspace();
    workspace.env = { region: "jp-region", tier: "root-tier", hook: "none", callback: "none" };
    workspace.envOverrides.resolver["shop-api"] = { hook: "shop-site:url/resolver" };
    workspace.envOverrides.executor = { hook: "shop-site:url/executor" };
    workspace.envOverrides.workflow = { tier: "workflow-tier", hook: "shop-site:url/hook" };
    workspace.envOverrides.auth["admin-auth"] = {
      tier: "admin-auth-tier",
      callback: "shop-site:url/callback",
    };
    const first = await loadWorkspace({
      workspace,
      client: siteClient(false),
      workspaceId: "ws-1",
    });

    const second = await loadWorkspace({
      workspace,
      client: siteClient(true),
      workspaceId: "ws-1",
      previous: first,
    });

    const workflowCode = (result: typeof first) =>
      [...(result.workflowBuildResult?.bundledCode.values() ?? [])].join("\n");
    expect(workflowCode(first)).toContain("shop-site:url/hook");
    expect(workflowCode(second)).toContain("https://shop-site.example.com/hook");
    await expect(
      runHook(tmpDir!, second.bundledScripts.authHooks.get("auth-hook--admin-auth--before-login")),
    ).resolves.toEqual({
      hook: "admin-auth",
      env: {
        region: "jp-region",
        tier: "admin-auth-tier",
        hook: "none",
        callback: "https://shop-site.example.com/callback",
      },
    });
    expect(second.services.envOverrides.auth["admin-auth"]).toEqual({
      tier: "admin-auth-tier",
      callback: "https://shop-site.example.com/callback",
    });
    await expect(
      embeddedEnv(second.bundledScripts.resolvers.get("shop-api:read-env")),
    ).resolves.toEqual({ ...workspace.env, hook: "https://shop-site.example.com/resolver" });
    await expect(
      embeddedEnv(second.bundledScripts.resolvers.get("admin-api:read-env")),
    ).resolves.toEqual(workspace.env);
    await expect(embeddedEnv(second.bundledScripts.executors.get("read-env"))).resolves.toEqual({
      ...workspace.env,
      hook: "https://shop-site.example.com/executor",
    });
  });
});
