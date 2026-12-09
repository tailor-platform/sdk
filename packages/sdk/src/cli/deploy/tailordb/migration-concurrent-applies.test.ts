/**
 * Two applies running at the same time in one process each keep their own record of the tables
 * they created and deleted, and of the migration snapshots they read.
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
import type { PendingMigration } from "#/cli/tailordb/migrate/types";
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

function requiredFieldAdded(tableName: string, fieldName: string): DiffChange {
  return {
    kind: "field_added",
    tableName,
    fieldName,
    after: { type: "string", required: true },
  };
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
  checkpoint: RemoteCheckpoint;
  plan: TailorDBPlanResult;
  /** Migrations the mocked detection finds pending when this apply starts. */
  pending: PendingMigration[];
}

function startApply(apply: InterleavedApply) {
  state.namespacesWithMigrations = apply.plan.context.namespacesWithMigrations;
  apply.plan.context.pendingMigrations = apply.checkpoint.mockPending(apply.pending);
  return applyTailorDB(apply.client, apply.plan, "create-update");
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
  vi.mocked(migrationModule.updateMigrationLabel).mockImplementation((client, ...rest) =>
    (client === first.client ? first.checkpoint : second.checkpoint).record(client, ...rest),
  );
  const firstApply = startApply(first);
  let reached = false;
  await Promise.race([paused.reached.then(() => (reached = true)), firstApply]);
  expect(reached, "the first apply settled before its pause").toBe(true);
  await startApply(second);
  paused.resume();
  await firstApply;
}

function writtenTables(client: OperatorClient) {
  return new Set(tailordbTypeWrites(client).map((write) => write.name));
}

describe("applies running at the same time", () => {
  beforeEach(() => {
    vi.mocked(reconstructSnapshotFromMigrations).mockImplementation((dir, number) => {
      const tables = state.tablesByDir[dir];
      return tables ? snapshotAt(tables, number) : null;
    });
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
    const addRequiredFields = () => [
      mkPendingMigration(
        [requiredFieldAdded("User", "email"), requiredFieldAdded("Order", "total")],
        { number: 1, hasScript: false },
      ),
    ];
    const checkpointA = createRemoteCheckpoint(null);
    const checkpointB = createRemoteCheckpoint(null);
    const paused = pauseOnCreate("User");
    const clientA = checkpointA.createMockClient({
      createTailorDBType: paused.createTailorDBType,
    });
    const clientB = checkpointB.createMockClient();

    await interleave(
      {
        client: clientA,
        checkpoint: checkpointA,
        plan: createPlanResult({ type: { creates: [typeEntry("User")] } }),
        pending: addRequiredFields(),
      },
      paused,
      {
        client: clientB,
        checkpoint: checkpointB,
        plan: createPlanResult({ type: { creates: [typeEntry("Order")] } }),
        pending: addRequiredFields(),
      },
    );

    expect(
      vi.mocked(clientA.createTailorDBType).mock.calls.map((call) => call[0].tailordbType?.name),
    ).toEqual(["User"]);
    expect(writtenTables(clientA)).toEqual(new Set(["User"]));
    expect(writtenTables(clientB)).toEqual(new Set(["Order"]));
  });

  test("read the snapshots of their own migration files", async () => {
    state.tablesByDir = {};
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
      return [
        mkPendingMigration([requiredFieldAdded("User", fieldName)], {
          number: 1,
          hasScript: false,
          migrationsDir,
        }),
      ];
    };
    const planOf = (migrationsDir: string, creates: ReturnType<typeof typeEntry>[]) =>
      createPlanResult({
        type: { creates, updates: [typeEntry("User")] },
        context: { namespacesWithMigrations: [{ namespace: "test-ns", migrationsDir }] },
      });
    const checkpointA = createRemoteCheckpoint(0);
    const checkpointB = createRemoteCheckpoint(0);
    const paused = pauseOnCreate("Other");
    const clientA = checkpointA.createMockClient({
      createTailorDBType: paused.createTailorDBType,
    });
    const clientB = checkpointB.createMockClient();

    await interleave(
      {
        client: clientA,
        checkpoint: checkpointA,
        plan: planOf("/a/migrations", [typeEntry("Other", { namespace: "other-ns" })]),
        pending: migrationAdding("/a/migrations", "email"),
      },
      paused,
      {
        client: clientB,
        checkpoint: checkpointB,
        plan: planOf("/b/migrations", []),
        pending: migrationAdding("/b/migrations", "phone"),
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
    const legacy = snapshotTable("Legacy", { value: { type: "string", required: false } });
    state.tablesByDir = { [MIGRATIONS_DIR]: { 0: { Legacy: legacy }, 1: {} } };
    const deletesLegacy = {
      type: { deletes: [typeDeletion("Legacy")] },
      gqlPermission: { deletes: [gqlPermissionDeletion("Legacy")] },
    };
    const checkpointA = createRemoteCheckpoint(null);
    const checkpointB = createRemoteCheckpoint(0);
    const paused = pauseOnCreate("Order");
    const clientA = checkpointA.createMockClient({
      createTailorDBType: paused.createTailorDBType,
    });
    const clientB = checkpointB.createMockClient({
      listTailorDBTypes: { tailordbTypes: [{ name: "Legacy" }] },
    });

    await interleave(
      {
        client: clientA,
        checkpoint: checkpointA,
        plan: createPlanResult({
          ...deletesLegacy,
          type: { ...deletesLegacy.type, creates: [typeEntry("Order")] },
          context: { namespacesWithMigrations: [] },
        }),
        pending: [],
      },
      paused,
      {
        client: clientB,
        checkpoint: checkpointB,
        plan: createPlanResult(deletesLegacy),
        pending: [
          mkPendingMigration([{ kind: "table_removed", tableName: "Legacy", before: legacy }], {
            number: 1,
            hasScript: false,
          }),
        ],
      },
    );

    const deletedTables = (client: OperatorClient) =>
      vi.mocked(client.deleteTailorDBType).mock.calls.map((call) => call[0].tailordbTypeName);
    expect(deletedTables(clientA)).toEqual(["Legacy"]);
    expect(deletedTables(clientB)).toEqual(["Legacy"]);
  });
});
