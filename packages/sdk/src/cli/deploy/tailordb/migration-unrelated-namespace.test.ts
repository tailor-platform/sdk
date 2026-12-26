/**
 * When some namespace has pending migrations, the whole apply takes the
 * migration flow — but that flow must not drop changes planned for OTHER
 * namespaces that have no pending migration (e.g. a fresh deploy where the
 * main namespace runs its baseline migration while a second namespace has
 * plain tables to create).
 */

import { describe, test, expect, vi, beforeEach } from "vitest";
import {
  enumValueInUseError,
  requiredFieldNullValuesError,
} from "#/cli/commands/tailordb/migrate/test-helpers/platform-errors";
import { errorToJson } from "#/cli/errors/error-json";
import * as migrationModule from "./migration";
import {
  createPlanResult,
  createRemoteCheckpoint,
  gqlPermissionEntry,
  mkPendingMigration as createPendingMigration,
  type RemoteCheckpoint,
  snapshotTable,
  tableAdded,
  typeDeletion,
  typeEntry,
} from "./test-helpers/migration-apply";
import { applyTailorDB } from "./index";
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
  reconstructSnapshotFromMigrations: vi.fn().mockReturnValue({
    version: 1,
    namespace: "test-ns",
    createdAt: "2026-01-01T00:00:00.000Z",
    tables: {
      User: {
        name: "User",
        pluralForm: "users",
        fields: { name: { type: "string", required: true } },
      },
    },
  }),
}));

describe("migration flow: namespaces without pending migrations", () => {
  function createMockPlanResult() {
    return createPlanResult({
      type: {
        creates: [typeEntry("Event", { namespace: "analytics-ns" })],
        updates: [typeEntry("Session", { namespace: "analytics-ns" })],
        deletes: [typeDeletion("Legacy", "analytics-ns")],
      },
      gqlPermission: { creates: [gqlPermissionEntry("Event", "analytics-ns")] },
      application: { authServices: [] },
    });
  }

  function mkPendingMigration(): PendingMigration {
    return createPendingMigration([tableAdded(snapshotTable("User", {}))], {
      number: 0,
      hasScript: false,
    });
  }

  let checkpoint: RemoteCheckpoint;

  beforeEach(() => {
    checkpoint = createRemoteCheckpoint(null);
    vi.mocked(migrationModule.updateMigrationLabel).mockImplementation(checkpoint.record);
  });

  test("applies type and gqlPermission changes of a namespace without pending migrations", async () => {
    const client = checkpoint.createMockClient();
    const planResult = createMockPlanResult();

    planResult.context.pendingMigrations = checkpoint.mockPending([mkPendingMigration()]);

    await applyTailorDB(client, planResult, "create-update");

    const createdTypes = vi.mocked(client.createTailorDBType).mock.calls.map((call) => {
      const request = call[0];
      return `${request.namespaceName}/${request.tailordbType?.name}`;
    });
    expect(createdTypes).toContain("analytics-ns/Event");

    const updatedTypes = vi.mocked(client.updateTailorDBType).mock.calls.map((call) => {
      const request = call[0];
      return `${request.namespaceName}/${request.tailordbType?.name}`;
    });
    expect(updatedTypes).toContain("analytics-ns/Session");

    const createdPermissions = vi
      .mocked(client.createTailorDBGQLPermission)
      .mock.calls.map((call) => {
        const request = call[0];
        return `${request.namespaceName}/${request.typeName}`;
      });
    expect(createdPermissions).toContain("analytics-ns/Event");

    const deletedTypes = vi.mocked(client.deleteTailorDBType).mock.calls.map((call) => {
      const request = call[0];
      return `${request.namespaceName}/${request.tailordbTypeName}`;
    });
    expect(deletedTypes).toContain("analytics-ns/Legacy");
  });

  const refusals = [
    {
      records: "records without a value",
      rejection: requiredFieldNullValuesError,
      code: "TAILORDB_REQUIRED_FIELD_HAS_NULL_VALUES",
      remedy: "Fill in those records first",
    },
    {
      records: "records holding a removed enum value",
      rejection: enumValueInUseError,
      code: "TAILORDB_ENUM_VALUE_IN_USE",
      remedy: "Change those records to a value the field keeps first",
    },
  ];
  test.each(
    refusals.flatMap((refusal) => [
      {
        ...refusal,
        when: "alongside another namespace's migration",
        pending: () => [mkPendingMigration()],
        migrationTest: false,
        next: ", then deploy again",
      },
      {
        ...refusal,
        when: "when no migration is pending",
        pending: () => [],
        migrationTest: false,
        next: ", then deploy again",
      },
      {
        ...refusal,
        when: "in a migration test",
        pending: () => [mkPendingMigration()],
        migrationTest: true,
        next: "",
      },
    ]),
  )(
    "says how to proceed when $records refuse a table update $when",
    async ({ rejection, code, remedy, pending, migrationTest, next }) => {
      const client = checkpoint.createMockClient();
      vi.mocked(client.updateTailorDBType).mockRejectedValue(rejection());
      const planResult = createMockPlanResult();
      planResult.context.pendingMigrations = checkpoint.mockPending(pending());
      planResult.context.migrationTest = migrationTest;

      const error = await applyTailorDB(client, planResult, "create-update").catch(
        (failure: unknown) => failure,
      );

      expect(errorToJson(error).error).toMatchObject({
        code,
        suggestion: expect.stringMatching(
          /`tailor query`.*`migration` configured.*`tailor tailordb migration generate --config=\S*\/test\/tailor\.config\.ts`/s,
        ),
      });
      expect(errorToJson(error).error.suggestion).toContain(remedy);
      expect(errorToJson(error).error.suggestion).toContain(`\`tailor query\`${next}. For`);
    },
  );

  test("writes the metadata of tables planned alongside a migration", async () => {
    // The migration flow applies tables through its own phases, so it has to write
    // their metadata itself. Leaving it to the non-migration branch would skip a
    // cross-config dependency record on any deploy that carries a migration, and
    // the owner's next solo deploy would turn publishing off without asking.
    const client = checkpoint.createMockClient();
    const planResult = createMockPlanResult();

    planResult.context.pendingMigrations = checkpoint.mockPending([mkPendingMigration()]);

    await applyTailorDB(client, planResult, "create-update");

    const trns = vi.mocked(client.setMetadata).mock.calls.map((call) => call[0].trn);
    expect(trns).toContain("trn:v1:workspace:test-workspace:tailordb:analytics-ns:type:Event");
    expect(trns).toContain("trn:v1:workspace:test-workspace:tailordb:analytics-ns:type:Session");
  });
});
