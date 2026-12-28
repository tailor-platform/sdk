/**
 * Breaking table-level index changes must be relaxed in the Pre-phase (previous
 * definition, or absent for additions) so migrate.ts can reconcile duplicate
 * rows before the Post-phase enforces the unique index.
 */

import { assert, describe, test, expect, vi, beforeEach, onTestFinished } from "vitest";
import { toError } from "#/cli/errors/errors";
import { getNamespacesWithMigrations } from "#/cli/tailordb/migrate/config";
import { reconstructSnapshotFromMigrations } from "#/cli/tailordb/migrate/snapshot";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import * as migrationModule from "./migration";
import {
  createPlanResult,
  createRemoteCheckpoint,
  deleteOrders,
  mkPendingMigration,
  mockConfig,
  mockPendingMigrations,
  type RemoteCheckpoint,
  snapshotAt,
  tableAdded,
  tableRemoved,
  tailordbTypeWrites,
  typeDeletion,
  typeEntry,
} from "./test-helpers/migration-apply";
import { applyTailorDB, type MaintenanceModeRelease } from "./index";
import type { OperatorClient } from "#/cli/platform/client";
import type { DiffChange, IndexDiffChange } from "#/cli/tailordb/migrate/diff-calculator";
import type {
  SnapshotIndexConfig,
  TailorDBSnapshotType,
} from "#/cli/tailordb/migrate/snapshot-types";
import type { PendingMigration } from "#/cli/tailordb/migrate/types";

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

const userType = (indexes: Record<string, { fields: string[]; unique?: boolean }>) => ({
  name: "User",
  pluralForm: "Users",
  fields: {
    name: { type: "string", required: true },
    org: { type: "string", required: true },
  },
  indexes,
});

const tablesByMigration = {
  0: {},
  // Migration 1 adds a new unique index over (name, org).
  1: { User: userType({ name_org: { fields: ["name", "org"], unique: true } }) },
  // Migration 2 turns the existing name_idx into a unique index.
  2: { User: userType({ name_idx: { fields: ["name"], unique: true } }) },
};

describe("migration flow: breaking index changes across Pre/Post phases", () => {
  function createMockPlanResult() {
    return createPlanResult({
      type: {
        updates: [typeEntry("User", { fields: {} })],
      },
      application: { authServices: [] },
    });
  }

  function mkIndexMigration(number: number, change: IndexDiffChange): PendingMigration {
    return mkPendingMigration([change], {
      number,
      hasScript: false,
      diff: {
        hasBreakingChanges: true,
        breakingChanges: [{ tableName: "User", reason: "Unique constraint added to index" }],
        requiresMigrationScript: true,
      },
    });
  }

  function sentIndexes(call: Parameters<OperatorClient["updateTailorDBType"]>) {
    return call[0].tailordbType?.schema?.indexes ?? {};
  }

  let checkpoint: RemoteCheckpoint;

  beforeEach(() => {
    checkpoint = createRemoteCheckpoint(null);
    vi.mocked(migrationModule.updateMigrationLabel).mockImplementation(checkpoint.record);
    vi.mocked(reconstructSnapshotFromMigrations).mockImplementation((_migrationsDir, maxVersion) =>
      snapshotAt(tablesByMigration, maxVersion),
    );
  });

  test("prePhase omits a newly-added unique index; postPhase applies it", async () => {
    const client = checkpoint.createMockClient();
    const planResult = createMockPlanResult();

    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkIndexMigration(1, {
        kind: "index_added",
        tableName: "User",
        indexName: "name_org",
        after: { fields: ["name", "org"], unique: true },
      }),
    ]);

    await applyTailorDB(client, planResult, "create-update");

    const updateCalls = vi.mocked(client.updateTailorDBType).mock.calls;
    expect(updateCalls).toHaveLength(2);

    expect(sentIndexes(updateCalls[0]!).name_org).toBeUndefined();
    expect(sentIndexes(updateCalls[1]!).name_org).toEqual({
      fieldNames: ["name", "org"],
      unique: true,
    });
  });

  test("prePhase keeps the previous definition for an index gaining unique; postPhase enforces it", async () => {
    const client = checkpoint.createMockClient();
    const planResult = createMockPlanResult();

    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkIndexMigration(2, {
        kind: "index_modified",
        tableName: "User",
        indexName: "name_idx",
        before: { fields: ["name"], unique: false },
        after: { fields: ["name"], unique: true },
      }),
    ]);

    await applyTailorDB(client, planResult, "create-update");

    const updateCalls = vi.mocked(client.updateTailorDBType).mock.calls;
    expect(updateCalls).toHaveLength(2);

    expect(sentIndexes(updateCalls[0]!).name_idx).toEqual({
      fieldNames: ["name"],
      unique: false,
    });
    expect(sentIndexes(updateCalls[1]!).name_idx).toEqual({
      fieldNames: ["name"],
      unique: true,
    });
  });
});

describe("migration flow: an index whose fields the code reorders", () => {
  const nameOrg = { fields: ["name", "org"] };
  const orgName = { fields: ["org", "name"] };

  type RecordedIndex = SnapshotIndexConfig | "no index" | "no table";

  interface IndexDeploy {
    /** The index in the workspace when the deploy starts. */
    live: SnapshotIndexConfig | "no table";
    recorded: RecordedIndex;
    /** What each migration leaves of the recorded index. */
    migrated?: RecordedIndex[];
    code: SnapshotIndexConfig;
    maintenanceMode?: "migration" | "deploy" | false;
    /** Whether the migrations only run their scripts and change no table. */
    dataOnly?: boolean;
    /** Whether the script of the last migration fails. */
    scriptFails?: boolean;
    /** Whether the code adds a field that no migration includes, and the Platform refuses it. */
    localFieldRefused?: boolean;
  }

  const describeIndex = (fieldNames: readonly string[] | undefined, unique = false) =>
    fieldNames ? `${unique ? "unique " : ""}${fieldNames.join()}` : "none";

  function changesBetween(
    before: TailorDBSnapshotType | undefined,
    after: TailorDBSnapshotType | undefined,
  ): DiffChange[] {
    if (!before || !after) {
      return [...(before ? [tableRemoved(before)] : []), ...(after ? [tableAdded(after)] : [])];
    }
    const index = { tableName: "User", indexName: "byFields" };
    const [from, to] = [before.indexes?.byFields, after.indexes?.byFields];
    const { org } = userType({}).fields;
    return [
      { kind: "field_modified", tableName: "User", fieldName: "org", before: org, after: org },
      ...(from && to && from !== to
        ? [{ kind: "index_modified" as const, ...index, before: from, after: to }]
        : []),
      ...(from && !to ? [{ kind: "index_removed" as const, ...index, before: from }] : []),
      ...(!from && to ? [{ kind: "index_added" as const, ...index, after: to }] : []),
    ];
  }

  /**
   * Deploy migrations with scripts.
   * @param deploy - The index at each place, and how the deploy runs
   * @returns How the deploy failed, if it did, the index the last script ran with, and the index in
   * the workspace before the deploy and after each write or deletion that changed it, counting a
   * refused write
   */
  async function deployIndex(deploy: IndexDeploy) {
    using _logger = silenceLogger("info", "warn", "success", "log");
    const { live, recorded, code, maintenanceMode = "migration", scriptFails } = deploy;
    const { migrated = [recorded], dataOnly = false, localFieldRefused = false } = deploy;
    const tables = [recorded, ...migrated].map((index): Record<string, TailorDBSnapshotType> =>
      index === "no table"
        ? {}
        : { User: userType(index === "no index" ? {} : { byFields: index }) },
    );
    const checkpoint = createRemoteCheckpoint(0);
    vi.mocked(migrationModule.updateMigrationLabel).mockImplementation(checkpoint.record);
    vi.mocked(reconstructSnapshotFromMigrations).mockImplementation((_migrationsDir, maxVersion) =>
      snapshotAt(Object.fromEntries(tables.entries()), maxVersion),
    );
    const client = checkpoint.createMockClient({
      listTailorDBTypes: async () => ({
        tailordbTypes:
          live === "no table"
            ? []
            : [
                {
                  name: "User",
                  schema: {
                    indexes: {
                      byFields: { fieldNames: live.fields, unique: live.unique ?? false },
                    },
                  },
                },
              ],
      }),
    });
    const updateTable = client.updateTailorDBType.getMockImplementation();
    assert(updateTable);
    client.updateTailorDBType.mockImplementation(async (request, options) => {
      if (request.tailordbType?.schema?.fields?.age) throw new Error("local field refused");
      return await updateTable(request, options);
    });
    const codeTable = userType({ byFields: code });
    const planResult = createPlanResult({
      type:
        live === "no table"
          ? { creates: [typeEntry("User")] }
          : migrated.includes("no table")
            ? { deletes: [typeDeletion("User")], creates: [typeEntry("User")] }
            : { updates: [typeEntry("User")] },
      local: [
        localFieldRefused
          ? {
              ...codeTable,
              fields: { ...codeTable.fields, age: { type: "integer", required: false } },
            }
          : codeTable,
      ],
      context: { config: { ...mockConfig, maintenanceMode } },
    });
    planResult.context.pendingMigrations = checkpoint.mockPending(
      migrated.map((_index, position) =>
        mkPendingMigration(
          dataOnly ? [] : changesBetween(tables[position]?.User, tables[position + 1]?.User),
          { number: position + 1 },
        ),
      ),
    );

    const history = () => {
      const writes = tailordbTypeWrites(client).map(({ order, tailordbType }) => {
        const index = tailordbType.schema?.indexes?.byFields;
        return { order, index: describeIndex(index?.fieldNames, index?.unique) };
      });
      const deletions = deleteOrders(client, "test-ns", "User").table.map((order) => ({
        order,
        index: "none",
      }));
      const changes = [...writes, ...deletions].toSorted((a, b) => a.order - b.order);
      const before = live === "no table" ? "none" : describeIndex(live.fields, live.unique);
      return [before, ...changes.map(({ index }) => index)].filter(
        (index, position, indexes) => index !== indexes[position - 1],
      );
    };
    let inScript: string | undefined;
    for (const position of migrated.keys()) {
      vi.mocked(migrationModule.executeMigrations).mockImplementationOnce(async () => {
        inScript = history().at(-1);
        if (scriptFails && position === migrated.length - 1) throw new Error("script failed");
      });
    }

    const releases: MaintenanceModeRelease[] = [];
    const failure = await applyTailorDB(client, planResult, "create-update", {
      holdMaintenanceMode: (release) => releases.push(release),
    }).then(
      () => undefined,
      (error: unknown) => toError(error).message,
    );
    for (const release of releases) await release(client);
    return { failure, inScript, history: history() };
  }

  describe.each(["migration", "deploy", false] as const)(
    "with maintenanceMode %s",
    (maintenanceMode) => {
      const reordered = { live: orgName, recorded: orgName, code: nameOrg, maintenanceMode };

      test("rebuilds it once, after the migrations", async () => {
        expect(await deployIndex(reordered)).toEqual({
          inScript: "org,name",
          history: ["org,name", "name,org"],
        });
      });

      test("leaves it alone when a migration fails", async () => {
        expect(await deployIndex({ ...reordered, scriptFails: true })).toEqual({
          failure: "script failed",
          inScript: "org,name",
          history: ["org,name"],
        });
      });

      test("leaves it alone when a local definition that no migration includes is refused", async () => {
        expect(await deployIndex({ ...reordered, localFieldRefused: true })).toEqual({
          failure: "local field refused",
          inScript: "org,name",
          history: ["org,name"],
        });
      });
    },
  );

  test("leaves it alone in a namespace whose migrations finished when another's fail", async () => {
    using _logger = silenceLogger("info", "warn", "success", "log");
    const checkpoints = new Map([
      ["finished-ns", 0],
      ["failing-ns", 0],
    ]);
    vi.mocked(migrationModule.updateMigrationLabel).mockImplementation(
      async (_client, _workspaceId, namespace, number) => {
        checkpoints.set(namespace, number);
        return true;
      },
    );
    vi.mocked(reconstructSnapshotFromMigrations).mockImplementation((_migrationsDir, maxVersion) =>
      snapshotAt(
        {
          0: { User: userType({ byFields: orgName }) },
          1: { User: userType({ byFields: orgName }) },
        },
        maxVersion,
      ),
    );
    vi.mocked(migrationModule.executeMigrations)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("script failed"));
    const client = createRemoteCheckpoint(0).createMockClient({
      getMetadata: async ({ trn }) => ({
        metadata: {
          labels: { "sdk-migration": `m000${checkpoints.get(trn?.split(":").at(-1) ?? "")}` },
        },
      }),
      listTailorDBTypes: async () => ({
        tailordbTypes: [
          {
            name: "User",
            schema: { indexes: { byFields: { fieldNames: orgName.fields, unique: false } } },
          },
        ],
      }),
    });
    const { org } = userType({}).fields;
    const migrations = [...checkpoints.keys()].map((namespace) =>
      mkPendingMigration(
        [{ kind: "field_modified", tableName: "User", fieldName: "org", before: org, after: org }],
        { namespace },
      ),
    );
    vi.mocked(getNamespacesWithMigrations).mockReturnValue(migrations);
    onTestFinished(() => void vi.mocked(getNamespacesWithMigrations).mockReset());
    const planResult = createPlanResult({
      type: { updates: migrations.map(({ namespace }) => typeEntry("User", { namespace })) },
      context: {
        namespacesWithMigrations: migrations,
        tailorDBInputs: migrations.map(({ namespace }) => ({
          namespace,
          config: { files: [] },
          types: { User: userType({ byFields: nameOrg }) },
        })),
      },
    });
    planResult.context.pendingMigrations = mockPendingMigrations(migrations, (namespace) => ({
      number: checkpoints.get(namespace) ?? 0,
      historyId: null,
    }));

    await expect(applyTailorDB(client, planResult, "create-update")).rejects.toThrow(
      "script failed",
    );

    expect(Object.fromEntries(checkpoints)).toEqual({ "finished-ns": 1, "failing-ns": 0 });
    const orders = tailordbTypeWrites(client).map(({ namespaceName, tailordbType }) =>
      [namespaceName, tailordbType.schema?.indexes?.byFields?.fieldNames?.join()].join(": "),
    );
    expect(new Set(orders)).toEqual(new Set(["finished-ns: org,name", "failing-ns: org,name"]));
  });

  test.each([
    { unique: true, history: ["org,name", "unique name,org"] },
    { unique: false, history: ["unique org,name", "name,org"] },
  ])(
    "rebuilds it once when a migration also sets unique to $unique",
    async ({ unique, history }) => {
      const before = { ...orgName, unique: !unique };
      const after = { ...nameOrg, unique };

      expect(
        await deployIndex({ live: before, recorded: before, migrated: [after], code: after }),
      ).toMatchObject({ history });
    },
  );

  describe("when a migration replaces it and a later one brings it back", () => {
    const uniqueNameOrg = { ...nameOrg, unique: true };
    const uniqueOrgName = { ...orgName, unique: true };
    const unique = { live: uniqueOrgName, recorded: uniqueOrgName, code: uniqueNameOrg };

    test.each([
      { replacedBy: "no index" as const, between: "none" },
      { replacedBy: orgName, between: "org,name" },
      { replacedBy: { fields: ["org"], unique: true }, between: "unique org" },
    ])(
      "leaves it alone until then, and builds it once, in the order of the code, after $between",
      async ({ replacedBy, between }) => {
        expect(
          await deployIndex({ ...unique, migrated: [uniqueOrgName, replacedBy, uniqueNameOrg] }),
        ).toMatchObject({ history: ["unique org,name", between, "unique name,org"] });
      },
    );

    test("builds it once, in the order of the code, in a table created again", async () => {
      expect(
        await deployIndex({
          live: orgName,
          recorded: orgName,
          migrated: ["no table", nameOrg],
          code: nameOrg,
        }),
      ).toEqual({ inScript: "name,org", history: ["org,name", "none", "name,org"] });
    });

    test("builds it once, in the order of the code, after maintenance mode drops an index that no migration includes", async () => {
      expect(
        await deployIndex({ live: orgName, recorded: "no index", dataOnly: true, code: nameOrg }),
      ).toEqual({
        inScript: "none",
        history: ["org,name", "none", "name,org"],
      });
    });

    test("leaves an index that no migration includes alone until its local definition is refused", async () => {
      expect(
        await deployIndex({
          live: orgName,
          recorded: "no index",
          dataOnly: true,
          code: nameOrg,
          maintenanceMode: false,
          localFieldRefused: true,
        }),
      ).toEqual({
        failure: "local field refused",
        inScript: "org,name",
        history: ["org,name", "none"],
      });
    });

    test("brings it back in the order it had when the migration that replaces it fails", async () => {
      expect(
        await deployIndex({
          live: uniqueNameOrg,
          recorded: uniqueOrgName,
          migrated: ["no index"],
          code: nameOrg,
          scriptFails: true,
        }),
      ).toEqual({
        failure: "script failed",
        inScript: "none",
        history: ["unique name,org", "none", "unique name,org"],
      });
    });

    test.each([
      {
        origin: "a migration of the deploy adds",
        deploy: {
          live: orgName,
          recorded: orgName,
          migrated: ["no index", orgName, uniqueOrgName],
        },
        history: ["org,name", "none", "name,org"],
      },
      {
        origin: "the deploy creates from the checkpoint",
        deploy: { live: "no table", recorded: orgName, migrated: [uniqueOrgName] },
        history: ["none", "name,org"],
      },
    ] satisfies { origin: string; deploy: Partial<IndexDeploy>; history: string[] }[])(
      "keeps the order of the code when making an index that $origin unique fails",
      async ({ deploy, history }) => {
        expect(await deployIndex({ ...deploy, code: nameOrg, scriptFails: true })).toEqual({
          failure: "script failed",
          inScript: "name,org",
          history,
        });
      },
    );
  });

  describe("in a deploy before the migration that makes it unique", () => {
    const madeUnique = {
      live: nameOrg,
      recorded: orgName,
      migrated: [{ ...nameOrg, unique: true }],
      code: { ...nameOrg, unique: true },
    };

    test("rebuilds it only as the unique index", async () => {
      expect(await deployIndex(madeUnique)).toEqual({
        inScript: "name,org",
        history: ["name,org", "unique name,org"],
      });
    });

    test("leaves it alone when the migration fails", async () => {
      expect(await deployIndex({ ...madeUnique, scriptFails: true })).toEqual({
        failure: "script failed",
        inScript: "name,org",
        history: ["name,org"],
      });
    });
  });
});
