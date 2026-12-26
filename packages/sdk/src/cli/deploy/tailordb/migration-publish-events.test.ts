/**
 * A migrating namespace must not accept GraphQL mutations or publish record
 * events from a shape that executors and callers cannot safely use. The
 * restrictions have to remain in place until every migration has settled.
 */

import { create } from "@bufbuild/protobuf";
import { TailorDBTypeSchema } from "@tailor-platform/tailor-proto/tailordb_resource_pb";
import { describe, test, expect, vi, beforeEach } from "vitest";
import { errorToJson } from "#/cli/errors/error-json";
import { collectWarnings } from "#/cli/errors/warnings";
import { reconstructSnapshotFromMigrations } from "#/cli/tailordb/migrate/snapshot";
import { namespacedNames } from "#/cli/tailordb/publish-events";
import { captureStderr } from "#/cli/test-helpers/capture-output";
import { logger } from "#/cli/ui/logger";
import { withDeployProgress } from "../progress";
import * as migrationModule from "./migration";
import {
  generateMigrationPhaseManifest,
  RESTRICTION_EFFECT,
  resolveMigrationSnapshotSettings,
} from "./migration-execution";
import {
  createPlanResult,
  createRemoteCheckpoint,
  gqlPermissionEntry,
  mkPendingMigration,
  mockConfig,
  mockPendingMigrations,
  type RemoteCheckpoint,
  snapshotAt,
  snapshotTable,
  type SnapshotTablesByVersion,
  tableAdded,
  tableRemoved,
  tableSettingsModified,
  tailordbTypeWrites,
  typeDeletion,
  typeEntry,
} from "./test-helpers/migration-apply";
import { applyTailorDB, type MaintenanceModeRelease } from "./index";
import type { LoadedConfig } from "#/cli/config/config-loader";
import type { OperatorClient } from "#/cli/platform/client";
import type { FieldAddedChange } from "#/cli/tailordb/migrate/diff-calculator";
import type { TailorDBDeployInput } from "#/cli/tailordb/migrate/schema-checks";
import type { TailorDBSnapshotType } from "#/cli/tailordb/migrate/snapshot";
import type { DeployProgressEvent } from "../progress-events";

vi.mock("./migration", async (importOriginal) => ({
  ...(await importOriginal()),
  detectPendingMigrations: vi.fn(),
  executeMigrations: vi.fn().mockResolvedValue(undefined),
  updateMigrationLabel: vi.fn(),
}));

vi.mock("#/cli/tailordb/migrate/config", () => ({
  getNamespacesWithMigrations: vi.fn(() => [
    { namespace: "test-ns", migrationsDir: "/test/migrations" },
  ]),
}));

vi.mock("#/cli/tailordb/migrate/snapshot", async (importOriginal) => ({
  ...(await importOriginal()),
  assertValidMigrationFiles: vi.fn(),
  reconstructSnapshotFromMigrations: vi.fn(),
}));

// Per-test schema states keyed by migration number, so reconstruction returns
// the state as of the requested checkpoint like the real replay does. The
// workspace lacks the tables the plan creates, so the listing leaves them out.
const snapshotState = {
  tablesByVersion: {} as SnapshotTablesByVersion,
  historyId: null as string | null,
  plannedCreates: new Set<string>(),
};

describe("migration flow: namespace restrictions while migrations run", () => {
  type WrittenSettings = {
    bulkUpsert?: boolean;
    publishRecordEvents?: boolean;
    disableGqlOperations?:
      | {
          create?: boolean | undefined;
          update?: boolean;
          delete?: boolean;
          read?: boolean;
        }
      | undefined;
  };

  let checkpoint: RemoteCheckpoint;

  type CreateMockClientOptions = {
    existingSettings?: Record<string, WrittenSettings>;
    existingTableNames?: string[];
  };

  function createMockClient(options: CreateMockClientOptions = {}) {
    return checkpoint.createMockClient({
      listTailorDBTypes: async () => {
        const tables = snapshotState.tablesByVersion[0];
        const names =
          options.existingTableNames ??
          Object.keys(tables ?? {}).filter((name) => !snapshotState.plannedCreates.has(name));
        const tailordbTypes = names.map((name) => {
          const snapshotSettings = tables?.[name]?.settings;
          const operations = snapshotSettings?.gqlOperations;
          return {
            name,
            schema: {
              settings: {
                bulkUpsert: snapshotSettings?.bulkUpsert ?? false,
                publishRecordEvents: snapshotSettings?.publishEvents ?? false,
                ...(operations && {
                  disableGqlOperations: {
                    create: operations.create === false,
                    update: operations.update === false,
                    delete: operations.delete === false,
                    read: operations.read === false,
                  },
                }),
                ...options.existingSettings?.[name],
              },
            },
          };
        });
        return { tailordbTypes };
      },
    });
  }

  type CreateMockPlanResultOptions = {
    creates: string[];
    updates?: string[];
    gqlPermissionTypes?: string[];
    /** Tables an enabled executor subscribes to, so publishing is on for them. */
    subscribedTables?: string[];
    /** Defaults to "migration"; pass `undefined` explicitly to leave it unset. */
    maintenanceMode?: LoadedConfig["maintenanceMode"];
    /** Local definitions; defaults to a `status` field on every planned table. */
    local?: TailorDBSnapshotType[];
  };

  function createMockPlanResult(options: CreateMockPlanResultOptions) {
    snapshotState.plannedCreates = new Set(options.creates);
    return createPlanResult({
      type: {
        creates: options.creates.map((name) => typeEntry(name)),
        updates: (options.updates ?? []).map((name) => typeEntry(name)),
      },
      gqlPermission: {
        creates: (options.gqlPermissionTypes ?? []).map((name) => gqlPermissionEntry(name)),
      },
      // The restore step reads the final schema from here, the way the real
      // plan supplies it.
      local:
        options.local ??
        [...options.creates, ...(options.updates ?? [])].map((name) =>
          snapshotTable(name, { status: { type: "string", required: true } }),
        ),
      context: {
        executorUsedTables: namespacedNames(
          (options.subscribedTables ?? []).map((name) => ({ namespace: "test-ns", name })),
        ),
        config: {
          ...mockConfig,
          maintenanceMode: "maintenanceMode" in options ? options.maintenanceMode : "migration",
        },
      },
    });
  }

  function typeSettingWrites(
    client: OperatorClient,
  ): Array<readonly [string, WrittenSettings | undefined]> {
    return tailordbTypeWrites(client).map(
      ({ name, tailordbType }) => [name, tailordbType.schema?.settings] as const,
    );
  }

  function publishFlagWrites(client: OperatorClient): Array<[string, boolean | undefined]> {
    return typeSettingWrites(client).map(([name, settings]) => [
      name,
      settings?.publishRecordEvents,
    ]);
  }

  function gqlOperationWrites(client: OperatorClient) {
    return typeSettingWrites(client).map(
      ([name, settings]) => [name, settings?.disableGqlOperations] as const,
    );
  }

  function lastOrderSettings(client: OperatorClient) {
    return typeSettingWrites(client)
      .filter(([name]) => name === "Order")
      .at(-1)?.[1];
  }

  beforeEach(() => {
    snapshotState.tablesByVersion = {};
    snapshotState.historyId = null;
    snapshotState.plannedCreates = new Set();
    checkpoint = createRemoteCheckpoint(0);
    vi.mocked(migrationModule.updateMigrationLabel).mockImplementation(checkpoint.record);
    vi.mocked(reconstructSnapshotFromMigrations).mockImplementation(
      (_migrationsDir, maxVersion) => ({
        ...snapshotAt(snapshotState.tablesByVersion, maxVersion),
        ...(snapshotState.historyId && {
          rebaseline: {
            historyId: snapshotState.historyId,
            replacedHistoryId: null,
            replacedLatestMigration: 0,
          },
        }),
      }),
    );
  });

  test("turns publishing back on once the migrations have settled", async () => {
    const client = createMockClient();
    const planResult = createMockPlanResult({
      creates: ["Order"],
      subscribedTables: ["Order"],
    });
    const order = snapshotTable("Order", { status: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: {}, 1: { Order: order } };
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([
        tableAdded(order),
        // A required field forces a pre-phase relaxation and a post-phase
        // re-send, so the table is written more than once per migration.
        {
          kind: "field_added",
          tableName: "Order",
          fieldName: "status",
          after: { type: "string", required: true },
        },
      ]),
    ]);

    await applyTailorDB(client, planResult, "create-update");

    const orderWrites = publishFlagWrites(client).filter(([name]) => name === "Order");
    expect(orderWrites.length).toBeGreaterThan(0);

    // Nothing may observe events from a shape that is mid-migration...
    expect(orderWrites.slice(0, -1).map(([, flag]) => flag)).not.toContain(true);

    // ...and the state deploy leaves behind has to publish again.
    expect(orderWrites.at(-1)?.[1]).toBe(true);

    const operationWrites = gqlOperationWrites(client).filter(([name]) => name === "Order");
    expect(operationWrites.length).toBeGreaterThan(0);
    for (const [, operations] of operationWrites.slice(0, -1)) {
      expect(operations).toEqual({ create: true, update: true, delete: true, read: false });
    }
    expect(operationWrites.at(-1)?.[1]).toBeUndefined();
  });

  test("restricts the old table before a rename and restores the surviving table", async () => {
    const client = createMockClient();
    const planResult = createMockPlanResult({
      creates: ["Invoice"],
      subscribedTables: ["Invoice"],
    });
    const bill = snapshotTable("Bill", { status: { type: "string", required: true } });
    const invoice = snapshotTable("Invoice", { status: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { Bill: bill }, 1: { Invoice: invoice } };
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([
        // The change names the table it becomes, so that is the one to restore;
        // the old name is dropped and must not be written back.
        {
          kind: "table_renamed",
          tableName: "Invoice",
          previousTableName: "Bill",
          before: bill,
          after: invoice,
        },
        {
          kind: "field_added",
          tableName: "Invoice",
          fieldName: "status",
          after: { type: "string", required: true },
        },
      ]),
    ]);

    await applyTailorDB(client, planResult, "create-update");

    const writes = publishFlagWrites(client);
    expect(writes[0]).toEqual(["Bill", false]);
    expect(writes.at(-1)).toEqual(["Invoice", true]);
  });

  test("creates checkpoint tables with restrictions already applied", async () => {
    const client = createMockClient();
    const planResult = createMockPlanResult({ creates: ["Order"], subscribedTables: ["Order"] });
    const table = snapshotTable("Order", { status: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { Order: table }, 1: { Order: table } };
    planResult.context.pendingMigrations = checkpoint.mockPending([mkPendingMigration([])]);

    await applyTailorDB(client, planResult, "create-update");

    const firstWrite = typeSettingWrites(client).find(([name]) => name === "Order");
    expect(firstWrite).toEqual([
      "Order",
      expect.objectContaining({
        publishRecordEvents: false,
        disableGqlOperations: { create: true, update: true, delete: true, read: false },
      }),
    ]);
  });

  test("does not validate the checkpoint's publishing setting while applying restrictions", async () => {
    const client = createMockClient();
    const planResult = createMockPlanResult({
      creates: [],
      updates: ["Order"],
      subscribedTables: ["Order"],
    });
    const before = snapshotTable(
      "Order",
      { status: { type: "string", required: true } },
      { publishEvents: false },
    );
    const after = snapshotTable(
      "Order",
      { status: { type: "string", required: true } },
      { publishEvents: true },
    );
    snapshotState.tablesByVersion = { 0: { Order: before }, 1: { Order: after } };
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([tableSettingsModified(before, after)]),
    ]);

    await applyTailorDB(client, planResult, "create-update");

    expect(publishFlagWrites(client).filter(([name]) => name === "Order")).toEqual([
      ["Order", false],
      ["Order", false],
      ["Order", true],
    ]);
  });

  test("does not validate the checkpoint's publishing setting while restoring it after a failure", async () => {
    const client = createMockClient();
    const planResult = createMockPlanResult({
      creates: [],
      updates: ["Order"],
      subscribedTables: ["Order"],
    });
    const before = snapshotTable(
      "Order",
      { status: { type: "string", required: true } },
      { publishEvents: false },
    );
    const after = snapshotTable("Order", { status: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { Order: before }, 1: { Order: after } };
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([tableSettingsModified(before, after)]),
    ]);
    vi.mocked(migrationModule.executeMigrations).mockRejectedValueOnce(new Error("script failed"));

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      /script failed/,
    );

    expect(lastOrderSettings(client)).toEqual(
      expect.objectContaining({ publishRecordEvents: false }),
    );
    expect(lastOrderSettings(client)).not.toHaveProperty("disableGqlOperations");
  });

  test("does not create a later migration's permission table before that migration", async () => {
    const client = createMockClient();
    const planResult = createMockPlanResult({
      creates: ["Future"],
      gqlPermissionTypes: ["Future"],
    });
    const current = snapshotTable("Current", { value: { type: "string", required: true } });
    const future = snapshotTable("Future", { value: { type: "string", required: true } });
    snapshotState.tablesByVersion = {
      0: { Current: current },
      1: { Current: current },
      2: { Current: current, Future: future },
    };
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([], { number: 1 }),
      mkPendingMigration([tableAdded(future)], { number: 2 }),
    ]);
    const order: string[] = [];
    vi.mocked(migrationModule.executeMigrations).mockImplementation(async () => {
      order.push("script");
    });
    vi.mocked(client.createTailorDBType).mockImplementation(async (request) => {
      if (request.tailordbType?.name === "Future") {
        order.push("create Future");
      }
      return {};
    });

    await applyTailorDB(client, planResult, "create-update");

    expect(order).toEqual(["script", "create Future", "script"]);
    const futureWrite = typeSettingWrites(client).find(([name]) => name === "Future");
    expect(futureWrite?.[1]).toMatchObject({
      bulkUpsert: false,
      publishRecordEvents: false,
      disableGqlOperations: { create: true, update: true, delete: true, read: false },
    });
  });

  test("creates a planned no-schema-check table after unrelated migrations settle", async () => {
    const client = createMockClient();
    const planResult = createMockPlanResult({
      creates: ["Untracked"],
      gqlPermissionTypes: ["Untracked"],
    });
    const current = snapshotTable("Current", { value: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { Current: current }, 1: { Current: current } };
    planResult.context.pendingMigrations = checkpoint.mockPending([mkPendingMigration([])]);
    const order: string[] = [];
    vi.mocked(migrationModule.executeMigrations).mockImplementation(async () => {
      order.push("script");
    });
    vi.mocked(client.createTailorDBType).mockImplementation(async (request) => {
      if (request.tailordbType?.name === "Untracked") order.push("create");
      return {};
    });
    vi.mocked(client.createTailorDBGQLPermission).mockImplementation(async (request) => {
      if (request.typeName === "Untracked") order.push("permission");
      return {};
    });

    await applyTailorDB(client, planResult, "create-update");

    expect(order).toEqual(["script", "create", "permission"]);
  });

  test("silences a table that declares publishEvents, then restores it", async () => {
    const client = createMockClient();
    const declaring = snapshotTable(
      "Order",
      { status: { type: "string", required: true } },
      { publishEvents: true },
    );
    // No executor subscribes: `publishEvents: true` publishes on its own, so
    // `subscribed: false` alone would not silence it.
    const planResult = createMockPlanResult({ creates: ["Order"], local: [declaring] });
    snapshotState.tablesByVersion = { 0: { Order: declaring }, 1: { Order: declaring } };
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([
        tableAdded(declaring),
        {
          kind: "field_added",
          tableName: "Order",
          fieldName: "status",
          after: { type: "string", required: true },
        },
      ]),
    ]);

    await applyTailorDB(client, planResult, "create-update");

    const flags = publishFlagWrites(client).filter(([name]) => name === "Order");
    // From the first silencing write until the restore, nothing publishes.
    const silenced = flags.slice(flags.findIndex(([, flag]) => flag === false));
    expect(silenced.length).toBeGreaterThan(1);
    expect(silenced.slice(0, -1).map(([, flag]) => flag)).not.toContain(true);
    expect(flags.at(-1)?.[1]).toBe(true);
  });

  test("silences the namespace for a migration that carries no schema diff", async () => {
    const client = createMockClient();
    const planResult = createMockPlanResult({ creates: [], subscribedTables: ["Order"] });
    const table = snapshotTable("Order", { status: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { Order: table }, 1: { Order: table } };
    // A data-only migration carries an empty diff, so nothing names Order.
    planResult.context.pendingMigrations = checkpoint.mockPending([mkPendingMigration([])]);

    await applyTailorDB(client, planResult, "create-update");

    const flags = publishFlagWrites(client).filter(([name]) => name === "Order");
    expect(flags.length).toBeGreaterThan(1);
    expect(flags[0]?.[1]).toBe(false);
    expect(flags.at(-1)?.[1]).toBe(true);
  });

  test("restricts and restores an active no-schema-check table outside the snapshot", async () => {
    const client = createMockClient({
      existingTableNames: ["Order", "Drift"],
      existingSettings: { Drift: { publishRecordEvents: true } },
    });
    const planResult = createMockPlanResult({ creates: [] });
    planResult.changeSet.gqlPermission.updates.push({
      ...gqlPermissionEntry("Drift"),
      previousPermission: undefined,
    });
    const order = snapshotTable("Order", { status: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { Order: order }, 1: { Order: order } };
    planResult.context.pendingMigrations = checkpoint.mockPending([mkPendingMigration([])]);

    await applyTailorDB(client, planResult, "create-update");

    expect(publishFlagWrites(client).filter(([name]) => name === "Drift")).toEqual([
      ["Drift", false],
      ["Drift", true],
    ]);
    expect(client.updateTailorDBGQLPermission).toHaveBeenCalledWith(
      expect.objectContaining({ typeName: "Drift" }),
    );
  });

  test("restricts and restores a table outside the snapshot that the Platform returned as a message", async () => {
    const client = createMockClient({ existingTableNames: ["Order"] });
    const listTables = client.listTailorDBTypes.getMockImplementation();
    client.listTailorDBTypes.mockImplementation(async (request, options) => ({
      tailordbTypes: [
        ...((await listTables?.(request, options))?.tailordbTypes ?? []),
        create(TailorDBTypeSchema, {
          name: "Drift",
          schema: { settings: { bulkUpsert: true, disableGqlOperations: { delete: true } } },
        }),
      ],
    }));
    const planResult = createMockPlanResult({ creates: [] });
    const order = snapshotTable("Order", { status: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { Order: order }, 1: { Order: order } };
    planResult.context.pendingMigrations = checkpoint.mockPending([mkPendingMigration([])]);

    await applyTailorDB(client, planResult, "create-update");

    expect(typeSettingWrites(client).filter(([name]) => name === "Drift")).toMatchObject([
      [
        "Drift",
        {
          bulkUpsert: false,
          disableGqlOperations: { create: true, update: true, delete: true, read: false },
        },
      ],
      [
        "Drift",
        {
          bulkUpsert: true,
          disableGqlOperations: { create: false, update: false, delete: true, read: false },
        },
      ],
    ]);
  });

  test("normalizes a captured disableGqlOperations field that is not a boolean", async () => {
    const client = createMockClient({
      existingTableNames: ["Order", "Drift"],
      existingSettings: {
        Drift: {
          disableGqlOperations: {
            create: undefined,
            update: false,
            delete: false,
            read: false,
          },
        },
      },
    });
    const planResult = createMockPlanResult({ creates: [] });
    planResult.changeSet.gqlPermission.updates.push({
      ...gqlPermissionEntry("Drift"),
      previousPermission: undefined,
    });
    const order = snapshotTable("Order", { status: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { Order: order }, 1: { Order: order } };
    planResult.context.pendingMigrations = checkpoint.mockPending([mkPendingMigration([])]);

    await applyTailorDB(client, planResult, "create-update");

    const driftWrites = gqlOperationWrites(client).filter(([name]) => name === "Drift");
    expect(driftWrites.at(-1)?.[1]).toEqual({
      create: false,
      update: false,
      delete: false,
      read: false,
    });
  });

  test("locks the namespace while a data-only migration runs", async () => {
    const client = createMockClient();
    const planResult = createMockPlanResult({ creates: [] });
    const order = snapshotTable("Order", { status: { type: "string", required: true } });
    const privateLog = snapshotTable(
      "PrivateLog",
      { message: { type: "string", required: true } },
      { gqlOperations: { read: false } },
    );
    snapshotState.tablesByVersion = {
      0: { Order: order, PrivateLog: privateLog },
      1: { Order: order, PrivateLog: privateLog },
    };
    planResult.context.pendingMigrations = checkpoint.mockPending([mkPendingMigration([])]);

    await applyTailorDB(client, planResult, "create-update");

    const writes = gqlOperationWrites(client);
    expect(writes.filter(([name]) => name === "Order").map(([, operations]) => operations)).toEqual(
      [{ create: true, update: true, delete: true, read: false }, undefined],
    );
    expect(
      writes.filter(([name]) => name === "PrivateLog").map(([, operations]) => operations),
    ).toEqual([
      { create: true, update: true, delete: true, read: true },
      { create: false, update: false, delete: false, read: true },
    ]);
  });

  test("restores publishing when a migration fails partway", async () => {
    const client = createMockClient({
      existingSettings: { Order: { publishRecordEvents: true } },
    });
    const planResult = createMockPlanResult({
      creates: [],
      updates: ["Order"],
      subscribedTables: ["Order"],
    });
    const table = snapshotTable("Order", { status: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { Order: table }, 1: { Order: table } };
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([tableSettingsModified(table)], {
        hasScript: true,
      }),
    ]);
    // The checkpoint update has no rollback: it fails with the schema applied,
    // so only a `finally` can put publishing back.
    vi.mocked(migrationModule.updateMigrationLabel).mockRejectedValueOnce(
      new Error("checkpoint update failed"),
    );

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      /checkpoint update failed/,
    );

    // A committed checkpoint drops its migration from the next run's pending
    // set, so publishing has to come back on before the throw escapes.
    const flags = publishFlagWrites(client).filter(([name]) => name === "Order");
    expect(flags.at(-1)?.[1]).toBe(true);
    expect(
      gqlOperationWrites(client)
        .filter(([name]) => name === "Order")
        .at(-1)?.[1],
    ).toBeUndefined();
  });

  test("restores a not-yet-deleted table when its checkpoint remains uncommitted", async () => {
    const client = createMockClient({
      existingSettings: { Retired: { publishRecordEvents: true } },
    });
    const planResult = createMockPlanResult({ creates: [] });
    const keep = snapshotTable("Keep", { value: { type: "string", required: true } });
    const retired = snapshotTable("Retired", { value: { type: "string", required: true } });
    snapshotState.tablesByVersion = {
      0: { Keep: keep, Retired: retired },
      1: { Keep: keep },
    };
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([tableRemoved(retired)]),
    ]);
    vi.mocked(migrationModule.updateMigrationLabel).mockRejectedValueOnce(
      new Error("checkpoint update failed"),
    );

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      /checkpoint update failed/,
    );

    const retiredWrites = typeSettingWrites(client).filter(([name]) => name === "Retired");
    expect(retiredWrites.at(-1)?.[1]).toMatchObject({
      publishRecordEvents: true,
    });
    expect(retiredWrites.at(-1)?.[1]?.disableGqlOperations).toBeUndefined();
  });

  describe("a migration that created a table and whose checkpoint remains uncommitted", () => {
    const restricted = { create: true, update: true, delete: true, read: false };
    const keptRestricted = `The tables the migration created stay restricted (${RESTRICTION_EFFECT}) until a later deploy completes: Shipment.`;

    function planAddingShipment() {
      const planResult = createMockPlanResult({ creates: ["Shipment"] });
      const order = snapshotTable("Order", { value: { type: "string", required: true } });
      const shipment = snapshotTable("Shipment", { status: { type: "string", required: true } });
      snapshotState.tablesByVersion = {
        0: { Order: order },
        1: { Order: order, Shipment: shipment },
      };
      planResult.context.pendingMigrations = checkpoint.mockPending([
        mkPendingMigration([tableAdded(shipment)]),
      ]);
      vi.mocked(migrationModule.updateMigrationLabel).mockRejectedValueOnce(
        new Error("checkpoint update failed"),
      );
      return planResult;
    }

    function operationWritesOf(client: OperatorClient, tableName: string) {
      return gqlOperationWrites(client)
        .filter(([name]) => name === tableName)
        .map(([, operations]) => operations);
    }

    test("names the created table, which stays restricted for the next deploy to run the migration again", async () => {
      const client = createMockClient();
      const planResult = planAddingShipment();

      const { warnings } = await collectWarnings(() =>
        expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
          /checkpoint update failed/,
        ),
      );

      expect(operationWritesOf(client, "Shipment")).toEqual([restricted]);
      expect(operationWritesOf(client, "Order").at(-1)).toBeUndefined();
      expect(warnings).toContainEqual({
        type: "migrationCheckpointUnconfirmed",
        message: `Migration checkpoint test-ns/0001 could not be confirmed after its update failed; remote remains at 0000. Leaving the post-migration schema unchanged to avoid rolling back a concurrent deployment. ${keptRestricted} Repair the checkpoint before retrying.`,
        context: {
          namespace: "test-ns",
          migrationNumber: 1,
          remoteCheckpoint: 0,
          restrictedTables: [{ namespace: "test-ns", tables: ["Shipment"] }],
        },
      });
    });

    test("names a table from the checkpoint that the migration changed, which stays restricted", async () => {
      const client = createMockClient();
      const planResult = createMockPlanResult({ creates: ["Order"] });
      const before = snapshotTable("Order", { value: { type: "string", required: true } });
      const after = snapshotTable("Order", {
        value: { type: "string", required: true },
        note: { type: "string", required: false },
      });
      snapshotState.tablesByVersion = { 0: { Order: before }, 1: { Order: after } };
      const added: FieldAddedChange = {
        kind: "field_added",
        tableName: "Order",
        fieldName: "note",
        after: { type: "string", required: false },
      };
      planResult.context.pendingMigrations = checkpoint.mockPending([mkPendingMigration([added])]);
      vi.mocked(migrationModule.updateMigrationLabel).mockRejectedValueOnce(
        new Error("checkpoint update failed"),
      );

      const { warnings } = await collectWarnings(() =>
        expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
          /checkpoint update failed/,
        ),
      );

      expect(operationWritesOf(client, "Order").at(-1)).toEqual(restricted);
      expect(warnings).toContainEqual(
        expect.objectContaining({
          type: "migrationCheckpointUnconfirmed",
          context: expect.objectContaining({
            restrictedTables: [{ namespace: "test-ns", tables: ["Order"] }],
          }),
        }),
      );
    });

    test("names the created table when the checkpoint cannot be read back", async () => {
      const client = createMockClient();
      const planResult = planAddingShipment();
      vi.mocked(client.getMetadata).mockRejectedValueOnce(new Error("checkpoint readback failed"));
      using stderr = captureStderr();

      const { warnings } = await collectWarnings(() =>
        expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
          /checkpoint update failed/,
        ),
      );

      expect(operationWritesOf(client, "Shipment")).toEqual([restricted]);
      expect(stderr.output).toContain(keptRestricted);
      expect(warnings).toContainEqual({
        type: "migrationCheckpointUnconfirmed",
        message:
          "Could not verify migration checkpoint test-ns/0001 after its update failed: checkpoint readback failed",
        context: {
          namespace: "test-ns",
          migrationNumber: 1,
          error: { code: "UNEXPECTED_ERROR", message: "checkpoint readback failed" },
          restrictedTables: [{ namespace: "test-ns", tables: ["Shipment"] }],
        },
      });
    });
  });

  test("restores restrictions when a failed checkpoint cannot be read back", async () => {
    const client = createMockClient({
      existingSettings: { Order: { publishRecordEvents: true } },
    });
    const planResult = createMockPlanResult({ creates: [] });
    const order = snapshotTable("Order", { value: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { Order: order }, 1: { Order: order } };
    planResult.context.pendingMigrations = checkpoint.mockPending([mkPendingMigration([])]);
    vi.mocked(migrationModule.updateMigrationLabel).mockRejectedValueOnce(
      new Error("checkpoint update failed"),
    );
    vi.mocked(client.getMetadata).mockRejectedValueOnce(new Error("checkpoint readback failed"));

    const { warnings } = await collectWarnings(() =>
      expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
        /checkpoint update failed/,
      ),
    );

    const writes = typeSettingWrites(client).filter(([name]) => name === "Order");
    expect(writes.at(-1)?.[1]).toMatchObject({ publishRecordEvents: true });
    expect(writes.at(-1)?.[1]?.disableGqlOperations).toBeUndefined();
    expect(warnings).toContainEqual({
      type: "migrationCheckpointUnconfirmed",
      message:
        "Could not verify migration checkpoint test-ns/0001 after its update failed: checkpoint readback failed",
      context: {
        namespace: "test-ns",
        migrationNumber: 1,
        error: { code: "UNEXPECTED_ERROR", message: "checkpoint readback failed" },
      },
    });
  });

  test("rejects the same checkpoint number from a different migration history", async () => {
    const client = createMockClient();
    const planResult = createMockPlanResult({ creates: [] });
    const retired = snapshotTable("Retired", { value: { type: "string", required: true } });
    snapshotState.historyId = "hlocal";
    checkpoint.state.historyId = "hlocal";
    snapshotState.tablesByVersion = { 0: { Retired: retired }, 1: {} };
    planResult.changeSet.type.deletes.push(typeDeletion("Retired"));
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([tableRemoved(retired)]),
    ]);
    vi.mocked(migrationModule.updateMigrationLabel).mockRejectedValueOnce(
      new Error("checkpoint update failed"),
    );
    vi.mocked(client.getMetadata).mockResolvedValueOnce({
      metadata: {
        labels: {
          "sdk-migration": "m0001",
          "sdk-migration-history": "hother",
        },
      },
    });

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      /advanced concurrently.*history/i,
    );
    expect(client.deleteTailorDBType).not.toHaveBeenCalled();
  });

  test("rejects a lower checkpoint from a different migration history", async () => {
    const client = createMockClient({
      existingSettings: { Order: { publishRecordEvents: true } },
    });
    const planResult = createMockPlanResult({ creates: [] });
    const order = snapshotTable("Order", { value: { type: "string", required: true } });
    snapshotState.historyId = "hlocal";
    checkpoint.state.historyId = "hlocal";
    snapshotState.tablesByVersion = { 0: { Order: order }, 1: { Order: order } };
    planResult.context.pendingMigrations = checkpoint.mockPending([mkPendingMigration([])]);
    vi.mocked(migrationModule.updateMigrationLabel).mockRejectedValueOnce(
      new Error("checkpoint update failed"),
    );
    vi.mocked(client.getMetadata).mockResolvedValueOnce({
      metadata: {
        labels: {
          "sdk-migration": "m0000",
          "sdk-migration-history": "hother",
        },
      },
    });

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      /advanced concurrently.*history/i,
    );
    expect(publishFlagWrites(client).filter(([name]) => name === "Order")).toEqual([
      ["Order", false],
    ]);
  });

  test("does not restore when checkpoint ownership cannot be verified", async () => {
    const client = createMockClient({
      existingSettings: { Order: { publishRecordEvents: true } },
    });
    const planResult = createMockPlanResult({ creates: [] });
    const order = snapshotTable("Order", { value: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { Order: order }, 1: { Order: order } };
    checkpoint.state.number = 0;
    planResult.context.pendingMigrations = checkpoint.mockPending([mkPendingMigration([])]);
    vi.mocked(client.getMetadata).mockRejectedValueOnce(new Error("ownership read failed"));

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      /^Could not verify ownership of migration checkpoint .+ before restoring table settings\. Skipping restoration for this namespace and aborting this deployment\. Reason: ownership read failed$/,
    );
    expect(publishFlagWrites(client).filter(([name]) => name === "Order")).toEqual([
      ["Order", false],
    ]);
  });

  test("does not restore over a checkpoint that advances before the first migration commits", async () => {
    const client = createMockClient({
      existingSettings: { Order: { publishRecordEvents: true } },
    });
    const planResult = createMockPlanResult({ creates: [] });
    const order = snapshotTable("Order", { value: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { Order: order }, 1: { Order: order } };
    checkpoint.state.number = 0;
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([], { hasScript: true }),
    ]);
    vi.mocked(migrationModule.executeMigrations).mockImplementationOnce(async () => {
      checkpoint.state.number = 2;
      throw new Error("migration failed");
    });

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      /migration failed/,
    );
    expect(publishFlagWrites(client).filter(([name]) => name === "Order")).toEqual([
      ["Order", false],
    ]);
  });

  test("hands each migration the checkpoint read before the deploy, or the one the deploy committed", async () => {
    checkpoint = createRemoteCheckpoint(null);
    vi.mocked(migrationModule.updateMigrationLabel).mockImplementation(checkpoint.record);
    snapshotState.historyId = "hlocal";
    const client = createMockClient();
    const order = snapshotTable("Order", { value: { type: "string", required: true } });
    snapshotState.tablesByVersion = {
      0: { Order: order },
      1: { Order: order },
      2: { Order: order },
    };
    const planResult = createMockPlanResult({ creates: [] });
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([]),
      mkPendingMigration([], { number: 2 }),
    ]);
    const handed: unknown[] = [];
    const recordHanded: typeof migrationModule.executeMigrations = async (
      _context,
      migrations,
      checkpoints,
    ) => {
      handed.push(checkpoints.get(migrations[0]!.namespace));
    };
    vi.mocked(migrationModule.executeMigrations)
      .mockImplementationOnce(recordHanded)
      .mockImplementationOnce(recordHanded);

    await applyTailorDB(client, planResult, "create-update");

    expect(handed).toEqual([
      { number: null, historyId: null },
      { number: 1, historyId: "hlocal" },
    ]);
  });

  test("restores a namespace without a checkpoint whose first migration fails before committing", async () => {
    checkpoint = createRemoteCheckpoint(null);
    vi.mocked(migrationModule.updateMigrationLabel).mockImplementation(checkpoint.record);
    const client = createMockClient({
      existingSettings: { Order: { publishRecordEvents: true } },
    });
    const planResult = createMockPlanResult({ creates: [] });
    const order = snapshotTable("Order", { value: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { Order: order }, 1: { Order: order } };
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([], { hasScript: true }),
    ]);
    vi.mocked(migrationModule.executeMigrations).mockRejectedValueOnce(
      new Error("migration failed"),
    );

    const error = await applyTailorDB(client, planResult, "create-update").catch(
      (failure: unknown) => failure,
    );

    expect(error).toMatchObject({ message: "migration failed" });
    expect(JSON.stringify(errorToJson(error))).not.toContain("MIGRATION_CHECKPOINT_CONFLICT");
    expect(publishFlagWrites(client).filter(([name]) => name === "Order")).toEqual([
      ["Order", false],
      ["Order", true],
    ]);
  });

  test("releases the baseline tables it created in a namespace without a checkpoint whose first migration fails", async () => {
    checkpoint = createRemoteCheckpoint(null);
    vi.mocked(migrationModule.updateMigrationLabel).mockImplementation(checkpoint.record);
    const client = createMockClient();
    const planResult = createMockPlanResult({ creates: ["Order"], subscribedTables: ["Order"] });
    const order = snapshotTable("Order", { status: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { Order: order }, 1: { Order: order } };
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([], { hasScript: true }),
    ]);
    vi.mocked(migrationModule.executeMigrations).mockRejectedValueOnce(
      new Error("migration failed"),
    );

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      "migration failed",
    );

    expect(publishFlagWrites(client).filter(([name]) => name === "Order")).toEqual([
      ["Order", false],
      ["Order", true],
    ]);
    expect(lastOrderSettings(client)?.disableGqlOperations).toBeUndefined();
    expect(client.deleteTailorDBType).not.toHaveBeenCalled();
  });

  test("does not restore over a checkpoint that advances after this migration commits", async () => {
    const client = createMockClient({
      existingSettings: { Order: { publishRecordEvents: true } },
    });
    const planResult = createMockPlanResult({ creates: [] });
    const order = snapshotTable("Order", { value: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { Order: order }, 1: { Order: order } };
    planResult.context.pendingMigrations = checkpoint.mockPending([mkPendingMigration([])]);
    vi.mocked(client.getMetadata).mockResolvedValueOnce({
      metadata: { labels: { "sdk-migration": "m0002" } },
    });

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      /advanced concurrently to 0002/i,
    );
    expect(publishFlagWrites(client).filter(([name]) => name === "Order")).toEqual([
      ["Order", false],
    ]);
  });

  test("leaves a deleted table locked when post-checkpoint cleanup fails", async () => {
    const client = createMockClient({
      existingSettings: { Retired: { publishRecordEvents: true } },
    });
    const planResult = createMockPlanResult({ creates: [] });
    const retired = snapshotTable("Retired", { value: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { Retired: retired }, 1: {} };
    planResult.changeSet.type.deletes.push(typeDeletion("Retired"));
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([tableRemoved(retired)]),
    ]);
    vi.mocked(client.deleteTailorDBType).mockRejectedValueOnce(new Error("cleanup failed"));
    planResult.context.migrationRecoveryProfile = "staging";
    using stderr = captureStderr();

    const { value: error, warnings } = await collectWarnings(() =>
      applyTailorDB(client, planResult, "create-update").catch((failure: unknown) => failure),
    );

    expect(error).toMatchObject({ message: "cleanup failed" });
    expect(publishFlagWrites(client).filter(([name]) => name === "Retired")).toEqual([
      ["Retired", false],
    ]);
    expect(checkpoint.state.cleanup).toBe("m0001");
    const { suggestion } = errorToJson(error).error;
    expect(suggestion).toContain("Deploy again to delete the leftover tables");
    expect(suggestion).toContain("tailor tailordb migration sync 0001 --namespace test-ns");
    expect(suggestion).toContain("--workspace-id=test-workspace --profile=staging");
    expect(stderr.output).toContain("post-checkpoint cleanup failed");
    expect(warnings).toContainEqual({
      type: "migrationCleanupFailed",
      message:
        "Migration checkpoint test-ns/0001 was committed, but post-checkpoint cleanup failed. The leftover resources remain locked.",
      context: { namespace: "test-ns", migrationNumber: 1 },
    });
  });

  test("says to test again when post-checkpoint cleanup fails in a migration test", async () => {
    using _stderr = captureStderr();
    const client = createMockClient();
    const planResult = createMockPlanResult({ creates: [] });
    const retired = snapshotTable("Retired", { value: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { Retired: retired }, 1: {} };
    planResult.changeSet.type.deletes.push(typeDeletion("Retired"));
    planResult.context.migrationTest = true;
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([tableRemoved(retired)]),
    ]);
    vi.mocked(client.deleteTailorDBType).mockRejectedValueOnce(new Error("cleanup failed"));

    const error = await applyTailorDB(client, planResult, "create-update").catch(
      (failure: unknown) => failure,
    );

    expect(errorToJson(error).error).toMatchObject({
      message: "cleanup failed",
      suggestion:
        "Fix the failure and run `tailor tailordb migration test` again with the same options.",
    });
  });

  test("records the deletions of a migration's removed tables with its checkpoint until they finish", async () => {
    const client = createMockClient();
    const planResult = createMockPlanResult({ creates: [] });
    const retired = snapshotTable("Retired", { value: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { Retired: retired }, 1: {} };
    planResult.changeSet.type.deletes.push(typeDeletion("Retired"));
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([tableRemoved(retired)]),
    ]);

    await applyTailorDB(client, planResult, "create-update");

    expect(checkpoint.state.cleanupChanges).toEqual(["m0001", null]);
  });

  test("returns a warning when the record of a migration's removed tables cannot be removed after they are deleted", async () => {
    const client = createMockClient();
    const planResult = createMockPlanResult({ creates: [] });
    const retired = snapshotTable("Retired", { value: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { Retired: retired }, 1: {} };
    planResult.changeSet.type.deletes.push(typeDeletion("Retired"));
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([tableRemoved(retired)]),
    ]);
    const recordLabels = client.setMetadata.getMockImplementation();
    let refused = false;
    client.setMetadata.mockImplementation(async (request, ...rest) => {
      if (!refused && checkpoint.state.cleanup !== null) {
        refused = true;
        throw new Error("Token expired.");
      }
      return recordLabels ? recordLabels(request, ...rest) : {};
    });
    using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    using log = vi.spyOn(logger, "log").mockImplementation(() => {});

    const { warnings } = await collectWarnings(() =>
      applyTailorDB(client, planResult, "create-update"),
    );

    const warning = {
      type: "migrationRecordNotRemoved",
      message:
        "The tables of namespace 'test-ns' that were pending deletion have been deleted, but the record of the pending deletion could not be removed: Token expired.",
      suggestion: "A later deploy removes it.",
      context: {
        namespace: "test-ns",
        record: "pendingDeletion",
        error: { code: "UNEXPECTED_ERROR", message: "Token expired." },
      },
    };
    expect(warnings).toEqual([warning]);
    expect(warn).toHaveBeenCalledWith(warning.message);
    expect(log).toHaveBeenCalledWith(warning.suggestion);
  });

  test("restores tables already restricted when applying another restriction fails", async () => {
    const client = createMockClient();
    const planResult = createMockPlanResult({ creates: [] });
    const order = snapshotTable("Order", { status: { type: "string", required: true } });
    const log = snapshotTable("Log", { message: { type: "string", required: true } });
    snapshotState.tablesByVersion = {
      0: { Order: order, Log: log },
      1: { Order: order, Log: log },
    };
    planResult.context.pendingMigrations = checkpoint.mockPending([mkPendingMigration([])]);
    let restrictionFailed = false;
    vi.mocked(client.updateTailorDBType).mockImplementation(async (request) => {
      if (
        !restrictionFailed &&
        request.tailordbType?.name === "Log" &&
        request.tailordbType.schema?.settings?.publishRecordEvents === false
      ) {
        restrictionFailed = true;
        throw new Error("restriction failed");
      }
      return {};
    });

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      /restriction failed/,
    );

    const orderFlags = publishFlagWrites(client)
      .filter(([name]) => name === "Order")
      .map(([, flag]) => flag);
    expect(orderFlags).toEqual([false, false]);
    expect(
      gqlOperationWrites(client)
        .filter(([name]) => name === "Order")
        .at(-1)?.[1],
    ).toBeUndefined();
  });

  test("keeps rollback writes restricted until failure restoration completes", async () => {
    const client = createMockClient();
    const planResult = createMockPlanResult({ creates: [], updates: ["Order"] });
    snapshotState.tablesByVersion = {
      0: { Order: snapshotTable("Order", { status: { type: "string", required: true } }) },
      1: {
        Order: snapshotTable("Order", {
          status: { type: "string", required: true },
          requiredLater: { type: "string", required: true },
        }),
      },
    };
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([
        {
          kind: "field_added",
          tableName: "Order",
          fieldName: "requiredLater",
          after: { type: "string", required: true },
        },
      ]),
    ]);
    vi.mocked(migrationModule.executeMigrations).mockRejectedValueOnce(new Error("script failed"));

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      /script failed/,
    );

    const flags = publishFlagWrites(client)
      .filter(([name]) => name === "Order")
      .map(([, flag]) => flag);
    expect(flags.length).toBeGreaterThan(2);
    expect(flags.slice(0, -1)).toEqual(flags.slice(0, -1).map(() => false));
    expect(flags.at(-1)).toBe(false);
    const operationWrites = gqlOperationWrites(client)
      .filter(([name]) => name === "Order")
      .map(([, operations]) => operations);
    expect(operationWrites.slice(0, -1)).toEqual(
      operationWrites.slice(0, -1).map(() => ({
        create: true,
        update: true,
        delete: true,
        read: false,
      })),
    );
    expect(operationWrites.at(-1)).toBeUndefined();
  });

  test("restores the exact pre-deploy settings and preserves a disabled read operation", async () => {
    const originalSettings = {
      bulkUpsert: true,
      publishRecordEvents: false,
      disableGqlOperations: { create: false, update: true, delete: false, read: true },
    };
    const client = createMockClient({ existingSettings: { Order: originalSettings } });
    const planResult = createMockPlanResult({ creates: [], updates: ["Order"] });
    snapshotState.tablesByVersion = {
      0: {
        Order: snapshotTable(
          "Order",
          { status: { type: "string", required: true } },
          { bulkUpsert: true, gqlOperations: { read: false } },
        ),
      },
      1: {
        Order: snapshotTable(
          "Order",
          {
            status: { type: "string", required: true },
            requiredLater: { type: "string", required: true },
          },
          { bulkUpsert: true, gqlOperations: { read: false } },
        ),
      },
    };
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([
        {
          kind: "field_added",
          tableName: "Order",
          fieldName: "requiredLater",
          after: { type: "string", required: true },
        },
      ]),
    ]);
    vi.mocked(migrationModule.executeMigrations).mockRejectedValueOnce(new Error("script failed"));

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      /script failed/,
    );

    const writes = typeSettingWrites(client).filter(([name]) => name === "Order");
    expect(writes.length).toBeGreaterThan(2);
    for (const [, settings] of writes.slice(0, -1)) {
      expect(settings).toMatchObject({
        bulkUpsert: false,
        publishRecordEvents: false,
        disableGqlOperations: { create: true, update: true, delete: true, read: true },
      });
    }
    expect(writes.at(-1)?.[1]).toMatchObject(originalSettings);
  });

  test("keeps a table readable when its live settings do not list any disabled operation, even if the snapshot disables read", async () => {
    const client = createMockClient({
      existingSettings: {
        Order: { bulkUpsert: true, publishRecordEvents: true, disableGqlOperations: undefined },
      },
    });
    const planResult = createMockPlanResult({ creates: [], updates: ["Order"] });
    const driftedSnapshot = (fields: Parameters<typeof snapshotTable>[1]) =>
      snapshotTable("Order", fields, { bulkUpsert: true, gqlOperations: { read: false } });
    snapshotState.tablesByVersion = {
      0: { Order: driftedSnapshot({ status: { type: "string", required: true } }) },
      1: {
        Order: driftedSnapshot({
          status: { type: "string", required: true },
          requiredLater: { type: "string", required: true },
        }),
      },
    };
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([
        {
          kind: "field_added",
          tableName: "Order",
          fieldName: "requiredLater",
          after: { type: "string", required: true },
        },
      ]),
    ]);
    vi.mocked(migrationModule.executeMigrations).mockRejectedValueOnce(new Error("script failed"));

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      /script failed/,
    );

    const firstWrite = typeSettingWrites(client).find(([name]) => name === "Order");
    expect(firstWrite?.[1]).toMatchObject({
      disableGqlOperations: { create: true, update: true, delete: true, read: false },
    });
  });

  test("does not write the live read setting back over what an earlier migration in the same run committed", async () => {
    const client = createMockClient();
    const fields = {
      status: { type: "string", required: true },
      first: { type: "string", required: true },
      second: { type: "string", required: true },
    } as const;
    const final = snapshotTable("Order", fields, { gqlOperations: { read: false } });
    const planResult = createMockPlanResult({ creates: [], updates: ["Order"], local: [final] });
    snapshotState.tablesByVersion = {
      0: { Order: snapshotTable("Order", { status: fields.status }) },
      1: {
        Order: snapshotTable(
          "Order",
          { status: fields.status, first: fields.first },
          { gqlOperations: { read: false } },
        ),
      },
      2: { Order: final },
    };
    const added = (fieldName: "first" | "second"): FieldAddedChange => ({
      kind: "field_added",
      tableName: "Order",
      fieldName,
      after: { type: "string", required: true },
    });
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([added("first")], { number: 1 }),
      mkPendingMigration([added("second")], { number: 2 }),
    ]);

    await applyTailorDB(client, planResult, "create-update");

    const operations = gqlOperationWrites(client)
      .filter(([name]) => name === "Order")
      .map(([, ops]) => ops);
    expect(operations[0]).toEqual({ create: true, update: true, delete: true, read: false });
    expect(operations.slice(1, -1).length).toBeGreaterThan(1);
    expect(operations.slice(1, -1).at(-1)).toEqual({
      create: true,
      update: true,
      delete: true,
      read: true,
    });
  });

  test("does not restrict a historical table that is absent from the workspace", async () => {
    const client = createMockClient({ existingTableNames: [] });
    const planResult = createMockPlanResult({ creates: ["Current"] });
    const current = snapshotTable("Current", { value: { type: "string", required: true } });
    const historical = snapshotTable("Historical", { value: { type: "string", required: true } });
    snapshotState.tablesByVersion = {
      0: { Current: current, Historical: historical },
      1: { Current: current },
    };
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([tableRemoved(historical)]),
    ]);

    await applyTailorDB(client, planResult, "create-update");

    expect(
      vi
        .mocked(client.updateTailorDBType)
        .mock.calls.some(([request]) => request.tailordbType?.name === "Historical"),
    ).toBe(false);
  });

  test("continues restoration and preserves the migration error when one table restore fails", async () => {
    const client = createMockClient();
    const planResult = createMockPlanResult({ creates: [] });
    const order = snapshotTable("Order", { value: { type: "string", required: true } });
    const log = snapshotTable("Log", { value: { type: "string", required: true } });
    snapshotState.tablesByVersion = {
      0: { Order: order, Log: log },
      1: { Order: order, Log: log },
    };
    planResult.context.pendingMigrations = checkpoint.mockPending([mkPendingMigration([])]);
    vi.mocked(migrationModule.executeMigrations).mockRejectedValueOnce(
      new Error("original migration failure"),
    );
    vi.mocked(client.updateTailorDBType).mockImplementation(async (request) => {
      const settings = request.tailordbType?.schema?.settings;
      if (request.tailordbType?.name === "Order" && settings?.disableGqlOperations === undefined) {
        throw new Error("Order restore failed");
      }
      return {};
    });

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      /original migration failure/,
    );

    expect(
      gqlOperationWrites(client)
        .filter(([name]) => name === "Log")
        .at(-1)?.[1],
    ).toBeUndefined();
  });

  test("restores the last settled snapshot when a later migration fails", async () => {
    const client = createMockClient();
    const planResult = createMockPlanResult({ creates: [] });
    snapshotState.tablesByVersion = {
      0: { Order: snapshotTable("Order", { initial: { type: "string", required: true } }) },
      1: {
        Order: snapshotTable("Order", {
          initial: { type: "string", required: true },
          settled: { type: "string", required: true },
        }),
      },
      2: {
        Order: snapshotTable("Order", {
          initial: { type: "string", required: true },
          settled: { type: "string", required: true },
          notSettled: { type: "string", required: true },
        }),
      },
    };
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([], { number: 1 }),
      mkPendingMigration([], { number: 2 }),
    ]);
    vi.mocked(migrationModule.executeMigrations)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("second script failed"));

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      /second script failed/,
    );

    const lastOrderWrite = vi
      .mocked(client.updateTailorDBType)
      .mock.calls.map(([request]) => request)
      .filter((request) => request.tailordbType?.name === "Order")
      .at(-1);
    expect(lastOrderWrite?.tailordbType?.schema?.fields).toHaveProperty("settled");
    expect(lastOrderWrite?.tailordbType?.schema?.fields).not.toHaveProperty("notSettled");
  });

  test("restores settings from the last committed migration when a later one fails", async () => {
    const client = createMockClient({
      existingSettings: {
        Order: {
          bulkUpsert: false,
          publishRecordEvents: false,
        },
      },
    });
    const planResult = createMockPlanResult({ creates: [], updates: ["Order"] });
    const initial = snapshotTable(
      "Order",
      { value: { type: "string", required: true } },
      { bulkUpsert: false, publishEvents: false },
    );
    const committed = snapshotTable(
      "Order",
      { value: { type: "string", required: true } },
      {
        bulkUpsert: true,
        publishEvents: true,
        gqlOperations: { create: false, read: false },
      },
    );
    snapshotState.tablesByVersion = {
      0: { Order: initial },
      1: { Order: committed },
      2: { Order: committed },
    };
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([tableSettingsModified(initial, committed)], { number: 1 }),
      mkPendingMigration([], { number: 2 }),
    ]);
    vi.mocked(migrationModule.executeMigrations)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("second script failed"));

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      /second script failed/,
    );

    const finalSettings = typeSettingWrites(client)
      .filter(([name]) => name === "Order")
      .at(-1)?.[1];
    expect(finalSettings).toMatchObject({
      bulkUpsert: true,
      publishRecordEvents: true,
      disableGqlOperations: { create: true, update: false, delete: false, read: true },
    });
  });

  test("restores a table that is removed and re-added in the same run", async () => {
    const client = createMockClient();
    const planResult = createMockPlanResult({ creates: [], updates: ["Order"] });
    const order = snapshotTable("Order", { status: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { Order: order }, 1: {}, 2: { Order: order } };
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([tableRemoved(order)], { number: 1 }),
      mkPendingMigration([tableAdded(order)], { number: 2 }),
    ]);

    await applyTailorDB(client, planResult, "create-update");

    const flags = publishFlagWrites(client)
      .filter(([name]) => name === "Order")
      .map(([, flag]) => flag);
    expect(flags[0]).toBe(false);
    expect(flags.at(-1)).toBe(false);
    expect(
      gqlOperationWrites(client)
        .filter(([name]) => name === "Order")
        .at(-1)?.[1],
    ).toBeUndefined();
  });

  test("leaves publishing off for a table nothing subscribes to", async () => {
    const client = createMockClient();
    const planResult = createMockPlanResult({ creates: ["Order"] });
    const order = snapshotTable("Order", { status: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: {}, 1: { Order: order } };
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([
        tableAdded(order),
        // A required field forces a pre-phase relaxation and a post-phase
        // re-send, so the table is written more than once per migration.
        {
          kind: "field_added",
          tableName: "Order",
          fieldName: "status",
          after: { type: "string", required: true },
        },
      ]),
    ]);

    await applyTailorDB(client, planResult, "create-update");

    const flags = publishFlagWrites(client)
      .filter(([name]) => name === "Order")
      .map(([, flag]) => flag);
    expect(flags.length).toBeGreaterThan(0);
    expect(flags).not.toContain(true);
  });

  describe("maintenanceMode", () => {
    const orderTable = () => snapshotTable("Order", { status: { type: "string", required: true } });

    function mockAddedOrderMigration() {
      snapshotState.tablesByVersion = { 0: {}, 1: { Order: orderTable() } };
      return checkpoint.mockPending([
        mkPendingMigration([
          tableAdded(orderTable()),
          {
            kind: "field_added",
            tableName: "Order",
            fieldName: "status",
            after: { type: "string", required: true },
          },
        ]),
      ]);
    }

    const restricted = {
      publishRecordEvents: false,
      disableGqlOperations: { create: true, update: true, delete: true, read: false },
    };
    const released = { publishRecordEvents: true };

    test("leaves every write unrestricted when it is false", async () => {
      const client = createMockClient();
      const planResult = createMockPlanResult({
        creates: ["Order"],
        subscribedTables: ["Order"],
        maintenanceMode: false,
      });
      planResult.context.pendingMigrations = mockAddedOrderMigration();
      const progress = vi.fn<(event: DeployProgressEvent) => void>();

      const report = await withDeployProgress(progress, () =>
        applyTailorDB(client, planResult, "create-update"),
      );

      expect(report).toBeUndefined();
      expect(progress).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "maintenanceModeEnded" }),
      );

      const writes = typeSettingWrites(client).filter(([name]) => name === "Order");
      expect(writes.length).toBeGreaterThan(1);
      for (const [, settings] of writes) {
        expect(settings?.publishRecordEvents).toBe(true);
        expect(settings?.disableGqlOperations).toBeUndefined();
      }
    });

    test.each(["rollback", "restoration", "checkpoint"] as const)(
      "does not report restrictions with maintenance mode off after a %s failure",
      async (failure) => {
        using stderr = captureStderr();
        const client = createMockClient();
        const planResult = createMockPlanResult({
          creates: failure === "rollback" ? ["Order"] : [],
          subscribedTables: ["Order"],
          maintenanceMode: false,
        });
        if (failure === "rollback") {
          planResult.context.pendingMigrations = mockAddedOrderMigration();
          vi.mocked(client.deleteTailorDBType).mockRejectedValueOnce(new Error("rollback failed"));
        } else {
          snapshotState.tablesByVersion = {
            0: { Order: orderTable() },
            1: { Order: orderTable() },
          };
          planResult.context.pendingMigrations = checkpoint.mockPending([mkPendingMigration([])]);
        }
        if (failure === "checkpoint") {
          vi.mocked(migrationModule.updateMigrationLabel).mockImplementationOnce(async () => {
            checkpoint.state.number = 2;
            return true;
          });
        } else {
          vi.mocked(migrationModule.executeMigrations).mockRejectedValueOnce(
            new Error("script failed"),
          );
          if (failure === "restoration") {
            vi.mocked(client.updateTailorDBType).mockRejectedValueOnce(new Error("restore failed"));
          }
        }

        const error = await applyTailorDB(client, planResult, "create-update").catch(
          (failure: unknown) => failure,
        );
        expect(error).toBeInstanceOf(Error);
        expect(vi.mocked(migrationModule.executeMigrations)).toHaveBeenCalledWith(
          expect.objectContaining({ maintenanceMode: false }),
          expect.any(Array),
          expect.any(Map),
          expect.any(Object),
          undefined,
        );
        const restrictionClaim =
          /Still restricted|keep the restrictions|Tables that stay restricted/;
        expect(stderr.output).not.toMatch(restrictionClaim);
        expect(JSON.stringify(errorToJson(error))).not.toMatch(restrictionClaim);
      },
    );

    test("uses migration maintenance mode when the option is unset", async () => {
      const client = createMockClient();
      const planResult = createMockPlanResult({
        creates: ["Order"],
        subscribedTables: ["Order"],
        maintenanceMode: undefined,
      });
      planResult.context.pendingMigrations = mockAddedOrderMigration();
      const holdMaintenanceMode = vi.fn();

      await applyTailorDB(client, planResult, "create-update", { holdMaintenanceMode });

      expect(typeSettingWrites(client).find(([name]) => name === "Order")?.[1]).toEqual(
        expect.objectContaining(restricted),
      );
      expect(lastOrderSettings(client)).toEqual(expect.objectContaining(released));
      expect(lastOrderSettings(client)).not.toHaveProperty("disableGqlOperations");
      expect(checkpoint.state.maintenanceModeChanges).toEqual(["m0001", null]);
      expect(holdMaintenanceMode).not.toHaveBeenCalled();
    });

    test.each([
      {
        maintenanceMode: "migration",
        publishing: true,
        ends: ["until the pending migrations finish"],
      },
      { maintenanceMode: "deploy", publishing: true, ends: ["until this deploy finishes"] },
      { maintenanceMode: "migration", publishing: false, ends: [] },
      { maintenanceMode: false, publishing: true, ends: [] },
    ] as const)(
      "warns about tables whose record events it withholds: %j",
      async ({ maintenanceMode, publishing, ends }) => {
        const client = createMockClient({
          existingTableNames: ["Order", "Drift"],
          existingSettings: { Drift: { publishRecordEvents: publishing } },
        });
        const planResult = createMockPlanResult({ creates: [], maintenanceMode });
        snapshotState.tablesByVersion = { 0: { Order: orderTable() }, 1: { Order: orderTable() } };
        planResult.context.pendingMigrations = checkpoint.mockPending([mkPendingMigration([])]);

        const { warnings } = await collectWarnings(() =>
          applyTailorDB(client, planResult, "create-update", { holdMaintenanceMode: vi.fn() }),
        );

        expect(warnings).toEqual(
          ends.map((end) =>
            expect.objectContaining({
              type: "migrationRecordEventsNotPublished",
              message: expect.stringMatching(new RegExp(`${end}\\..*: Drift\\.$`)),
              context: { namespace: "test-ns", tables: ["Drift"] },
            }),
          ),
        );
      },
    );

    test("writes a checkpoint table that opts out of publishing while an executor subscribes", async () => {
      const client = createMockClient();
      const planResult = createMockPlanResult({
        creates: ["Order"],
        subscribedTables: ["Order"],
        maintenanceMode: false,
      });
      snapshotState.tablesByVersion = {
        0: {
          Order: snapshotTable(
            "Order",
            { status: { type: "string", required: true } },
            { publishEvents: false },
          ),
        },
        1: { Order: orderTable() },
      };
      planResult.context.pendingMigrations = checkpoint.mockPending([mkPendingMigration([])]);

      await applyTailorDB(client, planResult, "create-update");

      const flags = publishFlagWrites(client)
        .filter(([name]) => name === "Order")
        .map(([, flag]) => flag);
      expect(flags[0]).toBe(false);
      expect(flags.at(-1)).toBe(true);
    });

    test('"deploy" keeps the namespace restricted until the held release runs', async () => {
      const progress = vi.fn<(event: DeployProgressEvent) => void>();
      const client = createMockClient();
      const planResult = createMockPlanResult({
        creates: ["Order"],
        subscribedTables: ["Order"],
        maintenanceMode: "deploy",
      });
      planResult.context.pendingMigrations = mockAddedOrderMigration();

      const clock = vi.spyOn(performance, "now").mockReturnValue(0);
      try {
        const releases: MaintenanceModeRelease[] = [];
        const report = await withDeployProgress(progress, () =>
          applyTailorDB(client, planResult, "create-update", {
            holdMaintenanceMode: (release) => releases.push(release),
          }),
        );

        expect(report).toBeUndefined();
        expect(progress).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: "maintenanceModeEnded" }),
        );
        expect(lastOrderSettings(client)).toEqual(expect.objectContaining(restricted));
        expect(releases).toHaveLength(1);

        clock.mockReturnValue(10_000);
        vi.mocked(client.setMetadata).mockImplementationOnce(async (request) => {
          clock.mockReturnValue(30_000);
          checkpoint.state.maintenanceMode = request.labels?.["sdk-maintenance-mode"] ?? null;
          return {};
        });
        const releasedReport = await withDeployProgress(progress, () => releases[0]?.(client));

        expect(releasedReport?.maintenanceMs).toBe(10_000);
        expect(releasedReport?.phases.remainingDeploy).toBe(10_000);
        expect(progress).toHaveBeenCalledWith({
          type: "maintenanceModeEnded",
          report: releasedReport,
        });
        expect(lastOrderSettings(client)).toEqual(expect.objectContaining(released));
        expect(lastOrderSettings(client)).not.toHaveProperty("disableGqlOperations");
      } finally {
        clock.mockRestore();
      }
    });

    test.each([
      [
        "advanced",
        (_client: OperatorClient) => {
          checkpoint.state.number = 2;
        },
        /advanced concurrently to 0002/i,
      ],
      [
        "cannot be read",
        (client: OperatorClient) => {
          vi.mocked(client.getMetadata).mockRejectedValueOnce(new Error("ownership read failed"));
        },
        /^Could not verify ownership of migration checkpoint .+ before restoring table settings\. Leaving its table settings unchanged\. Reason: ownership read failed$/,
      ],
    ] as const)(
      '"deploy" keeps a namespace restricted when its checkpoint %s while held',
      async (_label, changeCheckpoint, error) => {
        const client = createMockClient();
        const planResult = createMockPlanResult({
          creates: ["Order"],
          subscribedTables: ["Order"],
          maintenanceMode: "deploy",
        });
        planResult.context.pendingMigrations = mockAddedOrderMigration();

        const releases: MaintenanceModeRelease[] = [];
        await applyTailorDB(client, planResult, "create-update", {
          holdMaintenanceMode: (release) => releases.push(release),
        });
        changeCheckpoint(client);

        await expect(releases[0]?.(client)).rejects.toThrow(error);
        expect(lastOrderSettings(client)).toEqual(expect.objectContaining(restricted));
      },
    );

    test('says to test again when a migration test cannot release a held "deploy"', async () => {
      const client = createMockClient();
      const planResult = createMockPlanResult({
        creates: ["Order"],
        subscribedTables: ["Order"],
        maintenanceMode: "deploy",
      });
      planResult.context.migrationTest = true;
      planResult.context.pendingMigrations = mockAddedOrderMigration();
      const releases: MaintenanceModeRelease[] = [];
      await applyTailorDB(client, planResult, "create-update", {
        holdMaintenanceMode: (release) => releases.push(release),
      });
      vi.mocked(client.updateTailorDBType).mockRejectedValue(new Error("write refused"));

      const error = await releases[0]?.(client).catch((failure: unknown) => failure);

      expect(errorToJson(error).error).toMatchObject({
        code: "MIGRATION_RESTORE_FAILED",
        suggestion:
          "Fix the failure and run `tailor tailordb migration test` again with the same options.",
      });
    });

    test('"migration" records its checkpoint until it lifts maintenance mode', async () => {
      const client = createMockClient();
      const planResult = createMockPlanResult({
        creates: ["Order"],
        subscribedTables: ["Order"],
        maintenanceMode: "migration",
      });
      planResult.context.pendingMigrations = mockAddedOrderMigration();

      await applyTailorDB(client, planResult, "create-update");

      expect(checkpoint.state.maintenanceModeChanges).toEqual(["m0001", null]);
    });

    test('"deploy" keeps its checkpoint recorded until the held release runs', async () => {
      const client = createMockClient();
      const planResult = createMockPlanResult({
        creates: ["Order"],
        subscribedTables: ["Order"],
        maintenanceMode: "deploy",
      });
      planResult.context.pendingMigrations = mockAddedOrderMigration();

      const releases: MaintenanceModeRelease[] = [];
      await applyTailorDB(client, planResult, "create-update", {
        holdMaintenanceMode: (release) => releases.push(release),
      });

      expect(checkpoint.state.maintenanceMode).toBe("m0001");

      await releases[0]?.(client);

      expect(checkpoint.state.maintenanceModeChanges).toEqual(["m0001", null]);
    });

    test("ends the warning with the error when the held release cannot remove its record", async () => {
      const client = createMockClient();
      const planResult = createMockPlanResult({
        creates: ["Order"],
        subscribedTables: ["Order"],
        maintenanceMode: "deploy",
      });
      planResult.context.pendingMigrations = mockAddedOrderMigration();

      const releases: MaintenanceModeRelease[] = [];
      await applyTailorDB(client, planResult, "create-update", {
        holdMaintenanceMode: (release) => releases.push(release),
      });
      vi.mocked(client.setMetadata).mockRejectedValueOnce(new Error("Token expired."));
      using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      using log = vi.spyOn(logger, "log").mockImplementation(() => {});

      const { warnings } = await collectWarnings(() => releases[0]?.(client));

      expect(warn).toHaveBeenCalledWith(
        "Namespace 'test-ns' left maintenance mode, but its record could not be removed: Token expired.",
      );
      expect(log).toHaveBeenCalledWith("A later deploy removes it.");
      expect(warnings).toEqual([
        {
          type: "migrationRecordNotRemoved",
          message:
            "Namespace 'test-ns' left maintenance mode, but its record could not be removed: Token expired.",
          suggestion: "A later deploy removes it.",
          context: {
            namespace: "test-ns",
            record: "maintenanceMode",
            error: { code: "UNEXPECTED_ERROR", message: "Token expired." },
          },
        },
      ]);
    });

    test("records the maintenance mode with every checkpoint of a namespace", async () => {
      const client = createMockClient();
      const planResult = createMockPlanResult({
        creates: ["Order"],
        subscribedTables: ["Order"],
        maintenanceMode: "migration",
      });
      snapshotState.tablesByVersion = {
        0: { Order: orderTable() },
        1: { Order: orderTable() },
        2: { Order: orderTable() },
      };
      planResult.context.pendingMigrations = checkpoint.mockPending([
        mkPendingMigration([], { number: 1 }),
        mkPendingMigration([], { number: 2 }),
      ]);

      await applyTailorDB(client, planResult, "create-update");

      expect(
        vi
          .mocked(migrationModule.updateMigrationLabel)
          .mock.calls.map(([, , , number, , recordMaintenanceMode]) => [
            number,
            recordMaintenanceMode,
          ]),
      ).toEqual([
        [1, true],
        [2, true],
      ]);
      expect(checkpoint.state.maintenanceModeChanges).toEqual(["m0001", "m0002", null]);
    });

    test("warns about and releases tables an earlier deploy left in maintenance mode when the next migration fails", async () => {
      const client = createMockClient({
        existingSettings: {
          Order: {
            bulkUpsert: false,
            publishRecordEvents: false,
            disableGqlOperations: { create: true, update: true, delete: true, read: false },
          },
        },
      });
      const planResult = createMockPlanResult({
        creates: [],
        updates: ["Order"],
        subscribedTables: ["Order"],
        maintenanceMode: "migration",
      });
      snapshotState.tablesByVersion = { 0: { Order: orderTable() }, 1: { Order: orderTable() } };
      planResult.context.pendingMigrations = mockPendingMigrations(
        [mkPendingMigration([])],
        () => ({
          number: 0,
          historyId: null,
          maintenanceModeCheckpoint: 0,
        }),
      );
      checkpoint.state.maintenanceMode = "m0000";
      vi.mocked(migrationModule.executeMigrations).mockRejectedValueOnce(
        new Error("script failed"),
      );

      const error = await collectWarnings(() =>
        applyTailorDB(client, planResult, "create-update"),
      ).catch((failure: unknown) => failure);

      expect(errorToJson(error).error).toMatchObject({
        message: expect.stringContaining("script failed"),
        context: {
          warnings: expect.arrayContaining([
            expect.objectContaining({
              type: "migrationRecordEventsNotPublished",
              context: { namespace: "test-ns", tables: ["Order"] },
            }),
          ]),
        },
      });
      expect(lastOrderSettings(client)).toEqual(expect.objectContaining(released));
      expect(lastOrderSettings(client)).not.toHaveProperty("disableGqlOperations");
    });

    test("does not record a checkpoint for a migration that failed", async () => {
      const client = createMockClient();
      const planResult = createMockPlanResult({
        creates: ["Order"],
        subscribedTables: ["Order"],
        maintenanceMode: "migration",
      });
      planResult.context.pendingMigrations = mockAddedOrderMigration();
      vi.mocked(migrationModule.executeMigrations).mockRejectedValueOnce(
        new Error("script failed"),
      );

      await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
        /script failed/,
      );

      expect(checkpoint.state.maintenanceModeChanges).toEqual([]);
    });

    test("keeps an earlier maintenance record when listing tables fails", async () => {
      const client = createMockClient({
        existingSettings: { Order: { ...restricted, bulkUpsert: false } },
      });
      const planResult = createMockPlanResult({
        creates: [],
        updates: ["Order"],
        subscribedTables: ["Order"],
        maintenanceMode: "migration",
      });
      snapshotState.tablesByVersion = { 0: { Order: orderTable() }, 1: { Order: orderTable() } };
      planResult.context.pendingMigrations = mockPendingMigrations(
        [mkPendingMigration([])],
        () => ({
          number: 0,
          historyId: null,
          maintenanceModeCheckpoint: 0,
        }),
      );
      checkpoint.state.maintenanceMode = "m0000";
      vi.mocked(client.listTailorDBTypes).mockRejectedValueOnce(new Error("table lookup failed"));

      await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
        "table lookup failed",
      );

      expect(client.listTailorDBTypes).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: "test-workspace", namespaceName: "test-ns" }),
      );
      expect(client.updateTailorDBType).not.toHaveBeenCalled();
      expect(checkpoint.state.number).toBe(0);
      expect(checkpoint.state.maintenanceMode).toBe("m0000");
      expect(checkpoint.state.maintenanceModeChanges).toEqual([]);

      await applyTailorDB(client, planResult, "create-update");

      expect(checkpoint.state.number).toBe(1);
      expect(checkpoint.state.maintenanceMode).toBeNull();
      expect(lastOrderSettings(client)).toEqual(expect.objectContaining(released));
      expect(lastOrderSettings(client)).not.toHaveProperty("disableGqlOperations");
    });

    test("clears a checkpoint an earlier deploy recorded after restoring tables", async () => {
      const client = createMockClient();
      const planResult = createMockPlanResult({
        creates: ["Order"],
        subscribedTables: ["Order"],
        maintenanceMode: "migration",
      });
      mockAddedOrderMigration();
      const pending = await migrationModule.detectPendingMigrations(
        client,
        "test-workspace",
        [],
        "/test/tailor.config.ts",
      );
      planResult.context.pendingMigrations = mockPendingMigrations(pending, () => ({
        number: 0,
        historyId: null,
        maintenanceModeCheckpoint: 0,
      }));
      checkpoint.state.maintenanceMode = "m0000";
      vi.mocked(migrationModule.executeMigrations).mockRejectedValueOnce(
        new Error("script failed"),
      );

      await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
        /script failed/,
      );

      expect(checkpoint.state.maintenanceModeChanges).toEqual([null]);
    });

    test.each([
      ['"deploy" without holding', "deploy", false],
      ['"migration" when asked to hold', "migration", true],
    ] as const)("%s releases the namespace before returning", async (_label, mode, hold) => {
      const client = createMockClient();
      const planResult = createMockPlanResult({
        creates: ["Order"],
        subscribedTables: ["Order"],
        maintenanceMode: mode,
      });
      planResult.context.pendingMigrations = mockAddedOrderMigration();
      const holdMaintenanceMode = vi.fn();

      await applyTailorDB(client, planResult, "create-update", hold ? { holdMaintenanceMode } : {});

      expect(holdMaintenanceMode).not.toHaveBeenCalled();
      expect(lastOrderSettings(client)).toEqual(expect.objectContaining(released));
      expect(lastOrderSettings(client)).not.toHaveProperty("disableGqlOperations");
    });

    test('"deploy" releases the namespace at once when a migration fails', async () => {
      const client = createMockClient({
        existingSettings: { Order: { publishRecordEvents: true } },
      });
      const planResult = createMockPlanResult({
        creates: [],
        updates: ["Order"],
        subscribedTables: ["Order"],
        maintenanceMode: "deploy",
      });
      snapshotState.tablesByVersion = { 0: { Order: orderTable() }, 1: { Order: orderTable() } };
      planResult.context.pendingMigrations = checkpoint.mockPending([
        mkPendingMigration([tableSettingsModified(orderTable())]),
      ]);
      vi.mocked(migrationModule.updateMigrationLabel).mockRejectedValueOnce(
        new Error("checkpoint update failed"),
      );

      const holdMaintenanceMode = vi.fn();
      await expect(
        applyTailorDB(client, planResult, "create-update", { holdMaintenanceMode }),
      ).rejects.toThrow(/checkpoint update failed/);

      expect(holdMaintenanceMode).not.toHaveBeenCalled();
      expect(lastOrderSettings(client)).toEqual(expect.objectContaining(released));
      expect(lastOrderSettings(client)).not.toHaveProperty("disableGqlOperations");
    });
  });
});

describe("migration flow: publishing a table that several namespaces define", () => {
  const customer = snapshotTable("Customer", { name: { type: "string", required: true } });
  const executorUsedTables = namespacedNames([{ namespace: "crm-db", name: "Customer" }]);
  const deployInput = (namespace: string): TailorDBDeployInput => ({
    namespace,
    config: { files: [] },
    types: { Customer: customer },
  });

  test.each([
    ["shop-db", false],
    ["crm-db", true],
  ])("a migration phase writes %s's Customer with publishing %s", (namespace, expected) => {
    const manifest = generateMigrationPhaseManifest(customer, namespace, {
      tailorDBInputs: [deployInput("shop-db"), deployInput("crm-db")],
      executorUsedTables,
      restricted: false,
      liveTables: undefined,
    });

    expect(manifest.schema?.settings?.publishRecordEvents).toBe(expected);
  });

  test.each([true, false])(
    "a migration phase keeps a read operation the namespace turns off, with maintenance mode %s",
    (restricted) => {
      const input = deployInput("shop-db");
      const manifest = generateMigrationPhaseManifest(customer, "shop-db", {
        tailorDBInputs: [{ ...input, config: { ...input.config, gqlOperations: { read: false } } }],
        executorUsedTables,
        restricted,
        liveTables: undefined,
      });

      expect(manifest.schema?.settings?.disableGqlOperations).toEqual({
        create: restricted,
        update: restricted,
        delete: restricted,
        read: true,
      });
    },
  );

  test.each([
    ["shop-db", false],
    ["crm-db", true],
  ])("the restore writes %s's Customer with publishing %s", (namespace, expected) => {
    const settings = resolveMigrationSnapshotSettings(
      { ...snapshotAt({ 0: { Customer: customer } }), namespace },
      deployInput(namespace),
      executorUsedTables,
    );

    expect(settings.get("Customer")?.publishRecordEvents).toBe(expected);
  });
});
