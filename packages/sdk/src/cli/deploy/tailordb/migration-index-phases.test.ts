/**
 * Breaking table-level index changes must be relaxed in the Pre-phase (previous
 * definition, or absent for additions) so migrate.ts can reconcile duplicate
 * rows before the Post-phase enforces the unique index.
 */

import { describe, test, expect, vi, beforeEach, onTestFinished } from "vitest";
import { toError } from "#/cli/errors/errors";
import { getNamespacesWithMigrations } from "#/cli/tailordb/migrate/config";
import { reconstructSnapshotFromMigrations } from "#/cli/tailordb/migrate/snapshot";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import * as migrationModule from "./migration";
import {
  createPlanResult,
  createRemoteCheckpoint,
  mkPendingMigration,
  mockConfig,
  mockPendingMigrations,
  type RemoteCheckpoint,
  snapshotAt,
  tailordbTypeWrites,
  typeEntry,
} from "./test-helpers/migration-apply";
import { applyTailorDB, type MaintenanceModeRelease } from "./index";
import type { OperatorClient } from "#/cli/platform/client";
import type { IndexDiffChange } from "#/cli/tailordb/migrate/diff-calculator";
import type { SnapshotIndexConfig } from "#/cli/tailordb/migrate/snapshot-types";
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

  interface IndexDeploy {
    /** The index in the workspace when the deploy starts. */
    live: SnapshotIndexConfig;
    recorded: SnapshotIndexConfig;
    /** What the migration changes the recorded index to. */
    migrated?: SnapshotIndexConfig;
    code: SnapshotIndexConfig;
    maintenanceMode?: "migration" | "deploy" | false;
    scriptFails?: boolean;
  }

  const describeIndex = (fieldNames: readonly string[] = [], unique = false) =>
    `${unique ? "unique " : ""}${fieldNames.join()}`;

  /**
   * Deploy a migration with a script.
   * @param deploy - The index at each place, and how the deploy runs
   * @returns How the deploy failed, if it did, the index the script ran with, and the index in the
   * workspace before the deploy and after each write that changed it
   */
  async function deployIndex(deploy: IndexDeploy) {
    using _logger = silenceLogger("info", "warn", "success", "log");
    const { live, recorded, migrated, code, maintenanceMode = "migration", scriptFails } = deploy;
    const checkpoint = createRemoteCheckpoint(0);
    vi.mocked(migrationModule.updateMigrationLabel).mockImplementation(checkpoint.record);
    vi.mocked(reconstructSnapshotFromMigrations).mockImplementation((_migrationsDir, maxVersion) =>
      snapshotAt(
        {
          0: { User: userType({ byFields: recorded }) },
          1: { User: userType({ byFields: migrated ?? recorded }) },
        },
        maxVersion,
      ),
    );
    const client = checkpoint.createMockClient({
      listTailorDBTypes: async () => ({
        tailordbTypes: [
          {
            name: "User",
            schema: {
              indexes: { byFields: { fieldNames: live.fields, unique: live.unique ?? false } },
            },
          },
        ],
      }),
    });
    const planResult = createPlanResult({
      type: { updates: [typeEntry("User")] },
      local: [userType({ byFields: code })],
      context: { config: { ...mockConfig, maintenanceMode } },
    });
    const { org } = userType({}).fields;
    planResult.context.pendingMigrations = checkpoint.mockPending([
      mkPendingMigration([
        { kind: "field_modified", tableName: "User", fieldName: "org", before: org, after: org },
        ...(migrated
          ? [
              {
                kind: "index_modified" as const,
                tableName: "User",
                indexName: "byFields",
                before: recorded,
                after: migrated,
              },
            ]
          : []),
      ]),
    ]);

    const history = () =>
      [
        describeIndex(live.fields, live.unique),
        ...tailordbTypeWrites(client).map(({ tailordbType }) => {
          const index = tailordbType.schema?.indexes?.byFields;
          return describeIndex(index?.fieldNames, index?.unique);
        }),
      ].filter((index, position, indexes) => index !== indexes[position - 1]);
    let inScript: string | undefined;
    vi.mocked(migrationModule.executeMigrations).mockImplementationOnce(async () => {
      inScript = history().at(-1);
      if (scriptFails) throw new Error("script failed");
    });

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
        await deployIndex({ live: before, recorded: before, migrated: after, code: after }),
      ).toMatchObject({ history });
    },
  );

  describe("in a deploy before the migration that makes it unique", () => {
    const madeUnique = {
      live: nameOrg,
      recorded: orgName,
      migrated: { ...nameOrg, unique: true },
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
