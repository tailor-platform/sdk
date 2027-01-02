import { create } from "@bufbuild/protobuf";
import { runCommand } from "@politty/zod";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import {
  TailorDBType_IndexSchema,
  TailorDBTypeSchema,
} from "@tailor-platform/tailor-proto/tailordb_resource_pb";
import * as path from "pathe";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { loadConfigFile } from "#/cli/config/config-loader";
import { errorToJson } from "#/cli/errors/error-json";
import { CLIError } from "#/cli/errors/errors";
import { isMigrationRestricted } from "#/cli/tailordb/migrate/snapshot-remote";
import {
  parsedType,
  remoteType,
  restrictedRemoteType,
  snapshotType,
  writeDiff,
  writeInitialSchema,
  writeRebaselineMarker,
} from "#/cli/tailordb/migrate/test-helpers/schema-fixtures";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { deployLockRpcs } from "#/cli/test-helpers/deploy-lock";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testAccessToken } from "#/cli/test-helpers/platform-login";
import { prompt } from "#/cli/ui/prompt";
import { resolveCommand } from "./resolve";
import {
  enumValueInUseError,
  requiredFieldNullValuesError,
  updateOverMissingValues,
} from "./test-helpers/platform-errors";
import type { TailorDBSnapshotType } from "#/cli/tailordb/migrate/snapshot-types";

const state = vi.hoisted(() => ({
  migrationsDir: "",
  localTypes: {} as Record<string, unknown>,
  serviceConfig: {} as Record<string, unknown>,
  removeMigrationWorkflowResources: vi.fn(),
  assertNoActiveMigrationExecution: vi.fn(),
  readMigrationRunStatus: vi.fn(),
  stderr: [] as string[],
}));

vi.mock("#/cli/config/config-loader", () => ({
  loadConfigFile: vi.fn(),
}));

vi.mock("#/cli/ui/prompt", () => ({
  prompt: { confirm: vi.fn() },
}));

vi.mock("#/cli/deploy/tailordb/migration-workflow", async (importOriginal) => ({
  ...(await importOriginal()),
  removeMigrationWorkflowResources: state.removeMigrationWorkflowResources,
  assertNoActiveMigrationExecution: state.assertNoActiveMigrationExecution,
  readMigrationRunStatus: state.readMigrationRunStatus,
}));

vi.mock("#/cli/services/application", () => ({
  defineApplication: vi.fn(() => ({
    tailorDBServices: [
      {
        namespace: "tailordb",
        config: state.serviceConfig,
        loadTypes: vi.fn().mockResolvedValue(undefined),
        processNamespacePlugins: vi.fn().mockResolvedValue(undefined),
        get types() {
          return state.localTypes;
        },
      },
    ],
    executorService: {
      loadExecutors: vi.fn(() => Promise.resolve({})),
      get executors() {
        return {};
      },
    },
  })),
}));

function createClient() {
  return mockOperatorClient({
    ...deployLockRpcs(),
    listTailorDBTypes: {
      tailordbTypes: ["User", "Post", "Comment"].map((name) => remoteType(name, ["id", "name"])),
      nextPageToken: "",
    },
    createTailorDBType: {},
    updateTailorDBType: {},
    deleteTailorDBType: {},
    listTailorDBGQLPermissions: { permissions: [], nextPageToken: "" },
    createTailorDBGQLPermission: {},
    updateTailorDBGQLPermission: {},
    deleteTailorDBGQLPermission: {},
    getMetadata: {},
    setMetadata: {},
  });
}

let client: ReturnType<typeof createClient>;

function remoteLabels(labels: Record<string, string>): void {
  client.getMetadata.mockResolvedValue({
    metadata: { labels: { "sdk-name": "my-app", ...labels } },
  });
}

function declareFeaturesOfUser(permissions: TailorDBSnapshotType["permissions"] = {}): void {
  const declared = { settings: { publishEvents: true, bulkUpsert: true }, permissions };
  writeInitialSchema(state.migrationsDir, { User: { ...snapshotType("User"), ...declared } });
  state.localTypes["User"] = { ...parsedType("User"), ...declared };
}

function sentUpdates(): { table: string | undefined; restricted: boolean }[] {
  return client.updateTailorDBType.mock.calls.map(([{ tailordbType }]) => ({
    table: tailordbType?.name,
    restricted: isMigrationRestricted(tailordbType?.schema?.settings),
  }));
}

function sentWithReadEnabled(): unknown[] {
  return client.updateTailorDBType.mock.calls.filter(
    ([{ tailordbType }]) => !tailordbType?.schema?.settings?.disableGqlOperations?.read,
  );
}

const LOCAL_HISTORY_ID = "h0123456789abcdef0123456789abcdef";

const workspaceId = "12345678-1234-4abc-8def-123456789012";

describe("tailordb migration resolve", () => {
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    state.stderr = [];
    state.serviceConfig = {};
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      state.stderr.push(String(chunk));
      return true;
    });
    using tmp = tempDir("tailordb-migration-resolve-test-");
    const tmpDir = tmp.dir;
    state.migrationsDir = path.join(tmpDir, "migrations");

    writeInitialSchema(state.migrationsDir, { User: snapshotType("User") });
    writeDiff(state.migrationsDir, 1, [
      { kind: "table_added", typeName: "Post", after: snapshotType("Post") },
    ]);
    writeDiff(state.migrationsDir, 2, [
      { kind: "table_added", typeName: "Comment", after: snapshotType("Comment") },
    ]);
    vi.mocked(loadConfigFile).mockResolvedValue({
      kind: "config",
      config: {
        path: path.join(tmpDir, "tailor.config.ts"),
        db: { tailordb: { migration: { directory: state.migrationsDir } } },
      },
      plugins: [],
    } as unknown as Awaited<ReturnType<typeof loadConfigFile>>);
    state.localTypes = {
      User: parsedType("User"),
      Post: parsedType("Post"),
      Comment: parsedType("Comment"),
    };

    client = createClient();
    state.removeMigrationWorkflowResources.mockResolvedValue(undefined);
    state.assertNoActiveMigrationExecution.mockResolvedValue(undefined);
    remoteLabels({ "sdk-migration": "m0001", "sdk-migration-in-progress": "m0002" });
    platformLoginForTest({ workspaceId, profiles: { staging: { workspaceId } } });
    deps = fakeCliDeps({ client });

    await runTest();

    vi.restoreAllMocks();
    for (const mock of Object.values(state)) {
      if (typeof mock === "function") mock.mockReset();
    }
  });

  function expectNothingWritten(): void {
    expect(client.createTailorDBType).not.toHaveBeenCalled();
    expect(client.updateTailorDBType).not.toHaveBeenCalled();
    expect(client.deleteTailorDBType).not.toHaveBeenCalled();
    expect(client.setMetadata).not.toHaveBeenCalled();
    expect(state.removeMigrationWorkflowResources).not.toHaveBeenCalled();
  }

  test("requires one of --rollback, --complete or --maintenance", async () => {
    const result = await runCommand(resolveCommand, ["--yes"], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/--rollback, --complete or --maintenance/);
    expectNothingWritten();
  });

  test.each([
    ["--rollback", "--complete"],
    ["--rollback", "--maintenance"],
    ["--complete", "--maintenance"],
  ])("refuses %s together with %s", async (...flags) => {
    const result = await runCommand(resolveCommand, [...flags, "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/--rollback, --complete or --maintenance/);
    expectNothingWritten();
  });

  describe("--maintenance", () => {
    function leftInMaintenanceModeAt0001(extraFields: string[] = []): void {
      remoteLabels({ "sdk-migration": "m0001", "sdk-maintenance-mode": "m0001" });
      client.listTailorDBTypes.mockResolvedValue({
        tailordbTypes: [
          restrictedRemoteType("User", ["id", "name", ...extraFields]),
          restrictedRemoteType("Post", ["id", "name"]),
        ],
        nextPageToken: "",
      });
    }

    test("lifts the restrictions and removes the record without moving the checkpoint", async () => {
      using _json = jsonMode();
      using stdout = captureStdout();
      leftInMaintenanceModeAt0001();

      const result = await runCommand(resolveCommand, ["--maintenance", "--yes"], { deps });

      expect(result.success).toBe(true);
      expect(JSON.parse(stdout.output)).toMatchObject({
        resolution: "maintenance",
        checkpoint: 1,
        tables: { created: [], updated: ["User", "Post"], deleted: [] },
      });
      expect(sentUpdates().slice(-2)).toEqual([
        { table: "User", restricted: false },
        { table: "Post", restricted: false },
      ]);
      expect(client.setMetadata).toHaveBeenCalledWith(
        expect.objectContaining({ labels: { "sdk-migration": "m0001", "sdk-name": "my-app" } }),
      );
    });

    test("refuses when no maintenance mode record remains", async () => {
      remoteLabels({ "sdk-migration": "m0001" });

      const result = await runCommand(resolveCommand, ["--maintenance", "--yes"], { deps });

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({ code: "MIGRATION_RESOLVE_NO_MAINTENANCE_RECORD" });
      expectNothingWritten();
    });

    test("refuses when the record names a checkpoint the namespace no longer has", async () => {
      remoteLabels({ "sdk-migration": "m0001", "sdk-maintenance-mode": "m0002" });

      const result = await runCommand(resolveCommand, ["--maintenance", "--yes"], { deps });

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({ code: "MIGRATION_RESOLVE_NO_MAINTENANCE_RECORD" });
      expectNothingWritten();
    });

    test("refuses while a migration is recorded as in progress and points to --rollback and --complete", async () => {
      remoteLabels({
        "sdk-migration": "m0001",
        "sdk-migration-in-progress": "m0002",
        "sdk-maintenance-mode": "m0001",
      });

      const result = await runCommand(resolveCommand, ["--maintenance", "--yes"], { deps });

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({
        code: "MIGRATION_RESOLVE_MAINTENANCE_IN_PROGRESS",
        suggestion: expect.stringContaining("--rollback"),
      });
      expectNothingWritten();
    });

    test("refuses when a table differs from the checkpoint beyond the restrictions", async () => {
      leftInMaintenanceModeAt0001(["email"]);

      const result = await runCommand(resolveCommand, ["--maintenance", "--yes"], { deps });

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({
        code: "MIGRATION_RESOLVE_MAINTENANCE_DRIFT",
        suggestion: expect.stringContaining("migration validate"),
      });
      expect(state.stderr.join("")).toContain("User");
      expectNothingWritten();
    });

    test("points to deploy when a removed table of the committed migration is not deleted yet", async () => {
      leftInMaintenanceModeAt0001();
      remoteLabels({
        "sdk-migration": "m0001",
        "sdk-maintenance-mode": "m0001",
        "sdk-migration-cleanup": "m0001",
      });

      const result = await runCommand(resolveCommand, ["--maintenance", "--yes"], { deps });

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({
        code: "MIGRATION_RESOLVE_MAINTENANCE_CLEANUP_PENDING",
        suggestion: expect.stringContaining("tailor deploy"),
      });
      expectNothingWritten();
    });

    test("points to --rollback when a deploy was interrupted before it recorded the next migration", async () => {
      remoteLabels({ "sdk-migration": "m0001", "sdk-maintenance-mode": "m0001" });
      client.listTailorDBTypes.mockResolvedValue({
        tailordbTypes: [
          remoteType("User", ["id", "name"]),
          remoteType("Post", ["id", "name"]),
          restrictedRemoteType("Comment", ["id", "name"]),
        ],
        nextPageToken: "",
      });

      const result = await runCommand(resolveCommand, ["--maintenance", "--yes"], { deps });

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({
        code: "MIGRATION_RESOLVE_MAINTENANCE_INTERRUPTED",
        suggestion: expect.stringContaining("--rollback"),
      });
      expectNothingWritten();
    });

    test("refuses when the namespace records another migration history", async () => {
      leftInMaintenanceModeAt0001();
      remoteLabels({
        "sdk-migration": "m0001",
        "sdk-maintenance-mode": "m0001",
        "sdk-migration-history": "hother",
      });

      const result = await runCommand(resolveCommand, ["--maintenance", "--yes"], { deps });

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({ code: "MIGRATION_RESOLVE_HISTORY_MISMATCH" });
      expectNothingWritten();
    });

    test("writes nothing when the confirmation is declined", async () => {
      leftInMaintenanceModeAt0001();
      vi.mocked(prompt.confirm).mockResolvedValue(false);

      const result = await runCommand(resolveCommand, ["--maintenance"], { deps });

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({ code: "MIGRATION_RESOLVE_CANCELLED" });
      expectNothingWritten();
    });

    test("says the tables could not be compared when the checkpoint is past the local migrations", async () => {
      remoteLabels({ "sdk-migration": "m0005", "sdk-maintenance-mode": "m0005" });

      const result = await runCommand(resolveCommand, ["--maintenance", "--yes"], { deps });

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({ code: "MIGRATION_RESOLVE_MAINTENANCE_UNVERIFIED" });
      expectNothingWritten();
    });

    test("keeps a maintenance record another deploy wrote while the tables were being updated", async () => {
      leftInMaintenanceModeAt0001();
      client.updateTailorDBType.mockImplementation(async () => {
        remoteLabels({ "sdk-migration": "m0002", "sdk-maintenance-mode": "m0002" });
        return {};
      });

      const result = await runCommand(resolveCommand, ["--maintenance", "--yes"], { deps });

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({ code: "MIGRATION_RESOLVE_STATE_CHANGED" });
      expect(client.setMetadata).not.toHaveBeenCalled();
    });

    test("leaves the record alone when sending the schema fails", async () => {
      leftInMaintenanceModeAt0001();
      client.updateTailorDBType.mockRejectedValue(new Error("update failed"));

      const result = await runCommand(resolveCommand, ["--maintenance", "--yes"], { deps });

      expect(result.success).toBe(false);
      expect(client.updateTailorDBType).toHaveBeenCalledWith(
        expect.objectContaining({ namespaceName: "tailordb" }),
      );
      expect(client.setMetadata).not.toHaveBeenCalled();
    });
  });

  test("refuses when no migration is in progress", async () => {
    remoteLabels({ "sdk-migration": "m0002" });

    const result = await runCommand(
      resolveCommand,
      ["--rollback", "--yes", "--config", "custom.config.ts", "--profile", "staging"],
      { deps },
    );

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/No migration is in progress/);
    expect(result.error).toMatchObject({
      suggestion: expect.stringContaining(
        "`tailor tailordb migration status --namespace tailordb --config=custom.config.ts --workspace-id=12345678-1234-4abc-8def-123456789012 --profile=staging`",
      ),
    });
    expectNothingWritten();
  });

  test("refuses an in-progress record the checkpoint already covers", async () => {
    remoteLabels({ "sdk-migration": "m0002", "sdk-migration-in-progress": "m0002" });

    const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/No migration is in progress/);
    expectNothingWritten();
  });

  test.each(["--rollback", "--complete"])(
    "%s refuses an in-progress record that skips the migration after the checkpoint",
    async (flag) => {
      remoteLabels({ "sdk-migration": "m0000", "sdk-migration-in-progress": "m0002" });

      const result = await runCommand(resolveCommand, [flag, "--yes"], { deps });

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({ code: "MIGRATION_RESOLVE_RECORD_INVALID" });
      expect(String(result.error)).toMatch(
        /records migration 0002 as in progress, but its checkpoint is 0000; the next migration to run would be 0001/,
      );
      expectNothingWritten();
    },
  );

  test.each(["--rollback", "--complete"])(
    "%s refuses an in-progress record other than 0001 when the workspace has no checkpoint",
    async (flag) => {
      remoteLabels({ "sdk-migration-in-progress": "m0002" });

      const result = await runCommand(resolveCommand, [flag, "--yes"], { deps });

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({ code: "MIGRATION_RESOLVE_RECORD_INVALID" });
      expect(String(result.error)).toMatch(
        /records migration 0002 as in progress, but its checkpoint is 0000; the next migration to run would be 0001/,
      );
      expectNothingWritten();
    },
  );

  test("--rollback sends the schema of the migration before the in-progress one", async () => {
    const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(
      client.updateTailorDBType.mock.calls.map(([call]) => call.tailordbType?.name).toSorted(),
    ).toEqual(["Post", "User"]);
    expect(client.createTailorDBType).not.toHaveBeenCalled();
    expect(client.deleteTailorDBType).toHaveBeenCalledTimes(1);
    expect(client.deleteTailorDBType.mock.calls[0]![0]).toMatchObject({
      namespaceName: "tailordb",
      tailordbTypeName: "Comment",
    });
  });

  test.each([
    { state: "lacks", post: restrictedRemoteType("Post", ["id"]), hasAsOptional: false },
    {
      state: "has as optional",
      post: restrictedRemoteType("Post", ["id", "name"], ["name"]),
      hasAsOptional: true,
    },
  ])(
    "--rollback stays in progress and in maintenance mode when rows have no value for a removed required field the table $state",
    async ({ post, hasAsOptional }) => {
      state.serviceConfig = { gqlOperations: { read: false } };
      declareFeaturesOfUser();
      client.listTailorDBTypes.mockResolvedValue({
        tailordbTypes: [
          restrictedRemoteType("User", ["id", "name"]),
          post,
          restrictedRemoteType("Comment", ["id", "name"]),
        ],
        nextPageToken: "",
      });
      client.updateTailorDBType.mockImplementation(
        updateOverMissingValues("Post", "name", hasAsOptional),
      );

      const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

      expect(result.success).toBe(false);
      expect(errorToJson(result.error).error).toMatchObject({
        code: "TAILORDB_REQUIRED_FIELD_HAS_NULL_VALUES",
        suggestion: expect.stringContaining(
          "The schema of migration 0001 marks a field as required",
        ),
      });
      expect(sentUpdates()).toContainEqual({ table: "User", restricted: true });
      expect(sentUpdates().filter(({ restricted }) => !restricted)).toEqual([]);
      expect(sentWithReadEnabled()).toEqual([]);
      expect(client.deleteTailorDBType).not.toHaveBeenCalled();
      expect(client.setMetadata).not.toHaveBeenCalled();
    },
  );

  test("--rollback keeps the checkpoint and drops the in-progress record", async () => {
    const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(client.setMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: {
          "sdk-migration": "m0001",
          "sdk-migration-pre-phase": "m0001",
          "sdk-name": "my-app",
        },
      }),
    );
  });

  test.each([
    { flag: "--rollback", order: ["name", "id"] },
    { flag: "--complete", order: ["id", "name"] },
    { flag: "--maintenance", order: ["id", "name"] },
  ])("$flag leaves an index the code reorders over $order", async ({ flag, order }) => {
    const withIndex = <T extends object>(table: T, ...fields: string[]) => ({
      ...table,
      indexes: { byFields: { fields } },
    });
    writeInitialSchema(state.migrationsDir, {
      User: withIndex(snapshotType("User"), "name", "id"),
    });
    state.localTypes["User"] = withIndex(parsedType("User"), "id", "name");
    const [user, post] = ["User", "Post"].map((name) =>
      create(TailorDBTypeSchema, restrictedRemoteType(name, ["id", "name"])),
    );
    user!.schema!.indexes.byFields = create(TailorDBType_IndexSchema, {
      fieldNames: ["name", "id"],
    });
    client.listTailorDBTypes.mockResolvedValue({
      tailordbTypes: [user!, post!],
      nextPageToken: "",
    });
    if (flag === "--maintenance") {
      remoteLabels({ "sdk-migration": "m0001", "sdk-maintenance-mode": "m0001" });
    }

    const result = await runCommand(resolveCommand, [flag, "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(
      client.updateTailorDBType.mock.calls.flatMap(([{ tailordbType }]) =>
        tailordbType?.name === "User" ? [tailordbType.schema?.indexes?.byFields?.fieldNames] : [],
      ),
    ).toEqual([order, order]);
  });

  test("--complete sends the schema of the in-progress migration", async () => {
    const result = await runCommand(resolveCommand, ["--complete", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(deps.initOperatorClient).toHaveBeenCalledWith(testAccessToken, undefined, {
      createsPlannedResources: true,
    });
    expect(
      client.updateTailorDBType.mock.calls.map(([call]) => call.tailordbType?.name).toSorted(),
    ).toEqual(["Comment", "Post", "User"]);
    expect(client.deleteTailorDBType).not.toHaveBeenCalled();
  });

  test("--complete removes a required field the table has as optional", async () => {
    const { name } = snapshotType("Post").fields;
    writeDiff(state.migrationsDir, 2, [
      { kind: "field_removed", tableName: "Post", fieldName: "name", before: name },
    ]);
    const post = parsedType("Post");
    state.localTypes = {
      User: parsedType("User"),
      Post: { ...post, fields: { id: post.fields.id } },
    };
    client.listTailorDBTypes.mockResolvedValue({
      tailordbTypes: [
        remoteType("User", ["id", "name"]),
        remoteType("Post", ["id", "name"], ["name"]),
      ],
      nextPageToken: "",
    });
    client.updateTailorDBType.mockImplementation(updateOverMissingValues("Post", "name", true));

    const result = await runCommand(resolveCommand, ["--complete", "--yes"], { deps });

    expect(result.success).toBe(true);
    const [update] = client.updateTailorDBType.mock.calls.filter(
      ([{ tailordbType }]) => tailordbType?.name === "Post",
    );
    expect(update?.[0].tailordbType?.schema?.fields).toEqual({});
    expect(client.setMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: {
          "sdk-migration": "m0002",
          "sdk-migration-pre-phase": "m0002",
          "sdk-name": "my-app",
        },
      }),
    );
  });

  test("ends a maintenance mode a deploy left in place after every other change, and removes its record", async () => {
    declareFeaturesOfUser({ gql: [{ conditions: [], actions: ["all"], permit: "allow" }] });
    client.listTailorDBGQLPermissions.mockResolvedValue({
      permissions: [{ typeName: "Post" }],
      nextPageToken: "",
    });
    remoteLabels({
      "sdk-migration": "m0001",
      "sdk-migration-in-progress": "m0002",
      "sdk-maintenance-mode": "m0001",
    });
    client.listTailorDBTypes.mockResolvedValue({
      tailordbTypes: [
        restrictedRemoteType("User", ["id", "name"]),
        restrictedRemoteType("Post", ["id"]),
        restrictedRemoteType("Comment", ["id", "name"]),
      ],
      nextPageToken: "",
    });

    const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(sentUpdates()).toEqual([
      { table: "User", restricted: true },
      { table: "Post", restricted: true },
      { table: "Post", restricted: true },
      { table: "User", restricted: false },
      { table: "Post", restricted: false },
    ]);
    for (const write of [
      client.createTailorDBGQLPermission,
      client.deleteTailorDBGQLPermission,
      client.deleteTailorDBType,
    ]) {
      expect(write).toHaveBeenCalledTimes(1);
      expect(write.mock.invocationCallOrder[0]).toBeLessThan(
        client.updateTailorDBType.mock.invocationCallOrder[3]!,
      );
    }
    expect(client.setMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: expect.not.objectContaining({ "sdk-maintenance-mode": expect.anything() }),
      }),
    );
  });

  test.each([
    { step: "sending the schema", failingUpdate: { restricted: true } },
    { step: "taking a table out of maintenance mode", failingUpdate: { restricted: false } },
  ])("leaves the maintenance mode record alone when $step fails", async ({ failingUpdate }) => {
    remoteLabels({
      "sdk-migration": "m0001",
      "sdk-migration-in-progress": "m0002",
      "sdk-maintenance-mode": "m0001",
    });
    client.listTailorDBTypes.mockResolvedValue({
      tailordbTypes: [
        restrictedRemoteType("User", ["id", "name"]),
        restrictedRemoteType("Post", ["id", "name"]),
      ],
      nextPageToken: "",
    });
    client.updateTailorDBType.mockImplementation(async ({ tailordbType }) => {
      const restricted = isMigrationRestricted(tailordbType?.schema?.settings);
      if (restricted === failingUpdate.restricted) throw new Error("update failed");
      return {};
    });

    const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("--complete moves the checkpoint to the in-progress migration and drops its record", async () => {
    const result = await runCommand(resolveCommand, ["--complete", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(client.setMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: {
          "sdk-migration": "m0002",
          "sdk-migration-pre-phase": "m0002",
          "sdk-name": "my-app",
        },
      }),
    );
  });

  test.each(["--rollback", "--complete"])(
    "%s removes the temporary resources of the in-progress migration",
    async (flag) => {
      const result = await runCommand(resolveCommand, [flag, "--yes"], { deps });

      expect(result.success).toBe(true);
      expect(state.removeMigrationWorkflowResources).toHaveBeenCalledWith(
        expect.anything(),
        "12345678-1234-4abc-8def-123456789012",
        "tailordb",
        2,
      );
    },
  );

  test("a failed cleanup of the temporary resources does not fail the command", async () => {
    state.removeMigrationWorkflowResources.mockRejectedValue(new Error("cleanup failed"));

    const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(state.stderr.join("")).toMatch(
      /Could not remove the temporary resources of migration tailordb\/0002: cleanup failed\nA later deploy removes them\.\n/,
    );
  });

  test("keeps the in-progress record when sending the schema fails", async () => {
    client.updateTailorDBType.mockRejectedValue(new Error("update failed"));

    const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/update failed/);
    expect(client.setMetadata).not.toHaveBeenCalled();
    expect(state.removeMigrationWorkflowResources).not.toHaveBeenCalled();
  });

  test("prints where the namespace ended up under JSON output", async () => {
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      workspaceId: "12345678-1234-4abc-8def-123456789012",
      namespace: "tailordb",
      resolution: "rollback",
      migrationNumber: 2,
      checkpoint: 1,
      tables: { created: [], updated: ["User", "Post"], deleted: ["Comment"] },
      gqlPermissions: { set: [], deleted: [] },
    });
  });

  test("--rollback warns that data written by completed steps stays and steps run again", async () => {
    await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

    const output = state.stderr.join("");
    expect(output).toMatch(/does not undo the data changes/);
    expect(output).toMatch(/run again from the first step/);
    expect(output).toMatch(/Existing data in deleted tables will be lost/);
  });

  test("--complete warns when tables that exist only on the remote will be deleted", async () => {
    client.listTailorDBTypes.mockResolvedValue({
      tailordbTypes: [{ name: "User" }, { name: "Post" }, { name: "Comment" }, { name: "Legacy" }],
      nextPageToken: "",
    });

    await runCommand(resolveCommand, ["--complete", "--yes"], { deps });

    expect(state.stderr.join("")).toMatch(/Existing data in deleted tables will be lost/);
    expect(client.deleteTailorDBType.mock.calls.map(([call]) => call.tailordbTypeName)).toEqual([
      "Legacy",
    ]);
  });

  test("refuses while an execution of the in-progress migration is still running", async () => {
    state.assertNoActiveMigrationExecution.mockRejectedValue(
      CLIError({
        code: "MIGRATION_EXECUTION_ACTIVE",
        message: "Migration tailordb/0002 has an execution that is still running (exec-live).",
      }),
    );

    const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/still running/);
    expect(state.assertNoActiveMigrationExecution).toHaveBeenCalledWith(
      expect.anything(),
      "12345678-1234-4abc-8def-123456789012",
      "tailordb",
      2,
    );
    expectNothingWritten();
  });

  test("refuses when the remote migration history differs from the local one", async () => {
    remoteLabels({
      "sdk-migration": "m0001",
      "sdk-migration-in-progress": "m0002",
      "sdk-migration-history": "h0123456789abcdef0123456789abcdef",
    });

    const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/does not match the local migration history/);
    expectNothingWritten();
  });

  test.each(["--rollback", "--complete"])(
    "%s works when the workspace has neither a checkpoint nor a history ID yet",
    async (flag) => {
      writeRebaselineMarker(state.migrationsDir, LOCAL_HISTORY_ID);
      remoteLabels({ "sdk-migration-in-progress": "m0001" });

      const result = await runCommand(resolveCommand, [flag, "--yes"], { deps });

      expect(result.success).toBe(true);
      expect(client.setMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          labels: expect.objectContaining({ "sdk-migration-history": LOCAL_HISTORY_ID }),
        }),
      );
    },
  );

  test("refuses a rebaselined checkout when the workspace has a checkpoint but no history ID", async () => {
    writeRebaselineMarker(state.migrationsDir, LOCAL_HISTORY_ID);
    remoteLabels({ "sdk-migration": "m0001", "sdk-migration-in-progress": "m0002" });

    const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/does not match the local migration history/);
    expectNothingWritten();
  });

  test("refuses when the remote migration history marker cannot be read", async () => {
    remoteLabels({
      "sdk-migration": "m0001",
      "sdk-migration-in-progress": "m0002",
      "sdk-migration-history": "INVALID",
    });

    const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/does not match the local migration history/);
    expectNothingWritten();
  });

  test("refuses when the migration state changed since it was read", async () => {
    client.getMetadata
      .mockResolvedValueOnce({
        metadata: {
          labels: {
            "sdk-name": "my-app",
            "sdk-migration": "m0001",
            "sdk-migration-in-progress": "m0002",
          },
        },
      })
      .mockResolvedValue({
        metadata: { labels: { "sdk-name": "my-app", "sdk-migration": "m0002" } },
      });

    const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/changed while the command was running/);
    expectNothingWritten();
  });

  test.each([
    {
      records: "records without a value",
      rejection: requiredFieldNullValuesError,
      code: "TAILORDB_REQUIRED_FIELD_HAS_NULL_VALUES",
      cause: "marks a field as required",
    },
    {
      records: "records holding a removed enum value",
      rejection: enumValueInUseError,
      code: "TAILORDB_ENUM_VALUE_IN_USE",
      cause: "removes enum values that records still hold",
    },
  ])(
    "--complete explains how to go on when $records reject the update",
    async ({ rejection, code, cause }) => {
      client.updateTailorDBType.mockRejectedValue(rejection());

      const result = await runCommand(resolveCommand, ["--complete", "--yes"], { deps });

      expect(result.success).toBe(false);
      const { error } = errorToJson(result.error);
      expect(error.code).toBe(code);
      expect(error.suggestion).toContain(cause);
      expect(error.suggestion).toMatch(
        /`tailor query --engine sql`.*run the command again.*stays in progress/s,
      );
      expect(client.setMetadata).not.toHaveBeenCalled();
    },
  );

  describe("a `main` run whose outcome an earlier deploy could not settle", () => {
    const executionId = "0190f3a2-7c1e-7d4b-9a6f-1b2c3d4e5f60";

    aroundEach(async (runTest) => {
      remoteLabels({
        "sdk-migration": "m0001",
        "sdk-migration-in-progress": "m0002-main",
        "sdk-migration-execution": "e0190f3a27c1e7d4b9a6f1b2c3d4e5f60",
      });
      state.readMigrationRunStatus.mockResolvedValue("succeeded");
      await runTest();
    });

    test("reads the outcome of the recorded run", async () => {
      const result = await runCommand(resolveCommand, ["--complete", "--yes"], { deps });

      expect(result.success).toBe(true);
      expect(state.readMigrationRunStatus).toHaveBeenCalledWith(
        expect.anything(),
        "12345678-1234-4abc-8def-123456789012",
        "tailordb",
        { number: 2, executionId, kind: "main" },
      );
      expect(state.stderr.join("")).toMatch(/Run: succeeded/);
      expect(client.setMetadata).toHaveBeenCalledWith(
        expect.objectContaining({
          labels: {
            "sdk-migration": "m0002",
            "sdk-migration-pre-phase": "m0002",
            "sdk-name": "my-app",
          },
        }),
      );
    });

    test("reports the outcome of the run under JSON output", async () => {
      using _json = jsonMode();
      using stdout = captureStdout();

      const result = await runCommand(resolveCommand, ["--complete", "--yes"], { deps });

      expect(result.success).toBe(true);
      expect(JSON.parse(stdout.output)).toMatchObject({
        resolution: "complete",
        migrationNumber: 2,
        checkpoint: 2,
        runStatus: "succeeded",
      });
    });

    test("--rollback warns what it removes and that --complete keeps what a succeeded run wrote", async () => {
      const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

      expect(result.success).toBe(true);
      const output = state.stderr.join("");
      expect(output).toMatch(
        /removes the fields the migration introduced and deletes the tables it introduced together with their data/,
      );
      expect(output).toMatch(/run of migration 0002 succeeded/);
      expect(output).toMatch(/--complete/);
      expect(output).not.toMatch(/from the first step/);
    });

    test.each(["failed", "canceled", "not_started"])(
      "--complete warns that a run that %s left the data unmigrated",
      async (runStatus) => {
        state.readMigrationRunStatus.mockResolvedValue(runStatus);

        const result = await runCommand(resolveCommand, ["--complete", "--yes"], { deps });

        expect(result.success).toBe(true);
        const output = state.stderr.join("");
        expect(output).toMatch(/did not succeed/);
        expect(output).toMatch(/--rollback/);
      },
    );

    test("warns that the outcome could not be confirmed, naming how to check it on the workspace and profile this run used", async () => {
      state.readMigrationRunStatus.mockResolvedValue("unknown");

      const result = await runCommand(
        resolveCommand,
        ["--rollback", "--yes", "--profile", "staging"],
        { deps },
      );

      expect(result.success).toBe(true);
      const output = state.stderr.join("");
      expect(output).toMatch(/could not be confirmed/);
      expect(output).toMatch(
        /`tailor workflow executions --workflow-name \S+ --workspace-id=12345678-1234-4abc-8def-123456789012 --profile=staging`/,
      );
    });

    test("refuses before asking for confirmation while the run is still running", async () => {
      state.readMigrationRunStatus.mockResolvedValue("running");
      vi.mocked(prompt.confirm).mockClear();

      const result = await runCommand(resolveCommand, ["--complete"], { deps });

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({
        code: "MIGRATION_EXECUTION_ACTIVE",
        context: { namespace: "tailordb", migrationNumber: 2, executionId: expect.any(String) },
      });
      expect(prompt.confirm).not.toHaveBeenCalled();
      expectNothingWritten();
    });

    test("refuses when the record changed from a `main` run to steps while the command ran", async () => {
      client.getMetadata
        .mockResolvedValueOnce({
          metadata: {
            labels: {
              "sdk-name": "my-app",
              "sdk-migration": "m0001",
              "sdk-migration-in-progress": "m0002-main",
            },
          },
        })
        .mockResolvedValue({
          metadata: {
            labels: {
              "sdk-name": "my-app",
              "sdk-migration": "m0001",
              "sdk-migration-in-progress": "m0002",
            },
          },
        });

      const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

      expect(result.success).toBe(false);
      expect(String(result.error)).toMatch(/changed while the command was running/);
      expectNothingWritten();
    });
  });

  test("does not read the run of a migration whose steps partly committed", async () => {
    await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

    expect(state.readMigrationRunStatus).not.toHaveBeenCalled();
  });

  test("declining the confirmation writes nothing", async () => {
    vi.mocked(prompt.confirm).mockResolvedValue(false);

    const result = await runCommand(resolveCommand, ["--rollback"], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/cancelled/);
    expectNothingWritten();
  });

  describe("a migration a deploy left in its Pre-phase without recording it", () => {
    /**
     * Leave `Comment`, which migration 0002 adds, as an interrupted Pre-phase of 0002 created it.
     * @param labels - Namespace labels besides the checkpoint at 0001
     */
    function leftInPrePhaseOf0002(labels: Record<string, string> = {}): void {
      remoteLabels({ "sdk-migration": "m0001", ...labels });
      client.listTailorDBTypes.mockResolvedValue({
        tailordbTypes: [
          remoteType("User", ["id", "name"]),
          remoteType("Post", ["id", "name"]),
          restrictedRemoteType("Comment", ["id", "name"]),
        ],
        nextPageToken: "",
      });
    }

    test("--rollback returns the namespace to the checkpoint and reports the interrupted migration", async () => {
      using _json = jsonMode();
      using stdout = captureStdout();
      leftInPrePhaseOf0002();

      const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

      expect(result.success).toBe(true);
      expect(JSON.parse(stdout.output)).toMatchObject({
        resolution: "rollback",
        migrationNumber: 2,
        checkpoint: 1,
        interrupted: true,
        tables: { created: [], deleted: ["Comment"] },
      });
      expect(state.removeMigrationWorkflowResources).toHaveBeenCalledWith(
        expect.anything(),
        "12345678-1234-4abc-8def-123456789012",
        "tailordb",
        2,
      );
    });

    test("--rollback says no deploy recorded the migration and asks to check that none is running", async () => {
      leftInPrePhaseOf0002();

      await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

      const output = state.stderr.join("");
      expect(output).toMatch(/Interrupted: 0002 \(not recorded as in progress\)/);
      expect(output).toMatch(/running deploy by an SDK version without the deploy lock/);
      expect(output).toMatch(/runs again from the start/);
    });

    test("--rollback removes the record of a maintenance mode a deploy left in place", async () => {
      leftInPrePhaseOf0002({ "sdk-maintenance-mode": "m0001" });

      const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

      expect(result.success).toBe(true);
      expect(client.setMetadata).toHaveBeenCalledWith(
        expect.objectContaining({ labels: { "sdk-migration": "m0001", "sdk-name": "my-app" } }),
      );
    });

    test("--rollback also removes the temporary resources of an in-progress record the checkpoint covers", async () => {
      leftInPrePhaseOf0002({ "sdk-migration-in-progress": "m0001" });

      const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

      expect(result.success).toBe(true);
      expect(state.removeMigrationWorkflowResources.mock.calls.map((call) => call[3])).toEqual([
        2, 1,
      ]);
    });

    test("--rollback explains how to go on when records without a value reject the update", async () => {
      leftInPrePhaseOf0002();
      client.updateTailorDBType.mockRejectedValue(requiredFieldNullValuesError());

      const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

      expect(result.success).toBe(false);
      const { suggestion } = errorToJson(result.error).error;
      expect(suggestion).toMatch(/Fill in those records first/);
      expect(suggestion).not.toMatch(/stays in progress/);
    });

    test("--complete refuses, because no migration is in progress", async () => {
      leftInPrePhaseOf0002();

      const result = await runCommand(resolveCommand, ["--complete", "--yes"], { deps });

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({ code: "MIGRATION_RESOLVE_NO_IN_PROGRESS" });
      expectNothingWritten();
    });
  });

  describe("a maintenance mode a deploy recorded at the checkpoint", () => {
    test("--rollback lifts it when every table has the checkpoint's schema", async () => {
      using _json = jsonMode();
      using stdout = captureStdout();
      remoteLabels({ "sdk-migration": "m0001", "sdk-maintenance-mode": "m0001" });
      client.listTailorDBTypes.mockResolvedValue({
        tailordbTypes: [
          restrictedRemoteType("User", ["id", "name"]),
          restrictedRemoteType("Post", ["id", "name"]),
        ],
        nextPageToken: "",
      });

      const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

      expect(result.success).toBe(true);
      expect(JSON.parse(stdout.output)).toMatchObject({
        migrationNumber: 2,
        checkpoint: 1,
        interrupted: true,
        tables: { created: [], updated: ["User", "Post"], deleted: [] },
      });
      expect(client.setMetadata).toHaveBeenCalledWith(
        expect.objectContaining({ labels: { "sdk-migration": "m0001", "sdk-name": "my-app" } }),
      );
    });

    test("--rollback refuses when a table has neither the checkpoint's nor the pre-migration schema", async () => {
      remoteLabels({ "sdk-migration": "m0001", "sdk-maintenance-mode": "m0001" });
      client.listTailorDBTypes.mockResolvedValue({
        tailordbTypes: [
          restrictedRemoteType("User", ["id", "name", "email"]),
          restrictedRemoteType("Post", ["id", "name"]),
        ],
        nextPageToken: "",
      });

      const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({ code: "MIGRATION_RESOLVE_NO_IN_PROGRESS" });
      expectNothingWritten();
    });

    test("--rollback refuses when the namespace records a history ID but no checkpoint", async () => {
      writeRebaselineMarker(state.migrationsDir, LOCAL_HISTORY_ID);
      remoteLabels({ "sdk-migration-history": LOCAL_HISTORY_ID, "sdk-maintenance-mode": "m0000" });
      client.listTailorDBTypes.mockResolvedValue({
        tailordbTypes: [
          restrictedRemoteType("User", ["id", "name"]),
          restrictedRemoteType("Post", ["id", "name"]),
        ],
        nextPageToken: "",
      });

      const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({ code: "MIGRATION_RESOLVE_NO_IN_PROGRESS" });
      expectNothingWritten();
    });

    test("--rollback refuses when no local migration follows the checkpoint", async () => {
      remoteLabels({ "sdk-migration": "m0002", "sdk-maintenance-mode": "m0002" });
      client.listTailorDBTypes.mockResolvedValue({
        tailordbTypes: [
          restrictedRemoteType("User", ["id", "name"]),
          restrictedRemoteType("Post", ["id", "name"]),
          restrictedRemoteType("Comment", ["id", "name"]),
        ],
        nextPageToken: "",
      });

      const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

      expect(result.success).toBe(false);
      expect(result.error).toMatchObject({ code: "MIGRATION_RESOLVE_NO_IN_PROGRESS" });
      expectNothingWritten();
    });
  });

  test("--rollback refuses when the tables match the checkpoint and no migration is in progress", async () => {
    remoteLabels({ "sdk-migration": "m0001" });
    client.listTailorDBTypes.mockResolvedValue({
      tailordbTypes: [remoteType("User", ["id", "name"]), remoteType("Post", ["id", "name"])],
      nextPageToken: "",
    });

    const result = await runCommand(resolveCommand, ["--rollback", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "MIGRATION_RESOLVE_NO_IN_PROGRESS" });
    expectNothingWritten();
  });
});
