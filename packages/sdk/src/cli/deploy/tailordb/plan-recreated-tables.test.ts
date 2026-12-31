/**
 * How the state an earlier deploy or a pending migration leaves changes the plan of a table that the
 * local definitions keep. A table whose current records must not survive the deploy is planned as a
 * deletion of the remote table plus a creation, instead of an update: one whose deletion an earlier
 * deploy left unfinished, and one that a pending migration removes or renames away. An update that
 * only takes a table out of maintenance mode is marked.
 */

import { create, type MessageInitShape } from "@bufbuild/protobuf";
import {
  TailorDBType_DisableGqlOperationsSchema,
  TailorDBTypeSchema,
} from "@tailor-platform/tailor-proto/tailordb_resource_pb";
import { describe, test, expect, vi } from "vitest";
import { SCHEMA_SNAPSHOT_VERSION } from "#/cli/tailordb/migrate/diff-calculator";
import { captureMigrationFileState } from "#/cli/tailordb/migrate/file-state";
import { normalizeSchemaSnapshot } from "#/cli/tailordb/migrate/snapshot";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { validateAndDetectMigrations } from "./migration-validation";
import { mkPendingMigration } from "./test-helpers/migration-apply";
import { planTailorDB } from "./index";
import type { LoadedConfig } from "#/cli/config/config-loader";
import type { Application } from "#/cli/services/application";
import type { TailorDBService } from "#/cli/services/tailordb/service";
import type { DiffChange } from "#/cli/tailordb/migrate/diff-calculator";
import type { SnapshotSettings } from "#/cli/tailordb/migrate/snapshot-types";
import type { PendingMigration } from "#/cli/tailordb/migrate/types";

vi.mock("./migration-validation", () => ({
  validateAndDetectMigrations: vi.fn(),
  logMigrationPlanNotices: vi.fn(),
}));

const NAMESPACE = "tailordb";
const config = { path: "/test/tailor.config.ts" } as LoadedConfig;

function postTable(withPermission: boolean) {
  return {
    name: "Post",
    pluralForm: "Posts",
    fields: { id: { type: "uuid" as const, required: true } },
    ...(withPermission
      ? {
          permissions: {
            gql: [{ conditions: [], actions: ["read" as const], permit: "allow" as const }],
          },
        }
      : {}),
  };
}

const removePost: DiffChange = {
  kind: "table_removed",
  tableName: "Post",
  before: postTable(false),
};
const addPost: DiffChange = { kind: "table_added", tableName: "Post", after: postTable(false) };

function pending(number: number, changes: DiffChange[]): PendingMigration {
  return mkPendingMigration(changes, { namespace: NAMESPACE, number, hasScript: false });
}

type MigrationState = Awaited<ReturnType<typeof validateAndDetectMigrations>>;

type PlanOptions = {
  withPermission?: boolean;
  pendingMigrations?: PendingMigration[];
  unfinishedRemovals?: string[];
  leftByEarlierDeploy?: Partial<MigrationState>;
  settings?: SnapshotSettings;
  namespaceConfig?: TailorDBService["config"];
  remoteTables?: MessageInitShape<typeof TailorDBTypeSchema>[];
  forceApplyAll?: boolean;
};

function plan(options: PlanOptions) {
  const { withPermission = false } = options;
  vi.mocked(validateAndDetectMigrations).mockResolvedValue({
    namespacesWithMigrations: [],
    migrationFileState: captureMigrationFileState([]),
    checkpointRepairs: [],
    pendingMigrations: options.pendingMigrations ?? [],
    inProgressMigrations: {},
    maintenanceModeCheckpoints: {},
    interruptedMigrations: {},
    unfinishedRemovals: options.unfinishedRemovals
      ? new Map([[NAMESPACE, { migrationNumber: 1, tableNames: options.unfinishedRemovals }]])
      : new Map(),
    ...options.leftByEarlierDeploy,
  } as unknown as MigrationState);
  const client = mockOperatorClient({
    listTailorDBServices: {
      tailordbServices: [{ namespace: { name: NAMESPACE } }],
      nextPageToken: "",
    },
    listTailorDBTypes: {
      tailordbTypes: options.remoteTables ?? [{ name: "Post" }],
      nextPageToken: "",
    },
    listTailorDBGQLPermissions: {
      permissions: [{ typeName: "Post", permission: { policies: [] } }],
      nextPageToken: "",
    },
    getMetadata: { metadata: { labels: {} } },
  });
  const service = {
    namespace: NAMESPACE,
    config: options.namespaceConfig ?? {},
    types: {},
    typeSourceInfo: {},
    loadTypes: vi.fn().mockResolvedValue({}),
  } as unknown as TailorDBService;
  const application = {
    name: "test-app",
    env: {},
    tailorDBServices: [service],
    executorService: undefined,
  } as unknown as Application;
  return planTailorDB({
    client,
    workspaceId: "test-workspace",
    application,
    applications: [],
    owner: { kind: "application", name: "test-app", id: undefined },
    forRemoval: false,
    config,
    forceApplyAll: options.forceApplyAll ?? false,
    migrationTestSnapshots: new Map([
      [
        NAMESPACE,
        normalizeSchemaSnapshot({
          version: SCHEMA_SNAPSHOT_VERSION,
          namespace: NAMESPACE,
          createdAt: "2026-01-01T00:00:00.000Z",
          tables: { Post: { ...postTable(withPermission), settings: options.settings } },
        }),
      ],
    ]),
  });
}

describe("planTailorDB: a table whose deletion is unfinished and that a later migration adds again", () => {
  test("plans a deletion and a creation of the table, not an update", async () => {
    const result = await plan({ unfinishedRemovals: ["Post"] });

    expect(result.changeSet.type.deletes.map((entry) => entry.name)).toEqual(["Post"]);
    expect(result.changeSet.type.creates.map((entry) => entry.name)).toEqual(["Post"]);
    expect(result.changeSet.type.updates).toEqual([]);
    expect(result.changeSet.type.unchanged).toEqual([]);
  });

  test("plans a deletion and a creation of its GraphQL permission", async () => {
    const result = await plan({ withPermission: true, unfinishedRemovals: ["Post"] });

    expect(result.changeSet.gqlPermission.deletes.map((entry) => entry.name)).toEqual(["Post"]);
    expect(result.changeSet.gqlPermission.creates.map((entry) => entry.name)).toEqual(["Post"]);
    expect(result.changeSet.gqlPermission.updates).toEqual([]);
  });
});

describe("planTailorDB: a table the local definitions keep that a pending migration removes", () => {
  test.each([
    { removal: "a removal", removing: removePost },
    {
      removal: "a rename",
      removing: {
        kind: "table_renamed",
        tableName: "Archive",
        previousTableName: "Post",
        before: postTable(false),
        after: { ...postTable(false), name: "Archive", pluralForm: "Archives" },
      } satisfies DiffChange,
    },
  ])(
    "plans a deletion and a creation of the table and its permission after $removal",
    async ({ removing }) => {
      const result = await plan({
        withPermission: true,
        pendingMigrations: [pending(2, [removing]), pending(3, [addPost])],
      });

      expect(result.changeSet.type.deletes.map((entry) => entry.name)).toEqual(["Post"]);
      expect(result.changeSet.type.creates.map((entry) => entry.name)).toEqual(["Post"]);
      expect(result.changeSet.type.updates).toEqual([]);
      expect(result.changeSet.gqlPermission.deletes.map((entry) => entry.name)).toEqual(["Post"]);
      expect(result.changeSet.gqlPermission.creates.map((entry) => entry.name)).toEqual(["Post"]);
    },
  );

  test("plans an update when no pending migration removes the table", async () => {
    const result = await plan({ pendingMigrations: [pending(2, [])] });

    expect(result.changeSet.type.deletes).toEqual([]);
    expect(result.changeSet.type.updates.map((entry) => entry.name)).toEqual(["Post"]);
  });
});

describe("planTailorDB: the tables pending migrations write", () => {
  test("lists a table a migration adds or changes, not one it only removes", async () => {
    const result = await plan({
      pendingMigrations: [
        pending(1, [removePost]),
        pending(2, [
          {
            kind: "table_added",
            tableName: "Archive",
            after: { ...postTable(false), name: "Archive" },
          },
          {
            kind: "field_added",
            tableName: "Comment",
            fieldName: "note",
            after: { type: "string", required: false },
          },
        ]),
      ],
    });

    expect(result.context.tablesWrittenByMigrations).toEqual([
      { namespace: NAMESPACE, name: "Archive" },
      { namespace: NAMESPACE, name: "Comment" },
    ]);
  });
});

describe("planTailorDB: a table an earlier deploy left in maintenance mode", () => {
  const recorded = { maintenanceModeCheckpoints: { [NAMESPACE]: 1 } };

  async function restrictedTable(options: PlanOptions, description?: string) {
    const { changeSet } = await plan({ ...options, remoteTables: [] });
    const table = create(TailorDBTypeSchema, changeSet.type.creates[0]!.request.tailordbType);
    if (description !== undefined) table.schema!.description = description;
    const remoteSettings = table.schema!.settings!;
    remoteSettings.bulkUpsert = false;
    remoteSettings.publishRecordEvents = false;
    remoteSettings.disableGqlOperations ??= create(TailorDBType_DisableGqlOperationsSchema);
    Object.assign(remoteSettings.disableGqlOperations, {
      create: true,
      update: true,
      delete: true,
    });
    return table;
  }

  test.each<{ record: string; leftByEarlierDeploy: Partial<MigrationState> }>([
    {
      record: "a migration in progress",
      leftByEarlierDeploy: { inProgressMigrations: { [NAMESPACE]: { number: 2, kind: "steps" } } },
    },
    { record: "a maintenance mode not lifted", leftByEarlierDeploy: recorded },
    {
      record: "a migration interrupted before it was recorded",
      leftByEarlierDeploy: { interruptedMigrations: { [NAMESPACE]: 2 } },
    },
  ])("marks an update that only takes it out after $record", async ({ leftByEarlierDeploy }) => {
    const local = {
      settings: { bulkUpsert: true, publishEvents: true },
      namespaceConfig: { files: [], gqlOperations: { read: false } },
    };
    const result = await plan({
      ...local,
      leftByEarlierDeploy,
      remoteTables: [await restrictedTable(local)],
    });

    expect(result.changeSet.type.updates).toEqual([
      expect.objectContaining({ name: "Post", leavesMaintenanceMode: true }),
    ]);
  });

  test.each([
    { update: "that enables writes without such a deploy", description: undefined, state: {} },
    { update: "that also changes the definition", description: "Outdated", state: recorded },
  ])("does not mark an update $update", async ({ description, state }) => {
    const result = await plan({
      leftByEarlierDeploy: state,
      remoteTables: [await restrictedTable({}, description)],
    });

    expect(result.changeSet.type.updates.map((entry) => entry.name)).toEqual(["Post"]);
    expect(result.changeSet.type.updates[0]).not.toHaveProperty("leavesMaintenanceMode");
  });

  test("marks a table configured without writes as forced by the SDK version only", async () => {
    const local = {
      settings: { gqlOperations: { create: false, update: false, delete: false } },
    };
    const result = await plan({
      ...local,
      leftByEarlierDeploy: recorded,
      remoteTables: [await restrictedTable(local)],
      forceApplyAll: true,
    });

    expect(result.changeSet.type.updates).toEqual([
      expect.objectContaining({ name: "Post", forcedBySdkVersion: true }),
    ]);
    expect(result.changeSet.type.updates[0]).not.toHaveProperty("leavesMaintenanceMode");
  });
});
