import { Code, ConnectError } from "@connectrpc/connect";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { executeScript } from "#/cli/function/script-executor";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { machineUserTokenRoute, platformHttpForTest } from "#/cli/test-helpers/platform-http";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { writeWorkspaceProject } from "#/cli/test-helpers/workspace-config";
import { queryWith } from "./index";

vi.mock("./query-bundler", () => ({
  bundleQueryScript: vi.fn(async () => "bundled"),
}));

vi.mock("#/cli/function/script-executor", () => ({
  executeScript: vi.fn(async () => ({ success: true, result: "[]" })),
}));

const DEPLOYED_TABLES: Record<string, string[]> = {
  "customer-db": ["Customer"],
  "order-db": ["Order"],
  "ledger-db": ["Entry"],
};

const MACHINE_USERS: Record<string, string[]> = {
  "corp-auth": ["admin", "seeder"],
  "partner-auth": ["admin"],
};

const APPLICATIONS: Record<string, string> = {
  shop: "corp-auth",
  backoffice: "corp-auth",
  partner: "partner-auth",
};

function workspaceClient(tables = DEPLOYED_TABLES) {
  return mockOperatorClient({
    listTailorDBTypes: async ({ namespaceName }) => ({
      tailordbTypes: (tables[namespaceName ?? ""] ?? []).map((name) => ({ name })),
      nextPageToken: "",
    }),
    getAuthMachineUser: async ({ authNamespace, name }) => {
      if (!MACHINE_USERS[authNamespace ?? ""]?.includes(name ?? "")) {
        throw new ConnectError("machine user not found", Code.NotFound);
      }
      return {
        machineUser: { name, clientId: `${authNamespace}-${name}`, clientSecret: "secret" },
      };
    },
    getApplication: async ({ applicationName }) => {
      const authNamespace = APPLICATIONS[applicationName ?? ""];
      if (!authNamespace) throw new ConnectError("application not found", Code.NotFound);
      return {
        application: {
          name: applicationName,
          authNamespace,
          url: `https://${applicationName}.example`,
        },
      };
    },
  });
}

describe("query with a workspace config", () => {
  let dir: string;
  let configPath: string;
  let deps: FakeCliDeps;

  beforeEach(() => {
    dir = tempDirForTest(".workspace-query-", { parent: import.meta.dirname });
    configPath = writeWorkspaceProject(dir);
    platformLoginForTest({ workspaceId: testWorkspaceId });
    platformHttpForTest(machineUserTokenRoute("machine-token"));
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", "");
    vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", "");
    vi.stubEnv("TAILOR_BUILD_OUTPUT_DIR", path.join(dir, ".tailor"));
    silenceLogger("log", "info", "success", "warn", "debug");
    deps = fakeCliDeps({ client: workspaceClient() });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  interface SqlOptions {
    machineUser: string;
    namespace?: string;
  }

  const sql = (q: string, options: SqlOptions) =>
    queryWith(deps, { configPath, engine: "sql", query: q, ...options });

  test("infers a namespace no application lists, as the machine user of the Auth service that defines it", async () => {
    await expect(sql('SELECT * FROM "Entry"', { machineUser: "seeder" })).resolves.toMatchObject({
      namespace: "ledger-db",
    });
    expect(executeScript).toHaveBeenCalledWith(
      expect.objectContaining({
        arg: expect.objectContaining({ namespace: "ledger-db" }),
        invoker: expect.objectContaining({ namespace: "corp-auth", machineUserName: "seeder" }),
      }),
    );
  });

  test("runs as the Auth service a qualified machine user names", async () => {
    await sql('SELECT * FROM "Order"', { machineUser: "partner-auth/admin" });
    expect(executeScript).toHaveBeenCalledWith(
      expect.objectContaining({
        invoker: expect.objectContaining({ namespace: "partner-auth", machineUserName: "admin" }),
      }),
    );
  });

  test("rejects a machine user name that several Auth services define", async () => {
    await expect(sql('SELECT * FROM "Order"', { machineUser: "admin" })).rejects.toMatchObject({
      code: "MACHINE_USER_AMBIGUOUS",
    });
    expect(executeScript).not.toHaveBeenCalled();
  });

  test("rejects a table that several deployed namespaces have, and runs with --namespace", async () => {
    deps.initOperatorClient.mockResolvedValue(
      workspaceClient({ ...DEPLOYED_TABLES, "ledger-db": ["Entry", "Order"] }),
    );

    await expect(sql('SELECT * FROM "Order"', { machineUser: "seeder" })).rejects.toMatchObject({
      code: "TAILORDB_TABLE_NAMESPACE_AMBIGUOUS",
      suggestion: "Pass `namespace` / `--namespace` to choose the namespace.",
    });
    await expect(
      sql('SELECT * FROM "Order"', { machineUser: "seeder", namespace: "ledger-db" }),
    ).resolves.toMatchObject({ namespace: "ledger-db" });
  });

  test("rejects a --namespace the config does not define", async () => {
    await expect(
      sql('SELECT * FROM "Order"', { machineUser: "seeder", namespace: "missing-db" }),
    ).rejects.toMatchObject({ code: "TAILORDB_NAMESPACE_NOT_FOUND" });
  });

  describe("gql", () => {
    interface GqlOptions {
      machineUser: string;
      app?: string;
    }

    const gql = (options: GqlOptions) =>
      queryWith(deps, { configPath, engine: "gql", query: "{ __typename }", ...options });

    test("needs --app when the workspace has several applications", async () => {
      await expect(gql({ machineUser: "seeder" })).rejects.toMatchObject({
        code: "CONFIG_APP_REQUIRED",
        suggestion: "Choose the application with `app` / `--app`.",
        context: { applications: ["shop", "backoffice", "partner"] },
      });
    });

    test.each(["admin", "partner-auth/admin"])(
      "queries the application --app names, as its Auth service's machine user %s",
      async (machineUser) => {
        await gql({ machineUser, app: "partner" });
        expect(executeScript).toHaveBeenCalledWith(
          expect.objectContaining({
            arg: expect.objectContaining({ endpoint: "https://partner.example/query" }),
            invoker: expect.objectContaining({
              namespace: "partner-auth",
              machineUserName: "admin",
            }),
          }),
        );
      },
    );

    test("rejects a machine user of another Auth service than the application's", async () => {
      await expect(gql({ machineUser: "corp-auth/seeder", app: "partner" })).rejects.toMatchObject({
        code: "QUERY_MACHINE_USER_AUTH_MISMATCH",
        suggestion:
          'Use a machine user of Auth service "partner-auth", or pass the application that uses "corp-auth" as `app` / `--app`.',
        context: { machineUser: "corp-auth/seeder", authNamespace: "partner-auth", app: "partner" },
      });
    });

    test("rejects an application the config does not define", async () => {
      await expect(gql({ machineUser: "admin", app: "missing" })).rejects.toMatchObject({
        code: "CONFIG_APP_NOT_FOUND",
        context: { app: "missing", applications: ["shop", "backoffice", "partner"] },
      });
    });
  });

  test.each([
    {
      option: "--namespace",
      engine: "gql",
      options: { query: "{ __typename }", namespace: "order-db" },
      issuePath: ["namespace"],
      message:
        "`namespace` / `--namespace` applies to the sql engine only; a GraphQL query takes `app` / `--app`.",
    },
    {
      option: "--app",
      engine: "sql",
      options: { query: "SELECT 1", app: "shop" },
      issuePath: ["app"],
      message:
        "`app` / `--app` applies to the gql engine only; a SQL query takes `namespace` / `--namespace`.",
    },
  ] as const)(
    "rejects $option with the $engine engine",
    async ({ engine, options, issuePath, message }) => {
      await expect(
        queryWith(deps, { configPath, engine, machineUser: "seeder", ...options }),
      ).rejects.toMatchObject({
        code: "OPTIONS_INVALID",
        message: expect.stringContaining(message),
        context: { issues: [{ path: issuePath, message }] },
      });
    },
  );
});
