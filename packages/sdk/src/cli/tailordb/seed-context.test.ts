import * as fs from "node:fs";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, test, vi } from "vitest";
import { getErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { isCLIError } from "#/cli/errors/errors";
import { loadSeedContext } from "./seed-context";
import type { CLIErrorCode } from "#/cli/errors/codes";
import type { Application } from "#/cli/services/application";
import type { TailorDBType } from "#/parser/service/tailordb/types";
import type { Plugin, TailorDBNamespaceData } from "#/plugin/types";
import type { LoadedConfigFileNamespaces } from "./tailordb-namespaces";

const loadConfigFileNamespaces = vi.hoisted(() =>
  vi.fn<() => Promise<LoadedConfigFileNamespaces>>(),
);

vi.mock("./tailordb-namespaces", () => ({ loadConfigFileNamespaces }));

function fakeType(name: string, fields: Record<string, object>): TailorDBType {
  return { name, fields } as unknown as TailorDBType;
}

function fakeNamespace(namespace: string, types: TailorDBType[]): TailorDBNamespaceData {
  return {
    namespace,
    tables: Object.fromEntries(types.map((type) => [type.name, type])),
    sourceInfo: new Map(
      types.map((type) => [
        type.name,
        { filePath: `${namespace}/${type.name}.ts`, exportName: type.name },
      ]),
    ),
    pluginAttachments: new Map(),
  };
}

type FakeLoadResult = {
  configPath?: string;
  plugins?: Plugin[];
  application?: Partial<Application>;
  namespaces?: TailorDBNamespaceData[];
  typeDefinitions?: LoadedConfigFileNamespaces["typeDefinitions"];
};

function mockLoadResult(result: FakeLoadResult): void {
  loadConfigFileNamespaces.mockResolvedValue({
    loaded: {
      kind: "config",
      config: { name: "app", path: result.configPath ?? "/proj/tailor.config.ts" },
      plugins: result.plugins ?? [],
    },
    services: { tailorDBServices: [], authServices: [], ...result.application },
    namespaces: result.namespaces ?? [],
    typeDefinitions: result.typeDefinitions,
  } as unknown as LoadedConfigFileNamespaces);
}

function fakeService(namespace: string, tableNames: string[]) {
  return {
    namespace,
    types: Object.fromEntries(tableNames.map((name) => [name, fakeType(name, {})])),
    typeSourceInfo: Object.fromEntries(
      tableNames.map((name) => [name, { filePath: `${namespace}/${name}.ts`, exportName: name }]),
    ),
  };
}

function seedPluginInstance(pluginConfig: object): Plugin {
  return { id: "@tailor-platform/seed", pluginConfig } as Plugin;
}

function fakeAuthService(config: object, userProfileAfterResolve?: object) {
  let userProfile: object | undefined;
  return {
    config,
    get userProfile() {
      return userProfile;
    },
    resolveNamespaces: async () => {
      userProfile = userProfileAfterResolve;
    },
  } as unknown as Application["authServices"][number];
}

describe("loadSeedContext", () => {
  test("throws an actionable error when seedPlugin is not configured", async () => {
    mockLoadResult({ plugins: [{ id: "@tailor-platform/other" } as Plugin] });

    const error = await loadSeedContext().catch((error: unknown) => error);

    expect(error).toMatchObject({
      code: "SEED_PLUGIN_NOT_CONFIGURED",
      message: "seedPlugin is not configured.",
      suggestion: expect.stringContaining('Add seedPlugin({ distPath: "./seed" })'),
    });
    expect(getErrorDiagnostics(error as Error).location).toEqual({
      file: "/proj/tailor.config.ts",
    });
  });

  test("rejects duplicate type names across namespaces", async () => {
    mockLoadResult({
      plugins: [seedPluginInstance({ distPath: "./seed" })],
      application: {
        tailorDBServices: [fakeService("main-db", ["User"]), fakeService("sub-db", ["User"])],
      } as unknown as Partial<Application>,
    });

    await expect(loadSeedContext()).rejects.toThrow(/User/);
  });

  describe("a workspace whose applications' namespaces share a table name", () => {
    function mockSharedWorkspace(configPath = "/proj/tailor.config.ts"): void {
      loadConfigFileNamespaces.mockResolvedValue({
        loaded: {
          kind: "workspace",
          workspace: {
            path: configPath,
            auth: {},
            apps: { shop: { db: ["shop-db"] }, crm: { db: ["crm-db"] } },
          },
          plugins: [seedPluginInstance({ distPath: "./seed" })],
        },
        services: {
          tailorDBServices: [
            fakeService("shop-db", ["Customer", "Order"]),
            fakeService("crm-db", ["Customer"]),
          ],
          authServices: [],
        },
        namespaces: [
          fakeNamespace("shop-db", [
            fakeType("Customer", { code: { config: { serial: {} } } }),
            fakeType("Order", {
              customer: { config: {}, relation: { targetType: "Customer", key: "code" } },
            }),
          ]),
          fakeNamespace("crm-db", [fakeType("Customer", { code: { config: { serial: {} } } })]),
        ],
      } as unknown as LoadedConfigFileNamespaces);
    }

    test("names each table after its namespace for a caller that reads entity names", async () => {
      mockSharedWorkspace();

      const context = await loadSeedContext({ allowSharedTableNames: true });

      expect(context.namespaces).toMatchObject([
        { namespace: "shop-db", entityNames: { Customer: "shop-db.Customer" } },
        { namespace: "crm-db", entityNames: { Customer: "crm-db.Customer" } },
      ]);
    });

    test("keeps a serial field only on the table a relation of its own namespace keys to", async () => {
      mockSharedWorkspace();

      const context = await loadSeedContext({ allowSharedTableNames: true });

      expect(context.namespaces.map((ns) => ns.omitFields?.["Customer"])).toEqual([[], ["code"]]);
    });

    test("asks a caller that does not read entity names to upgrade", async () => {
      mockSharedWorkspace();

      await expect(loadSeedContext()).rejects.toMatchObject({
        code: "SEED_SHARED_TABLE_NAMES_UNSUPPORTED",
        suggestion: expect.stringContaining("@tailor-platform/sdk-plugin-seed"),
      });
    });

    test("stops when the seed data still holds such a table's rows under its own name", async () => {
      using tmp = tempDir("seed-context-");
      const projectDir = tmp.dir;
      fs.mkdirSync(path.join(projectDir, "seed", "data"), { recursive: true });
      fs.writeFileSync(path.join(projectDir, "seed", "data", "Customer.jsonl"), '{"id":"c1"}\n');
      mockSharedWorkspace(path.join(projectDir, "tailor.config.ts"));

      await expect(loadSeedContext({ allowSharedTableNames: true })).rejects.toMatchObject({
        code: "SEED_DATA_FILE_SHARED_TABLE_NAME",
        message: `${path.join(projectDir, "seed", "data", "Customer.jsonl")} holds rows for table "Customer", which several namespaces define.`,
        suggestion:
          "Move each row to the data file of its namespace's table: shop-db.Customer.jsonl, crm-db.Customer.jsonl.",
      });
    });
  });

  test("throws when seedPlugin has no distPath", async () => {
    mockLoadResult({ plugins: [seedPluginInstance({})] });

    const error = await loadSeedContext().catch((error: unknown) => error);

    expect(error).toMatchObject({
      code: "CONFIG_INVALID",
      message: "Invalid seedPlugin options:\n  - distPath: Required so seed data has a location.",
      suggestion: 'Pass seedPlugin({ distPath: "./seed" }).',
      context: { file: "/proj/tailor.config.ts", exportName: "plugins" },
    });
  });

  test("resolves a relative distPath against the config's directory", async () => {
    mockLoadResult({ plugins: [seedPluginInstance({ distPath: "./seed" })] });

    const context = await loadSeedContext();
    expect(context.distPath).toBe(path.resolve("/proj", "seed"));
    expect(context.machineUserName).toBeUndefined();
    expect(context.idpUser).toBeNull();
  });

  test("returns the type definitions generated while loading the config", async () => {
    const typeDefinitions = { written: true, path: "/proj/tailor.d.ts" } as const;
    mockLoadResult({ plugins: [seedPluginInstance({ distPath: "./seed" })], typeDefinitions });

    const context = await loadSeedContext();
    expect(context.typeDefinitions).toEqual(typeDefinitions);
  });

  test("keeps an absolute distPath and the configured machine user", async () => {
    mockLoadResult({
      plugins: [seedPluginInstance({ distPath: "/out/seed", machineUserName: "admin" })],
    });

    const context = await loadSeedContext();
    expect(context.distPath).toBe("/out/seed");
    expect(context.machineUserName).toBe("admin");
  });

  test("exposes no datasets when seedPlugin configures none", async () => {
    mockLoadResult({ plugins: [seedPluginInstance({ distPath: "./seed" })] });

    const context = await loadSeedContext();
    expect(context.datasets).toEqual({});
  });

  test("exposes the datasets configured in seedPlugin", async () => {
    mockLoadResult({
      plugins: [
        seedPluginInstance({
          distPath: "./seed",
          datasets: { preview: ["cogs", "shipments"], dev: ["local"] },
        }),
      ],
    });

    const context = await loadSeedContext();
    expect(context.datasets).toEqual({ preview: ["cogs", "shipments"], dev: ["local"] });
  });

  test.each([
    {
      datasets: { "bad/name": ["cogs"] },
      issue: { path: ["datasets", "bad/name"], message: 'Dataset name "bad/name" is invalid.' },
    },
    {
      datasets: { preview: ["../cogs"] },
      issue: { path: ["datasets", "preview", 0], message: 'Dataset name "../cogs" is invalid.' },
    },
    {
      datasets: { preview: ["ok", ".hidden"] },
      issue: { path: ["datasets", "preview", 1], message: 'Dataset name ".hidden" is invalid.' },
    },
    {
      datasets: { preview: [] },
      issue: { path: ["datasets", "preview"], message: "Lists no dataset directories." },
    },
    {
      datasets: { preview: "cogs" },
      issue: {
        path: ["datasets", "preview"],
        message: "Must be an array of dataset directory names.",
      },
    },
    {
      datasets: { preview: [1] },
      issue: {
        path: ["datasets", "preview"],
        message: "Must be an array of dataset directory names.",
      },
    },
    {
      datasets: ["cogs"],
      issue: {
        path: ["datasets"],
        message: "Must map names to lists of dataset directory names.",
      },
    },
  ])("rejects an invalid datasets option: $datasets", async ({ datasets, issue }) => {
    mockLoadResult({ plugins: [seedPluginInstance({ distPath: "./seed", datasets })] });

    const error = await loadSeedContext().catch((error: unknown) => error);

    expect(error).toMatchObject({
      code: "CONFIG_INVALID",
      message: `Invalid seedPlugin options:\n  - ${issue.path.join(".")}: ${issue.message}`,
      context: { file: "/proj/tailor.config.ts", exportName: "plugins", issues: [issue] },
    });
    expect(getErrorDiagnostics(error as Error).location).toEqual({
      file: "/proj/tailor.config.ts",
    });
  });

  test("exposes empty seed defaults when seedPlugin configures none", async () => {
    mockLoadResult({ plugins: [seedPluginInstance({ distPath: "./seed" })] });

    const context = await loadSeedContext();
    expect(context.directoryOptions).toEqual({});
    expect(context.defaults).toEqual({});
  });

  test("exposes the per-directory options and run defaults configured in seedPlugin", async () => {
    mockLoadResult({
      plugins: [
        seedPluginInstance({
          distPath: "./seed",
          directoryOptions: { master: { upsert: true }, local: { upsert: false }, scratch: {} },
          defaults: { upsert: true, truncate: false, skipIdp: true, noBase: true },
        }),
      ],
    });

    const context = await loadSeedContext();
    expect(context.directoryOptions).toEqual({
      master: { upsert: true },
      local: { upsert: false },
      scratch: {},
    });
    expect(context.defaults).toEqual({
      upsert: true,
      truncate: false,
      skipIdp: true,
      noBase: true,
    });
  });

  test("treats explicit undefined boolean options as omitted", async () => {
    mockLoadResult({
      plugins: [
        seedPluginInstance({
          distPath: "./seed",
          directoryOptions: { master: { upsert: undefined } },
          defaults: { skipIdp: undefined },
        }),
      ],
    });

    const context = await loadSeedContext();
    expect(context.directoryOptions).toEqual({ master: {} });
    expect(context.defaults).toEqual({});
  });

  test.each([
    {
      options: { directoryOptions: { "bad/name": {} } },
      issue: {
        path: ["directoryOptions", "bad/name"],
        message: 'Dataset name "bad/name" is invalid.',
      },
    },
    {
      options: { directoryOptions: { master: { upsert: "yes" } } },
      issue: { path: ["directoryOptions", "master", "upsert"], message: "Must be a boolean." },
    },
    {
      options: { directoryOptions: { master: { truncate: true } } },
      issue: {
        path: ["directoryOptions", "master", "truncate"],
        message: "Unknown option. Supported: upsert.",
      },
    },
    {
      options: {
        datasets: { preview: ["cogs"] },
        directoryOptions: { preview: { upsert: true } },
      },
      issue: {
        path: ["directoryOptions", "preview"],
        message:
          '"preview" is a name in datasets, not a dataset directory. Set the options on the directories it lists.',
      },
    },
    {
      options: { directoryOptions: ["master"] },
      issue: {
        path: ["directoryOptions"],
        message: "Must map dataset directory names to their options.",
      },
    },
    {
      options: { defaults: { upsert: 1 } },
      issue: { path: ["defaults", "upsert"], message: "Must be a boolean." },
    },
    {
      options: { defaults: { dryRun: true } },
      issue: {
        path: ["defaults", "dryRun"],
        message: "Unknown option. Supported: upsert, truncate, skipIdp, noBase.",
      },
    },
  ])("rejects an invalid seed default: $options", async ({ options, issue }) => {
    mockLoadResult({ plugins: [seedPluginInstance({ distPath: "./seed", ...options })] });

    const error = await loadSeedContext().catch((error: unknown) => error);

    expect(error).toMatchObject({
      code: "CONFIG_INVALID",
      message: `Invalid seedPlugin options:\n  - ${issue.path.join(".")}: ${issue.message}`,
      context: { file: "/proj/tailor.config.ts", exportName: "plugins", issues: [issue] },
    });
  });

  test("builds per-namespace seed ordering from relations", async () => {
    const user = fakeType("User", { id: { config: {} } });
    const order = fakeType("Order", {
      user: { relation: { targetType: "User" }, config: {} },
      parent: { config: { foreignKeyType: "Order" } },
    });
    mockLoadResult({
      plugins: [seedPluginInstance({ distPath: "./seed" })],
      namespaces: [fakeNamespace("main-db", [user, order])],
    });

    const context = await loadSeedContext();
    expect(context.namespaces).toEqual([
      {
        namespace: "main-db",
        types: ["User", "Order"],
        dependencies: { User: [], Order: ["User"] },
        selfRefTypes: ["Order"],
        selfRefFields: { User: [], Order: ["parent"] },
        selfRefKeys: { User: {}, Order: { parent: "id" } },
        requiredFields: { User: [], Order: ["user", "parent"] },
        omitFields: { User: [], Order: [] },
      },
    ]);
  });

  describe("several built-in IdPs", () => {
    function mockSeveralIdps(configPath?: string): void {
      const builtInIdpAuth = (name: string) =>
        fakeAuthService(
          { name, machineUsers: {}, idProvider: { kind: "BuiltInIdP", namespace: `${name}-idp` } },
          { type: { name: "Staff" }, namespace: "main-db", usernameField: "email" },
        );
      mockLoadResult({
        ...(configPath ? { configPath } : {}),
        plugins: [seedPluginInstance({ distPath: "./seed" })],
        application: { authServices: [builtInIdpAuth("shop"), builtInIdpAuth("staff")] },
      });
    }

    test("gives a caller that tells them apart a context per IdP", async () => {
      mockSeveralIdps();

      const context = await loadSeedContext({ allowSeveralIdps: true });

      expect(context.idpUser).toBeNull();
      expect(context.idpUsers).toMatchObject([
        { entityName: "shop-idp._User", idpNamespace: "shop-idp" },
        { entityName: "staff-idp._User", idpNamespace: "staff-idp" },
      ]);
      expect(context.idpUsers?.[0]?.seedScriptCode).toContain("[shop-idp._User]");
    });

    test("asks a caller that does not tell them apart to upgrade", async () => {
      mockSeveralIdps();

      const error = await loadSeedContext().catch((caught: unknown) => caught);

      expect(isCLIError(error)).toBe(true);
      expect(error).toMatchObject({
        code: "SEED_IDP_USER_AUTH_AMBIGUOUS" satisfies CLIErrorCode,
        suggestion: expect.stringContaining("@tailor-platform/sdk-plugin-seed"),
        context: { auths: ["shop", "staff"] },
      });
    });

    test("stops when _User.jsonl still holds rows", async () => {
      using tmp = tempDir("seed-context-");
      const file = path.join(tmp.dir, "seed", "data", "_User.jsonl");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{"name":"alice@example.com"}\n');
      mockSeveralIdps(path.join(tmp.dir, "tailor.config.ts"));

      await expect(loadSeedContext({ allowSeveralIdps: true })).rejects.toMatchObject({
        code: "SEED_DATA_FILE_IDP_AMBIGUOUS" satisfies CLIErrorCode,
        suggestion:
          "Move each row to the data file of its IdP: shop-idp._User.jsonl, staff-idp._User.jsonl.",
      });
    });
  });

  test("treats a null machineUserName as unset", async () => {
    mockLoadResult({
      plugins: [seedPluginInstance({ distPath: "./seed", machineUserName: null })],
    });

    await expect(loadSeedContext()).resolves.toMatchObject({ machineUserName: undefined });
  });

  test("includes IdP user context for BuiltInIdP with a user profile", async () => {
    mockLoadResult({
      plugins: [seedPluginInstance({ distPath: "./seed" })],
      application: {
        // userProfile only becomes available after resolveNamespaces() runs,
        // mirroring the real auth service lifecycle.
        authServices: [
          fakeAuthService(
            {
              name: "main-auth",
              machineUsers: {},
              idProvider: { kind: "BuiltInIdP", namespace: "main-idp" },
            },
            {
              type: { name: "Staff" },
              namespace: "main-db",
              usernameField: "email",
            },
          ),
        ],
      },
    });

    const context = await loadSeedContext();
    expect(context.idpUser).not.toBeNull();
    expect(context.idpUser?.idpNamespace).toBe("main-idp");
    expect(context.idpUser?.seedScriptCode).toContain('namespace: "main-idp"');
    expect(context.idpUser?.listScriptCode).toContain('namespace: "main-idp"');
    expect(context.idpUser?.truncateScriptCode).toContain('namespace: "main-idp"');
  });

  test("omits IdP user context when the IdP is not built-in", async () => {
    mockLoadResult({
      plugins: [seedPluginInstance({ distPath: "./seed" })],
      application: {
        authServices: [
          fakeAuthService({
            name: "main-auth",
            machineUsers: {},
            idProvider: { kind: "OIDC", namespace: "ext-idp" },
          }),
        ],
      },
    });

    const context = await loadSeedContext();
    expect(context.idpUser).toBeNull();
  });
});
