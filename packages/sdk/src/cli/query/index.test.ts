import { stripVTControlCharacters } from "node:util";
import { Code, ConnectError } from "@connectrpc/connect";
import { collectGarbage } from "@tailor-platform/shared/test-helpers/collect-garbage";
import { createPrompt } from "@toiroakr/read-multiline";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { queryCommand } from "#/cli/commands/query";
import { withErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { RESULT_TOO_LARGE } from "#/cli/function/function-execution";
import { captureStderr, captureStdoutStream } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { tempPlatformConfigDirForTest } from "#/cli/test-helpers/platform-config-dir";
import {
  machineUserTokenRoute,
  platformHttpForTest,
  type PlatformHttpRequest,
} from "#/cli/test-helpers/platform-http";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { runCliCommand } from "#/cli/test-helpers/run-cli-command";
import { ttyStreams } from "#/cli/test-helpers/tty-streams";
import { logger } from "#/cli/ui/logger";
import { getReplHistoryPath, type QueryEngine, queryWith, resolveReplCommand } from "./index";

vi.mock("@toiroakr/read-multiline", async (importOriginal) => ({
  ...(await importOriginal()),
  createPrompt: vi.fn(),
}));

const mockClient = mockOperatorClient({ getApplication: {}, getAuthMachineUser: {} });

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

function usesProfileDefaultMachineUser(machineUser: string) {
  platformLoginForTest({ profiles: { dev: { workspaceId: testWorkspaceId, machineUser } } });
  vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", undefined);
}

function sqlRowKeys(result: unknown): string[] {
  return Object.keys((result as { rows: Record<string, unknown>[] }).rows[0]!);
}

describe("query", () => {
  let deps: FakeCliDeps;
  let httpRequests: PlatformHttpRequest[];

  aroundEach(async (runTest) => {
    platformLoginForTest({ workspaceId: testWorkspaceId });
    vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", "bot");
    httpRequests = platformHttpForTest(machineUserTokenRoute("mu-token"));
    using _tty = ttyStreams({ stdin: true, stdout: true });
    const { loadConfigFile } = await import("#/cli/config/config-loader");
    const { extractAllNamespaces } = await import("#/cli/config/config");
    const { bundleQueryScript } = await import("./query-bundler");
    const { executeScript } = await import("#/cli/function/script-executor");
    const { resolveUniqueTableNamespaces } = await import("#/cli/tailordb/tailordb-namespace");
    const { extractTableNamesFromSql, extractColumnTemplate } =
      await import("./sql-type-extractor");
    const { loadTypeFieldOrder } = await import("./type-field-order");

    deps = fakeCliDeps({ client: mockClient });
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

    const result = await queryWith(deps, {
      workspaceId: testWorkspaceId,
      configPath: "tailor.config.ts",
      engine: "sql",
      machineUser: "bot",
      query: 'select * from "User";',
    });

    expect(bundleQueryScript).toHaveBeenCalledWith("sql", "/project");
    expect(resolveUniqueTableNamespaces).not.toHaveBeenCalled();
    expect(executeScript).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: testWorkspaceId,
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

  test.each([
    { engine: "sql" as const, query: 'select * from "User";' },
    { engine: "gql" as const, query: "{ viewer { id } }" },
  ])("passes the signal to the requests of the $engine query", async ({ engine, query: text }) => {
    const { executeScript } = await import("#/cli/function/script-executor");
    const { signal } = new AbortController();

    await queryWith(deps, {
      workspaceId: testWorkspaceId,
      configPath: "tailor.config.ts",
      engine,
      machineUser: "bot",
      query: text,
      signal,
    });

    expect(mockClient.getApplication).toHaveBeenCalledWith(
      { workspaceId: testWorkspaceId, applicationName: "sample-app" },
      { signal },
    );
    expect(mockClient.getAuthMachineUser).toHaveBeenCalledWith(
      { workspaceId: testWorkspaceId, authNamespace: "auth", name: "bot" },
      { signal },
    );
    expect(executeScript).toHaveBeenCalledWith(expect.objectContaining({ signal }));
  });

  test("rejects with the reason of a signal that aborts while the gql query's token request runs, even after a garbage collection", async () => {
    const tokenRequests = platformHttpForTest({
      "POST /oauth2/token": () => new Promise<Response>(() => {}),
    });
    const controller = new AbortController();
    let outcome: unknown = "pending";
    void queryWith(deps, {
      workspaceId: testWorkspaceId,
      configPath: "tailor.config.ts",
      engine: "gql",
      machineUser: "bot",
      query: "{ viewer { id } }",
      signal: controller.signal,
    }).then(
      () => (outcome = "resolved"),
      (error: unknown) => (outcome = error),
    );
    await vi.waitFor(() => expect(tokenRequests).toHaveLength(1));

    await collectGarbage();
    controller.abort("stopped");

    await vi.waitFor(() => expect(outcome).toBe("stopped"));
  });

  test("rejects with the reason of a signal aborted before the call, without loading the config", async () => {
    const { loadConfigFile } = await import("#/cli/config/config-loader");

    await expect(
      queryWith(deps, {
        workspaceId: testWorkspaceId,
        configPath: "tailor.config.ts",
        engine: "sql",
        machineUser: "bot",
        query: 'select * from "User";',
        signal: AbortSignal.abort("stopped"),
      }),
    ).rejects.toBe("stopped");
    expect(loadConfigFile).not.toHaveBeenCalled();
  });

  test.each([
    { aborted: "the script", request: "executeScript" },
    { aborted: "the machine user lookup", request: "getAuthMachineUser" },
  ] as const)(
    "rejects with the reason of a signal that aborts $aborted, not a request failure",
    async ({ request }) => {
      const { executeScript } = await import("#/cli/function/script-executor");
      const controller = new AbortController();
      const aborting = () => {
        controller.abort("stopped");
        return Promise.reject(new ConnectError("the operation was aborted", Code.Canceled));
      };
      if (request === "executeScript") vi.mocked(executeScript).mockImplementation(aborting);
      else mockClient.getAuthMachineUser.mockImplementationOnce(aborting);

      await expect(
        queryWith(deps, {
          workspaceId: testWorkspaceId,
          configPath: "tailor.config.ts",
          engine: "sql",
          machineUser: "bot",
          query: 'select * from "User";',
          signal: controller.signal,
        }),
      ).rejects.toBe("stopped");
    },
  );

  test.each([
    {
      source: "--machine-user",
      args: ["--machine-user", "other"],
      env: undefined,
      details: 'This profile fixes the machine user to "pinned" for application-data commands.',
    },
    {
      source: "TAILOR_PLATFORM_MACHINE_USER_NAME",
      args: [],
      env: "other",
      details:
        'The machine user is being set to "other" via the TAILOR_PLATFORM_MACHINE_USER_NAME environment variable, which conflicts with this profile\'s pinned machine user "pinned".',
    },
  ])(
    "names $source as what overrides the profile's pinned machine user",
    async ({ args, env, details }) => {
      platformLoginForTest({
        profiles: {
          dev: { workspaceId: testWorkspaceId, machineUser: "pinned", machineUserOverride: "deny" },
        },
      });
      vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", env);

      const result = await runCliCommand(
        queryCommand,
        ["--engine", "sql", "-q", 'select * from "User";', "--profile", "dev", ...args],
        { deps },
      );

      expect(result.error).toMatchObject({
        code: "PROFILE_MACHINE_USER_OVERRIDE_DENIED",
        details,
      });
    },
  );

  test("resolves namespace from SQL type names when multiple namespaces exist, passing the signal", async () => {
    const { extractAllNamespaces } = await import("#/cli/config/config");
    const { resolveUniqueTableNamespaces } = await import("#/cli/tailordb/tailordb-namespace");
    const { executeScript } = await import("#/cli/function/script-executor");
    const { signal } = new AbortController();

    vi.mocked(extractAllNamespaces).mockReturnValue(["crm", "sales"]);
    vi.mocked(resolveUniqueTableNamespaces).mockResolvedValue(new Map([["User", "sales"]]));

    await queryWith(deps, {
      workspaceId: testWorkspaceId,
      configPath: "tailor.config.ts",
      engine: "sql",
      machineUser: "bot",
      query: 'select * from "User";',
      signal,
    });

    expect(resolveUniqueTableNamespaces).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      namespaces: ["crm", "sales"],
      tableNames: ["User"],
      client: mockClient,
      signal,
    });
    expect(executeScript).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "query-sql-sales.js",
      }),
    );
  });

  test("rejects blank SQL query string with parse error", async () => {
    await expect(
      queryWith(deps, {
        workspaceId: testWorkspaceId,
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
      queryWith(deps, {
        workspaceId: testWorkspaceId,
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
      queryWith(deps, {
        workspaceId: testWorkspaceId,
        configPath: "tailor.config.ts",
        engine: "sql",
        machineUser: "bot",
        query: "select 1;",
      }),
    ).rejects.toMatchObject({
      code: "QUERY_NAMESPACE_UNRESOLVED",
      message: "Could not infer namespace from query. Detected namespaces: crm, sales.",
      suggestion:
        "Reference a TailorDB table in the query, whose namespace is resolved from it, or pass `namespace` / `--namespace`.",
      context: { namespaces: ["crm", "sales"] },
    });
  });

  test("rejects a SQL query when the config defines no namespace", async () => {
    const { extractAllNamespaces } = await import("#/cli/config/config");
    vi.mocked(extractAllNamespaces).mockReturnValue([]);

    await expect(
      queryWith(deps, {
        workspaceId: testWorkspaceId,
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
      queryWith(deps, {
        workspaceId: testWorkspaceId,
        configPath: "tailor.config.ts",
        engine: "sql",
        machineUser: "bot",
        query: 'select * from "User", "Ghost";',
      }),
    ).rejects.toMatchObject({
      code: "QUERY_NAMESPACE_UNRESOLVED",
      message: "Could not find namespace for tables in query: Ghost.",
      suggestion:
        "Check the table names against the types deployed in namespaces: crm, sales, or pass `namespace` / `--namespace`.",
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
      queryWith(deps, {
        workspaceId: testWorkspaceId,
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
      queryWith(deps, {
        workspaceId: testWorkspaceId,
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

  test.each<[QueryEngine, string, string]>([
    [
      "sql",
      'select * from "User";',
      "Select fewer rows or fields at once, and leave out any write that is already stored.",
    ],
    [
      "gql",
      "{ viewer { id } }",
      "Select fewer rows or fields at once. Errors of individual fields are not shown here, so check what is stored before you send a write again.",
    ],
  ])("says that the result of a %s query is too large", async (engine, text, suggestion) => {
    const { executeScript } = await import("#/cli/function/script-executor");
    vi.mocked(executeScript).mockResolvedValue({
      success: false,
      logs: "",
      result: RESULT_TOO_LARGE,
      error: RESULT_TOO_LARGE,
    });

    await expect(
      queryWith(deps, {
        workspaceId: testWorkspaceId,
        configPath: "tailor.config.ts",
        engine,
        machineUser: "bot",
        query: text,
      }),
    ).rejects.toMatchObject({
      code: "QUERY_RESULT_TOO_LARGE",
      message: "The query ran, but its result is larger than the 4 MiB that one call can return.",
      suggestion,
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
      queryWith(deps, {
        workspaceId: testWorkspaceId,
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
      queryWith(deps, {
        workspaceId: testWorkspaceId,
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

    await queryWith(deps, {
      workspaceId: testWorkspaceId,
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

    await queryWith(deps, {
      workspaceId: testWorkspaceId,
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

    vi.mocked(executeScript).mockResolvedValue({
      success: true,
      logs: "",
      result: "raw graphql result",
    });

    const result = await queryWith(deps, {
      workspaceId: testWorkspaceId,
      configPath: "tailor.config.ts",
      engine: "gql",
      machineUser: "bot",
      query: "{ viewer { id } }",
    });

    expect(
      httpRequests.map(({ url, body }) => ({
        url: url.href,
        form: Object.fromEntries(new URLSearchParams(body)),
      })),
    ).toEqual([
      {
        url: "https://app.example.com/oauth2/token",
        form: {
          grant_type: "client_credentials",
          client_id: "client-id",
          client_secret: "client-secret",
        },
      },
    ]);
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
      queryWith(deps, {
        workspaceId: testWorkspaceId,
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
    mockClient.getAuthMachineUser.mockRejectedValue(
      new ConnectError("machine user not found", Code.NotFound),
    );

    await expect(
      queryWith(deps, {
        workspaceId: testWorkspaceId,
        configPath: "tailor.config.ts",
        engine: "gql",
        machineUser: "missing-user",
        query: "{ viewer { id } }",
      }),
    ).rejects.toMatchObject({
      code: "MACHINE_USER_NOT_FOUND",
      message: "Machine user missing-user not found.",
      context: { authNamespace: "auth", machineUser: "missing-user" },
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

    const result = await queryWith(deps, {
      workspaceId: testWorkspaceId,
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

    const result = await queryWith(deps, {
      workspaceId: testWorkspaceId,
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

    const result = await queryWith(deps, {
      workspaceId: testWorkspaceId,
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

    const result = await queryWith(deps, {
      workspaceId: testWorkspaceId,
      configPath: "tailor.config.ts",
      engine: "sql",
      machineUser: "bot",
      query:
        'select u.id as UID, o.* from "Customer" u join "SalesOrder" o on u.id = o."customerID";',
    });

    expect(sqlRowKeys(result.result)).toEqual(["UID", "id", "customerID", "total", "createdAt"]);
  });

  test("uses machine user resolved from profile default when machineUser option is absent", async () => {
    usesProfileDefaultMachineUser("profile-bot");

    await queryWith(deps, {
      workspaceId: testWorkspaceId,
      profile: "dev",
      configPath: "tailor.config.ts",
      engine: "sql",
      query: 'select * from "User";',
    });

    expect(mockClient.getAuthMachineUser).toHaveBeenCalledWith(
      expect.objectContaining({ name: "profile-bot" }),
    );
  });

  test("execution error names the resolved machine user when machineUser option is absent", async () => {
    const { executeScript } = await import("#/cli/function/script-executor");
    usesProfileDefaultMachineUser("profile-bot");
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
      queryWith(deps, {
        workspaceId: testWorkspaceId,
        profile: "dev",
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
    vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", undefined);

    await expect(
      queryWith(deps, {
        workspaceId: testWorkspaceId,
        configPath: "tailor.config.ts",
        engine: "sql",
        query: 'select * from "User";',
      }),
    ).rejects.toMatchObject({
      code: "MACHINE_USER_REQUIRED",
      message: "Machine user is required.",
      suggestion:
        "Specify `machineUser` / `--machine-user`, set TAILOR_PLATFORM_MACHINE_USER_NAME, or set a profile default with 'tailor profile update <profile> --machine-user <name>'.",
    });
  });

  async function runQueryCommand(
    engine: QueryEngine,
    queryText: string,
    scriptResult: string,
    ...extraArgs: string[]
  ) {
    const { executeScript } = await import("#/cli/function/script-executor");
    vi.mocked(executeScript).mockResolvedValue({ success: true, logs: "", result: scriptResult });
    using outSpy = vi.spyOn(logger, "out").mockImplementation(() => {});
    using infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});
    const result = await runCliCommand(
      queryCommand,
      ["--engine", engine, "-q", queryText, ...extraArgs],
      { deps },
    );
    expect(result.success).toBe(true);
    return { out: outSpy.mock.calls, info: infoSpy.mock.calls };
  }

  describe("SQL result output", () => {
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
      const { out } = await runQueryCommand("sql", sql, scriptResult, "--json");

      expect(out).toEqual([[expected]]);
    });

    test.each([
      ["3 rows affected.", 'DELETE FROM "User";', '{"rows":[],"rowCount":3,"affectedRows":3}'],
      ["1 row affected.", 'DELETE FROM "User";', '{"rows":[],"rowCount":1,"affectedRows":1}'],
      ["0 rows affected.", 'DELETE FROM "User";', '{"rows":[],"rowCount":0,"affectedRows":0}'],
      ["No rows returned.", 'SELECT * FROM "User";', '{"rows":[],"rowCount":0}'],
    ])("prints %s for a statement that returns no rows", async (expected, sql, scriptResult) => {
      const { info } = await runQueryCommand("sql", sql, scriptResult);

      expect(info).toEqual([[expected]]);
    });

    test("prints the rows to stdout and the row count to stderr", async () => {
      const result = await runQueryCommand(
        "sql",
        'SELECT * FROM "User";',
        '{"rows":[{"id":"1"},{"id":"2"}],"rowCount":2}',
      );

      expect(result).toEqual({
        out: [[[{ id: "1" }, { id: "2" }], { showNull: true }]],
        info: [["rows: 2"]],
      });
    });
  });

  describe("GraphQL result output", () => {
    const gqlQuery = "{ viewer { id } }";
    const gqlResult = '{"viewer":{"id":"1"}}';

    test("prints the result as JSON", async () => {
      using _json = jsonMode();

      const { out } = await runQueryCommand("gql", gqlQuery, gqlResult, "--json");

      expect(out).toEqual([[{ result: { viewer: { id: "1" } } }, { text: expect.any(Function) }]]);
    });

    test("prints the result as indented JSON text", async () => {
      const { executeScript } = await import("#/cli/function/script-executor");
      vi.mocked(executeScript).mockResolvedValue({ success: true, logs: "", result: gqlResult });
      using stdout = captureStdoutStream();
      using _info = vi.spyOn(logger, "info").mockImplementation(() => {});

      await runCliCommand(queryCommand, ["--engine", "gql", "-q", gqlQuery], { deps });

      expect(stdout.output).toBe('{\n  "viewer": {\n    "id": "1"\n  }\n}\n');
    });
  });

  test("prints a REPL query's result as JSON under --json", async () => {
    const prompt = vi
      .fn()
      .mockResolvedValueOnce(['select * from "User";', undefined])
      .mockResolvedValueOnce(["\\q", undefined]);
    vi.mocked(createPrompt).mockReturnValueOnce(prompt as never);
    using _json = jsonMode();
    using outSpy = vi.spyOn(logger, "out").mockImplementation(() => {});

    await runCliCommand(queryCommand, ["--engine", "sql", "--json"], { deps });

    expect(outSpy.mock.calls).toEqual([[{ results: [{ id: "1" }], rowCount: 1 }]]);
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

    await runCliCommand(queryCommand, ["--engine", "sql"], { deps });

    const output = stripVTControlCharacters(stderr.output);
    expect(output).toMatch(/\[unavailable\] no route\n {2}Suggestion: Check network connectivity/);
    expect(output).toContain("no suggestion");
    expect(output).toMatch(
      /token renewal failed\n {2}Suggestion: Unlock the keyring\.\n {2}Or set TAILOR_PLATFORM_TOKEN\.$/m,
    );
    expect(output.match(/Suggestion:/g)).toHaveLength(2);
  });
});

describe("REPL mode", () => {
  test.each([
    ["stdin", { stdin: false, stdout: true }],
    ["stdout", { stdin: true, stdout: false }],
  ])("is rejected when %s is not a terminal", async (_label, terminals) => {
    using _tty = ttyStreams(terminals);

    const result = await runCliCommand(queryCommand, ["--engine", "sql"], {
      deps: fakeCliDeps(),
    });

    expect(result).toMatchObject({
      success: false,
      error: {
        code: "QUERY_INPUT_REQUIRED",
        message: "Non-interactive terminals are not supported.",
        suggestion: "Pass -q/--query or -f/--file to run a query.",
      },
    });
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
    const configDir = tempPlatformConfigDirForTest();
    expect(getReplHistoryPath(engine, profile, workspaceId)).toBe(`${configDir}/${expectedFile}`);
  });
});
