import * as fs from "node:fs";
import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import {
  TailorDBType_PermitAction,
  TailorDBType_TypeConfigSchema,
  TailorDBTypeSchema,
} from "@tailor-platform/tailor-proto/tailordb_resource_pb";
import { WorkflowExecution_Status } from "@tailor-platform/tailor-proto/workflow_resource_pb";
import * as path from "pathe";
import { assert, describe, test, expect, vi, aroundEach } from "vitest";
import { getErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { CLIError } from "#/cli/errors/errors";
import { collectWarnings } from "#/cli/errors/warnings";
import { bundleMigrationScript } from "#/cli/tailordb/migrate/bundler";
import { MAX_SUPPORTED_MIGRATION_FILE_VERSION } from "#/cli/tailordb/migrate/diff-calculator";
import {
  applyPreMigrationFieldAdjustments,
  applyPreMigrationIndexAdjustments,
  createPreMigrationSnapshotType,
} from "#/cli/tailordb/migrate/pre-migration-schema";
import {
  formatMigrationNumber,
  normalizeSchemaSnapshot,
  type SnapshotFieldConfig,
  type TailorDBSnapshotType,
} from "#/cli/tailordb/migrate/snapshot";
import { generateTailorDBTypeManifestFromSnapshot } from "#/cli/tailordb/migrate/snapshot-manifest";
import { createMockMigrationDiff } from "#/cli/tailordb/migrate/test-helpers/migration-diff";
import {
  parsedType,
  snapshotType,
  writeDiff,
  writeInitialSchema,
} from "#/cli/tailordb/migrate/test-helpers/schema-fixtures";
import { namespacedNames } from "#/cli/tailordb/publish-events";
import { captureStderr } from "#/cli/test-helpers/capture-output";
import { createConcurrencyProbe } from "#/cli/test-helpers/concurrency-probe";
import {
  mockOperatorClient,
  type OperatorClientMocks,
  withOperatorClientMocks,
} from "#/cli/test-helpers/operator-client";
import { tailorArgv } from "#/cli/test-helpers/process-argv";
import { symbols } from "#/cli/ui/logger";
import { omitUndefined } from "#/utils/omit-undefined";
import { applicationOwner, resourceTrn, sdkNameLabelKey } from "../label";
import { withDeployProgress } from "../progress";
import { tailorDBPlanResultContext } from "../test-helpers/plan-results";
import { logMigrationPlanNotices } from "./migration-validation";
import { migrationPlanFingerprint } from "./migration-workflow";
import {
  gqlPermissionDeletion,
  trackRemoteTables,
  typeDeletion,
  typeMetaRequest,
} from "./test-helpers/migration-apply";
import {
  applyTailorDB,
  captureMigrationFileState,
  formatTailorDBResourceChangeEntries,
  planTailorDB,
  preflightTailorDB,
  validateAndDetectMigrations,
} from ".";
import type { LoadedConfig } from "#/cli/config/config-loader";
import type { OperatorClient } from "#/cli/platform/client";
import type { Application } from "#/cli/services/application";
import type { ExecutorService } from "#/cli/services/executor/service";
import type { TailorDBService } from "#/cli/services/tailordb/service";
import type {
  FieldDiffChange,
  IndexDiffChange,
  MigrationDiff,
  TableScriptsModifiedChange,
} from "#/cli/tailordb/migrate/diff-calculator";
import type { TailorDBType } from "#/parser/service/tailordb/types";
import type { DeployProgressEvent } from "../progress-events";
import type { PlanContext } from "../types";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type {
  TailorDBServiceSchema,
  TailorDBType as TailorDBTypeMessage,
  TailorDBType_FieldConfigSchema,
  TailorDBType_IndexSchema,
  TailorDBType_TypeSettingSchema,
} from "@tailor-platform/tailor-proto/tailordb_resource_pb";

vi.mock(import("#/cli/process/package-json"), () => ({
  readPackageJson: async () => ({ version: "1.0.0" }),
}));

vi.mock("#/cli/tailordb/migrate/bundler", () => ({
  bundleMigrationScript: vi.fn(async () => ({ bundledCode: "" })),
  bundleMigrationSteps: vi.fn(async () => ({ bundledCode: "" })),
  bundleSingleStepMigration: vi.fn(async () => ({ bundledCode: "" })),
}));

// Mock createChangeSet to suppress output in tests
vi.mock(import("../change-set"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    createChangeSet: (title: string) => ({
      ...original.createChangeSet(title),
      lines: () => [],
    }),
  };
});

// Mock config values for tests
const mockConfig = { path: "/test/tailor.config.ts" } as LoadedConfig;

describe("planTailorDB (service level)", () => {
  const workspaceId = "test-workspace";
  const appName = "test-app";

  function createMockTailorDBService(namespace: string): TailorDBService {
    return {
      namespace,
      config: {},
      types: {},
      typeSourceInfo: {},
      loadTypes: vi.fn().mockResolvedValue({}),
    } as unknown as TailorDBService;
  }

  function createMockExecutorService(): ExecutorService {
    return {
      config: {},
      executors: {},
      loadExecutors: vi.fn().mockResolvedValue({}),
    } as unknown as ExecutorService;
  }

  function createMockClient<K extends keyof OperatorClient = never>(
    existingServices: Array<{
      name: string;
      label?: string;
      sdkVersion?: string | undefined;
    }>,
    overrides?: OperatorClientMocks<K>,
  ): OperatorClient {
    const client = mockOperatorClient({
      listTailorDBServices: {
        tailordbServices: existingServices.map(
          (s): MessageInitShape<typeof TailorDBServiceSchema> => ({
            namespace: { name: s.name },
          }),
        ),
        nextPageToken: "",
      },
      listTailorDBTypes: {
        tailordbTypes: [],
        nextPageToken: "",
      },
      listTailorDBGQLPermissions: {
        permissions: [],
        nextPageToken: "",
      },
      getMetadata: (request) => {
        const name = request.trn?.split(":").pop();
        const service = existingServices.find((s) => s.name === name);
        const labels: Record<string, string> = service?.label
          ? {
              [sdkNameLabelKey]: service.label,
              "sdk-version": service.sdkVersion ?? "v1-0-0",
            }
          : {};
        return { metadata: { labels } };
      },
    });
    return withOperatorClientMocks(client, overrides);
  }

  const appOwner = applicationOwner({ name: appName, id: undefined });

  function createMockApplication(tailorDBServices: TailorDBService[]): Application {
    return {
      name: appName,
      env: {},
      tailorDBServices,
      executorService: createMockExecutorService(),
    } as unknown as Application;
  }

  type RemoteTypeFixture = {
    name: string;
    description: string;
    pluralForm: string;
    fields: Record<string, MessageInitShape<typeof TailorDBType_FieldConfigSchema>>;
  };

  function createRemoteTypeClient(namespace: string, remoteType: RemoteTypeFixture) {
    return mockOperatorClient({
      listTailorDBServices: {
        tailordbServices: [{ namespace: { name: namespace } }],
        nextPageToken: "",
      },
      listTailorDBTypes: {
        tailordbTypes: [
          {
            name: remoteType.name,
            schema: {
              description: remoteType.description,
              fields: remoteType.fields,
              relationships: {},
              settings: {
                aggregation: false,
                bulkUpsert: false,
                draft: false,
                defaultQueryLimitSize: 100n,
                maxBulkUpsertSize: 1000n,
                pluralForm: remoteType.pluralForm,
                publishRecordEvents: false,
                disableGqlOperations: {
                  create: false,
                  update: false,
                  delete: false,
                  read: false,
                },
              },
              extends: false,
              directives: [],
              indexes: {},
              files: {},
              permission: { create: [], read: [], update: [], delete: [] },
            },
          },
        ],
        nextPageToken: "",
      },
      getMetadata: {
        metadata: { labels: { [sdkNameLabelKey]: appName, "sdk-version": "v1-0-0" } },
      },
      listTailorDBGQLPermissions: {
        permissions: [],
        nextPageToken: "",
      },
    });
  }

  test("plans a migration-test baseline snapshot instead of current tables", async () => {
    const tailordb = createMockTailorDBService("tailordb");
    Object.defineProperty(tailordb, "types", {
      value: {
        Current: {
          name: "Current",
          pluralForm: "Currents",
          fields: {},
          forwardRelationships: {},
          backwardRelationships: {},
          settings: {},
          permissions: {},
          files: {},
        },
      },
    });
    const baseline = normalizeSchemaSnapshot({
      version: 1,
      namespace: "tailordb",
      createdAt: "2026-08-05T00:00:00.000Z",
      tables: {
        Legacy: {
          name: "Legacy",
          pluralForm: "Legacies",
          fields: {},
        },
      },
    });
    const client = createMockClient([], {
      createTailorDBService: {},
      createTailorDBType: {},
      setMetadata: {},
    });
    const application = { ...createMockApplication([tailordb]), executorService: undefined };

    const result = await planTailorDB({
      client,
      workspaceId,
      application,
      applications: [],
      owner: applicationOwner(application),
      forRemoval: false,
      config: mockConfig,
      migrationTestBaselines: new Map([
        ["tailordb", { migrationNumber: 3, snapshot: baseline, historyId: null }],
      ]),
      executorUsedTailorDBTables: namespacedNames([]),
    });

    expect(Object.keys(result.context.tailorDBInputs[0]!.types)).toEqual(["Legacy"]);
    expect(result.changeSet.type.creates[0]!.name).toBe("Legacy");
    expect(result.context.executorUsedTables.entries).toEqual([]);

    await applyTailorDB(client, result, "create-update");

    expect(client.setMetadata).not.toHaveBeenCalledWith(
      expect.objectContaining({ labels: expect.objectContaining({ "sdk-migration": "m0003" }) }),
    );
  });

  test("plans a migration-test target snapshot in the code's order instead of drifted current tables", async () => {
    const table = (name: string, fieldNames: string[]) => ({
      ...snapshotType(name),
      fields: Object.fromEntries(
        fieldNames.map((field) => [
          field,
          { type: "string", required: true, hooks: { create: { expr: `"${field}"` } } },
        ]),
      ),
      indexes: { byFields: { fields: fieldNames } },
    });
    const tailordb = createMockTailorDBService("tailordb");
    const { fields, indexes } = table("Committed", ["a", "b"]);
    Object.defineProperty(tailordb, "types", {
      value: {
        Uncommitted: parsedType("Uncommitted"),
        Committed: {
          ...parsedType("Committed"),
          fields: Object.fromEntries(
            Object.entries(fields).map(([name, config]) => [name, { name, config }]),
          ),
          indexes,
        },
      },
    });
    const target = normalizeSchemaSnapshot({
      version: 1,
      namespace: "tailordb",
      createdAt: "2026-08-05T00:00:00.000Z",
      tables: {
        Committed: table("Committed", ["b", "a"]),
        RemovedInCode: table("RemovedInCode", ["b", "a"]),
      },
    });

    const result = await planTailorDB({
      client: createMockClient([]),
      workspaceId,
      application: createMockApplication([tailordb]),
      applications: [],
      owner: appOwner,
      forRemoval: false,
      config: mockConfig,
      migrationTestSnapshots: new Map([["tailordb", target]]),
      testAgain: "Test again.",
    });

    expect(result.changeSet.type.creates.map(({ request }) => request.tailordbType)).toEqual([
      generateTailorDBTypeManifestFromSnapshot(table("Committed", ["a", "b"])),
      generateTailorDBTypeManifestFromSnapshot(table("RemovedInCode", ["b", "a"])),
    ]);
    expect(result.context.migrationTestBaselines).toBeUndefined();
    expect(result.context.testAgain).toBe("Test again.");
  });

  describe("namespaces sharing a migration directory", () => {
    const sharedDirectoryConfig = {
      path: "/test/tailor.config.ts",
      db: {
        tailordb: { migration: { directory: "./migrations" } },
        analyticsdb: { migration: { directory: "./migrations" } },
      },
    } as unknown as LoadedConfig;
    const plan = (forRemoval: boolean) =>
      planTailorDB({
        client: createMockClient([]),
        workspaceId,
        application: createMockApplication([createMockTailorDBService("tailordb")]),
        applications: [],
        owner: appOwner,
        forRemoval,
        config: sharedDirectoryConfig,
      });

    test("rejects the shared directory while planning a deploy", async () => {
      await expect(plan(false)).rejects.toMatchObject({ code: "MIGRATION_DIRECTORY_CONFLICT" });
    });

    test("does not read migration settings when planning a removal", async () => {
      await expect(plan(true)).resolves.toBeDefined();
    });
  });

  describe("steps to skip", () => {
    const plan = (migrationSkipSteps: ReadonlyMap<string, readonly string[]>) =>
      planTailorDB({
        client: createMockClient([]),
        workspaceId,
        application: createMockApplication([createMockTailorDBService("tailordb")]),
        applications: [],
        owner: appOwner,
        forRemoval: false,
        config: mockConfig,
        migrationSkipSteps,
      });

    test("rejects a skip with no partially applied migration while planning, so a dry run reports it too", async () => {
      await expect(plan(new Map([["tailordb", ["backfillUser"]]]))).rejects.toMatchObject({
        code: "MIGRATION_SKIP_STEPS_INVALID",
        context: { namespace: "tailordb", requested: ["backfillUser"] },
      });
    });

    test("leaves a skip for another config's namespace to that config", async () => {
      await expect(plan(new Map([["other-app-ns", ["backfillUser"]]]))).resolves.toBeDefined();
    });
  });

  test("keeps the deploy's recovery arguments for apply", async () => {
    const result = await planTailorDB({
      client: createMockClient([]),
      workspaceId,
      application: createMockApplication([createMockTailorDBService("tailordb")]),
      applications: [],
      owner: appOwner,
      forRemoval: false,
      config: mockConfig,
      migrationRecoveryProfile: "staging",
    });

    expect(result.context.migrationRecoveryProfile).toBe("staging");
  });

  describe("rename scenarios (service level)", () => {
    test("old service is deleted when renamed", async () => {
      const client = createMockClient([{ name: "old-tailordb", label: appName }]);
      const application = createMockApplication([createMockTailorDBService("new-tailordb")]);

      const ctx: PlanContext = {
        client,
        workspaceId,
        application,
        applications: [],
        owner: applicationOwner(application),
        forRemoval: false,
        config: mockConfig,
      };

      const result = await planTailorDB(ctx);

      expect(result.changeSet.service.creates).toHaveLength(1);
      expect(result.changeSet.service.creates[0]!.name).toBe("new-tailordb");
      expect(result.changeSet.service.deletes).toHaveLength(1);
      expect(result.changeSet.service.deletes[0]!.name).toBe("old-tailordb");
    });
  });

  describe("delete scenarios (service level)", () => {
    test("service is deleted when removed from config", async () => {
      const client = createMockClient([
        { name: "tailordb-a", label: appName },
        { name: "tailordb-b", label: appName },
      ]);
      const application = createMockApplication([createMockTailorDBService("tailordb-a")]);

      const ctx: PlanContext = {
        client,
        workspaceId,
        application,
        applications: [],
        owner: applicationOwner(application),
        forRemoval: false,
        config: mockConfig,
      };

      const result = await planTailorDB(ctx);

      expect(result.changeSet.service.unchanged).toHaveLength(1);
      expect(result.changeSet.service.unchanged[0]!.name).toBe("tailordb-a");
      expect(result.changeSet.service.deletes).toHaveLength(1);
      expect(result.changeSet.service.deletes[0]!.name).toBe("tailordb-b");
    });
  });

  describe("label ownership scenarios (service level)", () => {
    test("mixed ownership - only delete own services", async () => {
      const client = createMockClient([
        { name: "my-tailordb", label: appName },
        { name: "other-tailordb", label: "other-app" },
        { name: "unmanaged-tailordb" },
      ]);
      const application = createMockApplication([]);

      const ctx: PlanContext = {
        client,
        workspaceId,
        application,
        applications: [],
        owner: applicationOwner(application),
        forRemoval: false,
        config: mockConfig,
      };

      const result = await planTailorDB(ctx);

      expect(result.changeSet.service.deletes).toHaveLength(1);
      expect(result.changeSet.service.deletes[0]!.name).toBe("my-tailordb");
      expect(result.resourceOwners.has("other-app")).toBe(true);
    });

    test.each([
      { name: "marks", label: appName, sdkVersion: "v0-9-0", forced: true },
      { name: "does not mark", label: "other-app", sdkVersion: undefined, forced: false },
    ])(
      "$name a service update forced by the SDK version (owner $label)",
      async ({ label, sdkVersion, forced }) => {
        const client = createMockClient([{ name: "my-tailordb", label, sdkVersion }]);
        const application = createMockApplication([createMockTailorDBService("my-tailordb")]);

        const result = await planTailorDB({
          client,
          workspaceId,
          application,
          applications: [],
          owner: applicationOwner(application),
          forRemoval: false,
          config: mockConfig,
          noSchemaCheck: true,
        });

        expect(result.changeSet.service.updates).toHaveLength(1);
        expect(result.changeSet.service.updates[0]?.forcedBySdkVersion).toBe(
          forced ? true : undefined,
        );
      },
    );

    test("service whose other SDK labels differ is unchanged with a label refresh", async () => {
      const client = createMockClient([{ name: "my-tailordb", label: appName }]);
      const application = createMockApplication([createMockTailorDBService("my-tailordb")]);
      const desiredLabels = { "sdk-name": appName, "sdk-version": "v1-0-0", "sdk-app-id": "app-1" };

      const result = await planTailorDB({
        client,
        workspaceId,
        application,
        applications: [],
        owner: applicationOwner({ name: appName, id: "1" }),
        forRemoval: false,
        config: mockConfig,
        noSchemaCheck: true,
      });

      expect(result.changeSet.service.updates).toHaveLength(0);
      expect(result.changeSet.service.unchanged).toEqual([
        { name: "my-tailordb", labelRefresh: expect.objectContaining({ labels: desiredLabels }) },
      ]);
    });

    test("labels a workspace namespace with the applications that list it", async () => {
      const client = createMockClient([]);
      const application = createMockApplication([createMockTailorDBService("my-tailordb")]);

      const result = await planTailorDB({
        client,
        workspaceId,
        application,
        applications: [
          {
            name: "shop",
            subgraphs: [{ Type: "tailordb", Name: "my-tailordb" }],
            authNamespace: undefined,
            settings: {},
          },
          {
            name: "admin",
            subgraphs: [{ Type: "tailordb", Name: "my-tailordb" }],
            authNamespace: undefined,
            settings: {},
          },
          { name: "landing", subgraphs: [], authNamespace: undefined, settings: {} },
        ],
        owner: { kind: "workspace" },
        forRemoval: false,
        config: mockConfig,
        noSchemaCheck: true,
      });

      const [create] = result.changeSet.service.creates;
      expect(create!.metaRequest).toMatchObject({
        trn: resourceTrn(workspaceId, "tailordb", "my-tailordb"),
        labels: { "sdk-on-app-shop": "", "sdk-on-app-admin": "" },
      });
      expect(create!.metaRequest.labels).not.toHaveProperty("sdk-on-app-landing");
    });

    test("reports an unmanaged service with its resource type and label", async () => {
      const client = createMockClient([{ name: "my-tailordb" }]);
      const application = createMockApplication([createMockTailorDBService("my-tailordb")]);

      const result = await planTailorDB({
        client,
        workspaceId,
        application,
        applications: [],
        owner: applicationOwner(application),
        forRemoval: false,
        config: mockConfig,
        noSchemaCheck: true,
      });

      expect(result.unmanaged).toEqual([
        {
          resourceType: "tailordb.service",
          resourceLabel: "TailorDB namespace",
          resourceName: "my-tailordb",
        },
      ]);
    });
  });

  describe("nested field manifest mapping", () => {
    test.each([
      { disabled: true, expected: false, label: "a disabled executor does not subscribe" },
      { disabled: false, expected: true, label: "an enabled executor subscribes" },
    ])("$label", async ({ disabled, expected }) => {
      const tailorDBService = createMockTailorDBService("shared-db");
      const userType: TailorDBType = {
        name: "User",
        pluralForm: "Users",
        description: "User table",
        fields: { name: { name: "name", config: { type: "string" } } },
        forwardRelationships: {},
        backwardRelationships: {},
        settings: {},
        permissions: {},
        files: {},
      };
      Object.defineProperty(tailorDBService, "types", {
        value: { [userType.name]: userType },
      });

      const application = createMockApplication([tailorDBService]);
      Object.defineProperty(application, "executorService", {
        value: {
          config: {},
          executors: {},
          loadExecutors: vi.fn().mockResolvedValue({
            "/onUser.ts": {
              name: "on-user",
              disabled,
              trigger: { kind: "tailordb", tableName: "User" },
            },
          }),
        },
      });

      const result = await planTailorDB({
        client: createMockClient([]),
        workspaceId,
        application,
        applications: [],
        owner: applicationOwner(application),
        forRemoval: false,
        config: mockConfig,
      });

      const createdType = result.changeSet.type.creates[0]!.request.tailordbType;
      expect(createdType?.schema?.settings?.publishRecordEvents).toBe(expected);
    });

    describe("publishEvents", () => {
      function createTypeWith(publishEvents: boolean | undefined): TailorDBType {
        return {
          name: "User",
          pluralForm: "Users",
          description: "User table",
          fields: { name: { name: "name", config: { type: "string" } } },
          forwardRelationships: {},
          backwardRelationships: {},
          settings: publishEvents === undefined ? {} : { publishEvents },
          permissions: {},
          files: {},
        };
      }

      function createClientWithRemoteType(publishRecordEvents: boolean): OperatorClient {
        return createMockClient([{ name: "shared-db", label: appName }], {
          listTailorDBTypes: {
            tailordbTypes: [{ name: "User", schema: { settings: { publishRecordEvents } } }],
            nextPageToken: "",
          },
        });
      }

      type PlanWithParams = {
        publishEvents: boolean | undefined;
        subscribed: boolean;
        remote?: boolean;
      };

      async function planWith(params: PlanWithParams) {
        const { publishEvents, subscribed, remote } = params;
        const tailorDBService = createMockTailorDBService("shared-db");
        const userType = createTypeWith(publishEvents);
        Object.defineProperty(tailorDBService, "types", {
          value: { [userType.name]: userType },
        });
        return await planTailorDB({
          client: remote === undefined ? createMockClient([]) : createClientWithRemoteType(remote),
          workspaceId,
          application: createMockApplication([tailorDBService]),
          applications: [],
          owner: appOwner,
          forRemoval: false,
          config: mockConfig,
          executorUsedTailorDBTables: namespacedNames(
            subscribed ? [{ namespace: "shared-db", name: "User" }] : [],
          ),
        });
      }

      function desiredPublishRecordEvents(
        result: Awaited<ReturnType<typeof planTailorDB>>,
      ): boolean | undefined {
        const entry = result.changeSet.type.creates[0] ?? result.changeSet.type.updates[0];
        expect(entry).toBeDefined();
        return entry!.request.tailordbType?.schema?.settings?.publishRecordEvents;
      }

      test.each([
        { publishEvents: undefined, subscribed: true, expected: true },
        { publishEvents: undefined, subscribed: false, expected: false },
        { publishEvents: true, subscribed: false, expected: true },
        { publishEvents: true, subscribed: true, expected: true },
        { publishEvents: false, subscribed: false, expected: false },
      ])(
        "resolves publishEvents=$publishEvents subscribed=$subscribed to $expected",
        async ({ publishEvents, subscribed, expected }) => {
          const result = await planWith({ publishEvents, subscribed });

          expect(desiredPublishRecordEvents(result)).toBe(expected);
        },
      );

      test("an executor enables record events only on the table in the namespace its trigger names", async () => {
        const shop = createMockTailorDBService("shop-db");
        const crm = createMockTailorDBService("crm-db");
        Object.defineProperty(shop, "types", { value: { User: createTypeWith(false) } });
        Object.defineProperty(crm, "types", { value: { User: createTypeWith(undefined) } });
        const application = createMockApplication([shop, crm]);
        vi.mocked(application.executorService!.loadExecutors).mockResolvedValue({
          "/executors/on-user.ts": {
            name: "on-user",
            disabled: false,
            trigger: {
              kind: "tailordb",
              events: ["tailordb.type_record.created"],
              tableName: "User",
              namespace: "crm-db",
            },
            operation: { kind: "function", body: () => {} },
          },
        });

        const result = await planTailorDB({
          client: createMockClient([]),
          workspaceId,
          application,
          applications: [],
          owner: appOwner,
          forRemoval: false,
          config: mockConfig,
        });

        const published = Object.fromEntries(
          result.changeSet.type.creates.map((entry) => [
            entry.request.namespaceName,
            entry.request.tailordbType?.schema?.settings?.publishRecordEvents,
          ]),
        );
        expect(published).toEqual({ "shop-db": false, "crm-db": true });
      });

      test("names the namespace of a same-named table whose opt-out an executor conflicts with", async () => {
        const shop = createMockTailorDBService("shop-db");
        const crm = createMockTailorDBService("crm-db");
        Object.defineProperty(shop, "types", { value: { User: createTypeWith(false) } });
        Object.defineProperty(crm, "types", { value: { User: createTypeWith(undefined) } });

        await expect(
          planTailorDB({
            client: createMockClient([]),
            workspaceId,
            application: createMockApplication([shop, crm]),
            applications: [],
            owner: appOwner,
            forRemoval: false,
            config: mockConfig,
            executorUsedTailorDBTables: namespacedNames([{ namespace: "shop-db", name: "User" }]),
          }),
        ).rejects.toThrow(
          'TailorDB table "User" in namespace "shop-db" has "publishEvents: false"',
        );
      });

      test("throws when an opt-out is combined with a subscribing executor", async () => {
        await expect(planWith({ publishEvents: false, subscribed: true })).rejects.toThrow(
          'TailorDB table "User" has "publishEvents: false", but executors with record triggers subscribe to it.',
        );
      });

      test("rejects a conflicting opt-out before listing remote tables", async () => {
        const client = createMockClient([{ name: "shared-db", label: appName }]);
        const tailorDBService = createMockTailorDBService("shared-db");
        const userType = createTypeWith(false);
        Object.defineProperty(tailorDBService, "types", {
          value: { [userType.name]: userType },
        });

        await expect(
          planTailorDB({
            client,
            workspaceId,
            application: createMockApplication([tailorDBService]),
            applications: [],
            owner: appOwner,
            forRemoval: false,
            config: mockConfig,
            executorUsedTailorDBTables: namespacedNames([{ namespace: "shared-db", name: "User" }]),
          }),
        ).rejects.toThrow('TailorDB table "User" has "publishEvents: false"');

        expect(client.listTailorDBTypes).not.toHaveBeenCalled();
      });

      test("turns a remote opt-in back off once nothing subscribes", async () => {
        const result = await planWith({
          publishEvents: undefined,
          subscribed: false,
          remote: true,
        });

        expect(desiredPublishRecordEvents(result)).toBe(false);
      });

      test("keeps a remote opt-in while an executor still subscribes", async () => {
        const result = await planWith({ publishEvents: undefined, subscribed: true, remote: true });

        expect(desiredPublishRecordEvents(result)).toBe(true);
      });
    });

    test("includes validate and hooks for nested fields", async () => {
      const client = createMockClient([]);
      const tailorDBService = createMockTailorDBService("test-tailordb");

      const testType: TailorDBType = {
        name: "User",
        pluralForm: "users",
        description: "User table",
        fields: {
          profile: {
            name: "profile",
            config: {
              type: "nested",
              required: true,
              fields: {
                displayName: {
                  type: "string",
                  required: true,
                  validate: [
                    {
                      script: { expr: "((_value ?? '').length > 0)" },
                      errorMessage: "Display name is required",
                    },
                  ],
                  hooks: {
                    create: { expr: "(_value ?? '').trim()" },
                    update: { expr: "(_value ?? '').trim()" },
                  },
                },
                contact: {
                  type: "nested",
                  required: true,
                  fields: {
                    email: {
                      type: "string",
                      required: true,
                      validate: [
                        {
                          script: { expr: "((_value ?? '').includes('@'))" },
                          errorMessage: "Email must contain @",
                        },
                      ],
                      hooks: {
                        create: { expr: "(_value ?? '').toLowerCase()" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        forwardRelationships: {},
        backwardRelationships: {},
        settings: {},
        permissions: {},
        files: {},
      };

      Object.defineProperty(tailorDBService, "types", {
        value: { [testType.name]: testType },
      });

      const application = createMockApplication([tailorDBService]);
      const ctx: PlanContext = {
        client,
        workspaceId,
        application,
        applications: [],
        owner: applicationOwner(application),
        forRemoval: false,
        config: mockConfig,
      };

      const result = await planTailorDB(ctx);

      expect(result.changeSet.type.creates).toHaveLength(1);
      const createdType = result.changeSet.type.creates[0]!.request.tailordbType;
      const profileField = createdType?.schema?.fields?.profile;
      const displayNameField = profileField?.fields?.displayName;
      const contactEmailField = profileField?.fields?.contact!.fields?.email;

      expect(displayNameField?.optionalOnCreate).toBe(true);
      expect(displayNameField?.hooks).toBeUndefined();
      expect(displayNameField?.validate ?? []).toHaveLength(0);
      expect(contactEmailField?.optionalOnCreate).toBe(true);
      expect(contactEmailField?.hooks).toBeUndefined();
      expect(contactEmailField?.validate ?? []).toHaveLength(0);

      const hookExpr = createdType?.schema?.typeHook?.create?.expr ?? "";
      expect(hookExpr).toContain('Object.assign({}, _input["profile"], {');
      expect(hookExpr).toContain("(_value ?? '').trim()");
      expect(hookExpr).toContain("(_value ?? '').toLowerCase()");

      const validateExpr = createdType?.schema?.typeValidate?.create?.expr ?? "";
      expect(validateExpr).toContain('__errs["profile" + ".displayName"]');
      expect(validateExpr).toContain('__errs["profile" + ".contact" + ".email"]');
      expect(validateExpr).toContain('if (typeof __r === "string")');
    });
  });

  describe("type diff normalization", () => {
    test("treats known platform defaults and scalar field placeholders as unchanged", async () => {
      const tailordbType: TailorDBType = {
        name: "Invoice",
        pluralForm: "Invoices",
        description: "Invoice table",
        fields: {
          code: {
            name: "code",
            config: {
              type: "string",
              required: true,
            },
          },
          serialNumber: {
            name: "serialNumber",
            config: {
              type: "integer",
              required: true,
              serial: {
                start: 1,
                maxValue: 999,
              },
            },
          },
        },
        forwardRelationships: {},
        backwardRelationships: {},
        settings: {},
        permissions: {},
        files: {},
      };

      const tailorDBService = createMockTailorDBService("test-tailordb");
      Object.defineProperty(tailorDBService, "types", {
        value: { [tailordbType.name]: tailordbType },
      });

      const client = createRemoteTypeClient("test-tailordb", {
        name: "Invoice",
        description: "Invoice table",
        pluralForm: "invoices",
        fields: {
          code: {
            type: "string",
            required: true,
            allowedValues: [],
            description: "",
            validate: [],
            array: false,
            index: false,
            unique: false,
            foreignKey: false,
            vector: false,
            fields: {},
          },
          serialNumber: {
            type: "integer",
            required: true,
            allowedValues: [],
            description: "",
            validate: [],
            array: false,
            index: false,
            unique: false,
            foreignKey: false,
            vector: false,
            fields: {},
            serial: { start: 1n, maxValue: 999n },
          },
        },
      });

      const application = createMockApplication([tailorDBService]);
      const ctx: PlanContext = {
        client,
        workspaceId,
        application,
        applications: [],
        owner: applicationOwner(application),
        forRemoval: false,
        config: mockConfig,
        noSchemaCheck: true,
      };

      const result = await planTailorDB(ctx);

      expect(
        result.changeSet.type.unchanged.map(({ name, request }) => [request.namespaceName, name]),
      ).toEqual([["test-tailordb", "Invoice"]]);
      expect(result.changeSet.type.updates).toHaveLength(0);
    });

    test.each([
      { local: true, remote: undefined, updates: 1 },
      { local: undefined, remote: true, updates: 1 },
      { local: true, remote: true, updates: 0 },
      { local: false, remote: undefined, updates: 0 },
    ])(
      "compares gapless serial (local $local, remote $remote)",
      async ({ local, remote, updates }) => {
        const tailordbType: TailorDBType = {
          name: "Invoice",
          pluralForm: "Invoices",
          description: "Invoice table",
          fields: {
            number: {
              name: "number",
              config: {
                type: "integer",
                required: true,
                serial: { start: 1, ...(local !== undefined && { gapless: local }) },
              },
            },
          },
          forwardRelationships: {},
          backwardRelationships: {},
          settings: {},
          permissions: {},
          files: {},
        };

        const tailorDBService = createMockTailorDBService("test-tailordb");
        Object.defineProperty(tailorDBService, "types", {
          value: { [tailordbType.name]: tailordbType },
        });

        const client = createRemoteTypeClient("test-tailordb", {
          name: "Invoice",
          description: "Invoice table",
          pluralForm: "invoices",
          fields: {
            number: {
              type: "integer",
              required: true,
              allowedValues: [],
              description: "",
              validate: [],
              array: false,
              index: false,
              unique: false,
              foreignKey: false,
              vector: false,
              fields: {},
              serial: { start: 1n, ...(remote !== undefined && { gapless: remote }) },
            },
          },
        });

        const ctx: PlanContext = {
          client,
          workspaceId,
          application: createMockApplication([tailorDBService]),
          applications: [],
          owner: appOwner,
          forRemoval: false,
          config: mockConfig,
          noSchemaCheck: true,
        };

        const result = await planTailorDB(ctx);

        expect(result.changeSet.type.updates).toHaveLength(updates);
      },
    );

    const recordPolicy = (...conditions: readonly (readonly unknown[])[]) =>
      ({ conditions, permit: "allow" }) as const;
    const roleCondition = [{ user: "role" }, "eq", "MANAGER"] as const;
    const studioCondition = [{ user: "studioId" }, "eq", "studio-1"] as const;
    const tenantCondition = [{ user: "tenantId" }, "eq", "tenant-1"] as const;

    // Committed migration snapshots can carry the same permission policies and
    // conditions in a different array order than the current config parse; the
    // platform evaluates them order-insensitively, so order alone must not read as drift.
    test.each([
      {
        remote: "its policies and their conditions reversed",
        local: [recordPolicy(tenantCondition, roleCondition), recordPolicy(studioCondition)],
        remoteRead: [recordPolicy(studioCondition), recordPolicy(roleCondition, tenantCondition)],
        updates: 0,
      },
      {
        remote: "a condition value changed",
        local: [recordPolicy(tenantCondition, roleCondition), recordPolicy(studioCondition)],
        remoteRead: [
          recordPolicy(studioCondition),
          recordPolicy([{ user: "role" }, "eq", "STAFF"], tenantCondition),
        ],
        updates: 1,
      },
    ])(
      "compares a read permission with $remote (type updates: $updates)",
      async ({ local, remoteRead, updates }) => {
        const makeType = (read: readonly unknown[], fields: Record<string, unknown>) =>
          ({
            name: "Invoice",
            pluralForm: "Invoices",
            description: "Invoice table",
            fields,
            forwardRelationships: {},
            backwardRelationships: {},
            settings: {},
            permissions: { record: { create: [], read, update: [], delete: [] } },
            files: {},
          }) as unknown as TailorDBType;

        const localType = makeType(local, {
          code: { name: "code", config: { type: "string", required: true } },
        });
        // The remote side is the manifest the SDK itself would have applied from a
        // migration snapshot (snapshot-shaped fields).
        const remoteManifest = generateTailorDBTypeManifestFromSnapshot(
          makeType(remoteRead, {
            code: { type: "string", required: true },
          }) as unknown as Parameters<typeof generateTailorDBTypeManifestFromSnapshot>[0],
        );

        const tailorDBService = createMockTailorDBService("test-tailordb");
        Object.defineProperty(tailorDBService, "types", {
          value: { [localType.name]: localType },
        });

        const client = createRemoteTypeClient("test-tailordb", {
          name: "Invoice",
          description: "Invoice table",
          pluralForm: "invoices",
          fields: {},
        });
        client.listTailorDBTypes.mockResolvedValue({
          tailordbTypes: [omitUndefined({ name: "Invoice", schema: remoteManifest.schema })],
          nextPageToken: "",
        });

        const application = createMockApplication([tailorDBService]);
        const ctx: PlanContext = {
          client,
          workspaceId,
          application,
          applications: [],
          owner: applicationOwner(application),
          forRemoval: false,
          config: mockConfig,
          noSchemaCheck: true,
        };

        const result = await planTailorDB(ctx);

        expect(result.changeSet.type.unchanged.map((entry) => entry.name)).toEqual(
          updates === 0 ? ["Invoice"] : [],
        );
        expect(result.changeSet.type.updates).toHaveLength(updates);
      },
    );

    const invoiceType = (gql?: TailorDBType["permissions"]["gql"]): TailorDBType => ({
      name: "Invoice",
      pluralForm: "Invoices",
      description: "Invoice table",
      fields: {
        code: { name: "code", config: { type: "string", required: true } },
      },
      forwardRelationships: {},
      backwardRelationships: {},
      settings: {},
      permissions: gql ? { gql } : {},
      files: {},
    });

    type PlanInvoiceOptions = {
      local: TailorDBType;
      remoteDescription?: string;
      remotePermission?: TailorDBType;
      forceApplyAll?: boolean;
    };

    async function planInvoice(options: PlanInvoiceOptions) {
      const service = (type: TailorDBType) => {
        const tailorDBService = createMockTailorDBService("test-tailordb");
        Object.defineProperty(tailorDBService, "types", { value: { [type.name]: type } });
        return tailorDBService;
      };
      const baseCtx = {
        workspaceId,
        applications: [],
        owner: { kind: "application" as const, name: appName, id: undefined },
        forRemoval: false,
        config: mockConfig,
        noSchemaCheck: true,
      };
      const desired = await planTailorDB({
        ...baseCtx,
        client: createMockClient([]),
        application: createMockApplication([service(options.remotePermission ?? options.local)]),
      });
      const client = createRemoteTypeClient("test-tailordb", {
        name: "Invoice",
        description: options.remoteDescription ?? "Invoice table",
        pluralForm: "invoices",
        fields: {
          code: {
            type: "string",
            required: true,
            allowedValues: [],
            description: "",
            validate: [],
            array: false,
            index: false,
            unique: false,
            foreignKey: false,
            vector: false,
            fields: {},
          },
        },
      });
      const permission = desired.changeSet.gqlPermission.creates[0]?.request.permission;
      client.listTailorDBGQLPermissions.mockResolvedValue({
        permissions: permission ? [{ typeName: "Invoice", permission }] : [],
        nextPageToken: "",
      });
      return planTailorDB({
        ...baseCtx,
        client,
        application: createMockApplication([service(options.local)]),
        forceApplyAll: options.forceApplyAll ?? true,
      });
    }

    type GqlPolicy = NonNullable<TailorDBType["permissions"]["gql"]>[number];
    const gqlPolicy = (
      actions: GqlPolicy["actions"],
      ...conditions: GqlPolicy["conditions"]
    ): GqlPolicy => ({ conditions, actions, permit: "allow" });
    const gqlPermissionOf = (...policies: GqlPolicy[]) => invoiceType(policies);
    const localGqlPermission = gqlPermissionOf(
      gqlPolicy(["update"], tenantCondition, roleCondition),
      gqlPolicy(["read"], studioCondition),
    );

    test.each([
      {
        remote: "its policies and their conditions reversed",
        remotePermission: gqlPermissionOf(
          gqlPolicy(["read"], studioCondition),
          gqlPolicy(["update"], roleCondition, tenantCondition),
        ),
        updates: 0,
      },
      {
        remote: "a condition value changed",
        remotePermission: gqlPermissionOf(
          gqlPolicy(["update"], tenantCondition, [{ user: "role" }, "eq", "STAFF"]),
          gqlPolicy(["read"], studioCondition),
        ),
        updates: 1,
      },
    ])(
      "compares a gqlPermission with $remote (gqlPermission updates: $updates)",
      async ({ remotePermission, updates }) => {
        const result = await planInvoice({
          local: localGqlPermission,
          remotePermission,
          forceApplyAll: false,
        });

        expect(result.changeSet.gqlPermission.unchanged.map((entry) => entry.name)).toEqual(
          updates === 0 ? ["Invoice"] : [],
        );
        expect(result.changeSet.gqlPermission.updates).toHaveLength(updates);
      },
    );

    describe("forceApplyAll markers", () => {
      const readPolicy = {
        conditions: [],
        actions: ["read"],
        permit: "allow",
        description: "Can read invoices",
      } as const;

      test("marks a type update that matches remote", async () => {
        const result = await planInvoice({ local: invoiceType() });

        expect(result.changeSet.type.updates).toHaveLength(1);
        expect(result.changeSet.type.updates[0]?.forcedBySdkVersion).toBe(true);
        expect(result.changeSet.type.unchanged).toHaveLength(0);
      });

      test("does not mark a type update whose schema differs from remote", async () => {
        const result = await planInvoice({
          local: invoiceType(),
          remoteDescription: "Outdated description",
        });

        expect(result.changeSet.type.updates).toHaveLength(1);
        expect(result.changeSet.type.updates[0]).not.toHaveProperty("forcedBySdkVersion");
      });

      test("marks a gqlPermission update that matches remote", async () => {
        const result = await planInvoice({ local: invoiceType([readPolicy]) });

        expect(result.changeSet.gqlPermission.updates).toHaveLength(1);
        expect(result.changeSet.gqlPermission.updates[0]?.forcedBySdkVersion).toBe(true);
      });

      test("does not mark a gqlPermission update that differs from remote", async () => {
        const result = await planInvoice({
          local: invoiceType([{ ...readPolicy, permit: "deny" }]),
          remotePermission: invoiceType([readPolicy]),
        });

        expect(result.changeSet.gqlPermission.updates).toHaveLength(1);
        expect(result.changeSet.gqlPermission.updates[0]).not.toHaveProperty("forcedBySdkVersion");
      });
    });

    /**
     * Plan the invoice table once, then again against a remote that echoes what the first
     * plan creates, as changed by `echo`.
     * @param type - Local table
     * @param echo - Changes to the echoed remote table and GraphQL permission
     * @param echo.type - Rewrites the echoed table in place
     * @param echo.permissionId - Platform-assigned id of the echoed GraphQL permission
     * @returns The second plan
     */
    async function planAgainstEcho(
      type: TailorDBType,
      echo: { type?: (remote: TailorDBTypeMessage) => void; permissionId?: string },
    ) {
      const tailorDBService = createMockTailorDBService("test-tailordb");
      Object.defineProperty(tailorDBService, "types", { value: { [type.name]: type } });
      const plan = (client: OperatorClient) =>
        planTailorDB({
          client,
          workspaceId,
          application: createMockApplication([tailorDBService]),
          applications: [],
          owner: appOwner,
          forRemoval: false,
          config: mockConfig,
          noSchemaCheck: true,
        });
      const firstPlan = await plan(createMockClient([]));
      const remoteType = create(
        TailorDBTypeSchema,
        firstPlan.changeSet.type.creates[0]!.request.tailordbType,
      );
      echo.type?.(remoteType);
      const permission = firstPlan.changeSet.gqlPermission.creates[0]?.request.permission;
      return plan(
        mockOperatorClient({
          listTailorDBServices: { tailordbServices: [{ namespace: { name: "test-tailordb" } }] },
          listTailorDBTypes: { tailordbTypes: [remoteType] },
          listTailorDBGQLPermissions: {
            permissions: permission
              ? [
                  {
                    typeName: type.name,
                    permission: { ...permission, id: echo.permissionId ?? "" },
                  },
                ]
              : [],
          },
          getMetadata: {
            metadata: { labels: { [sdkNameLabelKey]: appName, "sdk-version": "v1-0-0" } },
          },
        }),
      );
    }

    test("treats a remote gqlPermission carrying its platform-assigned id as unchanged", async () => {
      const result = await planAgainstEcho(
        invoiceType([{ conditions: [], actions: ["read"], permit: "allow" }]),
        { permissionId: "permission-id" },
      );

      expect(result.changeSet.gqlPermission.unchanged.map((entry) => entry.name)).toEqual([
        "Invoice",
      ]);
      expect(result.changeSet.gqlPermission.updates).toHaveLength(0);
    });

    test("ignores the legacy permissions and directives a remote type carries", async () => {
      const legacy = create(TailorDBType_TypeConfigSchema, {
        typePermission: { read: [{ permit: TailorDBType_PermitAction.ALLOW, ids: ["role"] }] },
        recordPermission: { read: [{ permit: TailorDBType_PermitAction.ALLOW, ids: ["role"] }] },
        extends: true,
        directives: [{ name: "legacy" }],
      });
      const result = await planAgainstEcho(invoiceType(), {
        type: (remote) => {
          const schema = remote.schema!;
          schema.typePermission = legacy.typePermission;
          schema.recordPermission = legacy.recordPermission;
          schema.extends = legacy.extends;
          schema.directives = legacy.directives;
        },
      });

      expect(result.changeSet.type.unchanged.map((entry) => entry.name)).toEqual(["Invoice"]);
      expect(result.changeSet.type.updates).toHaveLength(0);
    });

    test("treats a redeploy of the exact type previously sent as unchanged when the platform echoes it as a proto message", async () => {
      // Simulates the real client path: the platform stores what the SDK sent
      // and returns it as a protobuf-es message, which materializes implicit
      // proto3 fields (e.g. a newly added bool like `optionalOnCreate`) with
      // their zero values even though the local manifest never sets them.
      const tailordbType: TailorDBType = {
        name: "Invoice",
        pluralForm: "Invoices",
        description: "Invoice table",
        fields: {
          code: {
            name: "code",
            config: {
              type: "string",
              required: true,
            },
          },
        },
        forwardRelationships: {},
        backwardRelationships: {},
        settings: {},
        permissions: {},
        files: {},
      };

      const makeCtx = (remoteTypes: MessageInitShape<typeof TailorDBTypeSchema>[]): PlanContext => {
        const tailorDBService = createMockTailorDBService("test-tailordb");
        Object.defineProperty(tailorDBService, "types", {
          value: { [tailordbType.name]: tailordbType },
        });
        const client = mockOperatorClient({
          listTailorDBServices: {
            tailordbServices: [{ namespace: { name: "test-tailordb" } }],
            nextPageToken: "",
          },
          listTailorDBTypes: {
            tailordbTypes: remoteTypes,
            nextPageToken: "",
          },
          getMetadata: {
            metadata: { labels: { [sdkNameLabelKey]: appName, "sdk-version": "v1-0-0" } },
          },
          listTailorDBGQLPermissions: {
            permissions: [],
            nextPageToken: "",
          },
        });
        return {
          client,
          workspaceId,
          application: createMockApplication([tailorDBService]),
          applications: [],
          owner: appOwner,
          forRemoval: false,
          config: mockConfig,
          noSchemaCheck: true,
        };
      };

      // First plan against an empty workspace captures the exact manifest the
      // SDK deploys; the second plan sees it echoed back as a proto message.
      const firstPlan = await planTailorDB(makeCtx([]));
      const deployedManifest = firstPlan.changeSet.type.creates[0]!.request.tailordbType!;
      const remoteMessage = create(TailorDBTypeSchema, deployedManifest);

      const result = await planTailorDB(makeCtx([remoteMessage]));

      expect(result.changeSet.type.updates).toHaveLength(0);
      expect(result.changeSet.type.unchanged.map((entry) => entry.name)).toEqual(["Invoice"]);
    });

    test("treats an omitted remote field description as unchanged against the local empty-string manifest", async () => {
      const tailordbType: TailorDBType = {
        name: "Event",
        pluralForm: "Events",
        description: "Event table",
        fields: {
          name: {
            name: "name",
            config: {
              type: "string",
              required: false,
            },
          },
        },
        forwardRelationships: {},
        backwardRelationships: {},
        settings: {},
        permissions: {},
        files: {},
      };

      const tailorDBService = createMockTailorDBService("test-tailordb");
      Object.defineProperty(tailorDBService, "types", {
        value: { [tailordbType.name]: tailordbType },
      });

      // Platform omits `description` for fields without one, while the local
      // manifest always emits `description: ""` (generateTailorDBTypeManifest).
      // These must compare as equal.
      const client = createRemoteTypeClient("test-tailordb", {
        name: "Event",
        description: "Event table",
        pluralForm: "events",
        fields: {
          name: {
            type: "string",
            required: false,
            allowedValues: [],
            validate: [],
            array: false,
            index: false,
            unique: false,
            foreignKey: false,
            vector: false,
            fields: {},
          },
        },
      });

      const application = createMockApplication([tailorDBService]);
      const ctx: PlanContext = {
        client,
        workspaceId,
        application,
        applications: [],
        owner: applicationOwner(application),
        forRemoval: false,
        config: mockConfig,
        noSchemaCheck: true,
      };

      const result = await planTailorDB(ctx);

      expect(result.changeSet.type.unchanged.map((entry) => entry.name)).toEqual(["Event"]);
      expect(result.changeSet.type.updates).toHaveLength(0);
    });
  });

  describe("migration validation", () => {
    let migrationsDir: string;

    aroundEach(async (runTest) => {
      using tmp = tempDir("plan-migrations-");
      migrationsDir = tmp.dir;
      fs.mkdirSync(path.join(migrationsDir, "0000"));
      fs.writeFileSync(
        path.join(migrationsDir, "0000", "schema.json"),
        JSON.stringify({
          version: 1,
          namespace: "test-tailordb",
          createdAt: new Date().toISOString(),
          types: {},
        }),
      );
      await runTest();
    });

    test("fails at plan time when a breaking migration is missing its script", async () => {
      fs.mkdirSync(path.join(migrationsDir, "0001"));
      fs.writeFileSync(
        path.join(migrationsDir, "0001", "diff.json"),
        JSON.stringify({
          version: 1,
          namespace: "test-tailordb",
          createdAt: new Date().toISOString(),
          changes: [],
          hasBreakingChanges: true,
          breakingChanges: [{ tableName: "User", fieldName: "email", reason: "Unique" }],
          hasWarnings: false,
          warnings: [],
          requiresMigrationScript: true,
        }),
      );

      const client = mockOperatorClient({ getMetadata: { metadata: { labels: {} } } });
      const config = {
        path: path.join(migrationsDir, "tailor.config.ts"),
        name: appName,
        db: { "test-tailordb": { migration: { directory: "." } } },
      } as unknown as LoadedConfig;
      const ctx: PlanContext = {
        client,
        workspaceId,
        application: createMockApplication([createMockTailorDBService("test-tailordb")]),
        applications: [],
        owner: applicationOwner(
          createMockApplication([createMockTailorDBService("test-tailordb")]),
        ),
        forRemoval: false,
        config,
        noSchemaCheck: true,
      };

      await expect(planTailorDB(ctx)).rejects.toThrow(/requires a migration script/);
    });

    test("announces a migration whose script was skipped at plan time only", async () => {
      const progress = vi.fn<(event: DeployProgressEvent) => void>();
      fs.mkdirSync(path.join(migrationsDir, "0001"));
      fs.writeFileSync(
        path.join(migrationsDir, "0001", "diff.json"),
        JSON.stringify(
          createMockMigrationDiff({
            namespace: "test-tailordb",
            hasBreakingChanges: true,
            requiresMigrationScript: true,
            scriptSkipped: { reason: "no data yet", acknowledgedAt: "2026-07-22T00:00:00.000Z" },
          }),
        ),
      );
      const client = createMockClient([]);

      await withDeployProgress(progress, async () => {
        const result = await planTailorDB({
          client,
          workspaceId,
          application: createMockApplication([createMockTailorDBService("test-tailordb")]),
          applications: [],
          owner: applicationOwner(
            createMockApplication([createMockTailorDBService("test-tailordb")]),
          ),
          forRemoval: false,
          config: {
            path: path.join(migrationsDir, "tailor.config.ts"),
            name: appName,
            db: { "test-tailordb": { migration: { directory: "." } } },
          } as unknown as LoadedConfig,
          noSchemaCheck: true,
        });
        await preflightTailorDB(client, result);
      });

      expect(progress.mock.calls.map(([event]) => event)).toEqual([
        {
          type: "migrationScriptSkipAcknowledged",
          namespace: "test-tailordb",
          migrationNumber: 1,
          acknowledgedAt: "2026-07-22T00:00:00.000Z",
          reason: "no data yet",
        },
        {
          type: "pendingMigrationsFound",
          migrations: [{ namespace: "test-tailordb", migrationNumber: 1, hasScript: false }],
        },
      ]);
    });

    describe("a pending migration with a script", () => {
      aroundEach(async (runTest) => {
        fs.mkdirSync(path.join(migrationsDir, "0001"));
        fs.writeFileSync(
          path.join(migrationsDir, "0001", "diff.json"),
          JSON.stringify({
            version: 1,
            namespace: "test-tailordb",
            createdAt: new Date().toISOString(),
            changes: [],
            hasBreakingChanges: false,
            breakingChanges: [],
            hasWarnings: false,
            warnings: [],
            requiresMigrationScript: false,
          }),
        );
        fs.writeFileSync(
          path.join(migrationsDir, "0001", "migrate.ts"),
          "export async function main() {}\n",
        );
        await runTest();
      });

      type PlanWithScriptMigration = { machineUser?: string };

      type InProgressPlanOptions = {
        deployedSteps?: string[];
        onFailure?: "resume" | "rollback";
        awaitedMigrationRuns?: ReadonlySet<string>;
        maintenanceMode?: false | undefined;
      };

      function planWithScript(
        authService: unknown,
        migration: PlanWithScriptMigration = {},
        migrationMachineUserOverride?: string,
        client: OperatorClient = createMockClient([]),
        options: Pick<InProgressPlanOptions, "awaitedMigrationRuns" | "maintenanceMode"> = {},
      ): ReturnType<typeof planTailorDB> {
        const { awaitedMigrationRuns, maintenanceMode } = options;
        return planTailorDB({
          awaitedMigrationRuns,
          ...(migrationMachineUserOverride !== undefined && { migrationMachineUserOverride }),
          client,
          workspaceId,
          application: {
            ...createMockApplication([createMockTailorDBService("test-tailordb")]),
            authServices: authService === undefined ? [] : [authService],
          } as unknown as Application,
          applications: [],
          owner: { kind: "application", name: appName, id: undefined },
          forRemoval: false,
          config: {
            path: path.join(migrationsDir, "tailor.config.ts"),
            name: appName,
            db: { "test-tailordb": { migration: { directory: ".", ...migration } } },
            maintenanceMode,
          } as unknown as LoadedConfig,
          noSchemaCheck: true,
        });
      }

      test("announces the pending migration at plan time only", async () => {
        const progress = vi.fn<(event: DeployProgressEvent) => void>();

        const { warnings } = await collectWarnings(() =>
          withDeployProgress(progress, async () => {
            const result = await planWithScript({
              config: { name: "auth", machineUsers: { migrator: {} } },
            });
            await preflightTailorDB(createMockClient([]), result);
          }),
        );

        expect(progress.mock.calls.map(([event]) => event)).toEqual([
          {
            type: "pendingMigrationsFound",
            migrations: [{ namespace: "test-tailordb", migrationNumber: 1, hasScript: true }],
          },
        ]);
        expect(warnings).toEqual([]);
      });

      test("warns at plan time only that the script's steps are ignored", async () => {
        using _stderr = captureStderr();
        fs.appendFileSync(
          path.join(migrationsDir, "0001", "migrate.ts"),
          "export const steps = { backfill: { run: async () => {} } };\n",
        );

        const { warnings } = await collectWarnings(async () => {
          const result = await planWithScript({
            config: { name: "auth", machineUsers: { migrator: {} } },
          });
          await preflightTailorDB(createMockClient([]), result);
        });

        expect(warnings).toEqual([
          {
            type: "migrationStepsIgnored",
            message:
              "Migration test-tailordb/0001: migrate.ts exports `steps` next to `main` (or an `export *` that may provide it), so `main` runs and `steps` is ignored. Remove the export you do not use.",
            context: { namespace: "test-tailordb", migrationNumber: 1 },
          },
        ]);
      });

      test("stops when another deploy applied the pending migration after planning", async () => {
        using _stderr = captureStderr();
        const result = await planWithScript({
          config: { name: "auth", machineUsers: { migrator: {} } },
        });
        const client = createMockClient([], {
          getMetadata: { metadata: { labels: { "sdk-migration": "m0001" } } },
        });

        await expect(preflightTailorDB(client, result)).rejects.toMatchObject({
          code: "DEPLOY_PLAN_STALE",
          message:
            "Pending migrations changed after deployment planning because the remote migration checkpoint moved (planned: test-tailordb/0001; now: none).",
          context: {
            plannedPendingMigrations: [{ namespace: "test-tailordb", migrationNumber: 1 }],
            pendingMigrations: [],
          },
        });
      });

      describe("while an earlier deploy left its steps in progress", () => {
        const machineUsers = { config: { name: "auth", machineUsers: { migrator: {} } } };
        const planInProgress = (
          getWorkflowExecution: OperatorClientMocks<"getWorkflowExecution">["getWorkflowExecution"],
          serviceLabels: Record<string, string> = {
            "sdk-migration": "m0000",
            "sdk-migration-in-progress": "m0001",
            "sdk-migration-execution": "e0190f3a27c1e7d4b9a6f1b2c3d4e5f60",
          },
          options: InProgressPlanOptions = {},
        ) => {
          const {
            deployedSteps = ["backfill", "recompute"],
            onFailure = "resume",
            awaitedMigrationRuns,
            maintenanceMode,
          } = options;
          fs.writeFileSync(
            path.join(migrationsDir, "0001", "migrate.ts"),
            `export const onFailure = "${onFailure}";\n` +
              "export const steps = { backfill: { run: async () => {} }, recompute: { run: async () => {} } };\n",
          );
          const client = createMockClient([], {
            getMetadata: async (request) => {
              const labels: Record<string, string> = request.trn?.includes(":workflow:")
                ? { "sdk-migration-plan": migrationPlanFingerprint(deployedSteps) }
                : serviceLabels;
              return { metadata: { labels } };
            },
            getWorkflowByName: { workflow: { id: "wf-old" } },
            getWorkflowExecution,
            getFunctionExecution: {},
          });
          return planWithScript(machineUsers, {}, undefined, client, {
            awaitedMigrationRuns,
            maintenanceMode,
          });
        };

        test("reports where it resumes and keeps it for the plan's JSON", async () => {
          const progress = vi.fn<(event: DeployProgressEvent) => void>();

          const readRun = vi.fn(async (_request: unknown) => ({
            execution: {
              id: "exec-old",
              status: WorkflowExecution_Status.FAILED,
              jobExecutions: [],
            },
          }));
          const result = await withDeployProgress(progress, () =>
            planInProgress((request) => readRun(request)),
          );

          expect(readRun).toHaveBeenCalledWith(expect.objectContaining({ workspaceId }));

          const message = "Migration test-tailordb/0001 is in progress and resumes at backfill.";
          expect(result.context.stepsInProgress).toEqual([
            {
              namespace: "test-tailordb",
              migrationNumber: 1,
              nextDeploy: "resume",
              completedSteps: [],
              resumesAt: "backfill",
              message,
            },
          ]);
          expect(progress.mock.calls.map(([event]) => event)).toEqual([
            expect.objectContaining({ type: "pendingMigrationsFound" }),
            {
              type: "migrationNotice",
              namespace: "test-tailordb",
              migrationNumber: 1,
              level: "info",
              message,
            },
          ]);
        });

        describe("and this deploy waited for their run", () => {
          const executionId = "0190f3a2-7c1e-7d4b-9a6f-1b2c3d4e5f60";
          const planAfterWait = (
            status: WorkflowExecution_Status,
            options: InProgressPlanOptions = {},
          ) =>
            planInProgress(
              async () => ({ execution: { id: executionId, status, jobExecutions: [] } }),
              undefined,
              { awaitedMigrationRuns: new Set([executionId]), ...options },
            );

          test.each([
            {
              end: "failed",
              status: WorkflowExecution_Status.FAILED,
              advice: /^Fix the failing step.* stay in maintenance mode/,
            },
            {
              end: "failed without maintenance mode",
              status: WorkflowExecution_Status.FAILED,
              maintenanceMode: false as const,
              advice: /^Fix the failing step(?!.*maintenance mode)/,
            },
            {
              end: "was canceled",
              status: WorkflowExecution_Status.CANCELED,
              advice: /^The run was canceled.* stay in maintenance mode/,
            },
          ])("stops when the run $end", async ({ status, maintenanceMode, advice }) => {
            const error: unknown = await planAfterWait(status, { maintenanceMode }).catch(
              (reason: unknown) => reason,
            );

            expect(error).toMatchObject({
              code: "MIGRATION_PARTIALLY_APPLIED",
              suggestion: expect.stringMatching(advice),
              context: { namespace: "test-tailordb", migrationNumber: 1, executionId },
            });
            expect(error).not.toMatchObject({ suggestion: expect.stringContaining("resolve") });
          });

          test("goes on to roll the migration back when the script asks for it", async () => {
            const { context } = await planAfterWait(WorkflowExecution_Status.FAILED, {
              onFailure: "rollback",
            });

            expect(context.awaitedMigrationRuns).toEqual(new Set([executionId]));
            expect(context.stepsInProgress).toMatchObject([
              { nextDeploy: "wait", message: expect.stringContaining("rolls the migration back") },
            ]);
          });

          test.each([
            {
              which: "the run succeeded",
              status: WorkflowExecution_Status.SUCCESS,
              options: {},
              nextDeploy: "resume",
            },
            {
              which: "the run is active again",
              status: WorkflowExecution_Status.RUNNING,
              options: {},
              nextDeploy: "wait",
            },
            {
              which: "the steps changed since",
              status: WorkflowExecution_Status.FAILED,
              options: { deployedSteps: ["backfill"] },
              nextDeploy: "rerun",
            },
            {
              which: "it waited for another run",
              status: WorkflowExecution_Status.FAILED,
              options: { awaitedMigrationRuns: new Set(["another"]) },
              nextDeploy: "resume",
            },
          ])("goes on when $which", async ({ status, options, nextDeploy }) => {
            const result = await planAfterWait(status, options);

            expect(result.context.stepsInProgress).toMatchObject([{ nextDeploy }]);
          });
        });

        test("reads no run and keeps nothing when no earlier deploy left steps in progress", async () => {
          const readRun = vi.fn(async () => ({}) as never);

          const result = await planInProgress(() => readRun(), { "sdk-migration": "m0000" });

          expect(readRun).not.toHaveBeenCalled();
          expect(result.context).not.toHaveProperty("stepsInProgress");
        });

        test("names this deploy's workspace in what to do once the earlier run is gone", async () => {
          const result = await planInProgress(() =>
            Promise.reject(new ConnectError("gone", Code.NotFound)),
          );

          expect(result.context.stepsInProgress).toMatchObject([
            {
              nextDeploy: "rerun",
              suggestion: expect.stringContaining(`--workspace-id=${workspaceId}`),
            },
          ]);
        });

        test("plans without the answer when the earlier run cannot be read", async () => {
          const result = await planInProgress(() =>
            Promise.reject(new ConnectError("boom", Code.Unavailable)),
          );

          expect(result.context.stepsInProgress).toMatchObject([
            { nextDeploy: "unknown", message: expect.stringContaining("boom") },
          ]);
        });
      });

      test("names the deploy's workspace, profile, and config in the recovery a skip gets once the earlier run is gone", async () => {
        using _stderr = captureStderr();
        fs.writeFileSync(
          path.join(migrationsDir, "0001", "migrate.ts"),
          "export const steps = { backfill: { run: async () => {} }, recompute: { run: async () => {} } };\n",
        );
        const configPath = path.join(migrationsDir, "tailor.config.ts");

        const error = await planTailorDB({
          client: createMockClient([], {
            getMetadata: {
              metadata: {
                labels: { "sdk-migration": "m0000", "sdk-migration-in-progress": "m0001" },
              },
            },
            listWorkflowExecutions: () => Promise.reject(new ConnectError("gone", Code.NotFound)),
          }),
          workspaceId,
          application: {
            ...createMockApplication([createMockTailorDBService("test-tailordb")]),
            authServices: [{ name: "auth", machineUsers: { migrator: {} } }],
          } as unknown as Application,
          applications: [],
          owner: { kind: "application", name: appName, id: undefined },
          forRemoval: false,
          config: {
            path: configPath,
            name: appName,
            db: { "test-tailordb": { migration: { directory: "." } } },
          } as unknown as LoadedConfig,
          noSchemaCheck: true,
          migrationRecoveryProfile: "staging",
          migrationSkipSteps: new Map([["test-tailordb", ["backfill"]]]),
        }).catch((rejection: unknown) => rejection);

        expect(error).toMatchObject({ code: "MIGRATION_SKIP_STEPS_INVALID" });
        expect((error as { suggestion?: string }).suggestion).toContain(
          `then run \`tailor tailordb migration resolve --complete --namespace test-tailordb --config=${path.relative(process.cwd(), configPath)} --workspace-id=${workspaceId} --profile=staging\` instead of deploying.`,
        );
      });

      test("stops before applying a migration that became pending after planning", async () => {
        using _stderr = captureStderr();
        const result = await planWithScript({
          config: { name: "auth", machineUsers: { migrator: {} } },
        });
        result.context.pendingMigrations = [];

        await expect(
          applyTailorDB(createMockClient([]), result, "create-update"),
        ).rejects.toMatchObject({
          code: "DEPLOY_PLAN_STALE",
          message:
            "Pending migrations changed after deployment planning because the remote migration checkpoint moved (planned: none; now: test-tailordb/0001).",
        });
      });

      test("fails at plan time when no auth is configured to run the script", async () => {
        const progress = vi.fn<(event: DeployProgressEvent) => void>();

        await expect(
          withDeployProgress(progress, () => planWithScript(undefined)),
        ).rejects.toMatchObject({
          code: "AUTH_CONFIG_REQUIRED",
        });
        expect(progress).not.toHaveBeenCalled();
      });

      test("fails at plan time when no machine user is available to run the script", async () => {
        await expect(planWithScript({ config: { name: "auth" } })).rejects.toMatchObject({
          code: "MACHINE_USER_REQUIRED",
          message: expect.stringContaining("'test-tailordb'"),
          context: { namespaces: ["test-tailordb"] },
        });
      });

      test("checks the given machine user in place of the configured one and keeps it for apply", async () => {
        const result = await planWithScript(
          { config: { name: "auth", machineUsers: { migrator: {}, admin: {} } } },
          { machineUser: "ghost" },
          "admin",
        );

        expect(result.context.migrationMachineUserOverride).toBe("admin");
        expect(result.context.testAgain).toBeUndefined();
      });

      test("fails at plan time when the given machine user is not defined in auth", async () => {
        await expect(
          planWithScript(
            { config: { name: "auth", machineUsers: { migrator: {} } } },
            {},
            "nobody",
          ),
        ).rejects.toMatchObject({
          code: "MACHINE_USER_NOT_FOUND",
          suggestion:
            "Pass a machine user defined in auth.machineUsers to --machine-user (migrator), or add 'nobody' to auth.machineUsers.",
          context: { machineUsers: [{ namespace: "test-tailordb", machineUser: "nobody" }] },
        });
      });

      test("fails at plan time when the script cannot be bundled", async () => {
        const bundleError = new Error("Unexpected token");
        vi.mocked(bundleMigrationScript).mockRejectedValueOnce(bundleError);

        const error = await planWithScript({
          config: { name: "auth", machineUsers: { migrator: {} } },
        }).catch((caught: unknown) => caught);

        expect(error).toBe(bundleError);
        expect(getErrorDiagnostics(bundleError)).toMatchObject({
          code: "MIGRATION_SCRIPT_BUNDLE_FAILED",
          context: { namespace: "test-tailordb", migrationNumber: 1 },
        });
        expect(bundleMigrationScript).toHaveBeenCalledWith(
          path.join(migrationsDir, "0001", "migrate.ts"),
          "test-tailordb",
          1,
          {},
          migrationsDir,
          {},
          "legacy",
        );
      });

      test("keeps the bundler's own error code", async () => {
        const unresolved = CLIError({ code: "UNRESOLVED_IMPORT", message: "Could not resolve" });
        vi.mocked(bundleMigrationScript).mockRejectedValueOnce(unresolved);

        await expect(
          planWithScript({ config: { name: "auth", machineUsers: { migrator: {} } } }),
        ).rejects.toBe(unresolved);
        expect(getErrorDiagnostics(unresolved).code).toBeUndefined();
      });
    });
  });
});

describe("formatTailorDBResourceChangeEntries", () => {
  test.each([
    {
      name: "groups table and gqlPermission changes for the same table name",
      typeChanges: { creates: [{ name: "Project" }], updates: [], deletes: [], replaces: [] },
      gqlPermissionChanges: {
        creates: [{ name: "Project" }],
        updates: [],
        deletes: [],
        replaces: [],
      },
      expected: [
        {
          action: "create",
          symbol: symbols.create,
          name: "Project",
          labels: ["table", "gqlPermission"],
        },
      ],
    },
    {
      name: "shows separate entries when table and gqlPermission have different actions for the same name",
      typeChanges: { creates: [{ name: "Project" }], updates: [], deletes: [], replaces: [] },
      gqlPermissionChanges: {
        creates: [],
        updates: [{ name: "Project" }],
        deletes: [],
        replaces: [],
      },
      expected: [
        { action: "create", symbol: symbols.create, name: "Project", labels: ["table"] },
        { action: "update", symbol: symbols.update, name: "Project", labels: ["gqlPermission"] },
      ],
    },
    {
      name: "keeps standalone gqlPermission changes visible",
      typeChanges: { creates: [], updates: [], deletes: [], replaces: [] },
      gqlPermissionChanges: {
        creates: [{ name: "Project" }],
        updates: [],
        deletes: [],
        replaces: [],
      },
      expected: [
        { action: "create", symbol: symbols.create, name: "Project", labels: ["gqlPermission"] },
      ],
    },
  ])("$name", ({ typeChanges, gqlPermissionChanges, expected }) => {
    const entries = formatTailorDBResourceChangeEntries(typeChanges, gqlPermissionChanges);

    expect(entries).toEqual(expected);
  });
});

describe("applyTailorDB phase separation", () => {
  // Helper to create mock client with spies for delete operations
  function createMockClientWithSpies() {
    return mockOperatorClient({
      deleteTailorDBGQLPermission: {},
      deleteTailorDBType: {},
      deleteTailorDBService: {},
      // Also mock create/update methods for completeness
      createTailorDBService: {},
      createTailorDBType: {},
      createTailorDBGQLPermission: {},
      updateTailorDBType: {},
      setMetadata: {},
    });
  }

  // Helper to create a mock plan result with deletes
  function createMockPlanResult() {
    // Create mock TailorDB service for context
    const mockTailorDBService = {
      namespace: "test-tailordb",
      loadTypes: vi.fn().mockResolvedValue({}),
      types: {},
    } as unknown as TailorDBService;

    return {
      changeSet: {
        service: {
          creates: [],
          updates: [],
          deletes: [
            {
              name: "test-tailordb",
              request: {
                workspaceId: "test-workspace",
                namespaceName: "test-tailordb",
              },
            },
          ],
          unchanged: [],
          title: "TailorDB Services",
          isEmpty: () => false,
          lines: () => [],
        },
        type: {
          creates: [],
          updates: [],
          deletes: [
            {
              name: "TestType",
              request: {
                workspaceId: "test-workspace",
                namespaceName: "test-tailordb",
                tableName: "TestType",
              },
            },
          ],
          unchanged: [],
          title: "TailorDB tables",
          isEmpty: () => false,
          lines: () => [],
        },
        gqlPermission: {
          creates: [],
          updates: [],
          deletes: [
            {
              name: "TestPermission",
              request: {
                workspaceId: "test-workspace",
                namespaceName: "test-tailordb",
                permissionName: "TestPermission",
              },
            },
          ],
          unchanged: [],
          title: "TailorDB GQL Permissions",
          isEmpty: () => false,
          lines: () => [],
        },
      },
      conflicts: [],
      unmanaged: [],
      resourceOwners: new Set<string>(),
      context: tailorDBPlanResultContext({
        workspaceId: "test-workspace",
        application: {
          name: "test-app",
          tailorDBServices: [mockTailorDBService],
        } as unknown as Application,
        config: mockConfig,
        noSchemaCheck: true, // Skip migration checks in unit tests
      }),
    } as unknown as Awaited<ReturnType<typeof planTailorDB>>;
  }

  test.each([
    {
      phase: "delete-resources" as const,
      gqlPermissionCalls: 1,
      typeCalls: 1,
      serviceCalls: 0,
    },
    {
      phase: "delete-services" as const,
      gqlPermissionCalls: 0,
      typeCalls: 0,
      serviceCalls: 1,
    },
    {
      phase: "create-update" as const,
      gqlPermissionCalls: 1,
      typeCalls: 1,
      serviceCalls: 0,
    },
  ])(
    "$phase phase deletes the expected resource kinds",
    async ({ phase, gqlPermissionCalls, typeCalls, serviceCalls }) => {
      const client = createMockClientWithSpies();
      const planResult = createMockPlanResult();

      await applyTailorDB(client, planResult, phase);

      expect(client.deleteTailorDBGQLPermission).toHaveBeenCalledTimes(gqlPermissionCalls);
      expect(client.deleteTailorDBType).toHaveBeenCalledTimes(typeCalls);
      expect(client.deleteTailorDBService).toHaveBeenCalledTimes(serviceCalls);
    },
  );
});

describe("applyPreMigrationFieldAdjustments", () => {
  type ProtoField = MessageInitShape<typeof TailorDBType_FieldConfigSchema>;

  test("keeps the previous field type until the migration script completes", () => {
    const fields: Record<string, ProtoField> = {
      age: { type: "float", required: true, unique: true },
    };
    const typeChanges = new Map<string, FieldDiffChange>([
      [
        "age",
        {
          kind: "field_type_modified",
          tableName: "User",
          fieldName: "age",
          before: { type: "integer", required: false, unique: false },
          after: { type: "float", required: true, unique: true },
        },
      ],
    ]);

    applyPreMigrationFieldAdjustments(fields, typeChanges);

    expect(fields.age!.type).toBe("integer");
    expect(fields.age!.required).toBe(false);
    expect(fields.age!.unique).toBe(false);
  });

  test("keeps removed nested members readable until the migration script completes", () => {
    const fields: Record<string, ProtoField> = {
      address: {
        type: "nested",
        required: false,
        fields: {
          zipCode: { type: "string", required: false },
          geo: {
            type: "nested",
            required: false,
            fields: { lat: { type: "float", required: true } },
          },
        },
      },
    };
    const before: SnapshotFieldConfig = {
      type: "nested",
      required: false,
      fields: {
        zip: { type: "string", required: true, description: "Postal code", index: true },
        geo: {
          type: "nested",
          required: false,
          fields: {
            lat: { type: "float", required: true },
            lng: { type: "float", required: true },
          },
        },
      },
    };
    const after: SnapshotFieldConfig = {
      type: "nested",
      required: false,
      fields: {
        zipCode: { type: "string", required: false },
        geo: {
          type: "nested",
          required: false,
          fields: { lat: { type: "float", required: true } },
        },
      },
    };
    const typeChanges = new Map<string, FieldDiffChange>([
      [
        "address",
        { kind: "field_modified", tableName: "User", fieldName: "address", before, after },
      ],
    ]);

    applyPreMigrationFieldAdjustments(fields, typeChanges);

    const address = fields.address!;
    expect(Object.keys(address.fields ?? {})).toEqual(["zipCode", "geo", "zip"]);
    expect(address.fields!.zip).toMatchObject({
      type: "string",
      required: true,
      description: "Postal code",
      index: true,
    });
    expect(Object.keys(address.fields!.geo!.fields ?? {})).toEqual(["lat", "lng"]);
    expect(address.fields!.geo!.fields!.lng).toMatchObject({ type: "float", required: true });
  });

  test("relaxes the new member of a nested rename until the migration script completes", () => {
    const fields: Record<string, ProtoField> = {
      address: {
        type: "nested",
        required: false,
        fields: {
          zipCode: { type: "string", required: true },
          geo: {
            type: "nested",
            required: false,
            fields: { latitude: { type: "float", required: true } },
          },
        },
      },
    };
    const before: SnapshotFieldConfig = {
      type: "nested",
      required: false,
      fields: {
        zip: { type: "string", required: true },
        geo: {
          type: "nested",
          required: false,
          fields: { lat: { type: "float", required: true } },
        },
      },
    };
    const after: SnapshotFieldConfig = {
      type: "nested",
      required: false,
      fields: {
        zipCode: { type: "string", required: true },
        geo: {
          type: "nested",
          required: false,
          fields: { latitude: { type: "float", required: true } },
        },
      },
    };
    const typeChanges = new Map<string, FieldDiffChange>([
      [
        "address",
        {
          kind: "field_modified",
          tableName: "User",
          fieldName: "address",
          before,
          after,
          memberRenames: [
            { previousPath: ["zip"], path: ["zipCode"] },
            { previousPath: ["geo", "lat"], path: ["geo", "latitude"] },
          ],
        },
      ],
    ]);

    applyPreMigrationFieldAdjustments(fields, typeChanges);

    const address = fields.address!;
    expect(address.fields!.zipCode!.required).toBe(false);
    expect(address.fields!.zip).toMatchObject({ type: "string", required: true });
    expect(address.fields!.geo!.fields!.latitude!.required).toBe(false);
    expect(address.fields!.geo!.fields!.lat).toMatchObject({ type: "float", required: true });
  });

  test("relaxes a unique new member of a nested rename until the migration script completes", () => {
    const fields: Record<string, ProtoField> = {
      address: {
        type: "nested",
        required: false,
        fields: { zipCode: { type: "string", required: false, unique: true } },
      },
    };
    const typeChanges = new Map<string, FieldDiffChange>([
      [
        "address",
        {
          kind: "field_modified",
          tableName: "User",
          fieldName: "address",
          before: {
            type: "nested",
            required: false,
            fields: { zip: { type: "string", required: false } },
          },
          after: {
            type: "nested",
            required: false,
            fields: { zipCode: { type: "string", required: false, unique: true } },
          },
          memberRenames: [{ previousPath: ["zip"], path: ["zipCode"] }],
        },
      ],
    ]);

    applyPreMigrationFieldAdjustments(fields, typeChanges);

    const address = fields.address!;
    expect(address.fields!.zipCode!.unique).toBe(false);
    expect(address.fields!.zip).toMatchObject({ type: "string", required: false });
  });

  test("does not restore members whose parent is no longer nested", () => {
    const fields: Record<string, ProtoField> = {
      address: {
        type: "nested",
        required: false,
        fields: { geo: { type: "string", required: false } },
      },
    };
    const typeChanges = new Map<string, FieldDiffChange>([
      [
        "address",
        {
          kind: "field_modified",
          tableName: "User",
          fieldName: "address",
          before: {
            type: "nested",
            required: false,
            fields: {
              geo: {
                type: "nested",
                required: false,
                fields: { lat: { type: "float", required: false } },
              },
            },
          },
          after: {
            type: "nested",
            required: false,
            fields: { geo: { type: "string", required: false } },
          },
        },
      ],
    ]);

    applyPreMigrationFieldAdjustments(fields, typeChanges);

    expect(fields.address!.fields!.geo).toEqual({ type: "string", required: false });
  });

  test("keeps the previous enum values when the target drops every value", () => {
    const fields: Record<string, ProtoField> = {
      kind: { type: "enum", required: false, allowedValues: [] },
    };
    const typeChanges = new Map<string, FieldDiffChange>([
      [
        "kind",
        {
          kind: "field_modified",
          tableName: "User",
          fieldName: "kind",
          before: { type: "enum", required: true, allowedValues: [{ value: "A" }] },
          after: { type: "enum", required: false },
        },
      ],
    ]);

    applyPreMigrationFieldAdjustments(fields, typeChanges);

    expect(fields.kind!.allowedValues).toEqual([{ value: "A", description: "" }]);
  });

  test("keeps previous field and type hooks before manifest scripts are aggregated", () => {
    const previousAge: SnapshotFieldConfig = {
      type: "integer",
      required: false,
      hooks: { update: { expr: "return 1" } },
    };
    const targetType: TailorDBSnapshotType = {
      name: "User",
      pluralForm: "Users",
      fields: {
        age: {
          type: "float",
          required: false,
          hooks: { update: { expr: "return 2" } },
        },
      },
      typeHookExpr: { update: "return { age: 'target-only' }" },
      typeValidateExpr: "return value.age === 'target-only'",
    };
    const typeChanges = new Map<string, FieldDiffChange>([
      [
        "age",
        {
          kind: "field_type_modified",
          tableName: "User",
          fieldName: "age",
          before: previousAge,
          after: targetType.fields.age!,
        },
      ],
    ]);
    const typeScriptsChange: TableScriptsModifiedChange = {
      kind: "table_scripts_modified",
      tableName: "User",
      before: {
        typeHookExpr: { update: "return { age: 1 }" },
        typeValidateExpr: "return Number.isInteger(value.age)",
      },
      after: {
        typeHookExpr: targetType.typeHookExpr,
        typeValidateExpr: targetType.typeValidateExpr,
      },
    };

    const preType = createPreMigrationSnapshotType(targetType, typeChanges, typeScriptsChange);

    expect(preType.fields.age).toEqual(previousAge);
    expect(preType.typeHookExpr).toEqual(typeScriptsChange.before.typeHookExpr);
    expect(preType.typeValidateExpr).toBe(typeScriptsChange.before.typeValidateExpr);
    expect(targetType.fields.age!.type).toBe("float");
  });

  test("re-inserts removed field so migrate.ts can still read it", () => {
    // Simulate the new schema produced by planTailorDB: the removed field
    // has already been stripped from `fields`.
    const fields: Record<string, ProtoField> = {
      name: { type: "string", required: true },
    };

    const removedFieldBefore: SnapshotFieldConfig = {
      type: "uuid",
      required: true,
      foreignKey: true,
      foreignKeyType: "OldParent",
    };
    const typeChanges = new Map<string, FieldDiffChange>([
      [
        "oldParentId",
        {
          kind: "field_removed",
          tableName: "Child",
          fieldName: "oldParentId",
          before: removedFieldBefore,
        },
      ],
    ]);

    applyPreMigrationFieldAdjustments(fields, typeChanges);

    expect(fields.oldParentId).toBeDefined();
    expect(fields.oldParentId!.type).toBe("uuid");
    expect(fields.oldParentId!.foreignKey).toBe(true);
    expect(fields.oldParentId!.foreignKeyType).toBe("OldParent");
    expect(fields.oldParentId!.required).toBe(true);
    // Untouched fields are preserved.
    expect(fields.name!.type).toBe("string");
  });

  test("re-inserts a removed field named __proto__ as an own property", () => {
    const fields: Record<string, ProtoField> = {};
    const typeChanges = new Map<string, FieldDiffChange>([
      [
        "__proto__",
        {
          kind: "field_removed",
          tableName: "User",
          fieldName: "__proto__",
          before: { type: "string", required: false },
        },
      ],
    ]);

    applyPreMigrationFieldAdjustments(fields, typeChanges);

    expect(Object.hasOwn(fields, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(fields)).toBe(Object.prototype);
    expect(fields["__proto__"]?.type).toBe("string");
  });

  test("relaxes newly-added required field to optional", () => {
    const fields: Record<string, ProtoField> = {
      newField: { type: "string", required: true },
    };
    const typeChanges = new Map<string, FieldDiffChange>([
      [
        "newField",
        {
          kind: "field_added",
          tableName: "T",
          fieldName: "newField",
          after: { type: "string", required: true },
        },
      ],
    ]);

    applyPreMigrationFieldAdjustments(fields, typeChanges);

    expect(fields.newField!.required).toBe(false);
  });

  test("does not modify fields that are not in typeChanges", () => {
    const fields: Record<string, ProtoField> = {
      keep: { type: "string", required: true },
    };
    const typeChanges = new Map<string, FieldDiffChange>();

    applyPreMigrationFieldAdjustments(fields, typeChanges);

    expect(fields.keep!.required).toBe(true);
  });

  test("expands a rename into keep-old-field plus relaxed new field", () => {
    // Post-state schema: the old field is already gone, the new field is present.
    const fields: Record<string, ProtoField> = {
      displayName: { type: "string", required: true, unique: true },
    };
    const typeChanges = new Map<string, FieldDiffChange>([
      [
        "displayName",
        {
          kind: "field_renamed",
          tableName: "User",
          fieldName: "displayName",
          previousFieldName: "fullName",
          before: { type: "string", required: false },
          after: { type: "string", required: true, unique: true },
        },
      ],
    ]);

    applyPreMigrationFieldAdjustments(fields, typeChanges);

    expect(fields.fullName).toBeDefined();
    expect(fields.fullName!.type).toBe("string");
    expect(fields.fullName!.required).toBe(false);
    expect(fields.displayName!.required).toBe(false);
    expect(fields.displayName!.unique).toBe(false);
  });

  test("keeps a renamed field whose previous name was __proto__", () => {
    const fields: Record<string, ProtoField> = {
      displayName: { type: "string", required: true },
    };
    const typeChanges = new Map<string, FieldDiffChange>([
      [
        "displayName",
        {
          kind: "field_renamed",
          tableName: "User",
          fieldName: "displayName",
          previousFieldName: "__proto__",
          before: { type: "string", required: false },
          after: { type: "string", required: true },
        },
      ],
    ]);

    applyPreMigrationFieldAdjustments(fields, typeChanges);

    expect(Object.hasOwn(fields, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(fields)).toBe(Object.prototype);
    expect(fields["__proto__"]?.type).toBe("string");
  });

  test("relaxes a rename target's unique constraint even when the old field was unique", () => {
    // Stored values of a previously removed field named `code` may still hold
    // duplicates, so unique is deferred until the copy overwrites them.
    const fields: Record<string, ProtoField> = {
      code: { type: "string", required: true, unique: true },
    };
    const typeChanges = new Map<string, FieldDiffChange>([
      [
        "code",
        {
          kind: "field_renamed",
          tableName: "Item",
          fieldName: "code",
          previousFieldName: "sku",
          before: { type: "string", required: true, unique: true },
          after: { type: "string", required: true, unique: true },
        },
      ],
    ]);

    applyPreMigrationFieldAdjustments(fields, typeChanges);

    expect(fields.sku).toBeDefined();
    expect(fields.code!.required).toBe(false);
    expect(fields.code!.unique).toBe(false);
  });

  test("defers the unique members inside a renamed object member and inside the kept old member", () => {
    const member = (): SnapshotFieldConfig => ({
      type: "nested",
      required: false,
      fields: { code: { type: "string", required: false, unique: true, index: true } },
    });
    const fields: Record<string, ProtoField> = {
      address: {
        type: "nested",
        required: false,
        fields: { location: structuredClone(member()) as unknown as ProtoField },
      },
    };
    const typeChanges = new Map<string, FieldDiffChange>([
      [
        "address",
        {
          kind: "field_modified",
          tableName: "User",
          fieldName: "address",
          before: { type: "nested", required: false, fields: { geo: member() } },
          after: { type: "nested", required: false, fields: { location: member() } },
          memberRenames: [{ previousPath: ["geo"], path: ["location"] }],
        },
      ],
    ]);

    applyPreMigrationFieldAdjustments(fields, typeChanges);

    const address = fields.address!;
    expect(address.fields!.location!.fields!.code).toMatchObject({ unique: false, index: true });
    expect(address.fields!.geo!.fields!.code).toMatchObject({ unique: false });
  });

  test("defers the unique members of a renamed object field until the copy script has filled them", () => {
    const members = {
      type: "nested",
      required: false,
      fields: {
        code: { type: "string", required: true, unique: true, index: true },
        geo: {
          type: "nested",
          required: false,
          fields: { token: { type: "uuid", required: false, unique: true, index: true } },
        },
      },
    } as const;
    const fields: Record<string, ProtoField> = {
      details: structuredClone(members),
    };
    const typeChanges = new Map<string, FieldDiffChange>([
      [
        "details",
        {
          kind: "field_renamed",
          tableName: "Item",
          fieldName: "details",
          previousFieldName: "info",
          before: structuredClone(members) as unknown as SnapshotFieldConfig,
          after: structuredClone(members) as unknown as SnapshotFieldConfig,
        },
      ],
    ]);

    applyPreMigrationFieldAdjustments(fields, typeChanges);

    expect(fields.info).toBeDefined();
    const details = fields.details!;
    expect(details.fields!.code).toMatchObject({ unique: false, index: true });
    expect(details.fields!.geo!.fields!.token).toMatchObject({ unique: false, index: true });
  });

  test("restores a removed object field and the old name of a renamed one without the unique members inside them", () => {
    const members = (): SnapshotFieldConfig => ({
      type: "nested",
      required: false,
      fields: { code: { type: "string", required: false, unique: true, index: true } },
    });
    const fields: Record<string, ProtoField> = {
      details: structuredClone(members()) as unknown as ProtoField,
    };
    const typeChanges = new Map<string, FieldDiffChange>([
      [
        "legacy",
        { kind: "field_removed", tableName: "Item", fieldName: "legacy", before: members() },
      ],
      [
        "details",
        {
          kind: "field_renamed",
          tableName: "Item",
          fieldName: "details",
          previousFieldName: "info",
          before: members(),
          after: members(),
        },
      ],
    ]);

    applyPreMigrationFieldAdjustments(fields, typeChanges);

    expect(fields.legacy!.fields!.code).toMatchObject({ unique: false, index: true });
    expect(fields.info!.fields!.code).toMatchObject({ unique: false, index: true });
  });

  test("restores a removed unique member and the unique members under it without their unique constraint", () => {
    const before: SnapshotFieldConfig = {
      type: "nested",
      required: false,
      fields: {
        code: { type: "string", required: false, unique: true, index: true },
        geo: {
          type: "nested",
          required: false,
          fields: { token: { type: "uuid", required: false, unique: true, index: true } },
        },
      },
    };
    const after: SnapshotFieldConfig = { type: "nested", required: false, fields: {} };
    const fields: Record<string, ProtoField> = {
      info: { type: "nested", required: false, fields: {} },
    };
    const typeChanges = new Map<string, FieldDiffChange>([
      ["info", { kind: "field_modified", tableName: "Item", fieldName: "info", before, after }],
    ]);

    applyPreMigrationFieldAdjustments(fields, typeChanges);

    const info = fields.info!;
    expect(info.fields!.code).toMatchObject({ unique: false, index: true });
    expect(info.fields!.geo!.fields!.token).toMatchObject({ unique: false, index: true });
  });
});

describe("applyPreMigrationIndexAdjustments", () => {
  type ProtoIndex = MessageInitShape<typeof TailorDBType_IndexSchema>;

  test("removes a newly-added unique index until the post-phase", () => {
    const indexes: Record<string, ProtoIndex> = {
      name_org: { fieldNames: ["name", "org"], unique: true },
      existing: { fieldNames: ["name"], unique: false },
    };
    const indexChanges = new Map<string, IndexDiffChange>([
      [
        "name_org",
        {
          kind: "index_added",
          tableName: "User",
          indexName: "name_org",
          after: { fields: ["name", "org"], unique: true },
        },
      ],
    ]);

    applyPreMigrationIndexAdjustments(indexes, indexChanges);

    expect(indexes.name_org).toBeUndefined();
    expect(indexes.existing).toBeDefined();
  });

  test("keeps the previous definition for an index gaining unique", () => {
    const indexes: Record<string, ProtoIndex> = {
      name_idx: { fieldNames: ["name"], unique: true },
    };
    const indexChanges = new Map<string, IndexDiffChange>([
      [
        "name_idx",
        {
          kind: "index_modified",
          tableName: "User",
          indexName: "name_idx",
          before: { fields: ["name"], unique: false },
          after: { fields: ["name"], unique: true },
        },
      ],
    ]);

    applyPreMigrationIndexAdjustments(indexes, indexChanges);

    expect(indexes.name_idx).toEqual({ fieldNames: ["name"], unique: false });
  });

  test("keeps the previous definition for a unique index changing fields", () => {
    const indexes: Record<string, ProtoIndex> = {
      name_idx: { fieldNames: ["name", "org"], unique: true },
    };
    const indexChanges = new Map<string, IndexDiffChange>([
      [
        "name_idx",
        {
          kind: "index_modified",
          tableName: "User",
          indexName: "name_idx",
          before: { fields: ["name"], unique: true },
          after: { fields: ["name", "org"], unique: true },
        },
      ],
    ]);

    applyPreMigrationIndexAdjustments(indexes, indexChanges);

    expect(indexes.name_idx).toEqual({ fieldNames: ["name"], unique: true });
  });

  test("does not modify indexes that are not in indexChanges", () => {
    const indexes: Record<string, ProtoIndex> = {
      keep: { fieldNames: ["name"], unique: true },
    };

    applyPreMigrationIndexAdjustments(indexes, new Map<string, IndexDiffChange>());

    expect(indexes.keep).toEqual({ fieldNames: ["name"], unique: true });
  });
});

describe("applyTailorDB migration label reconciliation", () => {
  let tmpDir: string;
  let configPath: string;

  aroundEach(async (runTest) => {
    using tmp = tempDir("applyTailorDB-migration-");
    tmpDir = tmp.dir;
    configPath = path.join(tmpDir, "tailor.config.ts");
    // Working tree latest migration = 0 (only baseline schema.json under 0000/)
    const baselineDir = path.join(tmpDir, "0000");
    fs.mkdirSync(baselineDir, { recursive: true });
    fs.writeFileSync(
      path.join(baselineDir, "schema.json"),
      JSON.stringify({
        version: 1,
        namespace: "test-tailordb",
        createdAt: new Date().toISOString(),
        types: {},
      }),
    );
    await runTest();
  });

  function makePlanResult(noSchemaCheck = false): Awaited<ReturnType<typeof planTailorDB>> {
    const mockTailorDBService = {
      namespace: "test-tailordb",
      loadTypes: vi.fn().mockResolvedValue({}),
      types: {},
    } as unknown as TailorDBService;

    const config = {
      path: configPath,
      name: "test-app",
      db: {
        "test-tailordb": {
          files: [],
          migration: { directory: "." },
        },
      },
    } as unknown as LoadedConfig;

    return {
      changeSet: {
        service: {
          creates: [],
          updates: [],
          deletes: [],
          unchanged: [],
          title: "TailorDB Services",
          isEmpty: () => true,
          lines: () => [],
        },
        type: {
          creates: [],
          updates: [],
          deletes: [],
          unchanged: [],
          title: "TailorDB tables",
          isEmpty: () => true,
          lines: () => [],
        },
        gqlPermission: {
          creates: [],
          updates: [],
          deletes: [],
          unchanged: [],
          title: "TailorDB GQL Permissions",
          isEmpty: () => true,
          lines: () => [],
        },
      },
      conflicts: [],
      unmanaged: [],
      resourceOwners: new Set<string>(),
      context: tailorDBPlanResultContext({
        workspaceId: "test-workspace",
        application: {
          name: "test-app",
          tailorDBServices: [mockTailorDBService],
        } as unknown as Application,
        config,
        noSchemaCheck,
        namespacesWithMigrations: [{ namespace: "test-tailordb", migrationsDir: tmpDir }],
        migrationFileState: captureMigrationFileState([
          { namespace: "test-tailordb", migrationsDir: tmpDir },
        ]),
      }),
    } as unknown as Awaited<ReturnType<typeof planTailorDB>>;
  }

  function runValidation(
    client: OperatorClient,
    planResult: Awaited<ReturnType<typeof planTailorDB>>,
  ) {
    const typesByNamespace = new Map<string, Record<string, TailorDBSnapshotType>>();
    for (const input of planResult.context.tailorDBInputs) {
      typesByNamespace.set(input.namespace, input.types);
    }
    return validateAndDetectMigrations(
      client,
      planResult.context.workspaceId,
      typesByNamespace,
      planResult.context.config,
      planResult.context.noSchemaCheck,
      planResult.context.tailorDBInputs,
      planResult.context.migrationRecoveryProfile,
    );
  }

  type MigrationClientOptions<K extends keyof OperatorClient> = {
    includeRemoteSchema?: boolean;
    overrides?: OperatorClientMocks<K>;
  };

  function createMigrationClient<K extends keyof OperatorClient = never>(
    remoteLabels: Record<string, string>,
    options: MigrationClientOptions<K> = {},
  ) {
    const client = trackRemoteTables(
      withOperatorClientMocks(
        withOperatorClientMocks(
          mockOperatorClient({
            getMetadata: { metadata: { labels: remoteLabels } },
            setMetadata: {},
            createTailorDBService: {},
            createTailorDBType: {},
            updateTailorDBType: {},
            createTailorDBGQLPermission: {},
            updateTailorDBGQLPermission: {},
            deleteTailorDBGQLPermission: {},
            deleteTailorDBType: {},
          }),
          options.includeRemoteSchema
            ? {
                listTailorDBTypes: { tailordbTypes: [], nextPageToken: "" },
                listTailorDBGQLPermissions: { permissions: [], nextPageToken: "" },
              }
            : undefined,
        ),
        options.overrides,
      ),
    );
    return { client, getMetadata: client.getMetadata, setMetadata: client.setMetadata };
  }

  function addSentinelTypeCreate(planResult: Awaited<ReturnType<typeof planTailorDB>>): void {
    planResult.changeSet.type.creates.push({
      name: "Sentinel",
      request: { namespaceName: "test-tailordb" },
      metaRequest: { trn: "trn:v1:workspace:test-workspace:tailordb:test-tailordb:type:Sentinel" },
    });
  }

  test("tracks migration state for a prototype-like namespace", async () => {
    const config = {
      path: configPath,
      name: "test-app",
      db: Object.fromEntries([["__proto__", { files: [], migration: { directory: "." } }]]),
    } as unknown as LoadedConfig;
    const { client } = createMigrationClient({ "sdk-migration": "m0000" });

    const result = await validateAndDetectMigrations(
      client,
      "test-workspace",
      new Map(),
      config,
      true,
      [],
      undefined,
    );

    expect(Object.hasOwn(result.migrationFileState, "__proto__")).toBe(true);
    expect(Object.hasOwn(result.migrationHistoryIds, "__proto__")).toBe(true);
    expect(result.checkpoints.get("__proto__")).toEqual({ number: 0, historyId: null });
  });

  test("reads a namespace without a checkpoint label as having none", async () => {
    const { client } = createMigrationClient({});

    const result = await runValidation(client, makePlanResult(true));

    expect(result.checkpoints).toEqual(
      new Map([["test-tailordb", { number: null, historyId: null }]]),
    );
  });

  test.each<{ checkpoint: string; labels: Record<string, string> }>([
    { checkpoint: "ahead of the local migration history", labels: { "sdk-migration": "m0002" } },
    {
      checkpoint: "in another migration history",
      labels: { "sdk-migration": "m0000", "sdk-migration-history": "hprevious" },
    },
    {
      checkpoint: "in a migration history label it cannot read",
      labels: { "sdk-migration": "m0000", "sdk-migration-history": "Not a history ID" },
    },
  ])(
    "refuses a checkpoint $checkpoint before changing anything (--no-schema-check)",
    async ({ labels }) => {
      const planResult = makePlanResult(true);
      addSentinelTypeCreate(planResult);
      const { client, setMetadata } = createMigrationClient(labels);
      using _stderr = captureStderr();

      await expect(applyTailorDB(client, planResult, "create-update")).rejects.toMatchObject({
        code: "MIGRATION_CHECKPOINT_UNKNOWN",
      });
      expect(client.createTailorDBType).not.toHaveBeenCalled();
      expect(setMetadata).not.toHaveBeenCalled();
    },
  );

  test.each([
    { mode: "with schema checks", noSchemaCheck: false },
    { mode: "with --no-schema-check", noSchemaCheck: true },
  ])(
    "suggests pulling the migration files or moving the checkpoint with sync $mode",
    async ({ noSchemaCheck }) => {
      const { client } = createMigrationClient({ "sdk-migration": "m0002" });
      using _stderr = captureStderr();
      const planResult = makePlanResult(noSchemaCheck);
      planResult.context.migrationRecoveryProfile = "staging";

      const error = await runValidation(client, planResult).catch((failure: unknown) => failure);

      expect(error).toMatchObject({
        code: "MIGRATION_CHECKPOINT_UNKNOWN",
        context: {
          namespaces: [
            { namespace: "test-tailordb", remoteCheckpoint: 2, localLatestMigration: 0 },
          ],
        },
      });
      const lines = (error as { suggestion: string }).suggestion.split("\n");
      expect(lines.slice(0, 2)).toEqual([
        "Pull the latest migration files if this checkout is behind.",
        "To move the checkpoint back to the local history on purpose, run the following, then deploy. Each command rewrites the tables to that migration, removing the fields it does not have and deleting the tables it does not have together with their data:",
      ]);
      expect(lines.slice(2)).toEqual([
        expect.stringMatching(
          /^ {2}`tailor tailordb migration sync 0000 --namespace test-tailordb --config=\S+tailor\.config\.ts --workspace-id=test-workspace --profile=staging`$/,
        ),
      ]);
    },
  );

  test("keeps the deploy's workspace and profile in the checkpoint recovery commands while planning", async () => {
    const { client } = createMigrationClient({ "sdk-migration": "m0002" });
    using _stderr = captureStderr();
    const { application, config, owner } = makePlanResult().context;

    const error = await planTailorDB({
      client,
      workspaceId: "test-workspace",
      application,
      applications: [],
      owner,
      forRemoval: false,
      config,
      noSchemaCheck: true,
      migrationRecoveryProfile: "staging",
    }).catch((failure: unknown) => failure);

    expect(error).toMatchObject({
      code: "MIGRATION_CHECKPOINT_UNKNOWN",
      suggestion: expect.stringMatching(
        /`tailor tailordb migration sync 0000 --namespace test-tailordb --config=\S+tailor\.config\.ts --workspace-id=test-workspace --profile=staging`/,
      ),
    });
  });

  test("keeps the deploy's env files once in the checkpoint recovery commands", async () => {
    const { client } = createMigrationClient({ "sdk-migration": "m0002" });
    using _stderr = captureStderr();
    using _argv = tailorArgv(["-e", ".env", "deploy"]);
    const { application, config, owner } = makePlanResult().context;

    const error = await planTailorDB({
      client,
      workspaceId: "test-workspace",
      application,
      applications: [],
      owner,
      forRemoval: false,
      config,
      noSchemaCheck: true,
      migrationRecoveryProfile: "staging",
    }).catch((failure: unknown) => failure);

    const envFileArg = `--env-file=${path.resolve(".env")}`;
    expect(error).toMatchObject({
      code: "MIGRATION_CHECKPOINT_UNKNOWN",
      suggestion: expect.stringContaining(
        `tailor.config.ts ${envFileArg} --workspace-id=test-workspace --profile=staging\``,
      ),
    });
  });

  test.each<{ checkpoint: string; labels: Record<string, string>; historyIdMismatch: boolean }>([
    {
      checkpoint: "ahead of the local migration history",
      labels: { "sdk-migration": "m0002" },
      historyIdMismatch: false,
    },
    {
      checkpoint: "in another migration history",
      labels: { "sdk-migration": "m0000", "sdk-migration-history": "hprevious" },
      historyIdMismatch: true,
    },
    {
      checkpoint: "in a migration history label it cannot read",
      labels: { "sdk-migration": "m0000", "sdk-migration-history": "Not a history ID" },
      historyIdMismatch: true,
    },
    {
      checkpoint: "missing under another migration history ID",
      labels: { "sdk-migration-history": "hprevious" },
      historyIdMismatch: true,
    },
  ])(
    "suggests --force only to replace the migration history of a checkpoint $checkpoint",
    async ({ labels, historyIdMismatch }) => {
      const { client } = createMigrationClient(labels);
      using _stderr = captureStderr();

      for (const noSchemaCheck of [false, true]) {
        const error = await runValidation(client, makePlanResult(noSchemaCheck)).catch(
          (failure: unknown) => failure,
        );

        expect(error).toMatchObject({
          code: "MIGRATION_CHECKPOINT_UNKNOWN",
          context: { namespaces: [{ namespace: "test-tailordb", historyIdMismatch }] },
        });
        const lines = (error as { suggestion: string }).suggestion.split("\n");
        expect(lines.filter((line) => !line.startsWith("  "))).toEqual([
          "Pull the latest migration files if this checkout is behind.",
          ...(historyIdMismatch
            ? [
                "For a namespace that records another migration history, work from a checkout of that history instead; run its --force command below only if the local migration history should replace it.",
              ]
            : []),
          "To move the checkpoint back to the local history on purpose, run the following, then deploy. Each command rewrites the tables to that migration, removing the fields it does not have and deleting the tables it does not have together with their data:",
        ]);
        const commands = lines.filter((line) => line.startsWith("  "));
        expect(commands).toHaveLength(1);
        for (const command of commands) {
          expect(command.includes(" 0000 --force --namespace test-tailordb")).toBe(
            historyIdMismatch,
          );
          expect(command.includes("replaces the migration history ID")).toBe(historyIdMismatch);
        }
      }
    },
  );

  test("suggests moving each namespace's checkpoint to its own latest local migration, if it has one", async () => {
    for (const [namespace, lastMigration] of [
      ["inventory", 0],
      ["sales", 1],
    ] as const) {
      const migrationsDir = path.join(tmpDir, namespace);
      fs.mkdirSync(path.join(migrationsDir, "0000"), { recursive: true });
      fs.copyFileSync(
        path.join(tmpDir, "0000", "schema.json"),
        path.join(migrationsDir, "0000", "schema.json"),
      );
      writeEmptyMigrationsThrough(lastMigration, migrationsDir);
    }
    const config = {
      path: configPath,
      name: "test-app",
      db: {
        inventory: { files: [], migration: { directory: "./inventory" } },
        sales: { files: [], migration: { directory: "./sales" } },
        archive: { files: [], migration: { directory: "./archive" } },
      },
    } as unknown as LoadedConfig;
    const remoteCheckpoints: Record<string, string> = {
      inventory: "m0003",
      sales: "m0004",
      archive: "m0002",
    };
    const { client, getMetadata } = createMigrationClient({});
    getMetadata.mockImplementation(async (request) => {
      const checkpoint = remoteCheckpoints[request.trn?.split(":").at(-1) ?? ""];
      return { metadata: { labels: { ...(checkpoint && { "sdk-migration": checkpoint }) } } };
    });
    using _stderr = captureStderr();

    const error = await validateAndDetectMigrations(
      client,
      "test-workspace",
      new Map(),
      config,
      true,
      [],
      undefined,
    ).catch((failure: unknown) => failure);

    expect(error).toMatchObject({
      code: "MIGRATION_CHECKPOINT_UNKNOWN",
      context: {
        namespaces: [
          { namespace: "inventory", remoteCheckpoint: 3, localLatestMigration: 0 },
          { namespace: "sales", remoteCheckpoint: 4, localLatestMigration: 1 },
          { namespace: "archive", remoteCheckpoint: 2, localLatestMigration: null },
        ],
      },
    });
    const commands = (error as { suggestion: string }).suggestion
      .split("\n")
      .slice(2)
      .map((line) => line.replace(/ --config=\S+ /, " "));
    expect(commands).toEqual([
      "  `tailor tailordb migration sync 0000 --namespace inventory --workspace-id=test-workspace`",
      "  `tailor tailordb migration sync 0001 --namespace sales --workspace-id=test-workspace`",
    ]);
  });

  test("points a namespace that fell behind before a rebaseline to the recovery steps (--no-schema-check)", async () => {
    writeUserSchemaSnapshot(userSnapshotType(), {
      historyId: "hcurrent",
      replacedHistoryId: "hprevious",
      replacedLatestMigration: 5,
    });
    const { client } = createMigrationClient({
      "sdk-migration": "m0003",
      "sdk-migration-history": "hprevious",
    });
    using stderr = captureStderr();

    await expect(runValidation(client, makePlanResult(true))).rejects.toMatchObject({
      code: "MIGRATION_CHECKPOINT_UNKNOWN",
      suggestion:
        "For a namespace that fell behind before 'migration rebaseline' ran: restore the migrations/ directory from the commit before the rebaseline, deploy with it until the checkpoint reaches the migration that `replacedLatestMigration` names, running the migrate.ts scripts it still needs, then deploy again with the current migration files.",
      context: {
        namespaces: [
          {
            namespace: "test-tailordb",
            remoteCheckpoint: 3,
            localLatestMigration: 0,
            replacedLatestMigration: 5,
          },
        ],
      },
    });
    expect(stderr.output).toContain("already be at migration 0005");
  });

  test("stops with MIGRATION_SCHEMA_CHECK_FAILED naming only the namespaces with changes and suggesting only migration generate, and --no-schema-check skips only the schema checks for a checkpoint in the local migration history", async () => {
    const planResult = makePlanResult(true);
    planResult.context.tailorDBInputs = [
      { namespace: "test-tailordb", config: { files: [] }, types: { User: userSnapshotType() } },
    ];
    const { client } = createMigrationClient({ "sdk-migration": "m0000" });
    using stderr = captureStderr();
    fs.mkdirSync(path.join(tmpDir, "unchanged-db", "0000"), { recursive: true });
    fs.copyFileSync(
      path.join(tmpDir, "0000", "schema.json"),
      path.join(tmpDir, "unchanged-db", "0000", "schema.json"),
    );
    const { config, tailorDBInputs } = planResult.context;

    await expect(
      runValidation(client, {
        ...planResult,
        context: {
          ...planResult.context,
          noSchemaCheck: false,
          config: {
            ...config,
            db: {
              ...config.db,
              "unchanged-db": { files: [], migration: { directory: "./unchanged-db" } },
            },
          },
          tailorDBInputs: [
            ...tailorDBInputs,
            { namespace: "unchanged-db", config: { files: [] }, types: {} },
          ],
        },
      }),
    ).rejects.toMatchObject({
      code: "MIGRATION_SCHEMA_CHECK_FAILED",
      suggestion: expect.stringMatching(
        /^Run `tailor tailordb migration generate --config=\S+tailor\.config\.ts` to create migration files\.$/,
      ),
      context: {
        namespaces: [
          {
            namespace: "test-tailordb",
            diff: {
              changes: [expect.objectContaining({ kind: "table_added", tableName: "User" })],
            },
          },
        ],
      },
    });
    expect(stderr.output).not.toContain("--no-schema-check");
    const result = await runValidation(client, planResult);

    expect(result.pendingMigrations).toEqual([]);
    expect(result.checkpoints).toEqual(
      new Map([["test-tailordb", { number: 0, historyId: null }]]),
    );
  });

  test("leaves a checkpoint that moves ahead of the local migration history during the deploy", async () => {
    const planResult = makePlanResult(true);
    planResult.context.migrationRecoveryProfile = "staging";
    addSentinelTypeCreate(planResult);
    const remoteLabels = { "sdk-migration": "m0000" };
    const { client, setMetadata } = createMigrationClient(remoteLabels);
    client.createTailorDBType.mockImplementation(async () => {
      remoteLabels["sdk-migration"] = "m0002";
      return {};
    });
    using stderr = captureStderr();

    const { warnings } = await collectWarnings(() =>
      applyTailorDB(client, planResult, "create-update"),
    );

    expect(client.createTailorDBType).toHaveBeenCalledOnce();
    expect(setMetadata).not.toHaveBeenCalled();
    expect(stderr.output).toContain(
      "Migration checkpoint of namespace test-tailordb is 0002, which is not in the local migration history, so it was left unchanged.",
    );
    expect(stderr.output).toMatch(
      /Run `tailor tailordb migration status --namespace test-tailordb --config=\S+tailor\.config\.ts --workspace-id=test-workspace --profile=staging` to compare\./,
    );
    expect(warnings).toEqual([
      {
        type: "migrationCheckpointOutsideHistory",
        message: expect.stringMatching(
          /^Migration checkpoint of namespace test-tailordb is 0002, which is not in the local migration history, so it was left unchanged\. Run `tailor tailordb migration status --namespace test-tailordb --config=\S+tailor\.config\.ts --workspace-id=test-workspace --profile=staging` to compare\.$/,
        ),
        context: { namespace: "test-tailordb", remoteCheckpoint: 2 },
      },
    ]);
  });

  test("forces migration label even when remote has no prior label (--no-schema-check), reporting the checkpoint it reconciles from", async () => {
    const { client, setMetadata } = createMigrationClient({});
    const progress = vi.fn<(event: DeployProgressEvent) => void>();

    await withDeployProgress(progress, () =>
      applyTailorDB(client, makePlanResult(true), "create-update"),
    );

    expect(setMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: expect.objectContaining({ "sdk-migration": "m0000" }),
      }),
    );
    expect(progress.mock.calls.map(([event]) => event)).toEqual([
      {
        type: "migrationLabelReconciled",
        namespace: "test-tailordb",
        migrationNumber: 0,
        previousMigrationNumber: null,
      },
    ]);
  });

  test("reconciles the migration label after a transient metadata read failure", async () => {
    const { client, getMetadata, setMetadata } = createMigrationClient({});
    getMetadata
      .mockResolvedValueOnce({ metadata: { labels: {} } })
      .mockRejectedValueOnce(new ConnectError("transient metadata read failure", Code.Internal));
    const progress = vi.fn<(event: DeployProgressEvent) => void>();

    await withDeployProgress(progress, () =>
      applyTailorDB(client, makePlanResult(true), "create-update"),
    );

    expect(setMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: expect.objectContaining({ "sdk-migration": "m0000" }),
      }),
    );
    expect(progress.mock.calls.map(([event]) => event)).toEqual([
      { type: "migrationLabelReconciled", namespace: "test-tailordb", migrationNumber: 0 },
    ]);
  });

  test("revalidates migration file integrity immediately before apply", async () => {
    for (const migrationNumber of [1, 2]) {
      const migrationDir = path.join(tmpDir, formatMigrationNumber(migrationNumber));
      fs.mkdirSync(migrationDir, { recursive: true });
      fs.writeFileSync(
        path.join(migrationDir, "diff.json"),
        JSON.stringify(createMockMigrationDiff({ namespace: "test-tailordb" }), null, 2),
      );
    }
    const planResult = makePlanResult(true);
    addSentinelTypeCreate(planResult);
    fs.rmSync(path.join(tmpDir, "0001", "diff.json"));
    planResult.context.migrationFileState = captureMigrationFileState(
      planResult.context.namespacesWithMigrations,
    );
    const { client } = createMigrationClient({ "sdk-migration": "m0002" });

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      /Migration 0001 is missing \(gap in sequence\)/,
    );
    expect(client.createTailorDBService).not.toHaveBeenCalled();
    expect(client.createTailorDBType).not.toHaveBeenCalled();
  });

  test("parses the baseline before remote mutations with --no-schema-check", async () => {
    const planResult = makePlanResult(true);
    addSentinelTypeCreate(planResult);
    fs.writeFileSync(path.join(tmpDir, "0000", "schema.json"), "{not-json");
    planResult.context.migrationFileState = captureMigrationFileState(
      planResult.context.namespacesWithMigrations,
    );
    const { client, setMetadata } = createMigrationClient({ "sdk-migration": "m0000" });

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      /schema\.json/,
    );
    expect(client.createTailorDBService).not.toHaveBeenCalled();
    expect(client.createTailorDBType).not.toHaveBeenCalled();
    expect(setMetadata).not.toHaveBeenCalled();
  });

  test("parses applied migrations before remote mutations with --no-schema-check", async () => {
    const migrationDir = path.join(tmpDir, "0001");
    fs.mkdirSync(migrationDir, { recursive: true });
    fs.writeFileSync(
      path.join(migrationDir, "diff.json"),
      JSON.stringify({
        ...createMockMigrationDiff({ namespace: "test-tailordb" }),
        version: MAX_SUPPORTED_MIGRATION_FILE_VERSION + 1,
      }),
    );
    const planResult = makePlanResult(true);
    addSentinelTypeCreate(planResult);
    const { client, setMetadata } = createMigrationClient({ "sdk-migration": "m0001" });

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toMatchObject({
      code: "MIGRATION_FILE_VERSION_UNSUPPORTED",
      details: expect.stringMatching(
        new RegExp(
          `supports migration file format versions 1-${MAX_SUPPORTED_MIGRATION_FILE_VERSION}`,
        ),
      ),
    });
    expect(client.createTailorDBService).not.toHaveBeenCalled();
    expect(client.createTailorDBType).not.toHaveBeenCalled();
    expect(setMetadata).not.toHaveBeenCalled();
  });

  test.each([
    [
      "last migration",
      (baseDir: string) => fs.rmSync(path.join(baseDir, "0002"), { recursive: true }),
    ],
    ["all migrations", (baseDir: string) => fs.rmSync(baseDir, { recursive: true })],
  ])(
    "rejects when %s disappears after planning with --no-schema-check",
    async (_description, removeMigrations) => {
      for (const migrationNumber of [1, 2]) {
        const migrationDir = path.join(tmpDir, formatMigrationNumber(migrationNumber));
        fs.mkdirSync(migrationDir, { recursive: true });
        fs.writeFileSync(
          path.join(migrationDir, "diff.json"),
          JSON.stringify(createMockMigrationDiff({ namespace: "test-tailordb" }), null, 2),
        );
      }
      const planResult = makePlanResult(true);
      planResult.context.migrationFileState = captureMigrationFileState(
        planResult.context.namespacesWithMigrations,
      );
      addSentinelTypeCreate(planResult);
      removeMigrations(tmpDir);
      const { client } = createMigrationClient({ "sdk-migration": "m0000" });

      await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
        /Migration files changed after deployment planning/,
      );
      expect(client.createTailorDBService).not.toHaveBeenCalled();
      expect(client.createTailorDBType).not.toHaveBeenCalled();
    },
  );

  function userSnapshotType(): TailorDBSnapshotType {
    return {
      name: "User",
      pluralForm: "Users",
      fields: {
        id: { type: "uuid", required: true },
      },
    };
  }

  type WriteUserSchemaSnapshotRebaseline = {
    historyId: string;
    replacedHistoryId: string | null;
    replacedLatestMigration: number;
  };

  function writeUserSchemaSnapshot(
    userType: TailorDBSnapshotType,
    rebaseline?: WriteUserSchemaSnapshotRebaseline,
  ): void {
    fs.writeFileSync(
      path.join(tmpDir, "0000", "schema.json"),
      JSON.stringify({
        version: 1,
        namespace: "test-tailordb",
        createdAt: new Date().toISOString(),
        types: { User: userType },
        ...(rebaseline ? { rebaseline } : {}),
      }),
    );
  }

  function schemaVerificationClient(
    remoteSettings: MessageInitShape<typeof TailorDBType_TypeSettingSchema>,
  ) {
    return trackRemoteTables(
      mockOperatorClient({
        getMetadata: {
          metadata: { labels: { "sdk-migration": "m0000" } },
        },
        setMetadata: {},
        listTailorDBTypes: {
          tailordbTypes: [
            {
              name: "User",
              schema: {
                fields: {
                  id: {
                    type: "uuid",
                    required: true,
                    allowedValues: [],
                    validate: [],
                    fields: {},
                  },
                },
                settings: remoteSettings,
                relationships: {},
                indexes: {},
                files: {},
              },
            },
          ],
          nextPageToken: "",
        },
        listTailorDBGQLPermissions: {
          permissions: [],
          nextPageToken: "",
        },
        createTailorDBService: {},
        createTailorDBType: {},
        updateTailorDBType: {},
        createTailorDBGQLPermission: {},
        updateTailorDBGQLPermission: {},
        deleteTailorDBGQLPermission: {},
        deleteTailorDBType: {},
      }),
    );
  }

  type VerificationClient = ReturnType<typeof schemaVerificationClient>;

  function planWithDeployDerivedSettings(
    userType: TailorDBSnapshotType,
  ): Awaited<ReturnType<typeof planTailorDB>> {
    const planResult = makePlanResult();
    planResult.context.tailorDBInputs = [
      {
        namespace: "test-tailordb",
        config: { files: [], gqlOperations: { create: false } },
        types: { User: userType },
      },
    ];
    planResult.context.executorUsedTables = namespacedNames([
      { namespace: "test-tailordb", name: "User" },
    ]);
    return planResult;
  }

  function unchangedRemoteSettings() {
    return {
      pluralForm: "users",
      aggregation: false,
      bulkUpsert: false,
      publishRecordEvents: false,
      disableGqlOperations: {
        create: false,
        update: false,
        delete: false,
        read: false,
      },
    } satisfies MessageInitShape<typeof TailorDBType_TypeSettingSchema>;
  }

  function writeEmptyMigrationsThrough(lastMigration: number, migrationsDir = tmpDir): void {
    for (let migrationNumber = 1; migrationNumber <= lastMigration; migrationNumber += 1) {
      const migrationDir = path.join(migrationsDir, formatMigrationNumber(migrationNumber));
      fs.mkdirSync(migrationDir, { recursive: true });
      fs.writeFileSync(
        path.join(migrationDir, "diff.json"),
        JSON.stringify(createMockMigrationDiff({ namespace: "test-tailordb" })),
      );
    }
  }

  describe("a recorded migration in progress that the deploy cannot resume", () => {
    test("refuses a record that names a migration other than the next pending one", async () => {
      writeEmptyMigrationsThrough(1);
      const { client } = createMigrationClient({
        "sdk-migration": "m0000",
        "sdk-migration-in-progress": "m0002",
      });

      await expect(runValidation(client, makePlanResult(true))).rejects.toMatchObject({
        code: "MIGRATION_IN_PROGRESS_INVALID",
        message:
          "Migration test-tailordb/0002 is in progress, but the next pending migration is 0001.",
      });
    });

    test("refuses a partially applied migration whose script no longer exports steps", async () => {
      writeEmptyMigrationsThrough(1);
      fs.writeFileSync(
        path.join(tmpDir, "0001", "migrate.ts"),
        "export async function main() {}\n",
      );
      const { client } = createMigrationClient({
        "sdk-migration": "m0000",
        "sdk-migration-in-progress": "m0001",
      });

      await expect(runValidation(client, makePlanResult(true))).rejects.toMatchObject({
        code: "MIGRATION_IN_PROGRESS_INVALID",
        message:
          "Migration test-tailordb/0001 was partially applied by its steps, but its migrate.ts no longer exports `steps`.",
      });
    });

    test("refuses an in-progress record it cannot read", async () => {
      writeEmptyMigrationsThrough(1);
      const { client } = createMigrationClient({
        "sdk-migration": "m0000",
        "sdk-migration-in-progress": "not-a-migration",
      });

      await expect(runValidation(client, makePlanResult(true))).rejects.toMatchObject({
        code: "MIGRATION_IN_PROGRESS_INVALID",
        message: 'The in-progress migration recorded for namespace "test-tailordb" cannot be read.',
      });
    });
  });

  describe("a `main` run whose outcome an earlier deploy could not settle", () => {
    const executionId = "0190f3a2-7c1e-7d4b-9a6f-1b2c3d4e5f60";
    const unsettledRecord = {
      "sdk-migration-in-progress": "m0001-main",
      "sdk-migration-execution": "e0190f3a27c1e7d4b9a6f1b2c3d4e5f60",
    };

    function writeMainMigration(): void {
      writeEmptyMigrationsThrough(1);
      fs.writeFileSync(
        path.join(tmpDir, "0001", "migrate.ts"),
        "export async function main() {}\n",
      );
    }

    function withRun(client: OperatorClient, status: WorkflowExecution_Status): OperatorClient {
      return withOperatorClientMocks(client, {
        getWorkflowExecution: {
          execution: { id: executionId, status, jobExecutions: [] },
        },
      });
    }

    function resolveCommand(direction: string): unknown {
      return {
        command: "tailor",
        args: [
          "tailordb",
          "migration",
          "resolve",
          direction,
          "--namespace",
          "test-tailordb",
          expect.stringMatching(/^--config=\S+tailor\.config\.ts$/),
          "--workspace-id=test-workspace",
          "--profile=staging",
        ],
      };
    }

    test.each([
      {
        status: WorkflowExecution_Status.SUCCESS,
        runStatus: "succeeded",
        next: resolveCommand("--complete"),
      },
      {
        status: WorkflowExecution_Status.FAILED,
        runStatus: "failed",
        next: resolveCommand("--rollback"),
      },
      {
        status: WorkflowExecution_Status.CANCELED,
        runStatus: "canceled",
        next: resolveCommand("--rollback"),
      },
      { status: WorkflowExecution_Status.RUNNING, runStatus: "running", next: undefined },
    ])(
      "refuses before changing anything when the run is $runStatus, even with --no-schema-check",
      async ({ status, runStatus, next }) => {
        writeMainMigration();
        const planResult = makePlanResult(true);
        planResult.context.migrationRecoveryProfile = "staging";
        addSentinelTypeCreate(planResult);
        planResult.context.migrationFileState = captureMigrationFileState(
          planResult.context.namespacesWithMigrations,
        );
        const { client, setMetadata } = createMigrationClient({
          "sdk-migration": "m0000",
          ...unsettledRecord,
        });

        const error = await applyTailorDB(
          withRun(client, status),
          planResult,
          "create-update",
        ).catch((caught: unknown) => caught);

        expect(error).toMatchObject({
          code: "MIGRATION_OUTCOME_UNSETTLED",
          message: expect.stringContaining("test-tailordb/0001"),
          context: { namespace: "test-tailordb", migrationNumber: 1, executionId, runStatus },
        });
        expect((error as { next?: unknown }).next).toEqual(next);
        expect(client.createTailorDBService).not.toHaveBeenCalled();
        expect(client.createTailorDBType).not.toHaveBeenCalled();
        expect(setMetadata).not.toHaveBeenCalled();
      },
    );

    test("asks to check a run it cannot read before settling it either way", async () => {
      writeMainMigration();
      const { client } = createMigrationClient(
        { "sdk-migration": "m0000", ...unsettledRecord },
        {
          overrides: {
            getWorkflowExecution: () => Promise.reject(new ConnectError("gone", Code.NotFound)),
          },
        },
      );
      const planResult = makePlanResult(true);
      planResult.context.migrationRecoveryProfile = "staging";

      const error = await runValidation(client, planResult).catch((caught: unknown) => caught);

      expect(error).toMatchObject({
        code: "MIGRATION_OUTCOME_UNSETTLED",
        context: { runStatus: "unknown" },
        suggestion: expect.stringMatching(
          /`tailor workflow executions --workflow-name tailordb-migration--test-tailordb--0001 --workspace-id=test-workspace --profile=staging`.*`tailor tailordb migration resolve --complete --namespace test-tailordb --config=\S+ --workspace-id=test-workspace --profile=staging`.*`tailor tailordb migration resolve --rollback --namespace test-tailordb --config=\S+ --workspace-id=test-workspace --profile=staging`/s,
        ),
      });
      expect((error as { next?: unknown }).next).toBeUndefined();
    });

    test("names --rollback for a run that never started", async () => {
      writeMainMigration();
      const { client } = createMigrationClient(
        {
          "sdk-migration": "m0000",
          "sdk-migration-in-progress": "m0001-main",
        },
        {
          overrides: {
            listWorkflowExecutions: { executions: [], nextPageToken: "" },
            getWorkflowByName: { workflow: { id: "wf-1" } },
          },
        },
      );
      const planResult = makePlanResult(true);
      planResult.context.migrationRecoveryProfile = "staging";

      const error = await runValidation(client, planResult).catch((caught: unknown) => caught);

      expect(error).toMatchObject({
        code: "MIGRATION_OUTCOME_UNSETTLED",
        context: { runStatus: "not_started" },
        next: resolveCommand("--rollback"),
      });
    });

    test("refuses in a namespace that has no checkpoint yet", async () => {
      writeMainMigration();
      const { client } = createMigrationClient(unsettledRecord, { includeRemoteSchema: true });

      await expect(
        runValidation(withRun(client, WorkflowExecution_Status.SUCCESS), makePlanResult()),
      ).rejects.toMatchObject({ code: "MIGRATION_OUTCOME_UNSETTLED" });
    });

    test("refuses instead of reporting drift when the schema is not the one the run left", async () => {
      using stderr = captureStderr();
      const userType = userSnapshotType();
      writeUserSchemaSnapshot(userType);
      writeMainMigration();
      const planResult = planWithDeployDerivedSettings(userType);
      const client = schemaVerificationClient(unchangedRemoteSettings());
      client.getMetadata.mockResolvedValue({
        metadata: { labels: { "sdk-migration": "m0000", ...unsettledRecord } },
      });
      client.listTailorDBTypes.mockResolvedValue({
        tailordbTypes: [],
        nextPageToken: "",
      });

      await expect(
        runValidation(withRun(client, WorkflowExecution_Status.SUCCESS), planResult),
      ).rejects.toMatchObject({ code: "MIGRATION_OUTCOME_UNSETTLED" });
      expect(stderr.output).not.toContain("Remote schema drift detected");
    });

    test("reports drift instead when the record names a migration the checkpoint covers", async () => {
      using _stderr = captureStderr();
      const userType = userSnapshotType();
      writeUserSchemaSnapshot(userType);
      writeMainMigration();
      const planResult = planWithDeployDerivedSettings(userType);
      const client = schemaVerificationClient(unchangedRemoteSettings());
      client.getMetadata.mockResolvedValue({
        metadata: { labels: { "sdk-migration": "m0001", ...unsettledRecord } },
      });
      client.listTailorDBTypes.mockResolvedValue({
        tailordbTypes: [],
        nextPageToken: "",
      });

      await expect(
        runValidation(withRun(client, WorkflowExecution_Status.SUCCESS), planResult),
      ).rejects.toMatchObject({ code: "MIGRATION_REMOTE_DRIFT" });
    });

    test("refuses from the same read of the record that found the drift", async () => {
      using _stderr = captureStderr();
      const userType = userSnapshotType();
      writeUserSchemaSnapshot(userType);
      writeMainMigration();
      const planResult = planWithDeployDerivedSettings(userType);
      const client = schemaVerificationClient(unchangedRemoteSettings());
      client.getMetadata
        .mockResolvedValueOnce({
          metadata: { labels: { "sdk-migration": "m0000", ...unsettledRecord } },
        })
        .mockResolvedValue({ metadata: { labels: { "sdk-migration": "m0000" } } });
      client.listTailorDBTypes.mockResolvedValue({
        tailordbTypes: [],
        nextPageToken: "",
      });

      await expect(
        runValidation(withRun(client, WorkflowExecution_Status.SUCCESS), planResult),
      ).rejects.toMatchObject({ code: "MIGRATION_OUTCOME_UNSETTLED" });
    });
  });

  test("revalidates local migration history immediately before apply", async () => {
    const userType = userSnapshotType();
    const userWithEmail: TailorDBSnapshotType = {
      ...userType,
      fields: {
        ...userType.fields,
        email: { type: "string", required: false },
      },
    };
    writeUserSchemaSnapshot(userType);
    const migrationDir = path.join(tmpDir, "0001");
    fs.mkdirSync(migrationDir, { recursive: true });
    fs.writeFileSync(
      path.join(migrationDir, "diff.json"),
      JSON.stringify(
        createMockMigrationDiff({
          namespace: "test-tailordb",
          changes: [
            {
              kind: "field_added",
              tableName: "User",
              fieldName: "email",
              after: { type: "string", required: false },
            },
          ],
        }),
        null,
        2,
      ),
    );

    const planResult = makePlanResult();
    planResult.context.tailorDBInputs = [
      {
        namespace: "test-tailordb",
        config: { files: [] },
        types: { User: userWithEmail },
      },
    ];
    addSentinelTypeCreate(planResult);
    const client = schemaVerificationClient(unchangedRemoteSettings());
    await runValidation(client, planResult);

    fs.rmSync(tmpDir, { recursive: true });
    planResult.context.migrationFileState = captureMigrationFileState(
      planResult.context.namespacesWithMigrations,
    );

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toMatchObject({
      code: "MIGRATION_SCHEMA_CHECK_FAILED",
      message: "Schema migration check failed",
      context: { namespaces: [{ namespace: "test-tailordb", snapshotMissing: true }] },
    });
    expect(client.createTailorDBType).not.toHaveBeenCalled();
  });

  test("leaves every table of a migrated namespace as the local definitions order it, sending no other field order of an index the migration changes", async () => {
    const hooked = (value: string): SnapshotFieldConfig => ({
      type: "string",
      required: true,
      hooks: { create: { expr: `"${value}"` } },
    });
    const status = (...values: string[]): SnapshotFieldConfig => ({
      type: "enum",
      required: true,
      allowedValues: values.map((value) => ({ value })),
    });
    const table = (
      name: string,
      fields: Record<string, SnapshotFieldConfig>,
      indexFields: string[],
    ): TailorDBSnapshotType => ({
      name,
      pluralForm: `${name}s`,
      fields: { id: { type: "uuid", required: true }, ...fields },
      indexes: { byFields: { fields: indexFields, unique: true } },
    });
    const [a, b, c] = [hooked("a"), hooked("b"), hooked("c")];
    const recorded = {
      Post: table("Post", { b, c }, ["c", "b"]),
      Comment: table(
        "Comment",
        { b, a, meta: { type: "nested", required: true, fields: { b, a } }, s: status("x", "y") },
        ["a", "b"],
      ),
    };
    const local = {
      Post: table("Post", { a, b, c }, ["b", "a"]),
      Comment: table(
        "Comment",
        { a, b, meta: { type: "nested", required: true, fields: { a, b } }, s: status("y", "x") },
        ["b", "a"],
      ),
    };
    writeInitialSchema(tmpDir, recorded);
    writeDiff(tmpDir, 1, [
      { kind: "field_added", tableName: "Post", fieldName: "a", after: a },
      {
        kind: "index_modified",
        tableName: "Post",
        indexName: "byFields",
        before: recorded.Post.indexes?.byFields,
        after: local.Post.indexes?.byFields,
      },
    ]);
    const planResult = makePlanResult();
    planResult.context.tailorDBInputs = [
      { namespace: "test-tailordb", config: { files: [] }, types: local },
    ];
    planResult.context.pendingMigrations = [{ namespace: "test-tailordb", number: 1 }];
    const client = schemaVerificationClient({});
    client.listTailorDBTypes.mockResolvedValue({
      tailordbTypes: Object.values(recorded).map((type) =>
        create(TailorDBTypeSchema, generateTailorDBTypeManifestFromSnapshot(type)),
      ),
      nextPageToken: "",
    });
    let labels: Record<string, string> | undefined = { "sdk-migration": "m0000" };
    client.getMetadata.mockImplementation(async () => ({ metadata: { labels } }));
    client.setMetadata.mockImplementation(async (request) => {
      labels = { ...labels, ...request.labels };
      return {};
    });

    await applyTailorDB(client, planResult, "create-update");

    const writes = client.updateTailorDBType.mock.calls.map(([{ tailordbType }]) => tailordbType);
    const postIndexOrders = writes
      .filter((type) => type?.name === "Post")
      .map((type) => type?.schema?.indexes?.byFields?.fieldNames?.join());
    expect([...new Set(postIndexOrders)]).toEqual(["c,b", "b,a"]);
    expect(Object.fromEntries(writes.map((type) => [type?.name, type]))).toEqual({
      Post: generateTailorDBTypeManifestFromSnapshot(local.Post),
      Comment: generateTailorDBTypeManifestFromSnapshot(local.Comment),
    });
  });

  test("accepts a table a deploy left in maintenance mode after its checkpoint committed", async () => {
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);
    const planResult = planWithDeployDerivedSettings(userType);
    const client = schemaVerificationClient({
      ...unchangedRemoteSettings(),
      disableGqlOperations: { create: true, update: true, delete: true, read: true },
    });
    client.getMetadata.mockResolvedValue({
      metadata: { labels: { "sdk-migration": "m0000", "sdk-maintenance-mode": "m0000" } },
    });

    await expect(runValidation(client, planResult)).resolves.toBeDefined();
  });

  test.each([
    ["no maintenance-mode record", { "sdk-migration": "m0000" }],
    [
      "a maintenance-mode record of another checkpoint",
      { "sdk-migration": "m0000", "sdk-maintenance-mode": "m0001" },
    ],
  ])("rejects a table in maintenance mode with %s", async (_label, labels) => {
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);
    const planResult = planWithDeployDerivedSettings(userType);
    const client = schemaVerificationClient({
      ...unchangedRemoteSettings(),
      disableGqlOperations: { create: true, update: true, delete: true, read: true },
    });
    client.getMetadata.mockResolvedValue({ metadata: { labels } });

    await expect(runValidation(client, planResult)).rejects.toThrow(
      "Remote schema verification failed",
    );
  });

  describe("a migration an earlier deploy left in its Pre-phase without recording it", () => {
    const namespaceTrn = "trn:v1:workspace:test-workspace:tailordb:test-tailordb";
    const restrictedSettings = {
      ...unchangedRemoteSettings(),
      disableGqlOperations: { create: true, update: true, delete: true, read: false },
    } satisfies MessageInitShape<typeof TailorDBType_TypeSettingSchema>;

    function remoteTable(
      name: string,
      settings: MessageInitShape<typeof TailorDBType_TypeSettingSchema>,
      fields: Record<string, MessageInitShape<typeof TailorDBType_FieldConfigSchema>> = {},
    ): MessageInitShape<typeof TailorDBTypeSchema> {
      return {
        name,
        schema: {
          fields: {
            id: { type: "uuid", required: true, allowedValues: [], validate: [], fields: {} },
            ...fields,
          },
          settings: { ...settings, pluralForm: `${name.toLowerCase()}s` },
          relationships: {},
          indexes: {},
          files: {},
        },
      };
    }

    function interruptedClient(
      remoteTables: MessageInitShape<typeof TailorDBTypeSchema>[],
      initialLabels: Record<string, string> = { "sdk-migration": "m0000" },
    ) {
      const client = schemaVerificationClient(unchangedRemoteSettings());
      client.listTailorDBTypes.mockResolvedValue({
        tailordbTypes: remoteTables,
        nextPageToken: "",
      });
      let labels = initialLabels;
      client.getMetadata.mockImplementation(async () => ({ metadata: { labels } }));
      client.setMetadata.mockImplementation(async (request) => {
        if (request.trn === namespaceTrn) labels = { ...labels, ...request.labels };
        return {};
      });
      return client;
    }

    function lastWrittenSettings(client: VerificationClient, tableName: string) {
      return client.updateTailorDBType.mock.calls
        .filter(([request]) => request.tailordbType?.name === tableName)
        .at(-1)?.[0].tailordbType?.schema?.settings;
    }

    test("keeps the migration pending and says the deploy runs it again", async () => {
      const userType = userSnapshotType();
      writeUserSchemaSnapshot(userType);
      writeEmptyMigrationsThrough(1);
      const client = interruptedClient([remoteTable("User", restrictedSettings)]);
      const progress = vi.fn<(event: DeployProgressEvent) => void>();

      const result = await runValidation(client, planWithDeployDerivedSettings(userType));
      withDeployProgress(progress, () => logMigrationPlanNotices(result));

      expect(result.interruptedMigrations).toEqual({ "test-tailordb": 1 });
      expect(result.pendingMigrations.map((migration) => migration.number)).toEqual([1]);
      expect(progress).toHaveBeenCalledWith({
        type: "migrationInterrupted",
        namespace: "test-tailordb",
        migrationNumber: 1,
      });
    });

    test("does not announce running the migration again once the plan has", async () => {
      const userType = userSnapshotType();
      writeUserSchemaSnapshot(userType);
      writeEmptyMigrationsThrough(1);
      const client = interruptedClient([remoteTable("User", restrictedSettings)]);
      const planResult = planWithDeployDerivedSettings(userType);
      planResult.context.pendingMigrations = [{ namespace: "test-tailordb", number: 1 }];
      const progress = vi.fn<(event: DeployProgressEvent) => void>();

      await withDeployProgress(progress, () => preflightTailorDB(client, planResult));

      expect(progress).not.toHaveBeenCalled();
    });

    test("lifts the maintenance mode an earlier deploy left on a table in the checkpoint's shape", async () => {
      using _stderr = captureStderr();
      const userType = userSnapshotType();
      writeUserSchemaSnapshot(userType);
      writeEmptyMigrationsThrough(1);
      const client = interruptedClient([remoteTable("User", restrictedSettings)]);
      const planResult = planWithDeployDerivedSettings(userType);
      planResult.context.pendingMigrations = [{ namespace: "test-tailordb", number: 1 }];

      await applyTailorDB(client, planResult, "create-update");

      expect(lastWrittenSettings(client, "User")).toMatchObject({
        disableGqlOperations: { update: false, delete: false },
      });
    });

    /**
     * Migration 0001 adds `Post`, and an earlier deploy's Pre-phase already created it in
     * maintenance mode.
     * @param userSettings - Settings `User` was left with
     * @param addedUserFields - Fields 0001 adds to `User`, which the earlier deploy did not reach
     * @returns Plan and client of the deploy that runs 0001 again
     */
    function postCreatedByEarlierPrePhase(
      userSettings: MessageInitShape<
        typeof TailorDBType_TypeSettingSchema
      > = unchangedRemoteSettings(),
      addedUserFields: Record<string, SnapshotFieldConfig> = {},
    ) {
      const userType = userSnapshotType();
      const postType: TailorDBSnapshotType = { ...userType, name: "Post", pluralForm: "Posts" };
      writeUserSchemaSnapshot(userType);
      fs.mkdirSync(path.join(tmpDir, "0001"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, "0001", "diff.json"),
        JSON.stringify(
          createMockMigrationDiff({
            namespace: "test-tailordb",
            changes: [
              { kind: "table_added", tableName: "Post", after: postType },
              ...Object.entries(addedUserFields).map(([fieldName, after]) => ({
                kind: "field_added" as const,
                tableName: "User",
                fieldName,
                after,
              })),
            ],
          }),
        ),
      );
      const planResult = planWithDeployDerivedSettings({
        ...userType,
        fields: { ...userType.fields, ...addedUserFields },
      });
      planResult.context.pendingMigrations = [{ namespace: "test-tailordb", number: 1 }];
      planResult.context.tailorDBInputs[0]!.types.Post = postType;
      planResult.changeSet.type.updates.push({
        name: "Post",
        request: {
          workspaceId: "test-workspace",
          namespaceName: "test-tailordb",
          tailordbType: { name: "Post" },
        },
        metaRequest: { trn: `${namespaceTrn}:type:Post`, labels: {} },
      });
      const client = interruptedClient([
        remoteTable("User", userSettings),
        remoteTable("Post", restrictedSettings),
      ]);
      return { planResult, client };
    }

    test("lifts maintenance mode from a table the earlier Pre-phase created once the migration completes", async () => {
      using _stderr = captureStderr();
      const { planResult, client } = postCreatedByEarlierPrePhase();

      await applyTailorDB(client, planResult, "create-update");

      expect(lastWrittenSettings(client, "Post")).toMatchObject({
        disableGqlOperations: { update: false, delete: false },
      });
    });

    test("restricts a table the earlier deploy did not reach in the checkpoint's shape", async () => {
      using _stderr = captureStderr();
      const { planResult, client } = postCreatedByEarlierPrePhase(unchangedRemoteSettings(), {
        postId: { type: "uuid", required: false },
      });

      await applyTailorDB(client, planResult, "create-update");

      const [restriction] = client.updateTailorDBType.mock.calls;
      expect(restriction?.[0].tailordbType).toMatchObject({
        name: "User",
        schema: { settings: { disableGqlOperations: { create: true, update: true } } },
      });
      expect(restriction?.[0].tailordbType?.schema?.fields).not.toHaveProperty("postId");
    });

    test("does not write back a table the earlier Pre-phase created once a rollback deleted it", async () => {
      using _stderr = captureStderr();
      const { planResult, client } = postCreatedByEarlierPrePhase();
      let prePhaseFailed = false;
      client.updateTailorDBType.mockImplementation(async (request) => {
        if (request.tailordbType?.name === "Post" && !prePhaseFailed) {
          prePhaseFailed = true;
          throw new Error("Pre-phase update failed");
        }
        return {};
      });

      const previousFunctions = {
        restore: vi.fn(async () => {}),
        keep: vi.fn(),
        migrated: vi.fn(),
        tablesChanged: vi.fn(),
      };

      await expect(
        applyTailorDB(client, planResult, "create-update", { previousFunctions }),
      ).rejects.toThrow("Pre-phase update failed");

      expect(previousFunctions.keep).not.toHaveBeenCalled();
      expect(previousFunctions.restore).toHaveBeenCalledTimes(1);

      const deletion = client.deleteTailorDBType.mock.calls.findIndex(
        ([request]) => request.tailordbTypeName === "Post",
      );
      expect(deletion).not.toBe(-1);
      const deletedAt = client.deleteTailorDBType.mock.invocationCallOrder[deletion]!;
      const update = client.updateTailorDBType.mock;
      const postWritesAfterDeletion = update.calls.filter(
        ([request], index) =>
          request.tailordbType?.name === "Post" && update.invocationCallOrder[index]! > deletedAt,
      );
      expect(postWritesAfterDeletion).toEqual([]);
    });

    describe("the record of the migration a deploy started", () => {
      const startedMigration = "sdk-migration-pre-phase";

      function keepingLabels(client: ReturnType<typeof interruptedClient>) {
        let labels: Record<string, string> = { "sdk-migration": "m0000" };
        client.getMetadata.mockImplementation(async ({ trn }) => ({
          metadata: { labels: trn === namespaceTrn ? labels : {} },
        }));
        client.setMetadata.mockImplementation(async (request) => {
          if (request.trn === namespaceTrn) labels = { ...request.labels };
          return {};
        });
        return { read: () => labels };
      }

      function deployRunning(migrations: number, maintenanceMode: "migration" | false) {
        const userType = userSnapshotType();
        writeUserSchemaSnapshot(userType);
        writeEmptyMigrationsThrough(migrations);
        const planResult = planWithDeployDerivedSettings(userType);
        const { context } = planResult;
        context.config = { ...context.config, maintenanceMode };
        context.pendingMigrations = Array.from({ length: migrations }, (_, index) => ({
          namespace: "test-tailordb",
          number: index + 1,
        }));
        const client = interruptedClient([remoteTable("User", unchangedRemoteSettings())]);
        return { planResult, client, labels: keepingLabels(client) };
      }

      test.each(["migration", false] as const)(
        "names each migration before it starts and the checkpoint once all completed (maintenanceMode: %s)",
        async (maintenanceMode) => {
          using _stderr = captureStderr();
          const { planResult, client, labels } = deployRunning(2, maintenanceMode);

          await applyTailorDB(client, planResult, "create-update");

          const written = client.setMetadata.mock.calls
            .filter(([request]) => request.trn === namespaceTrn)
            .map(([{ labels: sent }]) => [sent?.["sdk-migration"], sent?.[startedMigration]]);
          expect(written.slice(0, 3)).toEqual([
            ["m0000", "m0001"],
            ["m0001", "m0002"],
            ["m0002", "m0002"],
          ]);
          expect(labels.read()).toMatchObject({ [startedMigration]: "m0002" });
        },
      );

      function deployAddingPost(maintenanceMode: "migration" | false) {
        const scene = postCreatedByEarlierPrePhase();
        const { context, changeSet } = scene.planResult;
        context.config = { ...context.config, maintenanceMode };
        const update = changeSet.type.updates.findIndex(({ name }) => name === "Post");
        const [post] = changeSet.type.updates.splice(update, 1);
        changeSet.type.creates.push({
          name: "Post",
          request: {
            workspaceId: "test-workspace",
            namespaceName: "test-tailordb",
            tailordbType: { name: "Post" },
          },
          metaRequest: post!.metaRequest,
        });
        scene.client.listTailorDBTypes.mockResolvedValue({
          tailordbTypes: [remoteTable("User", unchangedRemoteSettings())],
          nextPageToken: "",
        });
        return { ...scene, labels: keepingLabels(scene.client) };
      }

      test.each(["migration", false] as const)(
        "is written before any table and names the checkpoint once the failed migration is rolled back (maintenanceMode: %s)",
        async (maintenanceMode) => {
          using _stderr = captureStderr();
          const { planResult, client, labels } = deployAddingPost(maintenanceMode);
          client.createTailorDBType.mockRejectedValueOnce(new Error("Pre-phase create failed"));

          await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
            "Pre-phase create failed",
          );

          const recordedAt = client.setMetadata.mock.invocationCallOrder[0]!;
          expect(client.setMetadata.mock.calls[0]?.[0].labels).toMatchObject({
            [startedMigration]: "m0001",
          });
          for (const write of [client.createTailorDBType, client.updateTailorDBType]) {
            for (const order of write.mock.invocationCallOrder) {
              expect(order).toBeGreaterThan(recordedAt);
            }
          }
          expect(labels.read()).toEqual({ "sdk-migration": "m0000", [startedMigration]: "m0000" });
        },
      );

      test.each(["migration", false] as const)(
        "stays when the failed migration cannot be rolled back (maintenanceMode: %s)",
        async (maintenanceMode) => {
          using _stderr = captureStderr();
          const { planResult, client, labels } = deployAddingPost(maintenanceMode);
          client.createTailorDBType.mockRejectedValueOnce(new Error("Pre-phase create failed"));
          client.deleteTailorDBType.mockRejectedValue(new Error("Rollback failed"));

          await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
            "Pre-phase create failed",
          );

          expect(labels.read()).toMatchObject({ [startedMigration]: "m0001" });
        },
      );

      test("warns when it cannot be settled after a rollback", async () => {
        const { planResult, client } = deployAddingPost(false);
        client.createTailorDBType.mockRejectedValueOnce(new Error("Pre-phase create failed"));
        const write = client.setMetadata.getMockImplementation()!;
        client.setMetadata.mockImplementation(async (request) => {
          if (request.labels?.[startedMigration] === "m0000") throw new Error("no metadata");
          return write(request);
        });

        const { warnings } = await collectWarnings(() =>
          expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
            "Pre-phase create failed",
          ),
        );

        expect(warnings).toContainEqual(
          expect.objectContaining({
            type: "migrationRecordNotRemoved",
            context: expect.objectContaining({
              namespace: "test-tailordb",
              record: "startedMigration",
            }),
          }),
        );
      });

      test.each(["migration", false] as const)(
        "is required for a table that was in the workspace (maintenanceMode: %s)",
        async (maintenanceMode) => {
          using _stderr = captureStderr();
          const { planResult, client } = postCreatedByEarlierPrePhase();
          const { context } = planResult;
          context.config = { ...context.config, maintenanceMode };
          client.listTailorDBTypes.mockResolvedValue({
            tailordbTypes: [
              remoteTable("User", unchangedRemoteSettings()),
              remoteTable("Post", unchangedRemoteSettings()),
            ],
            nextPageToken: "",
          });

          await expect(applyTailorDB(client, planResult, "create-update")).rejects.toMatchObject({
            code: "MIGRATION_REMOTE_DRIFT",
          });

          expect(client.setMetadata).not.toHaveBeenCalled();
          expect(client.updateTailorDBType).not.toHaveBeenCalled();
          expect(client.deleteTailorDBType).not.toHaveBeenCalled();
        },
      );
    });

    test("names the tables the earlier deploy restricted when it cannot restore them", async () => {
      using _stderr = captureStderr();
      const { planResult, client } = postCreatedByEarlierPrePhase(restrictedSettings);
      let checkpoint = "m0000";
      client.getMetadata.mockImplementation(async () => ({
        metadata: { labels: { "sdk-migration": checkpoint } },
      }));
      client.setMetadata.mockImplementation(async (request) => {
        if (request.trn === namespaceTrn && request.labels?.["sdk-migration"] === "m0001") {
          checkpoint = "m0002";
        }
        return {};
      });

      await expect(applyTailorDB(client, planResult, "create-update")).rejects.toMatchObject({
        code: "MIGRATION_CHECKPOINT_CONFLICT",
        suggestion: expect.stringContaining("Restricted tables: Post, User."),
      });
    });

    test("keeps a table in its Pre-phase shape while it releases a maintenance mode recorded at the checkpoint", async () => {
      using _stderr = captureStderr();
      const userType = userSnapshotType();
      const email: SnapshotFieldConfig = { type: "string", required: false };
      writeUserSchemaSnapshot(userType);
      fs.mkdirSync(path.join(tmpDir, "0001"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, "0001", "diff.json"),
        JSON.stringify(
          createMockMigrationDiff({
            namespace: "test-tailordb",
            changes: [{ kind: "field_added", tableName: "User", fieldName: "email", after: email }],
          }),
        ),
      );
      const planResult = planWithDeployDerivedSettings(userType);
      planResult.context.pendingMigrations = [{ namespace: "test-tailordb", number: 1 }];
      planResult.context.tailorDBInputs[0]!.types.User = {
        ...userType,
        fields: { ...userType.fields, email },
      };
      const user = remoteTable("User", restrictedSettings, {
        email: { type: "string", required: false, allowedValues: [], validate: [], fields: {} },
      });
      const client = interruptedClient([user], {
        "sdk-migration": "m0000",
        "sdk-maintenance-mode": "m0000",
      });

      await applyTailorDB(client, planResult, "create-update");

      const userWrites = client.updateTailorDBType.mock.calls.filter(
        ([request]) => request.tailordbType?.name === "User",
      );
      expect(userWrites.length).toBeGreaterThan(0);
      for (const [request] of userWrites) {
        expect(request.tailordbType?.schema?.fields).toHaveProperty("email");
      }
    });
  });

  test("rejects a table whose GraphQL writes are only partly disabled", async () => {
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);
    const planResult = planWithDeployDerivedSettings(userType);
    const client = schemaVerificationClient({
      ...unchangedRemoteSettings(),
      disableGqlOperations: { create: true, update: false, delete: true, read: true },
    });

    await expect(runValidation(client, planResult)).rejects.toThrow(
      "Remote schema verification failed",
    );
  });

  test("revalidates remote schema immediately before apply", async () => {
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);
    const planResult = planWithDeployDerivedSettings(userType);
    addSentinelTypeCreate(planResult);
    const client = schemaVerificationClient(unchangedRemoteSettings());
    await runValidation(client, planResult);

    client.listTailorDBTypes.mockResolvedValue({
      tailordbTypes: [],
      nextPageToken: "",
    });

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      "Remote schema verification failed",
    );
    expect(client.createTailorDBType).not.toHaveBeenCalled();
  });

  const NAMESPACE_TRN = "trn:v1:workspace:test-workspace:tailordb:test-tailordb";
  const UNFINISHED_CLEANUP_LABELS = { "sdk-migration": "m0001", "sdk-migration-cleanup": "m0001" };

  function writeMigrationDiff(
    migrationNumber: number,
    changes: MigrationDiff["changes"],
    migrationsDir = tmpDir,
    namespace = "test-tailordb",
  ): void {
    const migrationDir = path.join(migrationsDir, formatMigrationNumber(migrationNumber));
    fs.mkdirSync(migrationDir, { recursive: true });
    fs.writeFileSync(
      path.join(migrationDir, "diff.json"),
      JSON.stringify(createMockMigrationDiff({ namespace, changes })),
    );
  }

  function writeUserRemovalMigration(userType: TailorDBSnapshotType): void {
    writeMigrationDiff(1, [{ kind: "table_removed", tableName: "User", before: userType }]);
  }

  function postSnapshotType(): TailorDBSnapshotType {
    return { name: "Post", pluralForm: "Posts", fields: { id: { type: "uuid", required: true } } };
  }

  function planWithoutTables(): Awaited<ReturnType<typeof planTailorDB>> {
    const planResult = makePlanResult();
    planResult.context.tailorDBInputs = [
      {
        namespace: "test-tailordb",
        config: { files: [] },
        types: {},
      },
    ];
    return planResult;
  }

  function planUserDeletion(): Awaited<ReturnType<typeof planTailorDB>> {
    const planResult = planWithoutTables();
    planResult.changeSet.type.deletes.push(typeDeletion("User", "test-tailordb"));
    planResult.changeSet.gqlPermission.deletes.push(gqlPermissionDeletion("User", "test-tailordb"));
    return planResult;
  }

  function addPostCreate(planResult: Awaited<ReturnType<typeof planTailorDB>>, namespace: string) {
    planResult.changeSet.type.creates.push({
      name: "Post",
      request: {
        workspaceId: "test-workspace",
        namespaceName: namespace,
        tailordbType: generateTailorDBTypeManifestFromSnapshot(postSnapshotType(), {
          subscribed: false,
        }),
      },
      metaRequest: typeMetaRequest("Post", namespace),
    });
  }

  function storeLabels(
    client: VerificationClient,
    labelsByTrn: Record<string, Record<string, string>>,
  ): Record<string, Record<string, string>> {
    client.getMetadata.mockImplementation(async (request) => ({
      metadata: { labels: labelsByTrn[request.trn ?? ""] ?? {} },
    }));
    client.setMetadata.mockImplementation(async (request) => {
      labelsByTrn[request.trn ?? ""] = { ...request.labels };
      return {};
    });
    return labelsByTrn;
  }

  function dropUserOnceDeleted(client: VerificationClient): void {
    const listUser = client.listTailorDBTypes.getMockImplementation();
    const deleteType = client.deleteTailorDBType.getMockImplementation();
    assert(deleteType);
    let userDeleted = false;
    client.deleteTailorDBType.mockImplementation(async (request, options) => {
      const response = await deleteType(request, options);
      userDeleted = true;
      return response;
    });
    client.listTailorDBTypes.mockImplementation(async (request) =>
      listUser && request.namespaceName === "test-tailordb" && !userDeleted
        ? listUser(request)
        : { tailordbTypes: [], nextPageToken: "" },
    );
  }

  function expectUserDeletedOnce(client: VerificationClient): void {
    expect(client.deleteTailorDBGQLPermission.mock.calls).toEqual([
      [gqlPermissionDeletion("User", "test-tailordb").request],
    ]);
    expect(client.deleteTailorDBType.mock.calls).toEqual([
      [typeDeletion("User", "test-tailordb").request],
    ]);
  }

  test("accepts a table the checkpoint's migration removed while its deletion is recorded as unfinished", async () => {
    using _stderr = captureStderr();
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);
    writeUserRemovalMigration(userType);
    const client = schemaVerificationClient(unchangedRemoteSettings());
    client.getMetadata.mockResolvedValue({
      metadata: { labels: UNFINISHED_CLEANUP_LABELS },
    });
    client.listTailorDBGQLPermissions.mockResolvedValue({
      permissions: [{ typeName: "User", permission: { policies: [] } }],
      nextPageToken: "",
    });

    const result = await runValidation(client, planWithoutTables());
    const { warnings } = await collectWarnings(() => logMigrationPlanNotices(result));

    expect(result.unfinishedRemovals).toEqual(
      new Map([["test-tailordb", { migrationNumber: 1, tableNames: ["User"] }]]),
    );
    expect(warnings).toEqual([
      {
        type: "migrationTablesLeftToDelete",
        message:
          "An earlier deploy committed migration test-tailordb/0001 but did not delete the tables it removed: User. They will be deleted after confirmation.",
        context: { namespace: "test-tailordb", migrationNumber: 1, tables: ["User"] },
      },
    ]);
  });

  test.each([
    ["no unfinished deletion", { "sdk-migration": "m0001" }],
    [
      "an unfinished deletion of another checkpoint",
      { "sdk-migration": "m0001", "sdk-migration-cleanup": "m0000" },
    ],
  ])(
    "rejects a table the checkpoint's migration removed when the namespace records %s",
    async (_label, labels) => {
      const userType = userSnapshotType();
      writeUserSchemaSnapshot(userType);
      writeUserRemovalMigration(userType);
      const client = schemaVerificationClient(unchangedRemoteSettings());
      client.getMetadata.mockResolvedValue({ metadata: { labels } });

      await expect(runValidation(client, planWithoutTables())).rejects.toThrow(
        "Remote schema verification failed",
      );
    },
  );

  test("rejects a table an earlier migration than the checkpoint's removed", async () => {
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);
    writeUserRemovalMigration(userType);
    writeMigrationDiff(2, []);
    const client = schemaVerificationClient(unchangedRemoteSettings());
    client.getMetadata.mockResolvedValue({
      metadata: { labels: { "sdk-migration": "m0002", "sdk-migration-cleanup": "m0002" } },
    });

    await expect(runValidation(client, planWithoutTables())).rejects.toThrow(
      "Remote schema verification failed",
    );
  });

  test("does not read a migration of the replacing history as the one a repaired checkpoint recorded", async () => {
    using _stderr = captureStderr();
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType, {
      historyId: "hcurrent",
      replacedHistoryId: null,
      replacedLatestMigration: 1,
    });
    writeUserRemovalMigration(userType);
    const client = schemaVerificationClient(unchangedRemoteSettings());
    client.getMetadata.mockResolvedValue({
      metadata: { labels: UNFINISHED_CLEANUP_LABELS },
    });

    const result = await runValidation(client, planWithoutTables());

    expect(result.checkpointRepairs).toEqual([
      { namespace: "test-tailordb", from: 1, to: 0, fromHistoryId: null, toHistoryId: "hcurrent" },
    ]);
    expect(result.unfinishedRemovals).toEqual(new Map());
  });

  test("rejects a removed table before a pending migration re-adds the same name while the namespace records no unfinished deletion", async () => {
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);
    writeUserRemovalMigration(userType);
    writeMigrationDiff(2, [{ kind: "table_added", tableName: "User", after: userType }]);
    const planResult = makePlanResult();
    planResult.context.tailorDBInputs = [
      {
        namespace: "test-tailordb",
        config: { files: [] },
        types: { User: userType },
      },
    ];
    const client = schemaVerificationClient(unchangedRemoteSettings());
    client.getMetadata.mockResolvedValue({
      metadata: { labels: { "sdk-migration": "m0001" } },
    });

    await expect(runValidation(client, planResult)).rejects.toThrow(
      "Remote schema verification failed",
    );
  });

  test("deletes the tables the checkpoint's migration left behind, then clears the record of the pending deletion", async () => {
    using _stderr = captureStderr();
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);
    writeUserRemovalMigration(userType);
    const client = schemaVerificationClient(unchangedRemoteSettings());
    const labels = storeLabels(client, { [NAMESPACE_TRN]: { ...UNFINISHED_CLEANUP_LABELS } });

    await applyTailorDB(client, planUserDeletion(), "create-update");

    expectUserDeletedOnce(client);
    expect(labels[NAMESPACE_TRN]).toEqual({
      "sdk-migration": "m0001",
      "sdk-migration-pre-phase": "m0001",
    });
  });

  test("does not announce the tables the checkpoint's migration left behind again before deleting them", async () => {
    using stderr = captureStderr();
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);
    writeUserRemovalMigration(userType);
    const client = schemaVerificationClient(unchangedRemoteSettings());
    client.getMetadata.mockResolvedValue({
      metadata: { labels: UNFINISHED_CLEANUP_LABELS },
    });

    await preflightTailorDB(client, planUserDeletion());

    expect(stderr.output).not.toContain("did not delete the tables it removed");
  });

  test("refuses to apply when a table the checkpoint's migration removed appears after planning", async () => {
    using _stderr = captureStderr();
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);
    writeUserRemovalMigration(userType);
    const planResult = planWithoutTables();
    addSentinelTypeCreate(planResult);
    const client = schemaVerificationClient(unchangedRemoteSettings());
    client.getMetadata.mockResolvedValue({
      metadata: { labels: UNFINISHED_CLEANUP_LABELS },
    });

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toMatchObject({
      code: "DEPLOY_PLAN_STALE",
    });
    expect(client.createTailorDBType).not.toHaveBeenCalled();
    expect(client.deleteTailorDBType).not.toHaveBeenCalled();
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("deletes the tables the checkpoint's migration left behind before the next migration restricts the namespace", async () => {
    using _stderr = captureStderr();
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);
    writeUserRemovalMigration(userType);
    writeMigrationDiff(2, [{ kind: "table_added", tableName: "Post", after: postSnapshotType() }]);
    const planResult = planUserDeletion();
    planResult.context.tailorDBInputs = [
      { namespace: "test-tailordb", config: { files: [] }, types: { Post: postSnapshotType() } },
    ];
    planResult.context.migrationFileState = captureMigrationFileState(
      planResult.context.namespacesWithMigrations,
    );
    planResult.context.pendingMigrations = [{ namespace: "test-tailordb", number: 2 }];
    addPostCreate(planResult, "test-tailordb");
    const client = schemaVerificationClient(unchangedRemoteSettings());
    dropUserOnceDeleted(client);
    const labels = storeLabels(client, { [NAMESPACE_TRN]: { ...UNFINISHED_CLEANUP_LABELS } });

    await applyTailorDB(client, planResult, "create-update");

    expectUserDeletedOnce(client);
    expect(
      client.updateTailorDBType.mock.calls.filter(
        ([request]) => request.tailordbType?.name === "User",
      ),
    ).toEqual([]);
    expect(labels[NAMESPACE_TRN]).toEqual({
      "sdk-migration": "m0002",
      "sdk-migration-pre-phase": "m0002",
    });
  });

  test("deletes a table the checkpoint's migration left behind, then creates it again for the next migration that adds it back", async () => {
    using _stderr = captureStderr();
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);
    writeUserRemovalMigration(userType);
    writeMigrationDiff(2, [{ kind: "table_added", tableName: "User", after: userType }]);
    const planResult = planUserDeletion();
    planResult.context.tailorDBInputs = [
      { namespace: "test-tailordb", config: { files: [] }, types: { User: userType } },
    ];
    planResult.context.migrationFileState = captureMigrationFileState(
      planResult.context.namespacesWithMigrations,
    );
    planResult.context.pendingMigrations = [{ namespace: "test-tailordb", number: 2 }];
    planResult.changeSet.type.creates.push({
      name: "User",
      request: {
        workspaceId: "test-workspace",
        namespaceName: "test-tailordb",
        tailordbType: generateTailorDBTypeManifestFromSnapshot(userType, { subscribed: false }),
      },
      metaRequest: typeMetaRequest("User", "test-tailordb"),
    });
    planResult.changeSet.gqlPermission.deletes.push(
      gqlPermissionDeletion("User", "other-tailordb"),
    );
    const client = schemaVerificationClient(unchangedRemoteSettings());
    dropUserOnceDeleted(client);
    storeLabels(client, { [NAMESPACE_TRN]: { ...UNFINISHED_CLEANUP_LABELS } });

    await applyTailorDB(client, planResult, "create-update");

    expect(client.deleteTailorDBGQLPermission.mock.calls).toEqual([
      [gqlPermissionDeletion("User", "test-tailordb").request],
      [gqlPermissionDeletion("User", "other-tailordb").request],
    ]);
    expect(client.deleteTailorDBType.mock.calls).toEqual([
      [typeDeletion("User", "test-tailordb").request],
    ]);
    const creates = client.createTailorDBType.mock.invocationCallOrder.filter(
      (_order, index) =>
        client.createTailorDBType.mock.calls[index]?.[0].tailordbType?.name === "User",
    );
    expect(creates).toHaveLength(1);
    expect(creates[0]).toBeGreaterThan(client.deleteTailorDBType.mock.invocationCallOrder[0]!);
  });

  test("deletes a table and its permission at every removal of a repeated remove and re-add after an unfinished deletion", async () => {
    using _stderr = captureStderr();
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);
    writeUserRemovalMigration(userType);
    writeMigrationDiff(2, [{ kind: "table_added", tableName: "User", after: userType }]);
    writeMigrationDiff(3, [{ kind: "table_removed", tableName: "User", before: userType }]);
    writeMigrationDiff(4, [{ kind: "table_added", tableName: "User", after: userType }]);
    writeMigrationDiff(5, [{ kind: "table_removed", tableName: "User", before: userType }]);
    writeMigrationDiff(6, [{ kind: "table_added", tableName: "User", after: userType }]);
    const planResult = planUserDeletion();
    planResult.context.tailorDBInputs = [
      { namespace: "test-tailordb", config: { files: [] }, types: { User: userType } },
    ];
    planResult.context.migrationFileState = captureMigrationFileState(
      planResult.context.namespacesWithMigrations,
    );
    planResult.context.pendingMigrations = [2, 3, 4, 5, 6].map((number) => ({
      namespace: "test-tailordb",
      number,
    }));
    planResult.changeSet.type.creates.push({
      name: "User",
      request: {
        workspaceId: "test-workspace",
        namespaceName: "test-tailordb",
        tailordbType: generateTailorDBTypeManifestFromSnapshot(userType, { subscribed: false }),
      },
      metaRequest: typeMetaRequest("User", "test-tailordb"),
    });
    planResult.changeSet.gqlPermission.creates.push({
      name: "User",
      request: {
        workspaceId: "test-workspace",
        namespaceName: "test-tailordb",
        typeName: "User",
        permission: { policies: [] },
      },
    });
    const client = schemaVerificationClient(unchangedRemoteSettings());
    dropUserOnceDeleted(client);
    storeLabels(client, { [NAMESPACE_TRN]: { ...UNFINISHED_CLEANUP_LABELS } });

    await applyTailorDB(client, planResult, "create-update");

    const userCreates = client.createTailorDBType.mock.calls.filter(
      ([request]) => request.tailordbType?.name === "User",
    );
    expect(client.deleteTailorDBType).toHaveBeenCalledTimes(3);
    expect(client.deleteTailorDBGQLPermission).toHaveBeenCalledTimes(3);
    expect(userCreates).toHaveLength(3);
  });

  test("deletes the permission the deploy created for a table at every removal when the plan deletes only the table", async () => {
    using _stderr = captureStderr();
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);
    writeUserRemovalMigration(userType);
    writeMigrationDiff(2, [{ kind: "table_added", tableName: "User", after: userType }]);
    writeMigrationDiff(3, [{ kind: "table_removed", tableName: "User", before: userType }]);
    writeMigrationDiff(4, [{ kind: "table_added", tableName: "User", after: userType }]);
    writeMigrationDiff(5, [{ kind: "table_removed", tableName: "User", before: userType }]);
    writeMigrationDiff(6, [{ kind: "table_added", tableName: "User", after: userType }]);
    const planResult = planWithoutTables();
    planResult.changeSet.type.deletes.push(typeDeletion("User", "test-tailordb"));
    planResult.context.tailorDBInputs = [
      { namespace: "test-tailordb", config: { files: [] }, types: { User: userType } },
    ];
    planResult.context.migrationFileState = captureMigrationFileState(
      planResult.context.namespacesWithMigrations,
    );
    planResult.context.pendingMigrations = [2, 3, 4, 5, 6].map((number) => ({
      namespace: "test-tailordb",
      number,
    }));
    planResult.changeSet.type.creates.push({
      name: "User",
      request: {
        workspaceId: "test-workspace",
        namespaceName: "test-tailordb",
        tailordbType: generateTailorDBTypeManifestFromSnapshot(userType, { subscribed: false }),
      },
      metaRequest: typeMetaRequest("User", "test-tailordb"),
    });
    planResult.changeSet.gqlPermission.creates.push({
      name: "User",
      request: {
        workspaceId: "test-workspace",
        namespaceName: "test-tailordb",
        typeName: "User",
        permission: { policies: [] },
      },
    });
    const client = schemaVerificationClient(unchangedRemoteSettings());
    dropUserOnceDeleted(client);
    storeLabels(client, { [NAMESPACE_TRN]: { ...UNFINISHED_CLEANUP_LABELS } });

    await applyTailorDB(client, planResult, "create-update");

    expect(client.deleteTailorDBType).toHaveBeenCalledTimes(3);
    expect(client.deleteTailorDBGQLPermission).toHaveBeenCalledTimes(2);
  });

  test("refuses to apply a plan that deletes and recreates a table once the unfinished deletion no longer exists", async () => {
    using _stderr = captureStderr();
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);
    writeUserRemovalMigration(userType);
    writeMigrationDiff(2, [{ kind: "table_added", tableName: "User", after: userType }]);
    const planResult = planUserDeletion();
    planResult.context.tailorDBInputs = [
      { namespace: "test-tailordb", config: { files: [] }, types: { User: userType } },
    ];
    planResult.context.migrationFileState = captureMigrationFileState(
      planResult.context.namespacesWithMigrations,
    );
    planResult.context.pendingMigrations = [{ namespace: "test-tailordb", number: 2 }];
    planResult.changeSet.type.creates.push({
      name: "User",
      request: {
        workspaceId: "test-workspace",
        namespaceName: "test-tailordb",
        tailordbType: generateTailorDBTypeManifestFromSnapshot(userType, { subscribed: false }),
      },
      metaRequest: typeMetaRequest("User", "test-tailordb"),
    });
    const client = schemaVerificationClient(unchangedRemoteSettings());
    client.listTailorDBTypes.mockResolvedValue({
      tailordbTypes: [],
      nextPageToken: "",
    });
    storeLabels(client, { [NAMESPACE_TRN]: { "sdk-migration": "m0001" } });

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toMatchObject({
      code: "DEPLOY_PLAN_STALE",
    });
    expect(client.deleteTailorDBType).not.toHaveBeenCalled();
    expect(client.createTailorDBType).not.toHaveBeenCalled();
  });

  test("deletes the tables another namespace's checkpoint left behind once while this one migrates", async () => {
    using _stderr = captureStderr();
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);
    writeUserRemovalMigration(userType);
    const otherDir = path.join(tmpDir, "other");
    fs.mkdirSync(path.join(otherDir, "0000"), { recursive: true });
    fs.writeFileSync(
      path.join(otherDir, "0000", "schema.json"),
      JSON.stringify({
        version: 1,
        namespace: "other",
        createdAt: new Date().toISOString(),
        types: {},
      }),
    );
    writeMigrationDiff(
      1,
      [{ kind: "table_added", tableName: "Post", after: postSnapshotType() }],
      otherDir,
      "other",
    );
    const planResult = planUserDeletion();
    const namespacesWithMigrations = [
      { namespace: "test-tailordb", migrationsDir: tmpDir },
      { namespace: "other", migrationsDir: otherDir },
    ];
    planResult.context.config = {
      ...planResult.context.config,
      db: {
        "test-tailordb": { files: [], migration: { directory: "." } },
        other: { files: [], migration: { directory: "other" } },
      },
    };
    planResult.context.namespacesWithMigrations = namespacesWithMigrations;
    planResult.context.migrationFileState = captureMigrationFileState(namespacesWithMigrations);
    planResult.context.pendingMigrations = [{ namespace: "other", number: 1 }];
    planResult.context.tailorDBInputs = [
      { namespace: "test-tailordb", config: { files: [] }, types: {} },
      { namespace: "other", config: { files: [] }, types: { Post: postSnapshotType() } },
    ];
    addPostCreate(planResult, "other");
    const client = schemaVerificationClient(unchangedRemoteSettings());
    dropUserOnceDeleted(client);
    const otherTrn = "trn:v1:workspace:test-workspace:tailordb:other";
    const labels = storeLabels(client, {
      [NAMESPACE_TRN]: { ...UNFINISHED_CLEANUP_LABELS },
      [otherTrn]: { "sdk-migration": "m0000" },
    });

    await applyTailorDB(client, planResult, "create-update");

    expectUserDeletedOnce(client);
    expect(labels[NAMESPACE_TRN]).toEqual({ "sdk-migration": "m0001" });
    expect(labels[otherTrn]).toEqual({
      "sdk-migration": "m0001",
      "sdk-migration-pre-phase": "m0001",
    });
  });

  test("rejects an unrelated remote-only type without a recorded removal", async () => {
    fs.writeFileSync(
      path.join(tmpDir, "0000", "schema.json"),
      JSON.stringify({
        version: 1,
        namespace: "test-tailordb",
        createdAt: new Date().toISOString(),
        types: {},
      }),
    );
    const planResult = makePlanResult();
    planResult.context.tailorDBInputs = [
      {
        namespace: "test-tailordb",
        config: { files: [] },
        types: {},
      },
    ];
    const client = schemaVerificationClient(unchangedRemoteSettings());

    await expect(runValidation(client, planResult)).rejects.toThrow(
      "Remote schema verification failed",
    );
  });

  test.each([
    {
      noSchemaCheck: false,
      notice: "the remote schema already matches the local baseline",
      remoteSchemaReads: 1,
    },
    {
      noSchemaCheck: true,
      notice: "the remote schema was not compared with the local baseline",
      remoteSchemaReads: 0,
    },
  ])(
    "plans a checkpoint reset for the checkpoint a rebaseline replaced (noSchemaCheck: $noSchemaCheck)",
    async ({ noSchemaCheck, notice, remoteSchemaReads }) => {
      using stderr = captureStderr();
      const userType = userSnapshotType();
      writeUserSchemaSnapshot(userType, {
        historyId: "hcurrent",
        replacedHistoryId: null,
        replacedLatestMigration: 5,
      });
      writeEmptyMigrationsThrough(5);
      const planResult = planWithDeployDerivedSettings(userType);
      planResult.context.noSchemaCheck = noSchemaCheck;
      const client = schemaVerificationClient(unchangedRemoteSettings());
      client.getMetadata.mockResolvedValue({
        metadata: { labels: { "sdk-migration": "m0005", "sdk-maintenance-mode": "m0005" } },
      });

      const result = await runValidation(client, planResult);
      logMigrationPlanNotices(result);

      expect(result.checkpointRepairs).toEqual([
        {
          namespace: "test-tailordb",
          from: 5,
          to: 0,
          fromHistoryId: null,
          toHistoryId: "hcurrent",
        },
      ]);
      expect(result.checkpoints).toEqual(
        new Map([["test-tailordb", { number: 0, historyId: "hcurrent" }]]),
      );
      expect(result.pendingMigrations.map((migration) => migration.number)).toEqual([
        1, 2, 3, 4, 5,
      ]);
      expect(result.maintenanceModeCheckpoints).toEqual({ "test-tailordb": 0 });
      expect(stderr.output).toContain(
        `will be reset to 0000 after confirmation (0005 → 0000); ${notice}.`,
      );
      expect(client.listTailorDBTypes).toHaveBeenCalledTimes(remoteSchemaReads);
      expect(client.setMetadata).not.toHaveBeenCalled();
    },
  );

  test("does not announce a confirmed checkpoint reset again before applying it", async () => {
    using stderr = captureStderr();
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType, {
      historyId: "hcurrent",
      replacedHistoryId: null,
      replacedLatestMigration: 5,
    });
    writeEmptyMigrationsThrough(5);
    const planResult = planWithDeployDerivedSettings(userType);
    planResult.context.checkpointRepairs = [
      { namespace: "test-tailordb", from: 5, to: 0, fromHistoryId: null, toHistoryId: "hcurrent" },
    ];
    planResult.context.pendingMigrations = [1, 2, 3, 4, 5].map((number) => ({
      namespace: "test-tailordb",
      number,
    }));
    const client = schemaVerificationClient(unchangedRemoteSettings());
    client.getMetadata.mockResolvedValue({
      metadata: { labels: { "sdk-migration": "m0005" } },
    });

    await preflightTailorDB(client, planResult);

    expect(stderr.output).not.toContain("will be reset to 0000");
  });

  describe.each([false, true])("noSchemaCheck: %s", (noSchemaCheck) => {
    test.each<{ record: string; labels: Record<string, string>; error: Record<string, unknown> }>([
      {
        record: "a main run",
        labels: { "sdk-migration-in-progress": "m0006-main" },
        error: { code: "MIGRATION_IN_PROGRESS_CONFLICT" },
      },
      {
        record: "a record it cannot read",
        labels: { "sdk-migration-execution": "e0190f3a27c1e7d4b9a6f1b2c3d4e5f60" },
        error: {
          code: "MIGRATION_IN_PROGRESS_INVALID",
          message: expect.stringContaining("cannot be read"),
        },
      },
    ])(
      "refuses a checkpoint reset while the namespace records $record",
      async ({ labels, error }) => {
        using _stderr = captureStderr();
        const userType = userSnapshotType();
        writeUserSchemaSnapshot(userType, {
          historyId: "hcurrent",
          replacedHistoryId: null,
          replacedLatestMigration: 5,
        });
        writeEmptyMigrationsThrough(5);
        const planResult = planWithDeployDerivedSettings(userType);
        planResult.context.noSchemaCheck = noSchemaCheck;
        const client = schemaVerificationClient(unchangedRemoteSettings());
        client.getMetadata.mockResolvedValue({
          metadata: { labels: { "sdk-migration": "m0005", ...labels } },
        });

        await expect(runValidation(client, planResult)).rejects.toMatchObject(error);
      },
    );
  });

  test("rejects a missing remote checkpoint when the remote schema differs from baseline", async () => {
    using stderr = captureStderr();
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType, {
      historyId: "hcurrent",
      replacedHistoryId: null,
      replacedLatestMigration: 5,
    });
    const planResult = planWithDeployDerivedSettings(userType);
    const client = schemaVerificationClient(unchangedRemoteSettings());
    client.getMetadata.mockResolvedValue({
      metadata: { labels: { "sdk-migration": "m0005" } },
    });
    client.listTailorDBTypes.mockResolvedValue({
      tailordbTypes: [],
      nextPageToken: "",
    });

    const error = await runValidation(client, planResult).catch((failure: unknown) => failure);

    expect(error).toMatchObject({
      code: "MIGRATION_REMOTE_DRIFT",
      message: "Remote schema verification failed",
      details: [
        "This may indicate:",
        "  - Another developer applied different migrations",
        "  - Manual schema changes were made directly",
        "  - Migration history is out of sync",
      ].join("\n"),
    });
    expect((error as CLIError).suggestion?.split("\n")).toEqual([
      expect.stringMatching(
        /^Run `tailor tailordb migration status --config=\S+ --workspace-id=test-workspace` to compare local vs remote\.$/,
      ),
      expect.stringMatching(
        /^If remote is correct, update local tables and run `tailor tailordb migration generate --config=\S+`\.$/,
      ),
      expect.stringMatching(
        /^If local migration history is correct, run `tailor tailordb migration sync '<N>' --namespace test-tailordb --config=\S+ --workspace-id=test-workspace` to overwrite remote\.$/,
      ),
      expect.stringMatching(
        /^If remote already matches another migration, run `tailor tailordb migration sync '<N>' --namespace test-tailordb [^`]+` with that migration to move only the checkpoint\.$/,
      ),
      "Use `schemaCheck: false` / `--no-schema-check` to skip this check (not recommended).",
    ]);
    expect((error as CLIError).context).toStrictEqual({
      namespaces: [
        {
          namespace: "test-tailordb",
          remoteMigrationNumber: 5,
          drifts: [expect.objectContaining({ tableName: "User" })],
        },
      ],
    });
    expect(stderr.output).toContain("Remote schema drift detected");
    expect(stderr.output).not.toContain("to skip this check");
    expect(stderr.output).not.toContain("This may indicate");
    expect(stderr.output).not.toContain("To resolve");
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("does not repair a markerless history even when the remote schema matches baseline", async () => {
    using stderr = captureStderr();
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);
    const planResult = planWithDeployDerivedSettings(userType);
    const client = schemaVerificationClient(unchangedRemoteSettings());
    client.getMetadata.mockResolvedValue({
      metadata: { labels: { "sdk-migration": "m0005" } },
    });

    await expect(runValidation(client, planResult)).rejects.toThrow(
      "Remote migration checkpoint verification failed",
    );
    expect(stderr.output).toContain("not in the local migration history");
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("does not repair a checkpoint that already belongs to the current history", async () => {
    using stderr = captureStderr();
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType, {
      historyId: "hcurrent",
      replacedHistoryId: null,
      replacedLatestMigration: 5,
    });
    writeEmptyMigrationsThrough(5);
    const planResult = planWithDeployDerivedSettings(userType);
    const client = schemaVerificationClient(unchangedRemoteSettings());
    client.getMetadata.mockResolvedValue({
      metadata: {
        labels: { "sdk-migration": "m0005", "sdk-migration-history": "hcurrent" },
      },
    });

    const result = await runValidation(client, planResult);
    logMigrationPlanNotices(result);

    expect(result.checkpointRepairs).toEqual([]);
    expect(stderr.output).not.toContain("will be reset to 0000");
    expect(client.listTailorDBTypes).toHaveBeenCalledOnce();
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("rejects an invalid remote migration history marker", async () => {
    using stderr = captureStderr();
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType, {
      historyId: "hcurrent",
      replacedHistoryId: null,
      replacedLatestMigration: 5,
    });
    const planResult = planWithDeployDerivedSettings(userType);
    const client = schemaVerificationClient(unchangedRemoteSettings());
    client.getMetadata.mockResolvedValue({
      metadata: {
        labels: { "sdk-migration": "m0000", "sdk-migration-history": "INVALID!" },
      },
    });

    await expect(runValidation(client, planResult)).rejects.toThrow(
      "Remote migration checkpoint verification failed",
    );
    expect(stderr.output).toContain("not in the local migration history");
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("rejects a remote history marker whose checkpoint is missing", async () => {
    using stderr = captureStderr();
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType, {
      historyId: "hcurrent",
      replacedHistoryId: null,
      replacedLatestMigration: 5,
    });
    const planResult = planWithDeployDerivedSettings(userType);
    const client = schemaVerificationClient(unchangedRemoteSettings());
    client.getMetadata.mockResolvedValue({
      metadata: { labels: { "sdk-migration-history": "hprevious" } },
    });

    await expect(runValidation(client, planResult)).rejects.toThrow(
      "Remote migration checkpoint verification failed",
    );
    expect(stderr.output).toContain("not in the local migration history");
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("names the target migration when an environment fell behind before a rebaseline", async () => {
    using stderr = captureStderr();
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType, {
      historyId: "hcurrent",
      replacedHistoryId: "hprevious",
      replacedLatestMigration: 5,
    });
    const planResult = planWithDeployDerivedSettings(userType);
    const client = schemaVerificationClient(unchangedRemoteSettings());
    client.getMetadata.mockResolvedValue({
      metadata: {
        labels: { "sdk-migration": "m0003", "sdk-migration-history": "hprevious" },
      },
    });

    await expect(runValidation(client, planResult)).rejects.toThrow(
      "Remote migration checkpoint verification failed",
    );
    expect(stderr.output).toContain("not in the local migration history");
    expect(stderr.output).toContain("fell behind before 'migration rebaseline' ran");
    expect(stderr.output).toContain("already be at migration 0005");
    expect(stderr.output).toContain(
      "Restore the pre-rebaseline migrations/ directory from git history",
    );
    expect(client.listTailorDBTypes).not.toHaveBeenCalled();
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    "resets a confirmed checkpoint to baseline before applying post-rebaseline migrations (noSchemaCheck: %s)",
    async (noSchemaCheck) => {
      const userType = userSnapshotType();
      const userWithEmail: TailorDBSnapshotType = {
        ...userType,
        fields: {
          ...userType.fields,
          email: { type: "string", required: false },
        },
      };
      writeUserSchemaSnapshot(userType, {
        historyId: "hcurrent",
        replacedHistoryId: null,
        replacedLatestMigration: 5,
      });
      const migrationDir = path.join(tmpDir, "0001");
      fs.mkdirSync(migrationDir, { recursive: true });
      fs.writeFileSync(
        path.join(migrationDir, "diff.json"),
        JSON.stringify(
          createMockMigrationDiff({
            namespace: "test-tailordb",
            changes: [
              {
                kind: "field_added",
                tableName: "User",
                fieldName: "email",
                after: { type: "string", required: false },
              },
            ],
          }),
        ),
      );
      const planResult = makePlanResult(noSchemaCheck);
      planResult.context.tailorDBInputs = [
        {
          namespace: "test-tailordb",
          config: { files: [] },
          types: { User: userWithEmail },
        },
      ];
      planResult.context.checkpointRepairs = [
        {
          namespace: "test-tailordb",
          from: 5,
          to: 0,
          fromHistoryId: null,
          toHistoryId: "hcurrent",
        },
      ];
      planResult.context.pendingMigrations = [{ namespace: "test-tailordb", number: 1 }];
      planResult.context.migrationFileState = captureMigrationFileState(
        planResult.context.namespacesWithMigrations,
      );
      const client = schemaVerificationClient(unchangedRemoteSettings());
      let remoteLabels: Record<string, string> = { "sdk-migration": "m0005" };
      client.getMetadata.mockImplementation(async () => ({
        metadata: { labels: remoteLabels },
      }));
      client.setMetadata.mockImplementation(async (request) => {
        remoteLabels = { ...remoteLabels, ...request.labels };
        return {};
      });

      await applyTailorDB(client, planResult, "create-update");

      const writtenCheckpoints = client.setMetadata.mock.calls.map(
        (call) => call[0].labels?.["sdk-migration"],
      );
      expect(writtenCheckpoints).toEqual(["m0000", "m0000", "m0001", "m0001"]);
      expect(client.setMetadata.mock.calls[1]?.[0].labels).toMatchObject({
        "sdk-migration-pre-phase": "m0001",
      });
      expect(client.setMetadata.mock.calls[2]?.[0].labels).toMatchObject({
        "sdk-maintenance-mode": "m0001",
      });
      expect(client.setMetadata.mock.calls[3]?.[0].labels).not.toHaveProperty(
        "sdk-maintenance-mode",
      );
      expect(client.setMetadata.mock.calls[0]?.[0].labels).toMatchObject({
        "sdk-migration-history": "hcurrent",
      });
    },
  );

  test("rejects an unconfirmed checkpoint number that appears after planning", async () => {
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType, {
      historyId: "hcurrent",
      replacedHistoryId: null,
      replacedLatestMigration: 5,
    });
    const planResult = planWithDeployDerivedSettings(userType);
    planResult.context.checkpointRepairs = [
      {
        namespace: "test-tailordb",
        from: 5,
        to: 0,
        fromHistoryId: null,
        toHistoryId: "hcurrent",
      },
    ];
    const client = schemaVerificationClient(unchangedRemoteSettings());
    client.getMetadata.mockResolvedValue({
      metadata: { labels: { "sdk-migration": "m0006" } },
    });

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      "Remote migration checkpoint verification failed",
    );
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("rejects when the remote migration history changes after planning", async () => {
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType, {
      historyId: "hcurrent",
      replacedHistoryId: null,
      replacedLatestMigration: 5,
    });
    const planResult = planWithDeployDerivedSettings(userType);
    planResult.context.checkpointRepairs = [
      {
        namespace: "test-tailordb",
        from: 5,
        to: 0,
        fromHistoryId: null,
        toHistoryId: "hcurrent",
      },
    ];
    const client = schemaVerificationClient(unchangedRemoteSettings());
    client.getMetadata.mockResolvedValue({
      metadata: {
        labels: { "sdk-migration": "m0005", "sdk-migration-history": "hother" },
      },
    });

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      "Remote migration checkpoint verification failed",
    );
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("rejects when a confirmed checkpoint repair disappears after planning", async () => {
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType, {
      historyId: "hcurrent",
      replacedHistoryId: null,
      replacedLatestMigration: 5,
    });
    const planResult = planWithDeployDerivedSettings(userType);
    planResult.context.checkpointRepairs = [
      {
        namespace: "test-tailordb",
        from: 5,
        to: 0,
        fromHistoryId: null,
        toHistoryId: "hcurrent",
      },
    ];
    const client = schemaVerificationClient(unchangedRemoteSettings());
    client.getMetadata.mockResolvedValue({
      metadata: {
        labels: { "sdk-migration": "m0000", "sdk-migration-history": "hcurrent" },
      },
    });

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      /repair changed after deployment planning/i,
    );
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("sets the migration label to 0000 on the first apply (no prior label, schema check enabled)", async () => {
    // Fresh project: `migration generate` created 0000/schema.json, the remote
    // namespace has no `sdk-migration` label yet. A single `apply` should
    // establish the baseline by setting the label to 0000 — without requiring
    // the redundant apply/generate/apply dance.
    const { client, setMetadata } = createMigrationClient({}, { includeRemoteSchema: true });

    await applyTailorDB(client, makePlanResult(false), "create-update");

    expect(setMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: expect.objectContaining({ "sdk-migration": "m0000" }),
      }),
    );
  });

  test("sets the migration label to 0000 on the first apply when the existing tables match 0000", async () => {
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);
    const client = schemaVerificationClient(unchangedRemoteSettings());
    client.getMetadata.mockResolvedValue({ metadata: { labels: {} } });

    await applyTailorDB(client, planWithDeployDerivedSettings(userType), "create-update");

    expect(client.setMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        labels: expect.objectContaining({ "sdk-migration": "m0000" }),
      }),
    );
  });

  test("refuses the first apply when the existing tables differ from 0000, naming only the namespaces that differ", async () => {
    using _stderr = captureStderr();
    const userType: TailorDBSnapshotType = {
      ...userSnapshotType(),
      fields: { ...userSnapshotType().fields, name: { type: "string", required: true } },
    };
    writeUserSchemaSnapshot(userType);
    fs.mkdirSync(path.join(tmpDir, "matching-db", "0000"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, "matching-db", "0000", "schema.json"),
      JSON.stringify({
        version: 1,
        namespace: "matching-db",
        createdAt: new Date().toISOString(),
        types: { User: userSnapshotType() },
      }),
    );
    const client = schemaVerificationClient(unchangedRemoteSettings());
    client.getMetadata.mockResolvedValue({ metadata: { labels: {} } });

    const planResult = planWithDeployDerivedSettings(userType);
    planResult.context.migrationRecoveryProfile = "staging";
    const { config, tailorDBInputs } = planResult.context;
    planResult.context.config = {
      ...config,
      db: {
        ...config.db,
        "matching-db": { files: [], migration: { directory: "./matching-db" } },
      },
    };
    planResult.context.tailorDBInputs = [
      ...tailorDBInputs,
      {
        namespace: "matching-db",
        config: { files: [], gqlOperations: { create: false } },
        types: { User: userSnapshotType() },
      },
    ];

    const error = await runValidation(client, planResult).catch((failure: unknown) => failure);

    expect(error).toMatchObject({
      code: "MIGRATION_REMOTE_DRIFT",
      context: {
        namespaces: [
          {
            namespace: "test-tailordb",
            checkpointUnset: true,
            drifts: [expect.objectContaining({ tableName: "User" })],
          },
        ],
      },
      suggestion: expect.stringMatching(
        /`tailor tailordb migration sync 0000 --namespace test-tailordb --config=\S+tailor\.config\.ts --workspace-id=test-workspace --profile=staging`/,
      ),
    });
    expect((error as { suggestion: string }).suggestion).toMatch(
      /`tailor tailordb migration generate --init --namespace test-tailordb --config=\S+tailor\.config\.ts`,/,
    );
    expect((error as CLIError).details).toBeUndefined();
    expect((error as { suggestion: string }).suggestion.split("\n")).toEqual([
      expect.stringContaining("has no migration checkpoint yet"),
      "Use `schemaCheck: false` / `--no-schema-check` to skip this check (not recommended).",
    ]);
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("accepts deploy-derived remote settings during schema verification", async () => {
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);

    const client = schemaVerificationClient({
      pluralForm: "users",
      aggregation: false,
      bulkUpsert: false,
      publishRecordEvents: true,
      disableGqlOperations: {
        create: true,
        update: false,
        delete: false,
        read: false,
      },
    });

    const planResult = planWithDeployDerivedSettings(userType);

    await expect(runValidation(client, planResult)).resolves.toBeDefined();
  });

  test("uses db config gqlOperations when the migration namespace has no deploy input", async () => {
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);

    const client = schemaVerificationClient({
      pluralForm: "users",
      aggregation: false,
      bulkUpsert: false,
      publishRecordEvents: false,
      disableGqlOperations: {
        create: true,
        update: false,
        delete: false,
        read: false,
      },
    });

    const planResult = makePlanResult();
    planResult.context.config = {
      ...planResult.context.config,
      db: {
        "test-tailordb": {
          files: [],
          migration: { directory: "." },
          gqlOperations: { create: false },
        },
      },
    };

    await expect(runValidation(client, planResult)).resolves.toBeDefined();
  });

  test("does not require unapplied deploy-derived settings during schema verification", async () => {
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);

    const client = schemaVerificationClient({
      pluralForm: "users",
      aggregation: false,
      bulkUpsert: false,
      publishRecordEvents: false,
      disableGqlOperations: {
        create: false,
        update: false,
        delete: false,
        read: false,
      },
    });

    const planResult = planWithDeployDerivedSettings(userType);

    await expect(runValidation(client, planResult)).resolves.toBeDefined();
  });

  test("rejects remote-only deploy settings during schema verification", async () => {
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);

    const client = schemaVerificationClient({
      pluralForm: "users",
      aggregation: false,
      bulkUpsert: false,
      publishRecordEvents: false,
      disableGqlOperations: {
        create: true,
        update: false,
        delete: false,
        read: false,
      },
    });

    const planResult = makePlanResult();
    planResult.context.tailorDBInputs = [
      {
        namespace: "test-tailordb",
        config: { files: [] },
        types: { User: userType },
      },
    ];

    await expect(runValidation(client, planResult)).rejects.toThrow(
      "Remote schema verification failed",
    );
  });

  test("accepts previously derived publish events after executor removal", async () => {
    const userType = userSnapshotType();
    writeUserSchemaSnapshot(userType);

    const client = schemaVerificationClient({
      pluralForm: "users",
      aggregation: false,
      bulkUpsert: false,
      publishRecordEvents: true,
      disableGqlOperations: {
        create: false,
        update: false,
        delete: false,
        read: false,
      },
    });

    const planResult = makePlanResult();
    planResult.context.tailorDBInputs = [
      {
        namespace: "test-tailordb",
        config: { files: [] },
        types: { User: userType },
      },
    ];

    await expect(runValidation(client, planResult)).resolves.toBeDefined();
  });
});

describe("applyTailorDB table apply concurrency", () => {
  test("applies type creates and updates sequentially", async () => {
    const probe = createConcurrencyProbe();
    const client = mockOperatorClient({
      createTailorDBType: probe.run,
      updateTailorDBType: probe.run,
      createTailorDBService: {},
      createTailorDBGQLPermission: {},
      updateTailorDBGQLPermission: {},
      deleteTailorDBGQLPermission: {},
      deleteTailorDBType: {},
      getMetadata: {},
      setMetadata: {},
    });

    const changeOf = (name: string) => ({
      name,
      request: {
        workspaceId: "test-workspace",
        namespaceName: "test-tailordb",
        tailordbType: { name },
      },
      metaRequest: { trn: `trn:v1:workspace:ws:tailordb:test-tailordb:type:${name}` },
    });
    const emptyChanges = (title: string) => ({
      creates: [],
      updates: [],
      deletes: [],
      unchanged: [],
      title,
      isEmpty: () => true,
      lines: () => [],
    });
    const planResult = {
      changeSet: {
        service: emptyChanges("TailorDB Services"),
        type: {
          creates: ["CreateA", "CreateB", "CreateC"].map(changeOf),
          updates: ["UpdateA", "UpdateB", "UpdateC"].map(changeOf),
          deletes: [],
          unchanged: [],
          title: "TailorDB tables",
          isEmpty: () => false,
          lines: () => [],
        },
        gqlPermission: emptyChanges("TailorDB GQL Permissions"),
      },
      conflicts: [],
      unmanaged: [],
      resourceOwners: new Set<string>(),
      context: tailorDBPlanResultContext({
        workspaceId: "test-workspace",
        application: { name: "test-app", tailorDBServices: [] } as unknown as Application,
        config: { path: "/nonexistent/tailor.config.ts", db: {} },
        noSchemaCheck: true,
      }),
    } as unknown as Awaited<ReturnType<typeof planTailorDB>>;

    await applyTailorDB(client, planResult, "create-update");

    expect(client.createTailorDBType).toHaveBeenCalledTimes(3);
    expect(client.updateTailorDBType).toHaveBeenCalledTimes(3);
    expect(probe.maxInFlight()).toBe(1);
  });
});
