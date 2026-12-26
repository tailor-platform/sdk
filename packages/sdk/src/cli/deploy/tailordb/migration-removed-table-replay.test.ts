/**
 * Replaying a migration history into a workspace without a checkpoint must put
 * the workspace in the state of the baseline snapshot before the first script
 * runs, including every table a later migration removes or renames away. The
 * deploy plan holds no entry for such a table (the workspace lacks it and the
 * final schema omits it), so the migration that removes it deletes it itself.
 * Likewise, a table a pending migration adds and a later one removes exists from
 * the adding migration's script until the removing migration's checkpoint.
 */

import { describe, test, expect, vi, beforeEach } from "vitest";
import { CLIError } from "#/cli/errors/errors";
import { collectWarnings } from "#/cli/errors/warnings";
import { reconstructSnapshotFromMigrations } from "#/cli/tailordb/migrate/snapshot";
import { protoGqlPermission } from "#/cli/tailordb/migrate/snapshot-manifest";
import { namespacedNames } from "#/cli/tailordb/publish-events";
import * as migrationModule from "./migration";
import {
  createPlanResult,
  createRemoteCheckpoint,
  deleteOrders,
  gqlPermissionDeletion,
  gqlPermissionEntry,
  mkPendingMigration,
  mockPendingMigrations,
  type RemoteCheckpoint,
  snapshotAt,
  snapshotTable,
  type SnapshotTablesByVersion,
  tableAdded,
  tableRemoved,
  tailordbTypeWrites,
  typeDeletion,
  typeEntry,
  typeUnchanged,
} from "./test-helpers/migration-apply";
import { applyTailorDB } from "./index";
import type { OperatorClient } from "#/cli/platform/client";
import type { DiffChange } from "#/cli/tailordb/migrate/diff-calculator";

vi.mock("./migration", async (importOriginal) => ({
  ...(await importOriginal()),
  detectPendingMigrations: vi.fn(),
  executeMigrations: vi.fn().mockResolvedValue(undefined),
  updateMigrationLabel: vi.fn(),
}));

vi.mock("./migration-workflow", async (importOriginal) => ({
  ...(await importOriginal()),
  removeMigrationWorkflowResources: vi.fn().mockResolvedValue(undefined),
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

const snapshotState = { tablesByVersion: {} as SnapshotTablesByVersion };

const NAMESPACE = "test-ns";
const nameField = { name: { type: "string", required: true } } as const;
const allowAll = [{ conditions: [], actions: ["all"], permit: "allow" }] as const;

describe("migration flow: replaying a history that removes tables", () => {
  let checkpoint: RemoteCheckpoint;

  beforeEach(() => {
    snapshotState.tablesByVersion = {};
    checkpoint = createRemoteCheckpoint(null);
    vi.mocked(migrationModule.updateMigrationLabel).mockImplementation(checkpoint.record);
    vi.mocked(reconstructSnapshotFromMigrations).mockImplementation((_migrationsDir, maxVersion) =>
      snapshotAt(snapshotState.tablesByVersion, maxVersion),
    );
  });

  function createOrdersOf(client: OperatorClient, tableName: string) {
    const mock = vi.mocked(client.createTailorDBType).mock;
    return mock.calls.flatMap((call, index) =>
      (call[0] as { tailordbType?: { name?: string } }).tailordbType?.name === tableName
        ? [mock.invocationCallOrder[index]!]
        : [],
    );
  }

  function permissionCreateOrdersOf(client: OperatorClient, tableName: string) {
    const mock = vi.mocked(client.createTailorDBGQLPermission).mock;
    return mock.invocationCallOrder.filter(
      (_order, index) => mock.calls[index]?.[0].typeName === tableName,
    );
  }

  function firstScriptOrder() {
    return vi.mocked(migrationModule.executeMigrations).mock.invocationCallOrder[0]!;
  }

  function checkpointOrder(number: number) {
    const mock = vi.mocked(migrationModule.updateMigrationLabel).mock;
    const index = mock.calls.findIndex((call) => call[3] === number);
    return mock.invocationCallOrder[index]!;
  }

  function scriptOrder(number: number) {
    const mock = vi.mocked(migrationModule.executeMigrations).mock;
    const index = mock.calls.findIndex((call) => call[1].some((m) => m.number === number));
    return mock.invocationCallOrder[index]!;
  }

  function startAtCheckpoint(number: number) {
    checkpoint = createRemoteCheckpoint(number);
    vi.mocked(migrationModule.updateMigrationLabel).mockImplementation(checkpoint.record);
  }

  const item = snapshotTable("Item", nameField);
  const archive = { ...snapshotTable("Archive", nameField), permissions: { gql: allowAll } };

  function addAndRemoveArchive(options?: Parameters<typeof createPlanResult>[0]) {
    snapshotState.tablesByVersion = {
      0: { Item: item },
      1: { Item: item, Archive: archive },
      2: { Item: item },
    };
    startAtCheckpoint(0);
    const planResult = createPlanResult(options);
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([tableAdded(archive)]),
      mkPendingMigration([tableRemoved(archive)], { number: 2, hasScript: false }),
    ]);
    return planResult;
  }

  test("creates a baseline table that a later migration removes before the first script, and deletes it once after the removing migration's checkpoint", async () => {
    const tableA = snapshotTable("A", nameField);
    const tableB = snapshotTable("B", { aId: { type: "uuid", required: true } });
    const tableC = snapshotTable("C", { source: { type: "string", required: false } });
    const requiredC = snapshotTable("C", { source: { type: "string", required: true } });
    snapshotState.tablesByVersion = {
      0: { A: tableA, B: tableB, C: tableC },
      1: { A: tableA, B: tableB, C: requiredC },
      2: { B: tableB, C: requiredC },
    };
    const planResult = createPlanResult({
      type: { creates: [typeEntry("B"), typeEntry("C")] },
    });
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([
        {
          kind: "field_modified",
          tableName: "C",
          fieldName: "source",
          before: { type: "string", required: false },
          after: { type: "string", required: true },
        },
      ]),
      mkPendingMigration([tableRemoved(tableA)], { number: 2, hasScript: false }),
    ]);
    const client = checkpoint.createMockClient();

    await applyTailorDB(client, planResult, "create-update");

    const created = createOrdersOf(client, "A");
    expect(created).toHaveLength(1);
    expect(created[0]).toBeLessThan(firstScriptOrder());
    const { table } = deleteOrders(client, NAMESPACE, "A");
    expect(table).toHaveLength(1);
    expect(table[0]).toBeGreaterThan(checkpointOrder(2));
  });

  test("creates the GraphQL permission of a baseline table it creates for a later removal, and deletes the permission before the table", async () => {
    const tableA = { ...snapshotTable("A", nameField), permissions: { gql: allowAll } };
    const tableC = snapshotTable("C", nameField);
    snapshotState.tablesByVersion = {
      0: { A: tableA, C: tableC },
      1: { A: tableA, C: tableC },
      2: { C: tableC },
    };
    const planResult = createPlanResult({
      type: { creates: [typeEntry("C")] },
      local: [tableC],
    });
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([]),
      mkPendingMigration([tableRemoved(tableA)], { number: 2, hasScript: false }),
    ]);
    const client = checkpoint.createMockClient();

    await applyTailorDB(client, planResult, "create-update");

    const created = createOrdersOf(client, "A");
    const permissionCreates = permissionCreateOrdersOf(client, "A");
    expect(permissionCreates).toHaveLength(1);
    expect(permissionCreates[0]).toBeGreaterThan(created[0]!);
    expect(permissionCreates[0]).toBeLessThan(firstScriptOrder());
    const { table, permission } = deleteOrders(client, NAMESPACE, "A");
    expect(permission).toHaveLength(1);
    expect(permission[0]).toBeGreaterThan(checkpointOrder(2));
    expect(permission[0]).toBeLessThan(table[0]!);
  });

  test("creates the GraphQL permission of a baseline table the local definitions keep and a pending migration removes, and creates the plan's permission again at the re-add", async () => {
    const tableA = { ...snapshotTable("A", nameField), permissions: { gql: allowAll } };
    const tableC = snapshotTable("C", nameField);
    snapshotState.tablesByVersion = {
      0: { A: tableA, C: tableC },
      1: { C: tableC },
      2: { A: tableA, C: tableC },
    };
    const planResult = createPlanResult({
      type: { creates: [typeEntry("A"), typeEntry("C")] },
      gqlPermission: { creates: [gqlPermissionEntry("A")] },
      local: [tableA, tableC],
    });
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([tableRemoved(tableA)]),
      mkPendingMigration([tableAdded(tableA)], { number: 2, hasScript: false }),
    ]);
    const client = checkpoint.createMockClient();

    await applyTailorDB(client, planResult, "create-update");

    const created = createOrdersOf(client, "A");
    const permissionCreates = permissionCreateOrdersOf(client, "A");
    expect(created).toHaveLength(2);
    expect(permissionCreates).toHaveLength(2);
    expect(permissionCreates[0]).toBeGreaterThan(created[0]!);
    expect(permissionCreates[0]).toBeLessThan(firstScriptOrder());
    const { table, permission } = deleteOrders(client, NAMESPACE, "A");
    expect(permission).toHaveLength(1);
    expect(permission[0]).toBeGreaterThan(checkpointOrder(1));
    expect(permission[0]).toBeLessThan(table[0]!);
    expect(created[1]).toBeGreaterThan(table[0]!);
    expect(permissionCreates[1]).toBeGreaterThan(created[1]!);
    const permissionRequests = vi.mocked(client.createTailorDBGQLPermission).mock.calls;
    expect(permissionRequests[0]?.[0].permission).toEqual(protoGqlPermission(allowAll));
    expect(permissionRequests[1]?.[0]).toEqual(gqlPermissionEntry("A").request);
  });

  test("creates the plan's GraphQL permission, not the checkpoint's, for a baseline table no pending migration removes", async () => {
    const tableA = { ...snapshotTable("A", nameField), permissions: { gql: allowAll } };
    snapshotState.tablesByVersion = { 0: { A: tableA }, 1: { A: tableA } };
    const planResult = createPlanResult({
      type: { creates: [typeEntry("A")] },
      gqlPermission: { creates: [gqlPermissionEntry("A")] },
      local: [tableA],
    });
    planResult.context.pendingMigrations = checkpoint.mockPending([mkPendingMigration([])]);
    const client = checkpoint.createMockClient();

    await applyTailorDB(client, planResult, "create-update");

    expect(vi.mocked(client.createTailorDBGQLPermission).mock.calls).toEqual([
      [gqlPermissionEntry("A").request],
    ]);
  });

  describe("a baseline table it created, when the first migration fails", () => {
    const tableA = { ...snapshotTable("A", nameField), permissions: { gql: allowAll } };
    const checkpointPermission = {
      workspaceId: "test-workspace",
      namespaceName: NAMESPACE,
      typeName: "A",
      permission: protoGqlPermission(allowAll),
    };

    function planCreatingA(changes: DiffChange[]) {
      snapshotState.tablesByVersion = { 0: { A: tableA }, 1: { A: tableA } };
      const planResult = createPlanResult({
        type: { creates: [typeEntry("A")] },
        gqlPermission: { creates: [gqlPermissionEntry("A")] },
        local: [tableA],
      });
      planResult.context.pendingMigrations = checkpoint.mockPending([
        mkPendingMigration(changes, { hasScript: true }),
      ]);
      return planResult;
    }

    test("returns to the checkpoint's GraphQL permission instead of deleting the plan's", async () => {
      const planResult = planCreatingA([]);
      vi.mocked(migrationModule.executeMigrations).mockRejectedValueOnce(
        new Error("migration failed"),
      );
      const client = checkpoint.createMockClient();

      await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
        "migration failed",
      );

      expect(vi.mocked(client.createTailorDBGQLPermission).mock.calls).toEqual([
        [gqlPermissionEntry("A").request],
      ]);
      expect(vi.mocked(client.updateTailorDBGQLPermission).mock.calls).toEqual([
        [checkpointPermission],
      ]);
      expect(client.deleteTailorDBGQLPermission).not.toHaveBeenCalled();
      expect(client.deleteTailorDBType).not.toHaveBeenCalled();
    });

    test("creates the checkpoint's GraphQL permission when the migration fails before the plan's is written", async () => {
      const planResult = planCreatingA([
        {
          kind: "field_modified",
          tableName: "A",
          fieldName: "name",
          before: { type: "string", required: true },
          after: { type: "string", required: true },
        },
      ]);
      const client = checkpoint.createMockClient();
      vi.mocked(client.updateTailorDBType).mockRejectedValueOnce(new Error("pre-phase failed"));

      await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
        "pre-phase failed",
      );

      expect(vi.mocked(client.createTailorDBGQLPermission).mock.calls).toEqual([
        [checkpointPermission],
      ]);
      expect(client.deleteTailorDBGQLPermission).not.toHaveBeenCalled();
    });
  });

  test("creates the plan's GraphQL permission before the first script for a baseline table whose permission the first migration changes and a later one removes", async () => {
    const before = { ...snapshotTable("A", nameField), permissions: { gql: allowAll } };
    const after = { ...snapshotTable("A", nameField), permissions: { gql: [] } };
    snapshotState.tablesByVersion = { 0: { A: before }, 1: { A: after }, 2: {}, 3: { A: after } };
    const planResult = createPlanResult({
      type: { creates: [typeEntry("A")] },
      gqlPermission: { creates: [gqlPermissionEntry("A")] },
      local: [after],
    });
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([
        {
          kind: "permission_modified",
          tableName: "A",
          before: { gqlPermission: before.permissions.gql },
          after: { gqlPermission: after.permissions.gql },
        },
      ]),
      mkPendingMigration([tableRemoved(after)], { number: 2, hasScript: false }),
      mkPendingMigration([tableAdded(after)], { number: 3, hasScript: false }),
    ]);
    const client = checkpoint.createMockClient();

    await applyTailorDB(client, planResult, "create-update");

    const permissionCreates = permissionCreateOrdersOf(client, "A");
    expect(permissionCreates[0]).toBeLessThan(scriptOrder(1));
    expect(vi.mocked(client.createTailorDBGQLPermission).mock.calls[0]?.[0]).toEqual(
      gqlPermissionEntry("A").request,
    );
  });

  test("creates a table that a later migration removes and re-adds, deletes it at the removal, and creates it again at the re-add", async () => {
    const audit = snapshotTable("Audit", nameField);
    const draft = snapshotTable("Draft", nameField);
    snapshotState.tablesByVersion = {
      0: { Audit: audit, Draft: draft },
      1: { Audit: audit, Draft: draft },
      2: { Audit: audit },
      3: { Audit: audit, Draft: draft },
    };
    const planResult = createPlanResult({
      type: { creates: [typeEntry("Draft"), typeEntry("Audit")] },
    });
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([]),
      mkPendingMigration([tableRemoved(draft)], { number: 2, hasScript: false }),
      mkPendingMigration([tableAdded(draft)], { number: 3, hasScript: false }),
    ]);
    const client = checkpoint.createMockClient();

    await applyTailorDB(client, planResult, "create-update");

    const [baselineCreate, reAddCreate] = createOrdersOf(client, "Draft");
    expect(createOrdersOf(client, "Draft")).toHaveLength(2);
    expect(baselineCreate).toBeLessThan(firstScriptOrder());
    const { table } = deleteOrders(client, NAMESPACE, "Draft");
    expect(table).toHaveLength(1);
    expect(table[0]).toBeGreaterThan(checkpointOrder(2));
    expect(table[0]).toBeLessThan(reAddCreate!);
  });

  test("deletes a table at each removal when a later migration removes and re-adds it twice", async () => {
    const audit = snapshotTable("Audit", nameField);
    const draft = snapshotTable("Draft", nameField);
    snapshotState.tablesByVersion = {
      0: { Audit: audit, Draft: draft },
      1: { Audit: audit, Draft: draft },
      2: { Audit: audit },
      3: { Audit: audit, Draft: draft },
      4: { Audit: audit },
      5: { Audit: audit, Draft: draft },
    };
    const planResult = createPlanResult({
      type: { creates: [typeEntry("Draft"), typeEntry("Audit")] },
    });
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([]),
      mkPendingMigration([tableRemoved(draft)], {
        number: 2,
        hasScript: false,
      }),
      mkPendingMigration([tableAdded(draft)], {
        number: 3,
        hasScript: false,
      }),
      mkPendingMigration([tableRemoved(draft)], {
        number: 4,
        hasScript: false,
      }),
      mkPendingMigration([tableAdded(draft)], {
        number: 5,
        hasScript: false,
      }),
    ]);
    const client = checkpoint.createMockClient();

    await applyTailorDB(client, planResult, "create-update");

    expect(createOrdersOf(client, "Draft")).toHaveLength(3);
    expect(deleteOrders(client, NAMESPACE, "Draft").table).toHaveLength(2);
  });

  test("applies a migration's schema change to a baseline table a later migration removes, before and after that migration's script", async () => {
    const before = snapshotTable("A", nameField);
    const after = snapshotTable("A", { ...nameField, source: { type: "string", required: true } });
    const tableC = snapshotTable("C", nameField);
    snapshotState.tablesByVersion = {
      0: { A: before, C: tableC },
      1: { A: after, C: tableC },
      2: { C: tableC },
    };
    const planResult = createPlanResult({ type: { creates: [typeEntry("C")] }, local: [tableC] });
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([
        {
          kind: "field_added",
          tableName: "A",
          fieldName: "source",
          after: { type: "string", required: true },
        },
      ]),
      mkPendingMigration([tableRemoved(after)], { number: 2, hasScript: false }),
    ]);
    const client = checkpoint.createMockClient();

    await applyTailorDB(client, planResult, "create-update");

    const mock = vi.mocked(client.updateTailorDBType).mock;
    const withSource = mock.invocationCallOrder.filter((_order, index) => {
      const type = mock.calls[index]?.[0].tailordbType;
      return type?.name === "A" && type.schema?.fields?.source !== undefined;
    });
    expect(withSource).toHaveLength(2);
    expect(withSource[0]).toBeLessThan(firstScriptOrder());
    expect(withSource[1]).toBeGreaterThan(firstScriptOrder());
  });

  test("creates a table the plan deletes again where a pending migration adds it back after an earlier one deleted it, and deletes it at the next removal", async () => {
    const tableA = { ...snapshotTable("A", nameField), permissions: { gql: allowAll } };
    snapshotState.tablesByVersion = { 0: { A: tableA }, 1: {}, 2: { A: tableA }, 3: {} };
    const planResult = createPlanResult({
      type: { deletes: [typeDeletion("A")] },
      gqlPermission: { deletes: [gqlPermissionDeletion("A")] },
      local: [],
    });
    startAtCheckpoint(0);
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([tableRemoved(tableA)], { number: 1, hasScript: false }),
      mkPendingMigration([tableAdded(tableA)], { number: 2 }),
      mkPendingMigration([tableRemoved(tableA)], { number: 3, hasScript: false }),
    ]);
    const client = checkpoint.createMockClient({
      listTailorDBTypes: { tailordbTypes: [{ name: "A" }] },
    });

    await applyTailorDB(client, planResult, "create-update");

    const created = createOrdersOf(client, "A");
    expect(created).toHaveLength(1);
    const { table, permission } = deleteOrders(client, NAMESPACE, "A");
    expect(table).toHaveLength(2);
    expect(permissionCreateOrdersOf(client, "A")).toHaveLength(1);
    expect(permission).toHaveLength(2);
    expect(permission[1]).toBeGreaterThan(checkpointOrder(3));
    expect(permission[1]).toBeLessThan(table[1]!);
    expect(created[0]).toBeGreaterThan(table[0]!);
    expect(created[0]).toBeLessThan(scriptOrder(2));
    expect(table[1]).toBeGreaterThan(checkpointOrder(3));
    const updates = vi.mocked(client.updateTailorDBType).mock;
    const updatesOfA = updates.invocationCallOrder.filter(
      (_order, index) => updates.calls[index]?.[0].tailordbType?.name === "A",
    );
    expect(updatesOfA.filter((order) => order > table[0]!)).toHaveLength(0);
  });

  test("creates a table that a pending migration adds and a later one removes before the adding migration's script, and deletes it after the removing migration's checkpoint", async () => {
    const planResult = addAndRemoveArchive({ local: [item] });
    const client = checkpoint.createMockClient({
      listTailorDBTypes: { tailordbTypes: [{ name: "Item" }] },
    });

    await applyTailorDB(client, planResult, "create-update");

    const created = createOrdersOf(client, "Archive");
    expect(created).toHaveLength(1);
    expect(created[0]).toBeLessThan(scriptOrder(1));
    expect(client.createTailorDBType).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "test-workspace",
        namespaceName: NAMESPACE,
        tailordbType: expect.objectContaining({ name: "Archive" }),
      }),
    );
    const permissionCreates = permissionCreateOrdersOf(client, "Archive");
    expect(permissionCreates).toHaveLength(1);
    expect(permissionCreates[0]).toBeGreaterThan(created[0]!);
    expect(permissionCreates[0]).toBeLessThan(scriptOrder(1));
    expect(client.createTailorDBGQLPermission).toHaveBeenCalledWith({
      workspaceId: "test-workspace",
      namespaceName: NAMESPACE,
      typeName: "Archive",
      permission: protoGqlPermission(allowAll),
    });
    const { table, permission } = deleteOrders(client, NAMESPACE, "Archive");
    expect(table).toHaveLength(1);
    expect(table[0]).toBeGreaterThan(checkpointOrder(2));
    expect(permission).toHaveLength(1);
    expect(permission[0]).toBeLessThan(table[0]!);
  });

  test("does not create a table that only pending migrations define in a namespace without local definitions", async () => {
    const planResult = addAndRemoveArchive();
    const client = checkpoint.createMockClient({
      listTailorDBTypes: { tailordbTypes: [{ name: "Item" }] },
    });

    await applyTailorDB(client, planResult, "create-update");

    expect(createOrdersOf(client, "Archive")).toHaveLength(0);
  });

  test("deletes the table a failed migration added for its script when it rolls the migration back", async () => {
    const planResult = addAndRemoveArchive({ local: [item] });
    vi.mocked(migrationModule.executeMigrations).mockRejectedValueOnce(new Error("script failed"));
    const client = checkpoint.createMockClient({
      listTailorDBTypes: { tailordbTypes: [{ name: "Item" }] },
    });

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      "script failed",
    );

    expect(createOrdersOf(client, "Archive")).toHaveLength(1);
    const { table } = deleteOrders(client, NAMESPACE, "Archive");
    expect(table).toHaveLength(1);
    expect(table[0]).toBeGreaterThan(scriptOrder(1));
    expect(checkpoint.state.number).toBe(0);
  });

  test("creates the table a pending migration renames a table to and a later one renames it away, before the first rename's script", async () => {
    const oldTable = snapshotTable("Old", nameField);
    const midTable = snapshotTable("Mid", nameField);
    const newTable = snapshotTable("New", nameField);
    snapshotState.tablesByVersion = {
      0: { Old: oldTable },
      1: { Mid: midTable },
      2: { New: newTable },
    };
    startAtCheckpoint(0);
    const planResult = createPlanResult({
      type: { creates: [typeEntry("New")], deletes: [typeDeletion("Old")] },
      local: [newTable],
    });
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([
        {
          kind: "table_renamed",
          tableName: "Mid",
          previousTableName: "Old",
          before: oldTable,
          after: midTable,
        },
      ]),
      mkPendingMigration(
        [
          {
            kind: "table_renamed",
            tableName: "New",
            previousTableName: "Mid",
            before: midTable,
            after: newTable,
          },
        ],
        { number: 2 },
      ),
    ]);
    const client = checkpoint.createMockClient({
      listTailorDBTypes: { tailordbTypes: [{ name: "Old" }] },
    });

    await applyTailorDB(client, planResult, "create-update");

    const created = createOrdersOf(client, "Mid");
    expect(created).toHaveLength(1);
    expect(created[0]).toBeLessThan(scriptOrder(1));
    const { table } = deleteOrders(client, NAMESPACE, "Mid");
    expect(table).toHaveLength(1);
    expect(table[0]).toBeGreaterThan(checkpointOrder(2));
  });

  test("creates a baseline table again where a pending migration adds it back after the replay deleted it, when the final schema lacks it", async () => {
    const audit = snapshotTable("Audit", nameField);
    const draft = snapshotTable("Draft", nameField);
    snapshotState.tablesByVersion = {
      0: { Audit: audit, Draft: draft },
      1: { Audit: audit },
      2: { Audit: audit, Draft: draft },
      3: { Audit: audit },
    };
    const planResult = createPlanResult({
      type: { creates: [typeEntry("Audit")] },
      local: [audit],
    });
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([tableRemoved(draft)], { hasScript: false }),
      mkPendingMigration([tableAdded(draft)], { number: 2 }),
      mkPendingMigration([tableRemoved(draft)], { number: 3, hasScript: false }),
    ]);
    const client = checkpoint.createMockClient();

    await applyTailorDB(client, planResult, "create-update");

    const created = createOrdersOf(client, "Draft");
    expect(created).toHaveLength(2);
    const { table } = deleteOrders(client, NAMESPACE, "Draft");
    expect(table).toHaveLength(2);
    expect(created[1]).toBeGreaterThan(table[0]!);
    expect(created[1]).toBeLessThan(scriptOrder(2));
    expect(table[1]).toBeGreaterThan(checkpointOrder(3));
  });

  test("does not create a table a pending migration adds that the workspace already has", async () => {
    const planResult = addAndRemoveArchive({
      type: { deletes: [typeDeletion("Archive")] },
      local: [item],
    });
    const client = checkpoint.createMockClient({
      listTailorDBTypes: { tailordbTypes: [{ name: "Item" }, { name: "Archive" }] },
    });

    await applyTailorDB(client, planResult, "create-update");

    expect(createOrdersOf(client, "Archive")).toHaveLength(0);
    expect(deleteOrders(client, NAMESPACE, "Archive").table).toHaveLength(1);
  });

  test.for([
    { outcome: "succeeds", failure: undefined, checkpointNumber: 2 },
    { outcome: "fails", failure: new Error("script failed"), checkpointNumber: 1 },
  ])(
    "leaves protected tables alone when the migration that removes one $outcome after an earlier one committed",
    async ({ failure, checkpointNumber }) => {
      const itemWithNote = snapshotTable("Item", {
        ...nameField,
        note: { type: "string", required: false },
      });
      const addNote: DiffChange = {
        kind: "field_added",
        tableName: "Item",
        fieldName: "note",
        after: { type: "string", required: false },
      };
      snapshotState.tablesByVersion = {
        0: { Item: item, Archive: archive },
        1: { Item: itemWithNote, Archive: archive },
        2: { Item: itemWithNote },
      };
      startAtCheckpoint(0);
      const planResult = createPlanResult({
        type: { unchanged: [typeUnchanged("Item")] },
        local: [itemWithNote],
      });
      planResult.context.pendingMigrations = checkpoint.mockPending([
        mkPendingMigration([addNote], { hasScript: false }),
        mkPendingMigration([tableRemoved(archive)], { number: 2 }),
      ]);
      if (failure) vi.mocked(migrationModule.executeMigrations).mockRejectedValueOnce(failure);
      const client = checkpoint.createMockClient({
        listTailorDBTypes: {
          tailordbTypes: ["Item", "Archive", "External"].map((name) => ({ name, schema: {} })),
        },
      });

      const [applied] = await Promise.allSettled([
        applyTailorDB(client, planResult, "create-update", {
          keptTables: namespacedNames(
            ["Archive", "External"].map((name) => ({ namespace: NAMESPACE, name })),
          ),
        }),
      ]);

      expect(applied.status).toBe(failure ? "rejected" : "fulfilled");
      expect(checkpoint.state.number).toBe(checkpointNumber);
      expect(new Set(tailordbTypeWrites(client).map(({ name }) => name))).toEqual(
        new Set(["Item"]),
      );
      expect(deleteOrders(client, NAMESPACE, "Archive")).toEqual({ table: [], permission: [] });
    },
  );

  test.for([
    { outcome: "rolls back", rollbackOnFailure: true, stillRestricted: [] },
    { outcome: "stays in progress", rollbackOnFailure: false, stillRestricted: ["Item"] },
  ])(
    "leaves a protected table alone when a resumed migration that removes it $outcome",
    async ({ rollbackOnFailure, stillRestricted }) => {
      snapshotState.tablesByVersion = { 0: { Item: item, Archive: archive }, 1: { Item: item } };
      startAtCheckpoint(0);
      const planResult = createPlanResult({
        type: { unchanged: [typeUnchanged("Item")] },
        local: [item],
      });
      planResult.context.pendingMigrations = mockPendingMigrations(
        [
          {
            ...mkPendingMigration([tableRemoved(archive)]),
            scriptForm: {
              kind: "steps",
              order: ["backfill"],
              ...(rollbackOnFailure && { rollbackOnFailure }),
            },
          },
        ],
        () => ({
          number: 0,
          historyId: null,
          inProgress: { number: 1, executionId: "exec-1", kind: "steps" },
        }),
      );
      vi.mocked(migrationModule.executeMigrations).mockRejectedValueOnce(
        CLIError({
          code: "MIGRATION_PARTIALLY_APPLIED",
          message: "failed at backfill",
          context: { completedSteps: [], failedSteps: ["backfill"], runEnded: true },
        }),
      );
      const client = checkpoint.createMockClient({
        listTailorDBTypes: {
          tailordbTypes: ["Item", "Archive"].map((name) => ({ name, schema: {} })),
        },
      });

      const { warnings } = await collectWarnings(() =>
        expect(
          applyTailorDB(client, planResult, "create-update", {
            keptTables: namespacedNames([{ namespace: NAMESPACE, name: "Archive" }]),
          }),
        ).rejects.toThrow("failed at backfill"),
      );

      expect(tailordbTypeWrites(client).map(({ name }) => name)).not.toContain("Archive");
      expect(
        warnings.flatMap((warning) =>
          warning.type === "migrationPartiallyApplied"
            ? warning.context.restrictedTables.flatMap(({ tables }) => tables)
            : [],
        ),
      ).toEqual(stillRestricted);
    },
  );

  test("does not create a table a pending migration adds that the last pending migration keeps while the local definitions lack it, since no migration deletes it again", async () => {
    snapshotState.tablesByVersion = { 0: { Item: item }, 1: { Item: item, Archive: archive } };
    startAtCheckpoint(0);
    const planResult = createPlanResult({ local: [item] });
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([tableAdded(archive)], {
        hasScript: false,
      }),
    ]);
    const client = checkpoint.createMockClient({
      listTailorDBTypes: { tailordbTypes: [{ name: "Item" }] },
    });

    await applyTailorDB(client, planResult, "create-update");

    expect(createOrdersOf(client, "Archive")).toHaveLength(0);
  });

  test("applies a migration's schema change to a table the workspace has and the plan deletes", async () => {
    const before = snapshotTable("A", nameField);
    const after = snapshotTable("A", { ...nameField, source: { type: "string", required: true } });
    snapshotState.tablesByVersion = { 0: { A: before }, 1: { A: after }, 2: {} };
    const planResult = createPlanResult({
      type: {
        deletes: [
          {
            name: "A",
            request: {
              workspaceId: "test-workspace",
              namespaceName: NAMESPACE,
              tailordbTypeName: "A",
            },
          },
        ],
      },
    });
    startAtCheckpoint(0);
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([
        {
          kind: "field_added",
          tableName: "A",
          fieldName: "source",
          after: { type: "string", required: true },
        },
      ]),
      mkPendingMigration([tableRemoved(after)], { number: 2, hasScript: false }),
    ]);
    const client = checkpoint.createMockClient({
      listTailorDBTypes: { tailordbTypes: [{ name: "A" }] },
    });

    await applyTailorDB(client, planResult, "create-update");

    const mock = vi.mocked(client.updateTailorDBType).mock;
    const withSource = mock.invocationCallOrder.filter((_order, index) => {
      const type = mock.calls[index]?.[0].tailordbType;
      return type?.name === "A" && type.schema?.fields?.source !== undefined;
    });
    expect(withSource).toHaveLength(2);
    expect(deleteOrders(client, NAMESPACE, "A").table).toHaveLength(1);
  });

  test("creates a baseline table that a later migration renames away, and deletes it after the renaming migration's checkpoint", async () => {
    const oldTable = snapshotTable("Old", nameField);
    const newTable = snapshotTable("New", nameField);
    snapshotState.tablesByVersion = {
      0: { Old: oldTable },
      1: { Old: oldTable },
      2: { New: newTable },
    };
    const planResult = createPlanResult({ type: { creates: [typeEntry("New")] } });
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([]),
      mkPendingMigration(
        [
          {
            kind: "table_renamed",
            tableName: "New",
            previousTableName: "Old",
            before: oldTable,
            after: newTable,
          },
        ],
        { number: 2 },
      ),
    ]);
    const client = checkpoint.createMockClient();

    await applyTailorDB(client, planResult, "create-update");

    const created = createOrdersOf(client, "Old");
    expect(created).toHaveLength(1);
    expect(created[0]).toBeLessThan(firstScriptOrder());
    const { table } = deleteOrders(client, NAMESPACE, "Old");
    expect(table).toHaveLength(1);
    expect(table[0]).toBeGreaterThan(checkpointOrder(2));
  });

  test("deletes the GraphQL permission of a table it deletes at the removal, and applies it again at the re-add", async () => {
    const audit = snapshotTable("Audit", nameField);
    const draft = snapshotTable("Draft", nameField);
    snapshotState.tablesByVersion = {
      0: { Audit: audit, Draft: draft },
      1: { Audit: audit, Draft: draft },
      2: { Audit: audit },
      3: { Audit: audit, Draft: draft },
    };
    const planResult = createPlanResult({
      type: { creates: [typeEntry("Draft"), typeEntry("Audit")] },
      gqlPermission: { creates: [gqlPermissionEntry("Draft")] },
    });
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([]),
      mkPendingMigration([tableRemoved(draft)], { number: 2, hasScript: false }),
      mkPendingMigration([tableAdded(draft)], { number: 3, hasScript: false }),
    ]);
    const client = checkpoint.createMockClient();

    await applyTailorDB(client, planResult, "create-update");

    const permissionCreates = permissionCreateOrdersOf(client, "Draft");
    expect(permissionCreates).toHaveLength(2);
    const { table, permission } = deleteOrders(client, NAMESPACE, "Draft");
    expect(permission).toHaveLength(1);
    expect(permission[0]).toBeLessThan(table[0]!);
    expect(permissionCreates[1]).toBeGreaterThan(table[0]!);
  });

  test("applies the GraphQL permission again for a table the replay removed and the local definitions recreate", async () => {
    const audit = snapshotTable("Audit", nameField);
    const draft = snapshotTable("Draft", nameField);
    snapshotState.tablesByVersion = {
      0: { Audit: audit, Draft: draft },
      1: { Audit: audit, Draft: draft },
      2: { Audit: audit },
    };
    const planResult = createPlanResult({
      type: { creates: [typeEntry("Draft"), typeEntry("Audit")] },
      gqlPermission: { creates: [gqlPermissionEntry("Draft")] },
    });
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([]),
      mkPendingMigration([tableRemoved(draft)], { number: 2, hasScript: false }),
    ]);
    const client = checkpoint.createMockClient();

    await applyTailorDB(client, planResult, "create-update");

    const permissionCreates = permissionCreateOrdersOf(client, "Draft");
    const { table } = deleteOrders(client, NAMESPACE, "Draft");
    expect(table).toHaveLength(1);
    expect(permissionCreates).toHaveLength(2);
    expect(permissionCreates[1]).toBeGreaterThan(table[0]!);
  });

  test("does not create or delete a table the workspace already has when a later migration removes it", async () => {
    const tableA = snapshotTable("A", nameField);
    snapshotState.tablesByVersion = { 0: { A: tableA }, 1: { A: tableA }, 2: {} };
    const planResult = createPlanResult({
      type: {
        deletes: [
          {
            name: "A",
            request: {
              workspaceId: "test-workspace",
              namespaceName: NAMESPACE,
              tailordbTypeName: "A",
            },
          },
        ],
      },
    });
    startAtCheckpoint(0);
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([]),
      mkPendingMigration([tableRemoved(tableA)], { number: 2, hasScript: false }),
    ]);
    const client = checkpoint.createMockClient({
      listTailorDBTypes: { tailordbTypes: [{ name: "A" }] },
    });

    await applyTailorDB(client, planResult, "create-update");

    expect(createOrdersOf(client, "A")).toHaveLength(0);
    expect(deleteOrders(client, NAMESPACE, "A").table).toHaveLength(1);
  });

  describe("a table the workspace has and the local definitions keep, which a pending migration removes", () => {
    const tableA = snapshotTable("A", nameField);
    const withF2 = snapshotTable("A", { ...nameField, f2: { type: "string", required: false } });

    function recreatePlan() {
      return createPlanResult({
        type: { creates: [typeEntry("A")], deletes: [typeDeletion("A")] },
        gqlPermission: {
          creates: [gqlPermissionEntry("A")],
          deletes: [gqlPermissionDeletion("A")],
        },
        local: [tableA],
      });
    }

    function workspaceAtCheckpoint(number: number) {
      startAtCheckpoint(number);
      return checkpoint.createMockClient({
        listTailorDBTypes: { tailordbTypes: [{ name: "A" }] },
      });
    }

    test("keeps the table with its records until the removing migration's checkpoint, then deletes it and creates it again at the re-add", async () => {
      snapshotState.tablesByVersion = {
        0: { A: tableA },
        1: { A: withF2 },
        2: {},
        3: {},
        4: { A: tableA },
      };
      const planResult = recreatePlan();
      const client = workspaceAtCheckpoint(0);
      planResult.context.pendingMigrations = checkpoint.mockPending([
        mkPendingMigration([
          {
            kind: "field_added",
            tableName: "A",
            fieldName: "f2",
            after: { type: "string", required: false },
          },
        ]),
        mkPendingMigration([{ kind: "table_removed", tableName: "A", before: withF2 }], {
          number: 2,
          hasScript: false,
        }),
        mkPendingMigration([], { number: 3 }),
        mkPendingMigration([{ kind: "table_added", tableName: "A", after: tableA }], {
          number: 4,
          hasScript: false,
        }),
      ]);

      await applyTailorDB(client, planResult, "create-update");

      const withF2Writes = tailordbTypeWrites(client).filter(
        (write) => write.name === "A" && write.tailordbType.schema?.fields?.f2 !== undefined,
      );
      expect(withF2Writes[0]?.order).toBeLessThan(scriptOrder(1));
      const { table, permission } = deleteOrders(client, NAMESPACE, "A");
      expect(table).toHaveLength(1);
      expect(table[0]).toBeGreaterThan(checkpointOrder(2));
      expect(table[0]).toBeLessThan(scriptOrder(3));
      expect(permission).toHaveLength(1);
      expect(permission[0]).toBeLessThan(table[0]!);
      const created = createOrdersOf(client, "A");
      expect(created).toHaveLength(1);
      expect(created[0]).toBeGreaterThan(table[0]!);
      const permissionCreates = permissionCreateOrdersOf(client, "A");
      expect(permissionCreates).toHaveLength(1);
      expect(permissionCreates[0]).toBeGreaterThan(created[0]!);
    });

    test("drops the foreign key of a table the plan leaves unchanged before the removal deletes its target, and adds it back after the re-add", async () => {
      const toA = { type: "uuid", required: false } as const;
      const keepWithKey = snapshotTable("Keep", {
        aId: { ...toA, foreignKey: true, foreignKeyType: "A", foreignKeyField: "id" },
      });
      const keepWithoutKey = snapshotTable("Keep", { aId: toA });
      snapshotState.tablesByVersion = {
        0: { A: tableA, Keep: keepWithKey },
        1: { Keep: keepWithoutKey },
        2: { Keep: keepWithoutKey },
        3: { A: tableA, Keep: keepWithKey },
      };
      const planResult = createPlanResult({
        type: {
          creates: [typeEntry("A")],
          deletes: [typeDeletion("A")],
          unchanged: [typeUnchanged("Keep")],
        },
        local: [tableA, keepWithKey],
      });
      startAtCheckpoint(0);
      const client = checkpoint.createMockClient({
        listTailorDBTypes: { tailordbTypes: [{ name: "A" }, { name: "Keep" }] },
      });
      planResult.context.pendingMigrations = checkpoint.mockPending([
        mkPendingMigration(
          [
            { kind: "table_removed", tableName: "A", before: tableA },
            {
              kind: "field_modified",
              tableName: "Keep",
              fieldName: "aId",
              before: keepWithKey.fields.aId!,
              after: toA,
            },
          ],
          { hasScript: false },
        ),
        mkPendingMigration([], { number: 2 }),
        mkPendingMigration(
          [
            { kind: "table_added", tableName: "A", after: tableA },
            {
              kind: "field_modified",
              tableName: "Keep",
              fieldName: "aId",
              before: toA,
              after: keepWithKey.fields.aId!,
            },
          ],
          { number: 3, hasScript: false },
        ),
      ]);

      await applyTailorDB(client, planResult, "create-update");

      const keepWrites = tailordbTypeWrites(client).filter((write) => write.name === "Keep");
      const hasKey = (write: (typeof keepWrites)[number]) =>
        write.tailordbType.schema?.fields?.aId?.foreignKey === true;
      const { table } = deleteOrders(client, NAMESPACE, "A");
      expect(table).toHaveLength(1);
      const beforeDeletion = keepWrites.filter((write) => write.order < table[0]!);
      expect(beforeDeletion.length).toBeGreaterThan(0);
      expect(hasKey(beforeDeletion.at(-1)!)).toBe(false);
      const last = keepWrites.at(-1)!;
      expect(last.order).toBeGreaterThan(createOrdersOf(client, "A")[0]!);
      expect(hasKey(last)).toBe(true);
    });

    const tableT = snapshotTable("T", nameField);
    const oldT = snapshotTable("OldT", nameField);

    type AddingCase = {
      adding: string;
      checkpoint: SnapshotTablesByVersion[number];
      change: DiffChange;
    };

    test.each<AddingCase>([
      {
        adding: "adds",
        checkpoint: {},
        change: { kind: "table_added", tableName: "T", after: tableT },
      },
      {
        adding: "renames another table to",
        checkpoint: { OldT: oldT },
        change: {
          kind: "table_renamed",
          tableName: "T",
          previousTableName: "OldT",
          before: oldT,
          after: tableT,
        },
      },
    ])(
      "keeps a table the plan leaves unchanged when a failed migration that $adding it rolls back",
      async ({ checkpoint: checkpointTables, change }) => {
        snapshotState.tablesByVersion = { 0: checkpointTables, 1: { T: tableT } };
        const planResult = createPlanResult({
          type: { unchanged: [typeUnchanged("T")] },
          local: [tableT],
        });
        startAtCheckpoint(0);
        const client = checkpoint.createMockClient({
          listTailorDBTypes: { tailordbTypes: [{ name: "T" }] },
        });
        planResult.context.pendingMigrations = checkpoint.mockPending([
          mkPendingMigration([change]),
        ]);
        vi.mocked(migrationModule.executeMigrations).mockRejectedValueOnce(
          new Error("script failed"),
        );

        await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
          "script failed",
        );

        expect(deleteOrders(client, NAMESPACE, "T").table).toHaveLength(0);
      },
    );

    test("deletes the GraphQL permission at the removal only after a migration applied it, when the workspace's table has none", async () => {
      snapshotState.tablesByVersion = {
        0: { A: tableA },
        1: { A: tableA },
        2: {},
        3: { A: tableA },
      };
      const planResult = createPlanResult({
        type: { creates: [typeEntry("A")], deletes: [typeDeletion("A")] },
        gqlPermission: { creates: [gqlPermissionEntry("A")] },
        local: [tableA],
      });
      const client = workspaceAtCheckpoint(0);
      planResult.context.pendingMigrations = checkpoint.mockPending([
        mkPendingMigration([], { hasScript: false }),
        mkPendingMigration([{ kind: "table_removed", tableName: "A", before: tableA }], {
          number: 2,
          hasScript: false,
        }),
        mkPendingMigration([{ kind: "table_added", tableName: "A", after: tableA }], {
          number: 3,
          hasScript: false,
        }),
      ]);

      await applyTailorDB(client, planResult, "create-update");

      const { permission } = deleteOrders(client, NAMESPACE, "A");
      const permissionCreates = permissionCreateOrdersOf(client, "A");
      expect(permission).toHaveLength(1);
      expect(permissionCreates).toHaveLength(2);
      expect(permissionCreates[0]).toBeLessThan(permission[0]!);
      expect(permissionCreates[1]).toBeGreaterThan(permission[0]!);
    });

    const removeA = () =>
      mkPendingMigration([{ kind: "table_removed", tableName: "A", before: tableA }], {
        number: 2,
        hasScript: false,
      });

    type RemovalCase = {
      name: string;
      tablesByVersion: SnapshotTablesByVersion;
      pending: () => ReturnType<typeof mkPendingMigration>[];
    };

    test.each<RemovalCase>([
      {
        name: "a table the checkpoint lacks, until the migration that removes it",
        tablesByVersion: { 0: {}, 1: { A: tableA }, 2: {}, 3: { A: tableA } },
        pending: () => [
          mkPendingMigration([{ kind: "table_added", tableName: "A", after: tableA }]),
          removeA(),
          mkPendingMigration([{ kind: "table_added", tableName: "A", after: tableA }], {
            number: 3,
            hasScript: false,
          }),
        ],
      },
      {
        name: "a table no later migration adds back, then creates it from the local definitions",
        tablesByVersion: { 0: { A: tableA }, 1: { A: tableA }, 2: {} },
        pending: () => [mkPendingMigration([]), removeA()],
      },
    ])(
      "keeps $name, deletes it at the removal, and creates it once after",
      async ({ tablesByVersion, pending }) => {
        snapshotState.tablesByVersion = tablesByVersion;
        const planResult = recreatePlan();
        const client = workspaceAtCheckpoint(0);
        planResult.context.pendingMigrations = checkpoint.mockPending(pending());

        await applyTailorDB(client, planResult, "create-update");

        const { table } = deleteOrders(client, NAMESPACE, "A");
        expect(table).toHaveLength(1);
        expect(table[0]).toBeGreaterThan(checkpointOrder(2));
        const created = createOrdersOf(client, "A");
        expect(created).toHaveLength(1);
        expect(created[0]).toBeGreaterThan(table[0]!);
      },
    );
  });
});
