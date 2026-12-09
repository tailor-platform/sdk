/**
 * `deploy` is a public API, so one process can run two applies at once. Each keeps its own record
 * of the tables it created and deleted, and of the migration snapshots it read.
 */

import { describe, test, expect, vi, beforeEach } from "vitest";
import { reconstructSnapshotFromMigrations } from "#/cli/tailordb/migrate/snapshot";
import * as migrationModule from "./migration";
import {
  createPlanResult,
  createRemoteCheckpoint,
  gqlPermissionDeletion,
  mkPendingMigration,
  type RemoteCheckpoint,
  snapshotAt,
  snapshotTable,
  type SnapshotTablesByVersion,
  tailordbTypeWrites,
  typeDeletion,
  typeEntry,
} from "./test-helpers/migration-apply";
import { applyTailorDB } from "./index";
import type { OperatorClient } from "#/cli/platform/client";
import type { NamespaceWithMigrations } from "#/cli/tailordb/migrate/config";
import type { DiffChange } from "#/cli/tailordb/migrate/diff-calculator";
import type { TailorDBPlanResult } from "./plan";

const state = vi.hoisted(() => ({
  namespacesWithMigrations: [] as NamespaceWithMigrations[],
  tablesByDir: {} as Record<string, SnapshotTablesByVersion>,
}));

vi.mock("./migration", async (importOriginal) => ({
  ...(await importOriginal()),
  detectPendingMigrations: vi.fn(),
  executeMigrations: vi.fn().mockResolvedValue(undefined),
  updateMigrationLabel: vi.fn(),
}));

vi.mock("#/cli/tailordb/migrate/config", () => ({
  getNamespacesWithMigrations: vi.fn(() => state.namespacesWithMigrations),
}));

vi.mock("#/cli/tailordb/migrate/snapshot", async (importOriginal) => ({
  ...(await importOriginal()),
  assertValidMigrationFiles: vi.fn(),
  reconstructSnapshotFromMigrations: vi.fn(),
}));

const MIGRATIONS_DIR = "/test/migrations";
const WITH_MIGRATIONS = [{ namespace: "test-ns", migrationsDir: MIGRATIONS_DIR }];

function requiredFieldAdded(tableName: string, fieldName: string): DiffChange {
  return {
    kind: "field_added",
    tableName,
    fieldName,
    after: { type: "string", required: true },
  } as unknown as DiffChange;
}

function nameField() {
  return { name: { type: "string", required: true } } as const;
}

function pauseOnCreate(tableName: string) {
  const reached = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  return {
    reached: reached.promise,
    resume: () => resumed.resolve(),
    createTailorDBType: async (request: Parameters<OperatorClient["createTailorDBType"]>[0]) => {
      if (request.tailordbType?.name === tableName) {
        reached.resolve();
        await resumed.promise;
      }
      return {};
    },
  };
}

interface InterleavedApply {
  client: OperatorClient;
  /** Builds the plan right before the apply starts, so the mocked detection finds its migrations. */
  plan: () => TailorDBPlanResult;
}

/**
 * Run the second apply from start to end while the first waits on the create it pauses on.
 * @param first - Apply that starts first
 * @param paused - Pause of the first apply's client
 * @param second - Apply that runs while the first waits
 */
async function interleave(
  first: InterleavedApply,
  paused: ReturnType<typeof pauseOnCreate>,
  second: InterleavedApply,
): Promise<void> {
  const firstApply = applyTailorDB(first.client, first.plan(), "create-update");
  await Promise.race([paused.reached, firstApply]);
  await applyTailorDB(second.client, second.plan(), "create-update");
  paused.resume();
  await firstApply;
}

function writtenTables(client: OperatorClient) {
  return new Set(tailordbTypeWrites(client).map((write) => write.name));
}

describe("applies running at the same time", () => {
  let checkpointA: RemoteCheckpoint;
  let checkpointB: RemoteCheckpoint;
  let clientA: OperatorClient | undefined;

  beforeEach(() => {
    state.namespacesWithMigrations = WITH_MIGRATIONS;
    vi.mocked(reconstructSnapshotFromMigrations).mockImplementation((dir, number) => {
      const tables = state.tablesByDir[dir];
      return tables ? snapshotAt(tables, number) : null;
    });
    vi.mocked(migrationModule.updateMigrationLabel).mockImplementation((client, ...rest) =>
      (client === clientA ? checkpointA : checkpointB).record(client, ...rest),
    );
  });

  test("keep their own record of the tables they created", async () => {
    state.tablesByDir = {
      [MIGRATIONS_DIR]: {
        0: { User: snapshotTable("User", nameField()), Order: snapshotTable("Order", nameField()) },
        1: {
          User: snapshotTable("User", {
            ...nameField(),
            email: { type: "string", required: true },
          }),
          Order: snapshotTable("Order", {
            ...nameField(),
            total: { type: "string", required: true },
          }),
        },
      },
    };
    const addRequiredFields = () =>
      mkPendingMigration(
        [requiredFieldAdded("User", "email"), requiredFieldAdded("Order", "total")],
        {
          number: 1,
          hasScript: false,
        },
      );
    checkpointA = createRemoteCheckpoint(null);
    checkpointB = createRemoteCheckpoint(null);
    const paused = pauseOnCreate("User");
    clientA = checkpointA.createMockClient({ createTailorDBType: paused.createTailorDBType });
    const clientB = checkpointB.createMockClient();

    await interleave(
      {
        client: clientA,
        plan: () => {
          const plan = createPlanResult({ type: { creates: [typeEntry("User")] } });
          plan.context.pendingMigrations = checkpointA.mockPending([addRequiredFields()]);
          return plan;
        },
      },
      paused,
      {
        client: clientB,
        plan: () => {
          const plan = createPlanResult({ type: { creates: [typeEntry("Order")] } });
          plan.context.pendingMigrations = checkpointB.mockPending([addRequiredFields()]);
          return plan;
        },
      },
    );

    expect(
      vi.mocked(clientA.createTailorDBType).mock.calls.map((call) => call[0].tailordbType?.name),
    ).toEqual(["User"]);
    expect(writtenTables(clientA)).toEqual(new Set(["User"]));
    expect(writtenTables(clientB)).toEqual(new Set(["Order"]));
  });

  test("read the snapshots of their own migration files", async () => {
    const migrationAdding = (migrationsDir: string, fieldName: string) => {
      state.tablesByDir[migrationsDir] = {
        0: { User: snapshotTable("User", nameField()) },
        1: {
          User: snapshotTable("User", {
            ...nameField(),
            [fieldName]: { type: "string", required: true },
          }),
        },
      };
      return () =>
        mkPendingMigration([requiredFieldAdded("User", fieldName)], {
          number: 1,
          hasScript: false,
          migrationsDir,
        });
    };
    state.tablesByDir = {};
    const addEmail = migrationAdding("/a/migrations", "email");
    const addPhone = migrationAdding("/b/migrations", "phone");
    checkpointA = createRemoteCheckpoint(0);
    checkpointB = createRemoteCheckpoint(0);
    const paused = pauseOnCreate("Other");
    clientA = checkpointA.createMockClient({ createTailorDBType: paused.createTailorDBType });
    const clientB = checkpointB.createMockClient();
    const planOf = (migrationsDir: string, creates: ReturnType<typeof typeEntry>[]) =>
      createPlanResult({
        type: { creates, updates: [typeEntry("User")] },
        context: { namespacesWithMigrations: [{ namespace: "test-ns", migrationsDir }] },
      });

    await interleave(
      {
        client: clientA,
        plan: () => {
          const plan = planOf("/a/migrations", [typeEntry("Other", { namespace: "other-ns" })]);
          plan.context.pendingMigrations = checkpointA.mockPending([addEmail()]);
          return plan;
        },
      },
      paused,
      {
        client: clientB,
        plan: () => {
          const plan = planOf("/b/migrations", []);
          plan.context.pendingMigrations = checkpointB.mockPending([addPhone()]);
          return plan;
        },
      },
    );

    const userFields = (client: OperatorClient) =>
      tailordbTypeWrites(client)
        .filter((write) => write.name === "User")
        .map((write) => Object.keys(write.tailordbType.schema?.fields ?? {}).toSorted());
    expect(userFields(clientA)).toEqual([
      ["email", "name"],
      ["email", "name"],
    ]);
    expect(userFields(clientB)).toEqual([
      ["name", "phone"],
      ["name", "phone"],
    ]);
  });

  test("keep their own record of the tables they deleted", async () => {
    state.tablesByDir = {
      [MIGRATIONS_DIR]: {
        0: { Legacy: snapshotTable("Legacy", { value: { type: "string", required: false } }) },
        1: {},
      },
    };
    const deletesLegacy = {
      type: { deletes: [typeDeletion("Legacy")] },
      gqlPermission: { deletes: [gqlPermissionDeletion("Legacy")] },
    };
    checkpointA = createRemoteCheckpoint(null);
    checkpointB = createRemoteCheckpoint(0);
    const paused = pauseOnCreate("Order");
    clientA = checkpointA.createMockClient({ createTailorDBType: paused.createTailorDBType });
    const clientB = checkpointB.createMockClient({
      listTailorDBTypes: { tailordbTypes: [{ name: "Legacy" }] },
    });

    await interleave(
      {
        client: clientA,
        plan: () => {
          state.namespacesWithMigrations = [];
          const plan = createPlanResult({
            ...deletesLegacy,
            type: { ...deletesLegacy.type, creates: [typeEntry("Order")] },
            context: { namespacesWithMigrations: [] },
          });
          plan.context.pendingMigrations = checkpointA.mockPending([]);
          return plan;
        },
      },
      paused,
      {
        client: clientB,
        plan: () => {
          state.namespacesWithMigrations = WITH_MIGRATIONS;
          const plan = createPlanResult(deletesLegacy);
          plan.context.pendingMigrations = checkpointB.mockPending([
            mkPendingMigration([{ kind: "table_removed", tableName: "Legacy" } as DiffChange], {
              number: 1,
              hasScript: false,
            }),
          ]);
          return plan;
        },
      },
    );

    const deletedTables = (client: OperatorClient) =>
      vi.mocked(client.deleteTailorDBType).mock.calls.map((call) => call[0].tailordbTypeName);
    expect(deletedTables(clientA)).toEqual(["Legacy"]);
    expect(deletedTables(clientB)).toEqual(["Legacy"]);
  });
});
