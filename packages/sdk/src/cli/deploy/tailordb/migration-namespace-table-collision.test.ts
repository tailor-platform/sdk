/**
 * Table names are only unique within a namespace: a table can move from one
 * namespace to another, leaving its old name in the first namespace's history.
 * Each migration's phases must read and write only the tables of its own
 * namespace.
 */

import { describe, test, expect, vi, beforeEach } from "vitest";
import { reconstructSnapshotFromMigrations } from "#/cli/tailordb/migrate/snapshot";
import { protoGqlPermission } from "#/cli/tailordb/migrate/snapshot-manifest";
import { omitUndefined } from "#/utils/omit-undefined";
import * as migrationModule from "./migration";
import {
  createMockClient as createBaseMockClient,
  createPlanResult,
  DELETED_ONCE_AFTER_CHECKPOINT,
  deleteOrders,
  deletionOf,
  gqlPermissionDeletion,
  gqlPermissionEntry,
  mkPendingMigration as createPendingMigration,
  mockPendingMigrations,
  type PlannedPendingMigrations,
  snapshotAt,
  snapshotTable,
  type SnapshotTablesByVersion,
  tableAdded,
  tableRemoved,
  typeDeletion,
  typeEntry,
  typeUnchanged,
} from "./test-helpers/migration-apply";
import { applyTailorDB } from "./index";
import type { OperatorClient } from "#/cli/platform/client";
import type { DiffChange } from "#/cli/tailordb/migrate/diff-calculator";
import type { PendingMigration } from "#/cli/tailordb/migrate/types";

const MAIN = "main-ns";
const SUB = "sub-ns";

const state = vi.hoisted(() => ({
  checkpoints: new Map<string, number>(),
  migratingNamespaces: [] as string[],
  tablesByDir: {} as Record<string, SnapshotTablesByVersion>,
}));

vi.mock("./migration", async (importOriginal) => ({
  ...(await importOriginal()),
  detectPendingMigrations: vi.fn(),
  executeMigrations: vi.fn().mockResolvedValue(undefined),
  updateMigrationLabel: vi.fn(),
}));

vi.mock("#/cli/tailordb/migrate/config", () => ({
  getNamespacesWithMigrations: vi.fn(() =>
    state.migratingNamespaces.map((namespace) => ({
      namespace,
      migrationsDir: `/test/${namespace}/migrations`,
    })),
  ),
}));

vi.mock("#/cli/tailordb/migrate/snapshot", async (importOriginal) => ({
  ...(await importOriginal()),
  assertValidMigrationFiles: vi.fn(),
  reconstructSnapshotFromMigrations: vi.fn(),
}));

type TypeWrite = {
  namespaceName?: string;
  tailordbType?: { name?: string; schema?: { fields?: object } };
};
type TypeEntry = ReturnType<typeof typeEntry>;
type DeleteEntry = ReturnType<typeof deleteEntry>;

function migrationsDirOf(namespace: string) {
  return `/test/${namespace}/migrations`;
}

function deleteEntry(namespace: string, tableName: string) {
  return {
    type: typeDeletion(tableName, namespace),
    gqlPermission: gqlPermissionDeletion(tableName, namespace),
  };
}

type CreateMockPlanResultOptions = {
  creates?: TypeEntry[];
  updates?: TypeEntry[];
  unchanged?: ReturnType<typeof typeUnchanged>[];
  deletes?: DeleteEntry[];
  pendingMigrations: PlannedPendingMigrations;
};

function createMockPlanResult(options: CreateMockPlanResultOptions) {
  const deletes = options.deletes ?? [];
  return createPlanResult({
    type: omitUndefined({
      creates: options.creates,
      updates: options.updates,
      deletes: deletes.map((entry) => entry.type),
      unchanged: options.unchanged,
    }),
    gqlPermission: { deletes: deletes.map((entry) => entry.gqlPermission) },
    context: {
      namespacesWithMigrations: state.migratingNamespaces.map((namespace) => ({
        namespace,
        migrationsDir: migrationsDirOf(namespace),
      })),
      pendingMigrations: options.pendingMigrations,
    },
  });
}

function mkPendingMigration(
  namespace: string,
  number: number,
  changes: DiffChange[],
  hasScript = true,
): PendingMigration {
  return createPendingMigration(changes, {
    namespace,
    migrationsDir: migrationsDirOf(namespace),
    number,
    hasScript,
  });
}

function requiredFieldAdded(tableName: string, fieldName: string): DiffChange {
  return {
    kind: "field_added",
    tableName,
    fieldName,
    after: { type: "string", required: true },
  };
}

function createMockClient() {
  return createBaseMockClient({
    getMetadata: async (request) => {
      const checkpoint = state.checkpoints.get(request.trn?.split(":").at(-1) ?? "");
      const labels: Record<string, string> =
        checkpoint === undefined
          ? {}
          : { "sdk-migration": `m${String(checkpoint).padStart(4, "0")}` };
      return { metadata: { labels } };
    },
    listTailorDBTypes: async (request) => {
      const namespace = request.namespaceName ?? "";
      const checkpoint = state.checkpoints.get(namespace);
      const tables = state.tablesByDir[migrationsDirOf(namespace)];
      if (checkpoint === undefined || !tables) return { tailordbTypes: [] };
      return {
        tailordbTypes: Object.keys(snapshotAt(tables, checkpoint).tables).map((name) => ({ name })),
      };
    },
  });
}

function mockPending(pending: PendingMigration[]) {
  return mockPendingMigrations(pending, (namespace) => ({
    number: state.checkpoints.get(namespace) ?? null,
    historyId: null,
  }));
}

type TypeWritesOfMock = { calls: unknown[][] };

function typeWritesOf(mock: TypeWritesOfMock, namespace: string, tableName: string) {
  return mock.calls
    .map((call) => call[0] as TypeWrite)
    .filter(
      (request) => request.namespaceName === namespace && request.tailordbType?.name === tableName,
    );
}

function typeWriteFields(client: OperatorClient, namespace: string, tableName: string) {
  return [
    ...typeWritesOf(vi.mocked(client.createTailorDBType).mock, namespace, tableName),
    ...typeWritesOf(vi.mocked(client.updateTailorDBType).mock, namespace, tableName),
  ].map((request) => Object.keys(request.tailordbType?.schema?.fields ?? {}));
}

function typeCreateCount(client: OperatorClient, namespace: string, tableName: string) {
  return typeWritesOf(vi.mocked(client.createTailorDBType).mock, namespace, tableName).length;
}

function checkpointOrder(namespace: string, number: number) {
  const mocked = vi.mocked(migrationModule.updateMigrationLabel);
  const index = mocked.mock.calls.findIndex((call) => call[2] === namespace && call[3] === number);
  return index === -1 ? undefined : mocked.mock.invocationCallOrder[index];
}

function writtenMetadataTrns(client: OperatorClient) {
  return vi.mocked(client.setMetadata).mock.calls.map((call) => call[0].trn);
}

describe("migration flow: a table name shared across namespaces", () => {
  beforeEach(() => {
    state.checkpoints.clear();
    state.migratingNamespaces = [MAIN, SUB];
    state.tablesByDir = {};
    vi.mocked(migrationModule.updateMigrationLabel).mockReset();
    vi.mocked(migrationModule.updateMigrationLabel).mockImplementation(
      async (_client, _workspaceId, namespace, number) => {
        state.checkpoints.set(namespace, number);
        return true;
      },
    );
    vi.mocked(reconstructSnapshotFromMigrations).mockImplementation((migrationsDir, maxVersion) =>
      snapshotAt(state.tablesByDir[migrationsDir] ?? {}, maxVersion),
    );
  });

  const mainItem = { mainName: { type: "string", required: true } };
  const mainItemWithCode = { ...mainItem, mainCode: { type: "string", required: true } };
  const subItem = { subName: { type: "string", required: true } };
  const moveOutOfMain = [
    mkPendingMigration(MAIN, 1, [requiredFieldAdded("Item", "mainCode")]),
    mkPendingMigration(MAIN, 2, [tableRemoved(snapshotTable("Item", mainItemWithCode))], false),
  ];
  const addToSub = mkPendingMigration(SUB, 1, [tableAdded(snapshotTable("Item", subItem))]);

  test.each([
    {
      title: "its own migration creates it after the other namespace's migrations",
      migrating: [MAIN, SUB],
      pending: [...moveOutOfMain, addToSub],
      entry: "create",
    },
    {
      title: "its own migration creates it before the other namespace's migrations",
      migrating: [MAIN, SUB],
      pending: [addToSub, ...moveOutOfMain],
      entry: "create",
    },
    {
      title: "the new table is created without a migration",
      migrating: [MAIN],
      pending: moveOutOfMain,
      entry: "create",
    },
    {
      title: "the existing table is updated without a migration",
      migrating: [MAIN],
      pending: moveOutOfMain,
      entry: "update",
    },
  ])(
    "a table moved to another namespace is written from that namespace's schema when $title",
    async ({ migrating, pending, entry }) => {
      state.migratingNamespaces = migrating;
      state.tablesByDir = {
        [migrationsDirOf(MAIN)]: {
          0: { Item: snapshotTable("Item", mainItem) },
          1: { Item: snapshotTable("Item", mainItemWithCode) },
          2: {},
        },
        [migrationsDirOf(SUB)]: { 0: {}, 1: { Item: snapshotTable("Item", subItem) } },
      };
      for (const namespace of migrating) state.checkpoints.set(namespace, 0);
      const pendingMigrations = mockPending(pending);
      const client = createMockClient();
      const subEntry = typeEntry("Item", { namespace: SUB, fields: subItem });

      await applyTailorDB(
        client,
        createMockPlanResult({
          ...(entry === "create" ? { creates: [subEntry] } : { updates: [subEntry] }),
          deletes: [deleteEntry(MAIN, "Item")],
          pendingMigrations,
        }),
        "create-update",
      );

      const subWrites = typeWriteFields(client, SUB, "Item");
      expect(subWrites.length).toBeGreaterThan(0);
      for (const fields of subWrites) expect(fields).toEqual(["subName"]);
      expect(typeCreateCount(client, SUB, "Item")).toBe(entry === "create" ? 1 : 0);
      expect(writtenMetadataTrns(client)).toContain(subEntry.metaRequest.trn);

      expect(deletionOf(client, MAIN, "Item", checkpointOrder(MAIN, 2))).toEqual(
        DELETED_ONCE_AFTER_CHECKPOINT,
      );
      expect(deleteOrders(client, SUB, "Item")).toEqual({ table: [], permission: [] });
    },
  );

  test("each namespace's migration deletes only its own table of a shared name", async () => {
    const legacy = { value: { type: "string", required: false } };
    state.tablesByDir = {
      [migrationsDirOf(MAIN)]: { 0: { Legacy: snapshotTable("Legacy", legacy) }, 1: {} },
      [migrationsDirOf(SUB)]: { 0: { Legacy: snapshotTable("Legacy", legacy) }, 1: {} },
    };
    state.checkpoints.set(MAIN, 0);
    state.checkpoints.set(SUB, 0);
    const pendingMigrations = mockPending([
      mkPendingMigration(MAIN, 1, [tableRemoved(snapshotTable("Legacy", legacy))]),
      mkPendingMigration(SUB, 1, [tableRemoved(snapshotTable("Legacy", legacy))]),
    ]);
    const client = createMockClient();

    await applyTailorDB(
      client,
      createMockPlanResult({
        deletes: [deleteEntry(MAIN, "Legacy"), deleteEntry(SUB, "Legacy")],
        pendingMigrations,
      }),
      "create-update",
    );

    expect(deletionOf(client, MAIN, "Legacy", checkpointOrder(MAIN, 1))).toEqual(
      DELETED_ONCE_AFTER_CHECKPOINT,
    );
    expect(deletionOf(client, SUB, "Legacy", checkpointOrder(SUB, 1))).toEqual(
      DELETED_ONCE_AFTER_CHECKPOINT,
    );
  });

  test("gives a namespace deployed for the first time its checkpoint's GraphQL permissions when another namespace's migration fails first", async () => {
    const allowAll = [{ conditions: [], actions: ["all"], permit: "allow" }] as const;
    const item = { ...snapshotTable("Item", mainItem), permissions: { gql: allowAll } };
    state.tablesByDir = {
      [migrationsDirOf(MAIN)]: { 0: { Item: item }, 1: { Item: item } },
      [migrationsDirOf(SUB)]: { 0: { Item: item }, 1: { Item: item } },
    };
    const pendingMigrations = mockPending([
      mkPendingMigration(MAIN, 1, []),
      mkPendingMigration(SUB, 1, []),
    ]);
    vi.mocked(migrationModule.executeMigrations).mockRejectedValueOnce(
      new Error("migration failed"),
    );
    const client = createMockClient();
    const planResult = createPlanResult({
      type: {
        creates: [typeEntry("Item", { namespace: MAIN }), typeEntry("Item", { namespace: SUB })],
      },
      gqlPermission: {
        creates: [gqlPermissionEntry("Item", MAIN), gqlPermissionEntry("Item", SUB)],
      },
      context: {
        namespacesWithMigrations: state.migratingNamespaces.map((namespace) => ({
          namespace,
          migrationsDir: migrationsDirOf(namespace),
        })),
        pendingMigrations,
      },
    });

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      "migration failed",
    );

    const created = vi
      .mocked(client.createTailorDBGQLPermission)
      .mock.calls.map(([request]) => request)
      .filter((request) => request.namespaceName === SUB);
    expect(created).toEqual([
      expect.objectContaining({ typeName: "Item", permission: protoGqlPermission(allowAll) }),
    ]);
    expect(client.deleteTailorDBGQLPermission).not.toHaveBeenCalled();
  });

  test("deletes a namespace's table after the migrations even when another namespace's migration removes the same name", async () => {
    state.migratingNamespaces = [MAIN];
    const legacy = { value: { type: "string", required: false } };
    state.tablesByDir = {
      [migrationsDirOf(MAIN)]: { 0: { Legacy: snapshotTable("Legacy", legacy) }, 1: {}, 2: {} },
    };
    state.checkpoints.set(MAIN, 0);
    const pendingMigrations = mockPending([
      mkPendingMigration(MAIN, 1, [tableRemoved(snapshotTable("Legacy", legacy))], false),
      mkPendingMigration(MAIN, 2, []),
    ]);
    const client = createMockClient();

    await applyTailorDB(
      client,
      createMockPlanResult({
        deletes: [deleteEntry(MAIN, "Legacy"), deleteEntry(SUB, "Legacy")],
        pendingMigrations,
      }),
      "create-update",
    );

    expect(deletionOf(client, MAIN, "Legacy", checkpointOrder(MAIN, 1))).toEqual(
      DELETED_ONCE_AFTER_CHECKPOINT,
    );
    expect(deletionOf(client, SUB, "Legacy", checkpointOrder(MAIN, 2))).toEqual(
      DELETED_ONCE_AFTER_CHECKPOINT,
    );
  });

  test("writes the metadata of an unchanged table whose name another namespace's migration removes", async () => {
    state.migratingNamespaces = [MAIN];
    const legacy = { value: { type: "string", required: false } };
    state.tablesByDir = {
      [migrationsDirOf(MAIN)]: { 0: { Legacy: snapshotTable("Legacy", legacy) }, 1: {} },
    };
    state.checkpoints.set(MAIN, 0);
    const pendingMigrations = mockPending([
      mkPendingMigration(MAIN, 1, [tableRemoved(snapshotTable("Legacy", legacy))], false),
    ]);
    const client = createMockClient();
    const unchanged = typeUnchanged("Legacy", SUB);

    await applyTailorDB(
      client,
      createMockPlanResult({
        deletes: [deleteEntry(MAIN, "Legacy")],
        unchanged: [unchanged],
        pendingMigrations,
      }),
      "create-update",
    );

    expect(writtenMetadataTrns(client)).toContain(unchanged.metaRequest.trn);
  });
});
