import * as fs from "node:fs";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import {
  TailorDBType_IndexSchema,
  TailorDBTypeSchema,
} from "@tailor-platform/tailor-proto/tailordb_resource_pb";
import * as path from "pathe";
import { aroundEach, beforeEach, describe, expect, test, vi } from "vitest";
import { loadConfigFile } from "#/cli/config/config-loader";
import { errorToJson } from "#/cli/errors/error-json";
import {
  parsedType,
  remoteType,
  restrictedRemoteType,
  snapshotField,
  snapshotType,
  writeDiff,
  writeInitialSchema,
  writeRebaselineMarker,
} from "#/cli/tailordb/migrate/test-helpers/schema-fixtures";
import { captureStderr, captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { deployLockRpcs } from "#/cli/test-helpers/deploy-lock";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testAccessToken } from "#/cli/test-helpers/platform-login";
import { prompt } from "#/cli/ui/prompt";
import { syncCommand } from "./sync";
import { migrationDbConfig } from "./test-helpers/migration-config";
import {
  enumValueInUseError,
  requiredFieldNullValuesError,
  updateOverMissingValues,
} from "./test-helpers/platform-errors";

const state = vi.hoisted(() => ({
  migrationsDir: "",
  localTypes: {} as Record<string, unknown>,
  crmTypes: undefined as Record<string, unknown> | undefined,
  executors: {} as Record<string, unknown>,
}));

const client = mockOperatorClient({
  ...deployLockRpcs(),
  listTailorDBTypes: {},
  createTailorDBType: {},
  updateTailorDBType: {},
  deleteTailorDBType: {},
  listTailorDBGQLPermissions: {},
  createTailorDBGQLPermission: {},
  updateTailorDBGQLPermission: {},
  deleteTailorDBGQLPermission: {},
  getMetadata: {},
  setMetadata: {},
});

vi.mock("#/cli/config/config-loader", () => ({
  loadConfigFile: vi.fn(),
}));

vi.mock("#/cli/ui/prompt", () => ({
  prompt: { confirm: vi.fn() },
}));

vi.mock("#/cli/services/application", () => ({
  defineApplication: vi.fn(() => ({
    tailorDBServices: [
      {
        namespace: "tailordb",
        config: {},
        loadTypes: vi.fn().mockResolvedValue(undefined),
        processNamespacePlugins: vi.fn().mockResolvedValue(undefined),
        get types() {
          return state.localTypes;
        },
      },
      ...(state.crmTypes
        ? [
            {
              namespace: "crm-db",
              config: {},
              loadTypes: vi.fn().mockResolvedValue(undefined),
              processNamespacePlugins: vi.fn().mockResolvedValue(undefined),
              types: state.crmTypes,
            },
          ]
        : []),
    ],
    executorService: {
      loadExecutors: vi.fn(() => Promise.resolve(state.executors)),
      get executors() {
        return state.executors;
      },
    },
  })),
}));

const workspaceId = "12345678-1234-4abc-8def-123456789012";

function mockConfig(namespaces: string[] = ["tailordb"]): void {
  vi.mocked(loadConfigFile).mockResolvedValue({
    kind: "config",
    config: {
      path: path.join(path.dirname(state.migrationsDir), "tailor.config.ts"),
      db: migrationDbConfig(namespaces, state.migrationsDir),
    },
    plugins: [],
  } as unknown as Awaited<ReturnType<typeof loadConfigFile>>);
}

describe("tailordb migration sync", () => {
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    using tmp = tempDir("tailordb-migration-sync-test-");
    const tmpDir = tmp.dir;
    state.migrationsDir = path.join(tmpDir, "migrations");

    writeInitialSchema(state.migrationsDir, { User: snapshotType("User") });
    writeDiff(state.migrationsDir, 1, [
      { kind: "table_added", typeName: "Post", after: snapshotType("Post") },
    ]);
    writeDiff(state.migrationsDir, 2, []);
    mockConfig();
    // Local tables matching reconstruct(latest) so the pre-apply consistency
    // check passes by default.
    state.localTypes = { User: parsedType("User"), Post: parsedType("Post") };
    state.crmTypes = undefined;
    state.executors = {};

    client.listTailorDBTypes.mockResolvedValue({
      tailordbTypes: [remoteType("User", ["id", "name"]), { name: "Stale" }],
      nextPageToken: "",
    });
    client.createTailorDBType.mockResolvedValue({});
    client.updateTailorDBType.mockResolvedValue({});
    client.deleteTailorDBType.mockResolvedValue({});
    client.listTailorDBGQLPermissions.mockResolvedValue({ permissions: [], nextPageToken: "" });
    client.createTailorDBGQLPermission.mockResolvedValue({});
    client.updateTailorDBGQLPermission.mockResolvedValue({});
    client.deleteTailorDBGQLPermission.mockResolvedValue({});
    client.getMetadata.mockResolvedValue({
      metadata: {
        labels: { "sdk-migration": "m0002", "sdk-name": "my-app" },
      },
    });
    client.setMetadata.mockResolvedValue({});
    platformLoginForTest({ workspaceId, profiles: { staging: { workspaceId } } });
    deps = fakeCliDeps({ client });

    await runTest();

    vi.restoreAllMocks();
    vi.mocked(prompt.confirm).mockReset();
    client.listTailorDBTypes.mockReset();
    client.createTailorDBType.mockReset();
    client.updateTailorDBType.mockReset();
    client.deleteTailorDBType.mockReset();
    client.listTailorDBGQLPermissions.mockReset();
    client.createTailorDBGQLPermission.mockReset();
    client.updateTailorDBGQLPermission.mockReset();
    client.deleteTailorDBGQLPermission.mockReset();
    client.getMetadata.mockReset();
    client.setMetadata.mockReset();
  });

  test("applies creates/updates/deletes for the target snapshot and sets the label", async () => {
    const result = await runCommand(syncCommand, ["1", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(deps.initOperatorClient).toHaveBeenCalledWith(testAccessToken, undefined, {
      createsPlannedResources: true,
    });
    // Snapshot at 0001 contains User (existing → update) and Post (new → create);
    // remote-only Stale is deleted.
    expect(client.createTailorDBType).toHaveBeenCalledTimes(1);
    expect(client.createTailorDBType.mock.calls[0]![0]).toMatchObject({
      namespaceName: "tailordb",
      tailordbType: { name: "Post" },
    });
    expect(client.updateTailorDBType).toHaveBeenCalledTimes(1);
    expect(client.updateTailorDBType.mock.calls[0]![0]).toMatchObject({
      namespaceName: "tailordb",
      tailordbType: { name: "User" },
    });
    expect(client.deleteTailorDBType).toHaveBeenCalledTimes(1);
    expect(client.deleteTailorDBType.mock.calls[0]![0]).toMatchObject({
      namespaceName: "tailordb",
      tailordbTypeName: "Stale",
    });
    // No remote GQL permissions exist, so none are touched.
    expect(client.deleteTailorDBGQLPermission).not.toHaveBeenCalled();
    expect(client.createTailorDBGQLPermission).not.toHaveBeenCalled();
    expect(client.updateTailorDBGQLPermission).not.toHaveBeenCalled();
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

  describe("a table that lacks a required field of the target snapshot", () => {
    beforeEach(() => {
      client.listTailorDBTypes.mockResolvedValue({
        tailordbTypes: [remoteType("User", ["id"]), { name: "Stale" }],
        nextPageToken: "",
      });
    });

    test("gets the field as optional, then as required before anything is deleted", async () => {
      const result = await runCommand(syncCommand, ["1", "--yes"], { deps });

      expect(result.success).toBe(true);
      expect(client.updateTailorDBType.mock.calls.map(([request]) => request)).toMatchObject(
        [false, true].map((required) => ({
          workspaceId,
          namespaceName: "tailordb",
          tailordbType: { name: "User", schema: { fields: { name: { required } } } },
        })),
      );
      expect(client.createTailorDBType).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          tailordbType: expect.objectContaining({
            name: "Post",
            schema: expect.objectContaining({
              fields: { name: expect.objectContaining({ required: true }) },
            }),
          }),
        }),
      );
      expect(client.updateTailorDBType.mock.invocationCallOrder[1]).toBeLessThan(
        client.deleteTailorDBType.mock.invocationCallOrder[0]!,
      );
    });

    test("keeps the checkpoint and the remote-only tables when rows have no value for the field", async () => {
      client.updateTailorDBType.mockImplementation(updateOverMissingValues("User", "name"));

      const result = await runCommand(syncCommand, ["1", "--yes"], { deps });

      expect(result.success).toBe(false);
      expect(errorToJson(result.error).error.code).toBe("TAILORDB_REQUIRED_FIELD_HAS_NULL_VALUES");
      expect(client.deleteTailorDBType).not.toHaveBeenCalled();
      expect(client.setMetadata).not.toHaveBeenCalled();
    });
  });

  test("sends a table once when its own settings allow no writes and no record events", async () => {
    const settings = { gqlOperations: { create: false, update: false, delete: false } };
    writeInitialSchema(state.migrationsDir, { User: { ...snapshotType("User"), settings } });
    state.localTypes = { User: { ...parsedType("User"), settings }, Post: parsedType("Post") };
    client.listTailorDBTypes.mockResolvedValue({
      tailordbTypes: [restrictedRemoteType("User", ["id", "name"])],
      nextPageToken: "",
    });

    const result = await runCommand(syncCommand, ["1", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(client.updateTailorDBType).toHaveBeenCalledTimes(1);
  });

  test("sends the table scripts and indexes in the field order of the local definitions", async () => {
    const { id, name } = parsedType("User").fields;
    const field = (fieldName: string) => ({
      name: fieldName,
      config: { type: "string" as const, required: true, default: fieldName },
    });
    const snapshotDefault = (value: string) =>
      snapshotField("string", { required: true, default: value });
    const user = snapshotType("User");
    writeInitialSchema(state.migrationsDir, {
      User: {
        ...user,
        fields: { ...user.fields, b: snapshotDefault("b"), a: snapshotDefault("a") },
        indexes: { byFields: { fields: ["b", "a"] } },
      },
    });
    state.localTypes = {
      User: {
        ...parsedType("User"),
        fields: { id, name, a: field("a"), b: field("b") },
        indexes: { byFields: { fields: ["a", "b"] } },
      },
      Post: parsedType("Post"),
    };
    const remoteUser = create(TailorDBTypeSchema, remoteType("User", ["id", "name", "b", "a"]));
    remoteUser.schema!.indexes.byFields = create(TailorDBType_IndexSchema, {
      fieldNames: ["b", "a"],
    });
    client.listTailorDBTypes.mockResolvedValue({ tailordbTypes: [remoteUser], nextPageToken: "" });

    const result = await runCommand(syncCommand, ["1", "--yes"], { deps });

    expect(result.success).toBe(true);
    const written = client.updateTailorDBType.mock.calls.at(-1)?.[0].tailordbType;
    const script = written?.schema?.typeHook?.create?.expr ?? "";
    expect(script).toMatch(/"a"[^]*"b"/);
    expect(written?.schema?.indexes?.byFields?.fieldNames).toEqual(["a", "b"]);
  });

  test("sends a required member of an object field once, as the snapshot has it", async () => {
    const user = snapshotType("User");
    writeInitialSchema(state.migrationsDir, {
      User: {
        ...user,
        fields: {
          ...user.fields,
          address: {
            type: "nested",
            required: false,
            fields: { city: { type: "string", required: true } },
          },
        },
      },
    });
    writeDiff(state.migrationsDir, 1, [
      {
        kind: "field_removed",
        tableName: "User",
        fieldName: "address",
        before: {
          type: "nested",
          required: false,
          fields: { city: { type: "string", required: true } },
        },
      },
    ]);
    state.localTypes = { User: parsedType("User") };

    const result = await runCommand(syncCommand, ["0", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(
      client.updateTailorDBType.mock.calls.map(([request]) => request.tailordbType),
    ).toMatchObject([
      {
        name: "User",
        schema: {
          fields: { address: { required: false, fields: { city: { required: true } } } },
        },
      },
    ]);
  });

  test("removes a maintenance mode record, since the schema it sends puts the tables out of maintenance mode", async () => {
    let labels: Record<string, string> = {
      "sdk-migration": "m0002",
      "sdk-maintenance-mode": "m0002",
      "sdk-name": "my-app",
    };
    client.getMetadata.mockImplementation(async () => ({ metadata: { labels } }));
    client.setMetadata.mockImplementation(async (request) => {
      labels = { ...request.labels };
      return {};
    });

    const result = await runCommand(syncCommand, ["1", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(labels).toEqual({
      "sdk-migration": "m0001",
      "sdk-migration-pre-phase": "m0001",
      "sdk-name": "my-app",
    });
  });

  test("refuses to sync while a migration is in progress", async () => {
    client.getMetadata.mockResolvedValue({
      metadata: { labels: { "sdk-migration": "m0001", "sdk-migration-in-progress": "m0002" } },
    });

    const result = await runCommand(syncCommand, ["1", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/partially applied/);
    expect(client.createTailorDBType).not.toHaveBeenCalled();
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("refuses before reading tables or prompting when the workspace records another migration history", async () => {
    vi.mocked(prompt.confirm).mockResolvedValue(true);
    client.getMetadata.mockResolvedValue({
      metadata: { labels: { "sdk-migration": "m0002", "sdk-migration-history": "hother" } },
    });

    const result = await runCommand(syncCommand, ["1"], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({
      code: "MIGRATION_SYNC_HISTORY_MISMATCH",
      suggestion: expect.stringContaining("--force"),
    });
    expect(prompt.confirm).not.toHaveBeenCalled();
    expect(client.listTailorDBTypes).not.toHaveBeenCalled();
    expect(client.createTailorDBType).not.toHaveBeenCalled();
    expect(client.updateTailorDBType).not.toHaveBeenCalled();
    expect(client.deleteTailorDBType).not.toHaveBeenCalled();
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("prints the applied snapshot under JSON output", async () => {
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(syncCommand, ["1", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      workspaceId: "12345678-1234-4abc-8def-123456789012",
      namespace: "tailordb",
      previousMigrationNumber: 2,
      migrationNumber: 1,
      historyId: null,
      tables: { created: ["Post"], updated: ["User"], deleted: ["Stale"] },
      gqlPermissions: { set: [], deleted: [] },
    });
  });

  test.each<{
    name: string;
    labels: Record<string, string>;
    previousMigrationNumber: number | null;
    changed: boolean;
  }>([
    {
      name: "the remote already matches",
      labels: {
        "sdk-migration": "m0000",
        "sdk-migration-pre-phase": "m0000",
        "sdk-name": "my-app",
      },
      previousMigrationNumber: 0,
      changed: false,
    },
    {
      name: "only a maintenance mode record is removed",
      labels: {
        "sdk-migration": "m0000",
        "sdk-migration-pre-phase": "m0000",
        "sdk-maintenance-mode": "m0000",
        "sdk-name": "my-app",
      },
      previousMigrationNumber: 0,
      changed: true,
    },
    {
      name: "only the label moves",
      labels: { "sdk-name": "my-app" },
      previousMigrationNumber: null,
      changed: true,
    },
  ])("reports an empty snapshot sync under JSON output when $name", async (row) => {
    fs.rmSync(state.migrationsDir, { recursive: true, force: true });
    writeInitialSchema(state.migrationsDir, {});
    state.localTypes = {};
    client.listTailorDBTypes.mockResolvedValue({ tailordbTypes: [], nextPageToken: "" });
    client.getMetadata.mockResolvedValue({ metadata: { labels: row.labels } });
    using _json = jsonMode();
    using stdout = captureStdout();

    const result = await runCommand(syncCommand, ["0", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({
      changed: row.changed,
      workspaceId: "12345678-1234-4abc-8def-123456789012",
      namespace: "tailordb",
      previousMigrationNumber: row.previousMigrationNumber,
      migrationNumber: 0,
      historyId: null,
      tables: { created: [], updated: [], deleted: [] },
      gqlPermissions: { set: [], deleted: [] },
    });
    expect(client.setMetadata).toHaveBeenCalledTimes(row.changed ? 1 : 0);
  });

  test("sets the current migration history ID from a re-baselined snapshot", async () => {
    writeRebaselineMarker(state.migrationsDir, "hcurrent");
    client.getMetadata.mockResolvedValue({ metadata: { labels: { "sdk-name": "my-app" } } });

    const result = await runCommand(syncCommand, ["1", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(client.setMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: {
          "sdk-migration": "m0001",
          "sdk-migration-pre-phase": "m0001",
          "sdk-migration-history": "hcurrent",
          "sdk-name": "my-app",
        },
      }),
    );
  });

  test("keeps a migration history ID that matches the local one", async () => {
    writeRebaselineMarker(state.migrationsDir, "hcurrent");
    vi.mocked(prompt.confirm).mockResolvedValue(true);
    client.getMetadata.mockResolvedValue({
      metadata: { labels: { "sdk-migration": "m0002", "sdk-migration-history": "hcurrent" } },
    });

    const result = await runCommand(syncCommand, ["1"], { deps });

    expect(result.success).toBe(true);
    expect(client.createTailorDBType).toHaveBeenCalledTimes(1);
    expect(client.setMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: {
          "sdk-migration": "m0001",
          "sdk-migration-pre-phase": "m0001",
          "sdk-migration-history": "hcurrent",
        },
      }),
    );
  });

  test("overwrites another migration history after confirmation with --force, naming both IDs", async () => {
    vi.mocked(prompt.confirm).mockResolvedValue(true);
    client.getMetadata.mockResolvedValue({
      metadata: {
        labels: {
          "sdk-migration": "m0002",
          "sdk-migration-history": "hstale",
          "sdk-name": "my-app",
        },
      },
    });
    using stderr = captureStderr();

    const result = await runCommand(syncCommand, ["1", "--force"], { deps });

    expect(result.success).toBe(true);
    expect(stderr.output).toContain(
      "Overwriting the migration history ID hstale with <unset> (--force).",
    );
    expect(prompt.confirm).toHaveBeenCalledTimes(1);
    expect(client.createTailorDBType).toHaveBeenCalledTimes(1);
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

  test("reconciles GQL permissions with the snapshot", async () => {
    const gqlPolicy = { conditions: [], actions: ["read"], permit: "allow" };
    writeInitialSchema(state.migrationsDir, {
      User: { ...snapshotType("User"), permissions: { gql: [gqlPolicy] } } as ReturnType<
        typeof snapshotType
      >,
    });
    state.localTypes = {
      User: { ...(parsedType("User") as object), permissions: { gql: [gqlPolicy] } },
      Post: parsedType("Post"),
    };
    // Remote: a stale permission for a type absent from the snapshot.
    client.listTailorDBGQLPermissions.mockResolvedValue({
      permissions: [{ typeName: "Stale" }],
      nextPageToken: "",
    });

    const result = await runCommand(syncCommand, ["1", "--yes"], { deps });

    expect(result.success).toBe(true);
    // User's permission exists in the snapshot but not remotely → created.
    expect(client.createTailorDBGQLPermission).toHaveBeenCalledWith(
      expect.objectContaining({ namespaceName: "tailordb", typeName: "User" }),
    );
    expect(client.updateTailorDBGQLPermission).not.toHaveBeenCalled();
    // Stale's permission has no snapshot counterpart → deleted before the table.
    expect(client.deleteTailorDBGQLPermission).toHaveBeenCalledWith(
      expect.objectContaining({ namespaceName: "tailordb", typeName: "Stale" }),
    );
  });

  test("accepts 4-digit migration numbers", async () => {
    const result = await runCommand(syncCommand, ["0001", "--yes"], { deps });
    expect(result.success).toBe(true);
    expect(client.setMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: expect.objectContaining({ "sdk-migration": "m0001" }),
      }),
    );
  });

  test("still sets the label when namespace metadata does not exist yet", async () => {
    client.getMetadata.mockRejectedValue(new ConnectError("metadata not found", Code.NotFound));

    const result = await runCommand(syncCommand, ["1", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(client.setMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: { "sdk-migration": "m0001", "sdk-migration-pre-phase": "m0001" },
      }),
    );
  });

  test("refuses to sync when the namespace does not exist remotely", async () => {
    client.listTailorDBTypes.mockRejectedValue(
      new ConnectError("namespace not found", Code.NotFound),
    );

    const result = await runCommand(syncCommand, ["1", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/has not been deployed yet/);
    expect(client.createTailorDBType).not.toHaveBeenCalled();
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("aborts before mutating when reading metadata fails with a non-NotFound error", async () => {
    client.getMetadata.mockRejectedValue(new ConnectError("unavailable", Code.Unavailable));

    const result = await runCommand(syncCommand, ["1", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(client.createTailorDBType).not.toHaveBeenCalled();
    expect(client.updateTailorDBType).not.toHaveBeenCalled();
    expect(client.deleteTailorDBType).not.toHaveBeenCalled();
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("enables publishRecordEvents for tables used by executor record triggers", async () => {
    state.executors = { onUser: { trigger: { kind: "tailordb", tableName: "User" } } };

    const result = await runCommand(syncCommand, ["1", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(client.updateTailorDBType.mock.calls[0]![0]).toMatchObject({
      tailordbType: { name: "User", schema: { settings: { publishRecordEvents: true } } },
    });
    expect(client.createTailorDBType.mock.calls[0]![0]).toMatchObject({
      tailordbType: { name: "Post", schema: { settings: { publishRecordEvents: false } } },
    });
  });

  test.each([
    ["crm-db", false],
    ["tailordb", true],
  ])(
    "publishes a table another namespace also defines only for a trigger naming the synced one (%s: %s)",
    async (namespace, expected) => {
      state.crmTypes = { User: parsedType("User") };
      state.executors = { onUser: { trigger: { kind: "tailordb", tableName: "User", namespace } } };

      const result = await runCommand(syncCommand, ["1", "--yes"], { deps });

      expect(result.success).toBe(true);
      expect(client.updateTailorDBType.mock.calls[0]![0]).toMatchObject({
        tailordbType: { name: "User", schema: { settings: { publishRecordEvents: expected } } },
      });
    },
  );

  test("leaves publishRecordEvents off for a table only a disabled executor triggers on", async () => {
    state.executors = {
      onUser: { disabled: true, trigger: { kind: "tailordb", tableName: "User" } },
    };

    const result = await runCommand(syncCommand, ["1", "--yes"], { deps });

    expect(result.success).toBe(true);
    expect(client.updateTailorDBType.mock.calls[0]![0]).toMatchObject({
      tailordbType: { name: "User", schema: { settings: { publishRecordEvents: false } } },
    });
  });

  test.each(["abc", "00", "01"])("rejects invalid migration number format %j", async (input) => {
    const result = await runCommand(syncCommand, [input, "--yes"], { deps });
    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/Invalid migration number format/);
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("accepts 0 for the baseline snapshot", async () => {
    const result = await runCommand(syncCommand, ["0", "--yes"], { deps });
    expect(result.success).toBe(true);
    expect(client.setMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: expect.objectContaining({ "sdk-migration": "m0000" }),
      }),
    );
  });

  test("rejects when the migration directory has a gap", async () => {
    fs.rmSync(path.join(state.migrationsDir, "0001"), { recursive: true, force: true });

    const result = await runCommand(syncCommand, ["2", "--yes"], { deps });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/Migration file validation failed/);
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("rejects a migration number beyond the working tree's latest", async () => {
    const result = await runCommand(syncCommand, ["3", "--yes"], { deps });
    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/does not exist in working tree/);
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("requires --namespace when multiple namespaces have migrations", async () => {
    mockConfig(["tailordb", "analyticsdb"]);
    const result = await runCommand(syncCommand, ["1", "--yes"], { deps });
    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/specify namespace with --namespace/);
  });

  test("rejects an unknown --namespace", async () => {
    const result = await runCommand(syncCommand, ["1", "--yes", "--namespace", "nope"], { deps });
    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/not found or does not have migrations configured/);
  });

  test("refuses to apply when the migration history does not reproduce local tables", async () => {
    // Local tables lack Post, but reconstruct(latest) contains it — the
    // history (or the working tree) is inconsistent and nothing may be sent.
    state.localTypes = { User: parsedType("User") };
    using stderr = captureStderr();

    const result = await runCommand(syncCommand, ["1", "--yes", "--config", "custom.config.ts"], {
      deps,
    });

    expect(result.success).toBe(false);
    expect(String(result.error)).toMatch(/must reproduce the current local schema/);
    expect(stderr.output).toMatch(
      /run `tailor tailordb migration generate --config=\S+\/tailor\.config\.ts` first/,
    );
    expect(client.listTailorDBTypes).not.toHaveBeenCalled();
    expect(client.createTailorDBType).not.toHaveBeenCalled();
    expect(client.updateTailorDBType).not.toHaveBeenCalled();
    expect(client.deleteTailorDBType).not.toHaveBeenCalled();
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("suggests the deploy of the pending migrations in the config, workspace, and profile of the run", async () => {
    using stderr = captureStderr();

    await runCommand(
      syncCommand,
      ["1", "--yes", "--config", "custom.config.ts", "--profile", "staging"],
      { deps },
    );

    expect(stderr.output).toContain(
      "Run `tailor deploy --config=custom.config.ts --workspace-id=12345678-1234-4abc-8def-123456789012 --profile=staging` to apply migrations 0002–0002",
    );
  });

  test("applies the snapshot when the confirmation prompt is accepted", async () => {
    vi.mocked(prompt.confirm).mockResolvedValue(true);

    const result = await runCommand(syncCommand, ["1"], { deps });

    expect(result.success).toBe(true);
    expect(prompt.confirm).toHaveBeenCalledWith(expect.objectContaining({ default: false }));
    expect(client.createTailorDBType).toHaveBeenCalledTimes(1);
  });

  test("fails without changes when the confirmation prompt is declined", async () => {
    vi.mocked(prompt.confirm).mockResolvedValue(false);

    const result = await runCommand(syncCommand, ["1"], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "MIGRATION_SYNC_CANCELLED" });
    expect(client.createTailorDBType).not.toHaveBeenCalled();
    expect(client.updateTailorDBType).not.toHaveBeenCalled();
    expect(client.deleteTailorDBType).not.toHaveBeenCalled();
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test.each([
    {
      records: "records without a value",
      rejection: requiredFieldNullValuesError,
      code: "TAILORDB_REQUIRED_FIELD_HAS_NULL_VALUES",
      remedy: /marks a field as required.*`tailor query --engine sql`/s,
    },
    {
      records: "records holding a removed enum value",
      rejection: enumValueInUseError,
      code: "TAILORDB_ENUM_VALUE_IN_USE",
      remedy:
        /removes enum values that existing remote records still hold.*`tailor query --engine sql`/s,
    },
  ])(
    "explains how to go on when $records reject the update",
    async ({ rejection, code, remedy }) => {
      client.updateTailorDBType.mockRejectedValue(rejection());

      const result = await runCommand(syncCommand, ["1", "--yes"], { deps });

      expect(result.success).toBe(false);
      const { error } = errorToJson(result.error);
      expect(error.code).toBe(code);
      expect(error.suggestion).toMatch(remedy);
      expect(error.suggestion).toContain("run the sync again");
      expect(client.setMetadata).not.toHaveBeenCalled();
    },
  );
});
