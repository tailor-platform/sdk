import * as fs from "node:fs";
import { Code, ConnectError } from "@connectrpc/connect";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import { FunctionExecution_Status } from "@tailor-platform/tailor-proto/function_resource_pb";
import { WorkflowExecution_Status } from "@tailor-platform/tailor-proto/workflow_resource_pb";
import * as path from "pathe";
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { runMigrationTest } from "#/cli/commands/tailordb/migrate/test";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { deployLockRpcs, heldDeployLock } from "#/cli/test-helpers/deploy-lock";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { brandedDefault } from "#/cli/test-helpers/workspace-config";
import { logger } from "#/cli/ui/logger";
import {
  remoteType,
  snapshotType,
  writeDiff,
  writeInitialSchema,
} from "./test-helpers/schema-fixtures";
import { createMigrationTestDependencies } from "./test-runtime";
import type { CLIError } from "#/cli/errors/errors";
import type { MigrationTestOptions } from "./test-types";

interface FixtureOptions {
  auth?: boolean;
  machineUsers?: Record<string, object>;
  migrationMachineUser?: string | undefined;
  seedMachineUser?: string | undefined;
  seedRows?: boolean;
  migrationScript?: boolean;
  extraSeedNamespace?: boolean;
  appConfig?: boolean;
}

function fixture(directory: string, options: FixtureOptions = {}) {
  const migrationsDir = path.join(directory, "migrations");
  writeInitialSchema(migrationsDir, { User: snapshotType("User") });
  writeDiff(migrationsDir, 1, []);
  if (options.migrationScript) {
    fs.writeFileSync(
      path.join(migrationsDir, "0001/migrate.ts"),
      "export async function main() {}\n",
    );
  }
  const dataDir = path.join(directory, "seed/data");
  fs.mkdirSync(dataDir, { recursive: true });
  if (options.seedRows !== false) {
    fs.writeFileSync(path.join(dataDir, "User.jsonl"), '{"name":"Ada"}\n');
  }
  fs.symlinkSync(path.resolve("node_modules"), path.join(directory, "node_modules"), "junction");
  fs.writeFileSync(
    path.join(directory, "user.ts"),
    'import { db, unsafeAllowAllTypePermission, unsafeAllowAllGqlPermission } from "@tailor-platform/sdk"; export const user = db.table("User", { name: db.string() }).permission(unsafeAllowAllTypePermission).gqlPermission(unsafeAllowAllGqlPermission);\n',
  );
  fs.writeFileSync(
    path.join(directory, "tsconfig.json"),
    '{"compilerOptions":{"target":"ESNext","module":"ESNext"}}',
  );
  if (options.extraSeedNamespace) {
    fs.writeFileSync(
      path.join(directory, "audit.ts"),
      'import { db, unsafeAllowAllTypePermission, unsafeAllowAllGqlPermission } from "@tailor-platform/sdk"; export const audit = db.table("Audit", { name: db.string() }).permission(unsafeAllowAllTypePermission).gqlPermission(unsafeAllowAllGqlPermission);\n',
    );
    fs.writeFileSync(path.join(dataDir, "Audit.jsonl"), '{"name":"Created"}\n');
  }
  const config = {
    name: "migration-test",
    db: {
      tailordb: {
        files: ["./user.ts"],
        migration: { directory: "./migrations", machineUser: options.migrationMachineUser },
      },
      ...(options.extraSeedNamespace ? { audit: { files: ["./audit.ts"] } } : {}),
    },
    ...(options.auth !== false
      ? {
          auth: { name: "auth", machineUsers: options.machineUsers ?? { admin: {}, migrator: {} } },
        }
      : {}),
  };
  const configPath = path.join(directory, "tailor.config.ts");
  fs.writeFileSync(
    configPath,
    `${options.appConfig ? brandedDefault("app-config", JSON.stringify(config)) : `export default ${JSON.stringify(config)};`}
     export const plugins = [{ id: "@tailor-platform/seed", description: "Seed data",
       pluginConfig: ${JSON.stringify({ distPath: path.join(directory, "seed"), machineUserName: options.seedMachineUser })} }];`,
  );
  const assertionPath = path.join(directory, "assert.ts");
  fs.writeFileSync(assertionPath, "export async function main() {}\n");
  const client = mockOperatorClient({
    getWorkspace: { workspace: { id: testWorkspaceId, region: "asia-northeast" } },
    getApplication: { application: { name: "migration-test" } },
    getMetadata: { metadata: { labels: { "sdk-migration": "m0000" } } },
    listTailorDBTypes: {
      tailordbTypes: [remoteType("User", ["id", "name"])],
      nextPageToken: "",
    },
    listTailorDBGQLPermissions: { permissions: [], nextPageToken: "" },
    listMetadata: { results: [], nextPageToken: "" },
    createWorkspace: () => Promise.reject(new Error("Unexpected workspace creation")),
    getUserProfileConfig: () => Promise.reject(new ConnectError("not found", Code.NotFound)),
    ...deployLockRpcs(),
    acquireDeployLock: () => Promise.reject(heldDeployLock()),
    listWorkflows: {},
    listWorkflowExecutions: {},
    execScript: { executionId: "execution" },
    getFunctionExecution: {
      execution: {
        status: FunctionExecution_Status.SUCCESS,
        result: '{"success":true}',
        logEntries: [],
      },
    },
  });
  return {
    client,
    configPath,
    assertionPath,
    dependencies: createMigrationTestDependencies(fakeCliDeps({ client })),
    options: {
      configPath,
      workspaceId: testWorkspaceId,
      data: "seed",
    } satisfies MigrationTestOptions,
  };
}

beforeEach(() => {
  platformLoginForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("migration test machine users", () => {
  test.each([
    { label: "Auth is absent", fixture: { auth: false }, code: "AUTH_CONFIG_REQUIRED" },
    {
      label: "no machine user is available",
      fixture: { machineUsers: {} },
      code: "MACHINE_USER_REQUIRED",
    },
    {
      label: "the seed plugin names an undefined user",
      fixture: { seedMachineUser: "ghost" },
      code: "MACHINE_USER_NOT_FOUND",
    },
    {
      label: "the namespace names an undefined user",
      fixture: { migrationMachineUser: "ghost" },
      code: "MACHINE_USER_NOT_FOUND",
    },
  ])("rejects seed execution before workspace creation when $label", async (row) => {
    using tmp = tempDir("migration-test-machine-user-");
    const app = fixture(tmp.dir, row.fixture);

    await expect(runMigrationTest(app.options, app.dependencies)).rejects.toMatchObject({
      code: row.code,
    });
    expect(app.client.createWorkspace).not.toHaveBeenCalled();
  });

  test("validates seed namespaces without migration history", async () => {
    using tmp = tempDir("migration-test-machine-user-");
    const app = fixture(tmp.dir, { seedRows: false, extraSeedNamespace: true });

    await expect(
      runMigrationTest({ ...app.options, machineUser: "ghost" }, app.dependencies),
    ).rejects.toMatchObject({
      code: "MACHINE_USER_NOT_FOUND",
      context: { machineUsers: [{ namespace: "audit", machineUser: "ghost" }] },
    });
    expect(app.client.createWorkspace).not.toHaveBeenCalled();
  });

  test("reports every seed namespace without a machine user together", async () => {
    using tmp = tempDir("migration-test-machine-user-");
    const app = fixture(tmp.dir, { machineUsers: {}, extraSeedNamespace: true });

    await expect(app.dependencies.prepare(app.options)).rejects.toMatchObject({
      code: "MACHINE_USER_REQUIRED",
      context: { namespaces: ["tailordb", "audit"] },
    });
  });

  test.each([
    {
      label: "explicit override",
      migrationMachineUser: "ghost",
      seedMachineUser: "ghost",
      machineUser: "migrator",
      seedUser: "migrator",
      assertionUser: "migrator",
    },
    {
      label: "seed plugin before namespace config",
      migrationMachineUser: "migrator",
      seedMachineUser: "admin",
      machineUser: undefined,
      seedUser: "admin",
      assertionUser: "migrator",
    },
    {
      label: "namespace config before Auth default",
      migrationMachineUser: "migrator",
      seedMachineUser: undefined,
      machineUser: undefined,
      seedUser: "migrator",
      assertionUser: "migrator",
    },
    {
      label: "first Auth machine user",
      migrationMachineUser: undefined,
      seedMachineUser: undefined,
      machineUser: undefined,
      seedUser: "admin",
      assertionUser: "admin",
    },
  ])("executes seed and assertion scripts using $label", async (row) => {
    using tmp = tempDir("migration-test-machine-user-");
    const app = fixture(tmp.dir, row);
    const options = {
      ...app.options,
      assertionPath: app.assertionPath,
      machineUser: row.machineUser,
    };
    const prepared = await app.dependencies.prepare(options);

    expect(prepared.assertion).toEqual({
      namespace: "tailordb",
      invoker: { namespace: "auth", machineUserName: row.assertionUser },
    });

    await app.dependencies.seedData({
      prepared,
      targetWorkspaceId: "target",
      sourceWorkspaceId: testWorkspaceId,
      applicationName: "migration-test",
    });
    await app.dependencies.runAssertion({
      prepared,
      targetWorkspaceId: "target",
      assertionPath: app.assertionPath,
      assertion: prepared.assertion!,
    });

    expect(app.client.execScript).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "migration-test-seed-tailordb.ts",
        invoker: { namespace: "auth", machineUserName: row.seedUser },
      }),
    );
    expect(app.client.execScript).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "migration-test-assert-tailordb.ts",
        invoker: { namespace: "auth", machineUserName: row.assertionUser },
      }),
    );
  });

  test.each([
    {
      outcome: "passes",
      logs: ["checked 2 rows", "all have a name"],
      printed: [["Assertion logs:\nchecked 2 rows\nall have a name"]],
      failure: undefined,
    },
    {
      outcome: "passes and logs only blank lines",
      logs: ["", ""],
      printed: [],
      failure: undefined,
    },
    {
      outcome: "fails",
      logs: ["checked 2 rows"],
      printed: [["Assertion logs:\nchecked 2 rows"]],
      failure: "Error: a row has no name",
    },
  ])("reports that the caller's assertion $outcome", async ({ logs, printed, failure }) => {
    using tmp = tempDir("migration-test-machine-user-");
    const app = fixture(tmp.dir);
    const prepared = await app.dependencies.prepare({
      ...app.options,
      assertionPath: app.assertionPath,
    });
    const assertion = {
      namespace: "audit",
      invoker: { namespace: "other-auth", machineUserName: "migrator" },
    };
    app.client.execScript.mockResolvedValue({ executionId: "execution", result: failure ?? "" });
    app.client.getFunctionExecution.mockResolvedValue({
      execution: {
        status: failure ? FunctionExecution_Status.FAILED : FunctionExecution_Status.SUCCESS,
        logEntries: logs.map((message) => ({ message })),
      },
    });

    using _logger = silenceLogger("log", "success");
    const rejection = await app.dependencies
      .runAssertion({
        prepared,
        targetWorkspaceId: "target",
        assertionPath: app.assertionPath,
        assertion,
      })
      .catch(({ code, message }: CLIError) => ({ code, message }));

    expect(rejection).toEqual(
      failure && { code: "MIGRATION_TEST_ASSERTION_FAILED", message: failure },
    );
    expect(vi.mocked(logger.log).mock.calls).toEqual(printed);
    expect(vi.mocked(logger.success).mock.calls).toEqual(failure ? [] : [["Assertion passed."]]);
    expect(app.client.execScript).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "migration-test-assert-audit.ts",
        invoker: assertion.invoker,
      }),
    );
  });

  test.each(["seed", "clone"] as const)(
    "allows %s mode without Auth when no scripts run",
    async (data) => {
      using tmp = tempDir("migration-test-machine-user-");
      const app = fixture(tmp.dir, {
        auth: false,
        seedRows: false,
        migrationMachineUser: "unused",
      });
      fs.writeFileSync(path.join(tmp.dir, "seed/data/PendingOnly.jsonl"), '{"name":"Pending"}\n');

      const prepared = await app.dependencies.prepare({ ...app.options, data });
      await app.dependencies.seedData({
        prepared,
        targetWorkspaceId: "target",
        sourceWorkspaceId: testWorkspaceId,
        applicationName: "migration-test",
      });

      expect(app.client.execScript).not.toHaveBeenCalled();
    },
  );

  test("validates assertion users in clone mode before creating a workspace", async () => {
    using tmp = tempDir("migration-test-machine-user-");
    const app = fixture(tmp.dir, { auth: false });

    await expect(
      runMigrationTest(
        { ...app.options, data: "clone", assertionPath: app.assertionPath },
        app.dependencies,
      ),
    ).rejects.toMatchObject({ code: "AUTH_CONFIG_REQUIRED" });
    expect(app.client.createWorkspace).not.toHaveBeenCalled();
  });

  test("validates pending migration script users in clone mode before creating a workspace", async () => {
    using tmp = tempDir("migration-test-machine-user-");
    const app = fixture(tmp.dir, { migrationScript: true, migrationMachineUser: "ghost" });

    await expect(
      runMigrationTest({ ...app.options, data: "clone" }, app.dependencies),
    ).rejects.toMatchObject({
      code: "MACHINE_USER_NOT_FOUND",
      context: { machineUsers: [{ namespace: "tailordb", machineUser: "ghost" }] },
    });
    expect(app.client.createWorkspace).not.toHaveBeenCalled();
  });

  test("allows an explicit user to override an undefined migration script user in clone mode", async () => {
    using tmp = tempDir("migration-test-machine-user-");
    const app = fixture(tmp.dir, {
      migrationScript: true,
      migrationMachineUser: "ghost",
      seedMachineUser: "ghost",
    });

    await expect(
      app.dependencies.prepare({ ...app.options, data: "clone", machineUser: "migrator" }),
    ).resolves.toMatchObject({ pendingNamespaces: ["tailordb"] });
  });

  test("rejects an undefined seed machine user before creating a workspace", async () => {
    using tmp = tempDir("migration-test-machine-user-");
    const app = fixture(tmp.dir);

    await expect(
      runMigrationTest({ ...app.options, machineUser: "typo-user" }, app.dependencies),
    ).rejects.toMatchObject({
      code: "MACHINE_USER_NOT_FOUND",
      suggestion:
        "Pass a machine user defined in auth.machineUsers to --machine-user (admin, migrator), or add 'typo-user' to auth.machineUsers.",
      context: {
        authNamespace: "auth",
        machineUsers: [{ namespace: "tailordb", machineUser: "typo-user" }],
      },
    });
    expect(app.client.createWorkspace).not.toHaveBeenCalled();
  });
});

describe("migration test source application", () => {
  test("looks up a defineConfig() application once in clone mode", async () => {
    using tmp = tempDir("migration-test-source-application-");
    const app = fixture(tmp.dir);

    await expect(
      app.dependencies.prepare({ ...app.options, data: "clone" }),
    ).resolves.toMatchObject({ sourceApplicationName: "migration-test" });
    expect(app.client.getApplication).toHaveBeenCalledExactlyOnceWith({
      workspaceId: testWorkspaceId,
      applicationName: "migration-test",
    });
  });

  test("rejects a defineApp() application missing from the source workspace before creating a workspace in clone mode", async () => {
    using tmp = tempDir("migration-test-source-application-");
    const app = fixture(tmp.dir, { appConfig: true });
    const notFound = new ConnectError(
      "application not found or can not be accessed: migration-test",
      Code.NotFound,
    );
    app.client.getApplication.mockRejectedValue(notFound);

    await expect(
      runMigrationTest({ ...app.options, data: "clone" }, app.dependencies),
    ).rejects.toBe(notFound);
    expect(app.client.getApplication).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      applicationName: "migration-test",
    });
    expect(app.client.createWorkspace).not.toHaveBeenCalled();
  });
});

describe("migration test of a source with a protected table the history does not define", () => {
  function fixtureWithProtectedTable(directory: string) {
    const app = fixture(directory);
    app.client.listTailorDBTypes.mockResolvedValue({
      tailordbTypes: [remoteType("User", ["id", "name"]), remoteType("External", ["id"])],
      nextPageToken: "",
    });
    app.client.listMetadata.mockResolvedValue({
      results: [{ trn: `trn:v1:workspace:${testWorkspaceId}:tailordb:tailordb:type:External` }],
      nextPageToken: "",
    });
    return app;
  }

  test("stops clone mode before creating a workspace", async () => {
    using tmp = tempDir("migration-test-protected-table-");
    const app = fixtureWithProtectedTable(tmp.dir);

    await expect(
      runMigrationTest({ ...app.options, data: "clone" }, app.dependencies),
    ).rejects.toMatchObject({
      code: "MIGRATION_TEST_CLONE_UNSUPPORTED",
      message:
        '--data clone cannot copy tables that the "sdk-keep" label protects and the migration history does not have:\n- TailorDB table "External" in "tailordb"',
      suggestion:
        "Use --data seed. For the job that `tailor setup ci branch --migration-test` generates, run that command again with --migration-test-data seed and every option you passed before: an option you leave out goes back to its default.",
      context: {
        resources: [{ resourceType: "tailordb.type", name: "External", namespace: "tailordb" }],
      },
    });
    expect(app.client.createWorkspace).not.toHaveBeenCalled();
  });

  test("prepares seed mode, which leaves the table out", async () => {
    using tmp = tempDir("migration-test-protected-table-");
    const app = fixtureWithProtectedTable(tmp.dir);

    const prepared = await app.dependencies.prepare(app.options);

    expect(prepared.pendingNamespaces).toEqual(["tailordb"]);
    expect(Object.keys(prepared.baselineSnapshots.get("tailordb")?.tables ?? {})).toEqual(["User"]);
  });
});

test("changes nothing in a target whose deploy lock another run keeps longer than lockWaitTimeout", async () => {
  using _logger = silenceLogger("info", "warn", "log");
  using tmp = tempDir("migration-test-deploy-lock-");
  vi.useFakeTimers({ toFake: ["Date", "hrtime"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { client, dependencies, options } = fixture(tmp.dir);
  client.acquireDeployLock
    .mockRejectedValueOnce(heldDeployLock())
    .mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 50);
      throw heldDeployLock();
    });
  client.getUserProfileConfig.mockResolvedValue({});
  const targetWorkspaceId = "66666666-6666-4666-8666-666666666666";
  platformLoginForTest({ profiles: { staging: { workspaceId: testWorkspaceId } } });

  await expect(
    runMigrationTest(
      { ...options, profile: "staging", targetWorkspaceId, yes: true, lockWaitTimeout: 50 },
      dependencies,
    ),
  ).rejects.toMatchObject({
    next: { args: expect.arrayContaining(["--profile=staging"]) },
    code: "DEPLOY_LOCK_HELD",
    context: { workspaceId: targetWorkspaceId },
  });

  expect(client.acquireDeployLock.mock.calls.map(([request]) => request)).toMatchObject([
    { operation: "tailordb migration test", waiting: false },
    { operation: "tailordb migration test", waiting: true },
  ]);
  expect(logger.info).toHaveBeenCalledWith(
    expect.stringMatching(/is locked by .* Waiting for it\.$/),
  );
  expect(client.getUserProfileConfig).not.toHaveBeenCalled();
});

test("changes nothing in a target where the script of a migration still runs", async () => {
  using _logger = silenceLogger("info", "warn", "log");
  using tmp = tempDir("migration-test-active-run-");
  const { client, dependencies, options } = fixture(tmp.dir);
  client.acquireDeployLock.mockImplementation(deployLockRpcs().acquireDeployLock);
  client.getUserProfileConfig.mockResolvedValue({});
  client.listWorkflows.mockResolvedValue({
    workflows: [{ name: "tailordb-migration--another-db--0001" }],
  });
  client.listWorkflowExecutions.mockResolvedValue({
    executions: [{ id: "run-id", status: WorkflowExecution_Status.RUNNING }],
  });
  const targetWorkspaceId = "66666666-6666-4666-8666-666666666666";

  await expect(
    runMigrationTest({ ...options, targetWorkspaceId, yes: true }, dependencies),
  ).rejects.toMatchObject({ code: "MIGRATION_EXECUTION_ACTIVE" });

  expect(client.getUserProfileConfig).not.toHaveBeenCalled();
  expect(client.releaseDeployLock).toHaveBeenCalledOnce();
});
