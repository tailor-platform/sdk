import { Code, ConnectError } from "@connectrpc/connect";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import { createPrompt } from "@toiroakr/read-multiline";
import { aroundAll, aroundEach, describe, expect, test, vi } from "vitest";
import { withErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { CLIError } from "#/cli/errors/errors";
import { captureStderr } from "#/cli/test-helpers/capture-output";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { runCliCommand } from "#/cli/test-helpers/run-cli-command";
import { stripAnsi } from "#/cli/test-helpers/strip-ansi";
import { logger } from "#/cli/ui/logger";
import { omitUndefined } from "#/utils/omit-undefined";
import {
  getReplHistoryPath,
  query,
  queryCommand,
  type QueryEngine,
  resolveQueryCommandInput,
  resolveReplCommand,
} from "./index";

const xdg = vi.hoisted(() => ({ dir: "" }));

vi.mock("xdg-basedir", () => ({
  get xdgConfig() {
    return xdg.dir;
  },
}));

vi.mock("node:fs/promises", () => ({
  readFile: vi.fn(),
  mkdtemp: vi.fn(),
  writeFile: vi.fn(),
  rm: vi.fn(),
}));

vi.mock("@toiroakr/read-multiline", async (importOriginal) => ({
  ...(await importOriginal()),
  createPrompt: vi.fn(),
}));

vi.mock("#/cli/ui/editor", () => ({
  getConfiguredEditorCommand: vi.fn(),
  getEditorCommand: vi.fn(),
  openInEditor: vi.fn(),
}));

const mockClient = mockOperatorClient({ getApplication: {}, getAuthMachineUser: {} });

vi.mock("#/cli/platform/context", () => ({
  loadAccessToken: vi.fn(),
  loadWorkspaceId: vi.fn(),
  loadMachineUserName: vi.fn(),
}));

vi.mock("#/cli/platform/client", () => ({
  initOperatorClient: vi.fn(),
  fetchMachineUserToken: vi.fn(),
}));

vi.mock("#/cli/config/config-loader", () => ({
  loadConfigFile: vi.fn(),
}));

vi.mock("./query-bundler", () => ({
  bundleQueryScript: vi.fn(),
}));

vi.mock("#/cli/function/script-executor", () => ({
  executeScript: vi.fn(),
}));

vi.mock("#/cli/config/config", () => ({
  extractAllNamespaces: vi.fn(),
}));

vi.mock("#/cli/tailordb/tailordb-namespace", () => ({
  resolveUniqueTableNamespaces: vi.fn(),
}));

vi.mock("./sql-type-extractor", () => ({
  extractTableNamesFromSql: vi.fn(),
  extractColumnTemplate: vi.fn(),
}));

vi.mock("./type-field-order", () => ({
  loadTypeFieldOrder: vi.fn(),
}));

aroundAll(async (runSuite) => {
  using tmp = tempDir("tailor-xdg-");
  xdg.dir = tmp.dir;
  await runSuite();
});

function sqlRowKeys(result: unknown): string[] {
  return Object.keys((result as { rows: Record<string, unknown>[] }).rows[0]!);
}

describe("query", () => {
  aroundEach(async (runTest) => {
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: true,
    });
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: true,
    });

    const { readFile } = await import("node:fs/promises");
    const { getEditorCommand, openInEditor } = await import("#/cli/ui/editor");
    const { loadAccessToken, loadWorkspaceId, loadMachineUserName } =
      await import("#/cli/platform/context");
    const { initOperatorClient, fetchMachineUserToken } = await import("#/cli/platform/client");
    const { loadConfigFile } = await import("#/cli/config/config-loader");
    const { extractAllNamespaces } = await import("#/cli/config/config");
    const { bundleQueryScript } = await import("./query-bundler");
    const { executeScript } = await import("#/cli/function/script-executor");
    const { resolveUniqueTableNamespaces } = await import("#/cli/tailordb/tailordb-namespace");
    const { extractTableNamesFromSql, extractColumnTemplate } =
      await import("./sql-type-extractor");
    const { loadTypeFieldOrder } = await import("./type-field-order");

    vi.mocked(readFile).mockResolvedValue('select * from "User";');
    vi.mocked(getEditorCommand).mockReturnValue("vim");
    vi.mocked(openInEditor).mockResolvedValue(true);
    vi.mocked(loadAccessToken).mockResolvedValue("access-token");
    vi.mocked(loadWorkspaceId).mockResolvedValue("workspace-1");
    vi.mocked(loadMachineUserName).mockImplementation(async (opts) => opts?.machineUser ?? "bot");
    vi.mocked(initOperatorClient).mockResolvedValue(mockClient);
    vi.mocked(loadConfigFile).mockResolvedValue({
      kind: "config",
      config: {
        name: "sample-app",
        path: "/project/tailor.config.ts",
      },
      plugins: [],
    } as never);
    vi.mocked(extractAllNamespaces).mockReturnValue(["tailordb"]);
    vi.mocked(bundleQueryScript).mockResolvedValue("export async function main() {}\n");
    vi.mocked(executeScript).mockResolvedValue({
      success: true,
      logs: "",
      result: '{"rows":[{"id":"1"}],"rowCount":1}',
    });
    vi.mocked(fetchMachineUserToken).mockResolvedValue({
      access_token: "mu-token",
    } as never);
    vi.mocked(resolveUniqueTableNamespaces).mockResolvedValue(new Map([["User", "tailordb"]]));
    vi.mocked(extractTableNamesFromSql).mockReturnValue(["User"]);
    vi.mocked(extractColumnTemplate).mockReturnValue(null);
    vi.mocked(loadTypeFieldOrder).mockResolvedValue(new Map());

    mockClient.getApplication.mockResolvedValue({
      application: {
        url: "https://app.example.com",
        authNamespace: "auth",
      },
    });
    mockClient.getAuthMachineUser.mockResolvedValue({
      machineUser: {
        name: "bot",
        clientId: "client-id",
        clientSecret: "client-secret",
      },
    });

    await runTest();
  });

  test("executes SQL query with bundled script and inferred namespace", async () => {
    const { executeScript } = await import("#/cli/function/script-executor");
    const { bundleQueryScript } = await import("./query-bundler");
    const { resolveUniqueTableNamespaces } = await import("#/cli/tailordb/tailordb-namespace");

    const result = await query({
      workspaceId: "workspace-1",
      configPath: "tailor.config.ts",
      engine: "sql",
      machineUser: "bot",
      query: 'select * from "User";',
    });

    expect(bundleQueryScript).toHaveBeenCalledWith("sql", "/project");
    expect(resolveUniqueTableNamespaces).not.toHaveBeenCalled();
    expect(executeScript).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "workspace-1",
        name: "query-sql-tailordb.js",
        code: "export async function main() {}\n",
      }),
    );

    expect(result).toEqual({
      engine: "sql",
      namespace: "tailordb",
      query: 'select * from "User";',
      result: {
        rows: [{ id: "1" }],
        rowCount: 1,
      },
    });
  });

  test("resolves namespace from SQL type names when multiple namespaces exist", async () => {
    const { extractAllNamespaces } = await import("#/cli/config/config");
    const { resolveUniqueTableNamespaces } = await import("#/cli/tailordb/tailordb-namespace");
    const { executeScript } = await import("#/cli/function/script-executor");

    vi.mocked(extractAllNamespaces).mockReturnValue(["crm", "sales"]);
    vi.mocked(resolveUniqueTableNamespaces).mockResolvedValue(new Map([["User", "sales"]]));

    await query({
      workspaceId: "workspace-1",
      configPath: "tailor.config.ts",
      engine: "sql",
      machineUser: "bot",
      query: 'select * from "User";',
    });

    expect(resolveUniqueTableNamespaces).toHaveBeenCalledWith({
      workspaceId: "workspace-1",
      namespaces: ["crm", "sales"],
      tableNames: ["User"],
      client: mockClient,
    });
    expect(executeScript).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "query-sql-sales.js",
      }),
    );
  });

  test("rejects blank SQL query string with parse error", async () => {
    await expect(
      query({
        workspaceId: "workspace-1",
        configPath: "tailor.config.ts",
        engine: "sql",
        machineUser: "bot",
        query: "   ",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_SQL",
      message: "SQL parse error: Unexpected end of input",
      suggestion:
        'If your table name is a reserved keyword (e.g. User), wrap it in double quotes: SELECT * FROM "User"',
      cause: expect.any(Error),
    });
  });

  test("passes a local SQL parse error through although it quotes a mapped server message", async () => {
    await expect(
      query({
        workspaceId: "workspace-1",
        configPath: "tailor.config.ts",
        engine: "sql",
        machineUser: "bot",
        query: 'select "machine user does not exist" from from',
      }),
    ).rejects.toMatchObject({
      code: "INVALID_SQL",
      message: expect.stringMatching(/^SQL parse error: /),
    });
  });

  test("throws helpful error when SQL namespace cannot be inferred", async () => {
    const { extractAllNamespaces } = await import("#/cli/config/config");
    const { extractTableNamesFromSql } = await import("./sql-type-extractor");

    vi.mocked(extractAllNamespaces).mockReturnValue(["crm", "sales"]);
    vi.mocked(extractTableNamesFromSql).mockReturnValue([]);

    await expect(
      query({
        workspaceId: "workspace-1",
        configPath: "tailor.config.ts",
        engine: "sql",
        machineUser: "bot",
        query: "select 1;",
      }),
    ).rejects.toMatchObject({
      code: "QUERY_NAMESPACE_UNRESOLVED",
      message: "Could not infer namespace from query. Detected namespaces: crm, sales.",
      suggestion:
        "Reference a TailorDB table in the query, whose namespace is resolved from it, or pass --namespace.",
      context: { namespaces: ["crm", "sales"] },
    });
  });

  test("rejects a SQL query when the config defines no namespace", async () => {
    const { extractAllNamespaces } = await import("#/cli/config/config");
    vi.mocked(extractAllNamespaces).mockReturnValue([]);

    await expect(
      query({
        workspaceId: "workspace-1",
        configPath: "tailor.config.ts",
        engine: "sql",
        machineUser: "bot",
        query: "select 1;",
      }),
    ).rejects.toMatchObject({
      code: "TAILORDB_NAMESPACE_NOT_CONFIGURED",
      message: "No TailorDB namespace is defined in the config.",
    });
  });

  test("rejects a SQL query whose tables are in no namespace", async () => {
    const { extractAllNamespaces } = await import("#/cli/config/config");
    const { resolveUniqueTableNamespaces } = await import("#/cli/tailordb/tailordb-namespace");
    const { extractTableNamesFromSql } = await import("./sql-type-extractor");
    vi.mocked(extractAllNamespaces).mockReturnValue(["crm", "sales"]);
    vi.mocked(extractTableNamesFromSql).mockReturnValue(["User", "Ghost"]);
    vi.mocked(resolveUniqueTableNamespaces).mockResolvedValue(new Map([["User", "sales"]]));

    await expect(
      query({
        workspaceId: "workspace-1",
        configPath: "tailor.config.ts",
        engine: "sql",
        machineUser: "bot",
        query: 'select * from "User", "Ghost";',
      }),
    ).rejects.toMatchObject({
      code: "QUERY_NAMESPACE_UNRESOLVED",
      message: "Could not find namespace for tables in query: Ghost.",
      suggestion:
        "Check the table names against the types deployed in namespaces: crm, sales, or pass --namespace.",
      context: { tables: ["Ghost"], namespaces: ["crm", "sales"] },
    });
  });

  test("rejects a SQL query whose tables span namespaces", async () => {
    const { extractAllNamespaces } = await import("#/cli/config/config");
    const { resolveUniqueTableNamespaces } = await import("#/cli/tailordb/tailordb-namespace");
    const { extractTableNamesFromSql } = await import("./sql-type-extractor");
    vi.mocked(extractAllNamespaces).mockReturnValue(["crm", "sales"]);
    vi.mocked(extractTableNamesFromSql).mockReturnValue(["User", "Order"]);
    vi.mocked(resolveUniqueTableNamespaces).mockResolvedValue(
      new Map([
        ["User", "crm"],
        ["Order", "sales"],
      ]),
    );

    await expect(
      query({
        workspaceId: "workspace-1",
        configPath: "tailor.config.ts",
        engine: "sql",
        machineUser: "bot",
        query: 'select * from "User", "Order";',
      }),
    ).rejects.toMatchObject({
      code: "QUERY_NAMESPACE_AMBIGUOUS",
      message: "Query references tables from multiple namespaces: crm, sales.",
      suggestion: "Query the tables of one namespace at a time.",
      context: { namespaces: ["crm", "sales"] },
    });
  });

  test.each<[QueryEngine, string]>([
    ["sql", 'select * from "User";'],
    ["gql", "{ viewer { id } }"],
  ])("codes an unmapped %s execution failure and keeps its message", async (engine, text) => {
    const { executeScript } = await import("#/cli/function/script-executor");
    vi.mocked(executeScript).mockResolvedValue({
      success: false,
      logs: "",
      result: "",
      error: "permission denied for type User",
    });

    await expect(
      query({
        workspaceId: "workspace-1",
        configPath: "tailor.config.ts",
        engine,
        machineUser: "bot",
        query: text,
      }),
    ).rejects.toMatchObject({
      code: "QUERY_EXECUTION_FAILED",
      message: "permission denied for type User",
    });
  });

  test("maps SQL parser errors to CLIError with suggestion", async () => {
    const { executeScript } = await import("#/cli/function/script-executor");

    vi.mocked(executeScript).mockResolvedValue({
      success: false,
      logs: "",
      result: "",
      error: "sqlaccess error: failed to parse: expected token at line 1",
    });

    await expect(
      query({
        workspaceId: "workspace-1",
        configPath: "tailor.config.ts",
        engine: "sql",
        machineUser: "bot",
        query: "select 1",
      }),
    ).rejects.toMatchObject({
      name: "CLIError",
      code: "INVALID_SQL",
      message: "SQL parse error.",
      suggestion: "expected token at line 1",
    });
  });

  test("reports a SQL schema loading failure", async () => {
    const { executeScript } = await import("#/cli/function/script-executor");
    vi.mocked(executeScript).mockResolvedValue({
      success: false,
      logs: "",
      result: "",
      error: "sqlaccess error: failed to fetch schema: query returned an unexpected number of rows",
    });

    await expect(
      query({
        workspaceId: "workspace-1",
        configPath: "tailor.config.ts",
        engine: "sql",
        machineUser: "bot",
        query: "select 1",
      }),
    ).rejects.toMatchObject({
      code: "QUERY_SCHEMA_LOAD_FAILED",
      message: "Failed to load TailorDB schema for namespace 'tailordb'.",
      suggestion:
        "Ensure the query references TailorDB tables from a single namespace and re-apply if needed.",
    });
  });

  test("splits multiple SQL statements and passes queries array to executeScript", async () => {
    const { executeScript } = await import("#/cli/function/script-executor");

    vi.mocked(executeScript).mockResolvedValue({
      success: true,
      logs: "",
      result: '[{"rows":[{"n":1}],"rowCount":1},{"rows":[{"n":2}],"rowCount":1}]',
    });

    await query({
      workspaceId: "workspace-1",
      configPath: "tailor.config.ts",
      engine: "sql",
      machineUser: "bot",
      query: "SELECT 1; SELECT 2",
    });

    expect(executeScript).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        arg: expect.objectContaining({ queries: ["SELECT 1; ", "SELECT 2"] }),
      }),
    );
  });

  test("does not split semicolons inside string literals", async () => {
    const { executeScript } = await import("#/cli/function/script-executor");

    await query({
      workspaceId: "workspace-1",
      configPath: "tailor.config.ts",
      engine: "sql",
      machineUser: "bot",
      query: `INSERT INTO t VALUES ('hello;world')`,
    });

    const call = vi.mocked(executeScript).mock.calls[0]![0];
    const arg = call.arg as unknown as { queries: string[] };
    expect(arg.queries).toHaveLength(1);
  });

  test("executes GraphQL query via machine user token flow", async () => {
    const { executeScript } = await import("#/cli/function/script-executor");
    const { fetchMachineUserToken } = await import("#/cli/platform/client");

    vi.mocked(executeScript).mockResolvedValue({
      success: true,
      logs: "",
      result: "raw graphql result",
    });

    const result = await query({
      workspaceId: "workspace-1",
      configPath: "tailor.config.ts",
      engine: "gql",
      machineUser: "bot",
      query: "{ viewer { id } }",
    });

    expect(fetchMachineUserToken).toHaveBeenCalledWith(
      "https://app.example.com",
      "client-id",
      "client-secret",
    );
    expect(executeScript).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "query-gql.js",
        arg: {
          endpoint: "https://app.example.com/query",
          accessToken: "mu-token",
          query: "{ viewer { id } }",
        },
      }),
    );

    expect(result).toEqual({
      engine: "gql",
      query: "{ viewer { id } }",
      result: "raw graphql result",
    });
  });

  test("throws when application has no auth namespace", async () => {
    mockClient.getApplication.mockResolvedValue({
      application: {
        url: "https://app.example.com",
      },
    });

    await expect(
      query({
        workspaceId: "workspace-1",
        configPath: "tailor.config.ts",
        engine: "gql",
        machineUser: "bot",
        query: "{ viewer { id } }",
      }),
    ).rejects.toMatchObject({
      code: "AUTH_CONFIG_REQUIRED",
      message: "Application sample-app does not have an auth configuration.",
    });
  });

  test("throws when machine user does not exist", async () => {
    mockClient.getAuthMachineUser.mockResolvedValue(omitUndefined({ machineUser: undefined }));

    await expect(
      query({
        workspaceId: "workspace-1",
        configPath: "tailor.config.ts",
        engine: "gql",
        machineUser: "missing-user",
        query: "{ viewer { id } }",
      }),
    ).rejects.toMatchObject({
      code: "MACHINE_USER_NOT_FOUND",
      message: "Machine user missing-user not found.",
    });
  });

  test("reorders SQL result columns by type field definition order when wildcard is used", async () => {
    const { executeScript } = await import("#/cli/function/script-executor");
    const { extractColumnTemplate } = await import("./sql-type-extractor");
    const { loadTypeFieldOrder } = await import("./type-field-order");

    vi.mocked(extractColumnTemplate).mockReturnValue([{ type: "wildcard", tableNames: ["User"] }]);
    vi.mocked(loadTypeFieldOrder).mockResolvedValue(
      new Map([["User", ["name", "email", "role", "createdAt", "updatedAt"]]]),
    );
    vi.mocked(executeScript).mockResolvedValue({
      success: true,
      logs: "",
      result: JSON.stringify({
        rows: [
          {
            updatedAt: "2024-01-02",
            email: "a@b.com",
            id: "1",
            role: "STAFF",
            name: "Alice",
            createdAt: "2024-01-01",
          },
        ],
        rowCount: 1,
      }),
    });

    const result = await query({
      workspaceId: "workspace-1",
      configPath: "tailor.config.ts",
      engine: "sql",
      machineUser: "bot",
      query: 'select * from "User";',
    });

    expect(result.engine).toBe("sql");
    expect(sqlRowKeys(result.result)).toEqual([
      "id",
      "name",
      "email",
      "role",
      "createdAt",
      "updatedAt",
    ]);
  });

  test("preserves SQL declaration order for explicit columns around wildcard expansion", async () => {
    const { executeScript } = await import("#/cli/function/script-executor");
    const { extractColumnTemplate } = await import("./sql-type-extractor");
    const { loadTypeFieldOrder } = await import("./type-field-order");

    vi.mocked(extractColumnTemplate).mockReturnValue([
      { type: "explicit", name: "orderId" },
      { type: "wildcard", tableNames: ["User"] },
      { type: "explicit", name: "orderName" },
    ]);
    vi.mocked(loadTypeFieldOrder).mockResolvedValue(
      new Map([["User", ["name", "email", "role", "createdAt", "updatedAt"]]]),
    );
    vi.mocked(executeScript).mockResolvedValue({
      success: true,
      logs: "",
      result: JSON.stringify({
        rows: [
          {
            orderName: "Order-A",
            email: "a@b.com",
            orderId: "o1",
            role: "STAFF",
            name: "Alice",
            createdAt: "2024-01-01",
            id: "1",
            updatedAt: "2024-01-02",
          },
        ],
        rowCount: 1,
      }),
    });

    const result = await query({
      workspaceId: "workspace-1",
      configPath: "tailor.config.ts",
      engine: "sql",
      machineUser: "bot",
      query:
        'select o.id as "orderId", u.*, o.name as "orderName" from "User" u join "Order" o on u.id = o."userId";',
    });

    expect(result.engine).toBe("sql");
    expect(sqlRowKeys(result.result)).toEqual([
      "orderId",
      "id",
      "name",
      "email",
      "role",
      "createdAt",
      "updatedAt",
      "orderName",
    ]);
  });

  test("does not reorder columns when explicit column list is used", async () => {
    const { executeScript } = await import("#/cli/function/script-executor");
    const { extractColumnTemplate } = await import("./sql-type-extractor");

    vi.mocked(extractColumnTemplate).mockReturnValue(null);
    vi.mocked(executeScript).mockResolvedValue({
      success: true,
      logs: "",
      result: JSON.stringify({
        rows: [{ email: "a@b.com", name: "Alice" }],
        rowCount: 1,
      }),
    });

    const result = await query({
      workspaceId: "workspace-1",
      configPath: "tailor.config.ts",
      engine: "sql",
      machineUser: "bot",
      query: 'select email, name from "User";',
    });

    expect(sqlRowKeys(result.result)).toEqual(["email", "name"]);
  });

  test("matches columns case-insensitively for unquoted SQL aliases", async () => {
    const { executeScript } = await import("#/cli/function/script-executor");
    const { extractColumnTemplate } = await import("./sql-type-extractor");
    const { loadTypeFieldOrder } = await import("./type-field-order");

    vi.mocked(extractColumnTemplate).mockReturnValue([
      { type: "explicit", name: "uid" },
      { type: "wildcard", tableNames: ["SalesOrder"] },
    ]);
    vi.mocked(loadTypeFieldOrder).mockResolvedValue(
      new Map([["SalesOrder", ["customerID", "total", "createdAt"]]]),
    );
    vi.mocked(executeScript).mockResolvedValue({
      success: true,
      logs: "",
      result: JSON.stringify({
        rows: [
          {
            createdAt: "2024-01-01",
            UID: "u1",
            total: 100,
            id: "o1",
            customerID: "c1",
          },
        ],
        rowCount: 1,
      }),
    });

    const result = await query({
      workspaceId: "workspace-1",
      configPath: "tailor.config.ts",
      engine: "sql",
      machineUser: "bot",
      query:
        'select u.id as UID, o.* from "Customer" u join "SalesOrder" o on u.id = o."customerID";',
    });

    expect(sqlRowKeys(result.result)).toEqual(["UID", "id", "customerID", "total", "createdAt"]);
  });

  test("uses machine user resolved from profile default when machineUser option is absent", async () => {
    const { loadMachineUserName } = await import("#/cli/platform/context");
    vi.mocked(loadMachineUserName).mockResolvedValue("profile-bot");

    await query({
      workspaceId: "workspace-1",
      configPath: "tailor.config.ts",
      engine: "sql",
      query: 'select * from "User";',
    });

    expect(mockClient.getAuthMachineUser).toHaveBeenCalledWith(
      expect.objectContaining({ name: "profile-bot" }),
    );
  });

  test("execution error names the resolved machine user when machineUser option is absent", async () => {
    const { loadMachineUserName } = await import("#/cli/platform/context");
    const { executeScript } = await import("#/cli/function/script-executor");
    vi.mocked(loadMachineUserName).mockResolvedValue("profile-bot");
    mockClient.getAuthMachineUser.mockResolvedValue({
      machineUser: {
        name: "profile-bot",
        clientId: "client-id",
        clientSecret: "client-secret",
      },
    });
    vi.mocked(executeScript).mockResolvedValue({
      success: false,
      logs: "",
      result: "",
      error: "machine user does not exist",
    });

    await expect(
      query({
        workspaceId: "workspace-1",
        configPath: "tailor.config.ts",
        engine: "sql",
        query: 'select * from "User";',
      }),
    ).rejects.toMatchObject({
      code: "MACHINE_USER_NOT_FOUND",
      message: "Machine user 'profile-bot' was not found.",
    });
  });

  test("throws 'Machine user is required' error when no machine user source resolves", async () => {
    const { loadMachineUserName } = await import("#/cli/platform/context");
    vi.mocked(loadMachineUserName).mockResolvedValue(undefined);

    await expect(
      query({
        workspaceId: "workspace-1",
        configPath: "tailor.config.ts",
        engine: "sql",
        query: 'select * from "User";',
      }),
    ).rejects.toMatchObject({
      code: "MACHINE_USER_REQUIRED",
      message: "Machine user is required.",
      suggestion:
        "Specify --machine-user, set TAILOR_PLATFORM_MACHINE_USER_NAME, or set a profile default with 'tailor profile update <profile> --machine-user <name>'.",
    });
  });

  describe("SQL result output", () => {
    async function runSqlCommand(sql: string, scriptResult: string, ...extraArgs: string[]) {
      const { executeScript } = await import("#/cli/function/script-executor");
      vi.mocked(executeScript).mockResolvedValue({ success: true, logs: "", result: scriptResult });
      using outSpy = vi.spyOn(logger, "out").mockImplementation(() => {});
      using infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});
      const result = await runCliCommand(queryCommand, [
        "--engine",
        "sql",
        "-q",
        sql,
        ...extraArgs,
      ]);
      expect(result.success).toBe(true);
      return { out: outSpy.mock.calls, info: infoSpy.mock.calls };
    }

    test.each([
      [
        "affected rows of a write",
        'DELETE FROM "User";',
        '{"rows":[],"rowCount":3,"affectedRows":3}',
        { results: [], rowCount: 3, affectedRows: 3 },
      ],
      [
        "empty result of a read",
        'SELECT * FROM "User";',
        '{"rows":[],"rowCount":0}',
        { results: [], rowCount: 0 },
      ],
      [
        "each statement's result",
        'DELETE FROM "User"; SELECT 1 AS n;',
        '[{"rows":[],"rowCount":2,"affectedRows":2},{"rows":[{"n":1}],"rowCount":1}]',
        [
          { results: [], rowCount: 2, affectedRows: 2 },
          { results: [{ n: 1 }], rowCount: 1 },
        ],
      ],
    ])("prints %s as JSON", async (_label, sql, scriptResult, expected) => {
      using _json = jsonMode();
      const { out } = await runSqlCommand(sql, scriptResult, "--json");

      expect(out).toEqual([[expected]]);
    });

    test.each([
      ["3 rows affected.", 'DELETE FROM "User";', '{"rows":[],"rowCount":3,"affectedRows":3}'],
      ["1 row affected.", 'DELETE FROM "User";', '{"rows":[],"rowCount":1,"affectedRows":1}'],
      ["0 rows affected.", 'DELETE FROM "User";', '{"rows":[],"rowCount":0,"affectedRows":0}'],
      ["No rows returned.", 'SELECT * FROM "User";', '{"rows":[],"rowCount":0}'],
    ])("prints %s for a statement that returns no rows", async (expected, sql, scriptResult) => {
      const { info } = await runSqlCommand(sql, scriptResult);

      expect(info).toEqual([[expected]]);
    });

    test("prints the rows to stdout and the row count to stderr", async () => {
      const result = await runSqlCommand(
        'SELECT * FROM "User";',
        '{"rows":[{"id":"1"},{"id":"2"}],"rowCount":2}',
      );

      expect(result).toEqual({
        out: [[[{ id: "1" }, { id: "2" }], { showNull: true }]],
        info: [["rows: 2"]],
      });
    });
  });

  test("prints the suggestion of a failure in the REPL, when it has one", async () => {
    const { executeScript } = await import("#/cli/function/script-executor");
    vi.mocked(executeScript)
      .mockRejectedValueOnce(new ConnectError("no route", Code.Unavailable))
      .mockRejectedValueOnce(new Error("no suggestion"))
      .mockRejectedValueOnce(
        withErrorDiagnostics(new Error("token renewal failed"), {
          suggestion: "Unlock the keyring.\nOr set TAILOR_PLATFORM_TOKEN.",
        }),
      );
    const prompt = vi
      .fn()
      .mockResolvedValueOnce(['select * from "User";', undefined])
      .mockResolvedValueOnce(['select * from "User";', undefined])
      .mockResolvedValueOnce(['select * from "User";', undefined])
      .mockResolvedValueOnce(["\\q", undefined]);
    vi.mocked(createPrompt).mockReturnValueOnce(prompt as never);
    using stderr = captureStderr();

    await runCliCommand(queryCommand, ["--engine", "sql"]);

    const output = stripAnsi(stderr.output);
    expect(output).toMatch(/\[unavailable\] no route\n {2}Suggestion: Check network connectivity/);
    expect(output).toContain("no suggestion");
    expect(output).toMatch(
      /token renewal failed\n {2}Suggestion: Unlock the keyring\.\n {2}Or set TAILOR_PLATFORM_TOKEN\.$/m,
    );
    expect(output.match(/Suggestion:/g)).toHaveLength(2);
  });
});

describe("resolveQueryCommandInput", () => {
  test("accepts direct query mode", async () => {
    await expect(resolveQueryCommandInput({ query: "select 1;", engine: "sql" })).resolves.toEqual({
      mode: "query",
      query: "select 1;",
    });
  });

  test("reads query text from file", async () => {
    const { readFile } = await import("node:fs/promises");

    await expect(resolveQueryCommandInput({ file: "query.sql", engine: "sql" })).resolves.toEqual({
      mode: "query",
      query: 'select * from "User";',
    });
    expect(readFile).toHaveBeenCalledWith("query.sql", "utf-8");
  });

  test("allows both fields at input-resolution layer", async () => {
    await expect(
      resolveQueryCommandInput({ query: "select 1;", file: "query.sql", engine: "sql" }),
    ).resolves.toEqual({
      mode: "query",
      query: "select 1;",
    });
  });

  test("defaults to repl mode when query is omitted", async () => {
    await expect(resolveQueryCommandInput({ engine: "sql" })).resolves.toEqual({
      mode: "repl",
    });
  });

  test("reads edited query from a temporary file", async () => {
    const { mkdtemp, readFile, writeFile, rm } = await import("node:fs/promises");
    const { openInEditor } = await import("#/cli/ui/editor");

    vi.mocked(mkdtemp).mockResolvedValue("/tmp/tailor-query-123");
    vi.mocked(readFile).mockResolvedValueOnce("select 1;");

    await expect(resolveQueryCommandInput({ edit: true, engine: "sql" })).resolves.toEqual({
      mode: "query",
      query: "select 1;",
    });

    expect(writeFile).toHaveBeenCalledWith("/tmp/tailor-query-123/query.sql", "", "utf-8");
    expect(openInEditor).toHaveBeenCalledWith("/tmp/tailor-query-123/query.sql", "vim");
    expect(rm).toHaveBeenCalledWith("/tmp/tailor-query-123", {
      recursive: true,
      force: true,
    });
  });

  test("aborts edited query when the editor output is empty", async () => {
    const { mkdtemp, readFile } = await import("node:fs/promises");

    vi.mocked(mkdtemp).mockResolvedValue("/tmp/tailor-query-123");
    vi.mocked(readFile).mockResolvedValueOnce("   ");

    await expect(resolveQueryCommandInput({ edit: true, engine: "gql" })).resolves.toEqual({
      mode: "abort",
    });
  });

  test("uses fallback editor when no editor environment variable is configured", async () => {
    const { mkdtemp, readFile } = await import("node:fs/promises");
    const { getEditorCommand, openInEditor } = await import("#/cli/ui/editor");

    vi.mocked(getEditorCommand).mockReturnValue("editor");
    vi.mocked(mkdtemp).mockResolvedValue("/tmp/tailor-query-123");
    vi.mocked(readFile).mockResolvedValueOnce("select 1;");

    await expect(resolveQueryCommandInput({ edit: true, engine: "sql" })).resolves.toEqual({
      mode: "query",
      query: "select 1;",
    });
    expect(openInEditor).toHaveBeenCalledWith("/tmp/tailor-query-123/query.sql", "editor");
  });

  test("uses graphql extension for GraphQL editor mode", async () => {
    const { mkdtemp, readFile, writeFile } = await import("node:fs/promises");
    const { getEditorCommand, openInEditor } = await import("#/cli/ui/editor");

    vi.mocked(getEditorCommand).mockReturnValue("vim");
    vi.mocked(mkdtemp).mockResolvedValue("/tmp/tailor-query-123");
    vi.mocked(readFile).mockResolvedValueOnce("query { viewer { id } }");

    await expect(resolveQueryCommandInput({ edit: true, engine: "gql" })).resolves.toEqual({
      mode: "query",
      query: "query { viewer { id } }",
    });

    expect(writeFile).toHaveBeenCalledWith("/tmp/tailor-query-123/query.graphql", "", "utf-8");
    expect(openInEditor).toHaveBeenCalledWith("/tmp/tailor-query-123/query.graphql", "vim");
  });

  test("surfaces a helpful error when the editor command fails", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { getEditorCommand, openInEditor } = await import("#/cli/ui/editor");

    vi.mocked(getEditorCommand).mockReturnValue("vim");
    vi.mocked(mkdtemp).mockResolvedValue("/tmp/tailor-query-123");
    const cause = new Error("spawn editor ENOENT");
    vi.mocked(openInEditor).mockRejectedValue(cause);

    await expect(resolveQueryCommandInput({ edit: true, engine: "sql" })).rejects.toMatchObject({
      code: "EDITOR_FAILED",
      message: 'Failed to open query editor "vim": spawn editor ENOENT',
      cause,
    });
  });

  test("rethrows a coded editor failure unchanged", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { getEditorCommand, openInEditor } = await import("#/cli/ui/editor");

    vi.mocked(getEditorCommand).mockReturnValue("vim");
    vi.mocked(mkdtemp).mockResolvedValue("/tmp/tailor-query-123");
    const failure = CLIError({
      code: "EDITOR_FAILED",
      message: 'Editor "vim" exited with code 1.',
      context: { editor: "vim", exitCode: 1 },
    });
    vi.mocked(openInEditor).mockRejectedValue(failure);

    await expect(resolveQueryCommandInput({ edit: true, engine: "sql" })).rejects.toBe(failure);
  });

  test("rejects edit mode in non-interactive terminals", async () => {
    const stdinDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: false,
    });

    try {
      await expect(resolveQueryCommandInput({ edit: true, engine: "sql" })).rejects.toMatchObject({
        code: "QUERY_INPUT_REQUIRED",
        message: "Non-interactive terminals are not supported.",
        suggestion: "Pass -q/--query or -f/--file to run a query.",
      });
    } finally {
      if (stdinDescriptor) {
        Object.defineProperty(process.stdin, "isTTY", stdinDescriptor);
      }
    }
  });
});

describe("REPL mode", () => {
  test("is rejected in non-interactive terminals", async () => {
    const stdinDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: false,
    });

    try {
      const result = await runCliCommand(queryCommand, ["--engine", "sql"]);

      expect(result).toMatchObject({
        success: false,
        error: {
          code: "QUERY_INPUT_REQUIRED",
          message: "Non-interactive terminals are not supported.",
          suggestion: "Pass -q/--query or -f/--file to run a query.",
        },
      });
    } finally {
      if (stdinDescriptor) {
        Object.defineProperty(process.stdin, "isTTY", stdinDescriptor);
      }
    }
  });
});

describe("resolveReplCommand", () => {
  test.each([
    ["\\q", "quit"],
    ["\\quit", "quit"],
    ["\\help", "help"],
    ["\\h", "help"],
    ["\\?", "help"],
    ["\\clear", "clear"],
    ["\\c", "clear"],
    ["\\noop", "unknown"],
  ])("resolves %s to %s", (input, expected) => {
    expect(resolveReplCommand(input)).toBe(expected);
  });

  test("returns null for non-command input", () => {
    expect(resolveReplCommand("select 1;")).toBeNull();
  });
});

describe("queryCommand args", () => {
  test.each([
    [
      "query and file",
      { query: "select 1;", file: "query.sql" },
      "Pass either -q/--query or -f/--file, not both.",
    ],
    [
      "edit and query",
      { edit: true, query: "select 1;" },
      "Pass only one of --edit, -q/--query, or -f/--file.",
    ],
    [
      "edit and file",
      { edit: true, file: "query.sql" },
      "Pass only one of --edit, -q/--query, or -f/--file.",
    ],
  ])("rejects when %s are both passed", (_label, extraArgs, expectedMessage) => {
    const result = queryCommand.args.safeParse({
      engine: "sql",
      "machine-user": "bot",
      ...extraArgs,
    });

    expect(result.success).toBe(false);
    if (result.success) {
      throw new Error("expected args parsing to fail");
    }
    expect(result.error.issues[0]?.message).toBe(expectedMessage);
  });

  test("newline-on-enter is optional and passes boolean through", () => {
    const omitted = queryCommand.args.safeParse({
      engine: "sql",
      "machine-user": "bot",
    });
    expect(omitted.success).toBe(true);
    if (!omitted.success) throw new Error("expected args parsing to succeed");
    expect(omitted.data["newline-on-enter"]).toBeUndefined();

    const disabled = queryCommand.args.safeParse({
      engine: "sql",
      "machine-user": "bot",
      "newline-on-enter": false,
    });
    expect(disabled.success).toBe(true);
    if (!disabled.success) throw new Error("expected args parsing to succeed");
    expect(disabled.data["newline-on-enter"]).toBe(false);
  });
});

describe("getReplHistoryPath", () => {
  test.each<[string, QueryEngine, string | undefined, string | undefined, string]>([
    [
      "neither profile nor workspaceId is set",
      "sql",
      undefined,
      undefined,
      "query-history-sql.json",
    ],
    [
      "neither profile nor workspaceId is set",
      "gql",
      undefined,
      undefined,
      "query-history-gql.json",
    ],
    ["profile and workspaceId are empty strings", "sql", "", "", "query-history-sql.json"],
    ["only profile is set", "sql", "dev", undefined, "query-history-sql-dev.json"],
    [
      "only workspaceId is set",
      "gql",
      undefined,
      "ws-abc-123",
      "query-history-gql-ws-abc-123.json",
    ],
    [
      "both profile and workspaceId are set",
      "sql",
      "prod",
      "ws-abc-123",
      "query-history-sql-prod-ws-abc-123.json",
    ],
    [
      "the scope has unsafe characters",
      "sql",
      "team/dev prod",
      "ws/1..2",
      "query-history-sql-team_dev_prod-ws_1..2.json",
    ],
  ])("resolves the path when %s (%s)", (_desc, engine, profile, workspaceId, expectedFile) => {
    expect(getReplHistoryPath(engine, profile, workspaceId)).toBe(
      `${xdg.dir}/tailor-platform/${expectedFile}`,
    );
  });
});
