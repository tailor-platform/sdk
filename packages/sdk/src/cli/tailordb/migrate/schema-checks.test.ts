import * as fs from "node:fs";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { afterEach, describe, expect, test, vi } from "vitest";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { logger } from "#/cli/ui/logger";
import {
  computeSourceScriptHash,
  extractSourceScriptHash,
} from "#/parser/service/tailordb/type-script";
import { omitUndefined } from "#/utils/omit-undefined";
import {
  formatMigrationCheckResults,
  buildInProgressSnapshot,
  formatRemoteVerificationResults,
  logRemoteDriftGuidance,
  remoteDriftGuidance,
  verifyRemoteSchema,
  type RemoteDriftGuidance,
} from "./schema-checks";
import {
  applyDiffToSnapshot,
  MISSING_REMOTE_SCRIPT_HASH_SUFFIX,
  SCHEMA_SNAPSHOT_VERSION,
  type SchemaSnapshot,
  type TailorDBSnapshotType,
} from "./snapshot";
import { generateTailorDBTypeManifestFromSnapshot } from "./snapshot-manifest";
import { createMockMigrationDiff } from "./test-helpers/migration-diff";
import {
  remoteType,
  restrictedRemoteType,
  type RemoteTailorDBType,
  snapshotField,
  snapshotType,
  writeDiff,
  writeInitialSchema,
} from "./test-helpers/schema-fixtures";
import type { LoadedConfig } from "#/cli/config/config-loader";
import type { OperatorClient } from "#/cli/platform/client";
import type { MigrationDiff } from "./diff-calculator";
import type { SchemaDrift } from "./types";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { MetadataSchema } from "@tailor-platform/tailor-proto/metadata_resource_pb";
import type { TailorDBTypeSchema } from "@tailor-platform/tailor-proto/tailordb_resource_pb";

const missingHashDrift: SchemaDrift = {
  tableName: "Foo",
  kind: "script_mismatch",
  details: `Table 'Foo' ${MISSING_REMOTE_SCRIPT_HASH_SUFFIX}`,
};

const scriptsDifferDrift: SchemaDrift = {
  tableName: "Bar",
  kind: "script_mismatch",
  details: "Table 'Bar' scripts differ between remote and snapshot",
};

const conflictingHashDrift: SchemaDrift = {
  tableName: "Baz",
  kind: "script_mismatch",
  details: "Table 'Baz' has conflicting script hashes on remote",
};

const scriptNotOnRemoteDrift: SchemaDrift = {
  tableName: "Qux",
  kind: "script_mismatch",
  details: "Table 'Qux' has scripts in snapshot but not on remote",
};

function hasMissingHashHint(guidance: RemoteDriftGuidance | undefined): boolean {
  return guidance?.remedies.some((line) => line.includes("add the missing hashes")) ?? false;
}

const drifted = (drifts: SchemaDrift[], namespace = "main") => ({
  namespace,
  hasDrift: true,
  drifts,
});

describe("remoteDriftGuidance", () => {
  test("keeps the config, workspace, and profile of this run in the commands it suggests", () => {
    const guidance = remoteDriftGuidance(
      { configPath: "custom.config.ts", contextArgs: ["--workspace-id=ws-1", "--profile=staging"] },
      [drifted([scriptsDifferDrift])],
    );
    expect(guidance?.remedies.slice(0, 3)).toEqual([
      "Run `tailor tailordb migration status --config=custom.config.ts --workspace-id=ws-1 --profile=staging` to compare local vs remote.",
      "If remote is correct, update local tables and run `tailor tailordb migration generate --config=custom.config.ts`.",
      "If local migration history is correct, run `tailor tailordb migration sync '<N>' --namespace main --config=custom.config.ts --workspace-id=ws-1 --profile=staging` to overwrite remote.",
    ]);
  });

  test("lists the likely causes and the ways to resolve the drift", () => {
    expect(remoteDriftGuidance({}, [drifted([scriptsDifferDrift])])).toEqual({
      causes: [
        "Another developer applied different migrations",
        "Manual schema changes were made directly",
        "Migration history is out of sync",
      ],
      remedies: [
        "Run `tailor tailordb migration status` to compare local vs remote.",
        "If remote is correct, update local tables and run `tailor tailordb migration generate`.",
        "If local migration history is correct, run `tailor tailordb migration sync '<N>' --namespace main` to overwrite remote.",
        "If remote already matches another migration, run `tailor tailordb migration sync '<N>' --namespace main` with that migration to move only the checkpoint.",
      ],
    });
  });

  test("leaves the namespace to choose when several namespaces with a checkpoint drifted", () => {
    const guidance = remoteDriftGuidance({}, [
      drifted([scriptsDifferDrift], "main"),
      drifted([scriptsDifferDrift], "other"),
    ]);
    expect(guidance?.remedies[2]).toBe(
      "If local migration history is correct, run `tailor tailordb migration sync '<N>' --namespace '<namespace>'` to overwrite remote.",
    );
  });

  test("adds the missing-hash remedy when every drift is a missing script hash", () => {
    expect(hasMissingHashHint(remoteDriftGuidance({}, [drifted([missingHashDrift])]))).toBe(true);
  });

  test.each([
    {
      name: "a drift is not a missing script hash",
      results: [drifted([missingHashDrift, scriptsDifferDrift])],
    },
    {
      name: "only one of several namespaces has a non-missing-hash drift",
      results: [drifted([missingHashDrift]), drifted([scriptsDifferDrift], "other")],
    },
    { name: "a drift is a conflicting hash", results: [drifted([conflictingHashDrift])] },
    { name: "a script is not on the remote", results: [drifted([scriptNotOnRemoteDrift])] },
  ])("omits the missing-hash remedy when $name", ({ results }) => {
    expect(hasMissingHashHint(remoteDriftGuidance({}, results))).toBe(false);
  });

  test("adds the missing-hash remedy when namespaces without drift are ignored", () => {
    const guidance = remoteDriftGuidance({}, [
      drifted([missingHashDrift]),
      { namespace: "other", hasDrift: false, drifts: [] },
    ]);
    expect(hasMissingHashHint(guidance)).toBe(true);
  });

  test("gives no guidance when every drifted namespace has no checkpoint yet", () => {
    expect(
      remoteDriftGuidance({}, [
        { ...drifted([scriptsDifferDrift]), checkpointUnset: true },
        { namespace: "other", hasDrift: false, drifts: [] },
      ]),
    ).toBeUndefined();
  });

  test("gives the guidance when a namespace with a checkpoint also drifted", () => {
    const guidance = remoteDriftGuidance({}, [
      { ...drifted([scriptsDifferDrift], "fresh"), checkpointUnset: true },
      drifted([scriptsDifferDrift]),
    ]);
    expect(guidance?.remedies[2]).toContain("--namespace main");
  });
});

describe("logRemoteDriftGuidance", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("prints the causes and the remedies under their headings", () => {
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});
    vi.spyOn(logger, "newline").mockImplementation(() => {});
    logRemoteDriftGuidance({}, [drifted([scriptsDifferDrift])]);
    expect(infoSpy.mock.calls).toEqual([
      ["This may indicate:"],
      ["  - Another developer applied different migrations", { mode: "plain" }],
      ["  - Manual schema changes were made directly", { mode: "plain" }],
      ["  - Migration history is out of sync", { mode: "plain" }],
      ["To resolve:"],
      ["  - Run `tailor tailordb migration status` to compare local vs remote.", { mode: "plain" }],
      [
        "  - If remote is correct, update local tables and run `tailor tailordb migration generate`.",
        { mode: "plain" },
      ],
      [
        "  - If local migration history is correct, run `tailor tailordb migration sync '<N>' --namespace main` to overwrite remote.",
        { mode: "plain" },
      ],
      [
        "  - If remote already matches another migration, run `tailor tailordb migration sync '<N>' --namespace main` with that migration to move only the checkpoint.",
        { mode: "plain" },
      ],
    ]);
  });

  test("prints nothing when every drifted namespace has no checkpoint yet", () => {
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});
    logRemoteDriftGuidance({}, [{ ...drifted([scriptsDifferDrift]), checkpointUnset: true }]);
    expect(infoSpy).not.toHaveBeenCalled();
  });
});

const scripted = (expr: string) => snapshotField("string", { hooks: { create: { expr } } });

function userSnapshot(fields: Record<string, ReturnType<typeof snapshotField>>): SchemaSnapshot {
  return {
    version: SCHEMA_SNAPSHOT_VERSION,
    namespace: "tailordb",
    createdAt: "2026-01-01T00:00:00.000Z",
    tables: {
      User: {
        name: "User",
        pluralForm: "Users",
        fields: { id: snapshotField("uuid", { required: true }), ...fields },
      },
    },
  };
}

function deployedScriptHash(previous: SchemaSnapshot, diff: MigrationDiff): string | undefined {
  const target = applyDiffToSnapshot(previous, diff).tables.User!;
  const expr = generateTailorDBTypeManifestFromSnapshot(target).schema?.typeHook?.create?.expr;
  return expr ? extractSourceScriptHash(expr) : undefined;
}

describe("buildInProgressSnapshot", () => {
  test.each([
    [
      "a removed field",
      {
        kind: "field_removed",
        tableName: "User",
        fieldName: "legacy",
        before: scripted('"legacy"'),
      },
    ],
    [
      "the old field of a rename",
      {
        kind: "field_renamed",
        tableName: "User",
        fieldName: "renamed",
        previousFieldName: "legacy",
        before: scripted('"legacy"'),
        after: snapshotField("string"),
      },
    ],
  ] as const)(
    "hashes the table scripts the deploy wrote while %s is kept for the script",
    (_label, change) => {
      const previous = userSnapshot({ name: scripted('"name"'), legacy: scripted('"legacy"') });
      const diff = createMockMigrationDiff({
        changes: [change],
        requiresMigrationScript: true,
      });

      const expected = buildInProgressSnapshot(previous, diff).tables.User!;

      expect(expected.fields.legacy).toBeDefined();
      expect(computeSourceScriptHash(expected.fields)).toBe(deployedScriptHash(previous, diff));
    },
  );

  test("hashes the table scripts the deploy wrote while a removed nested member is kept for the script", () => {
    const before = snapshotField("nested", {
      fields: { street: snapshotField("string"), legacy: scripted('"legacy"') },
    });
    const after = snapshotField("nested", { fields: { street: snapshotField("string") } });
    const previous = userSnapshot({ name: scripted('"name"'), address: before });
    const diff = createMockMigrationDiff({
      changes: [{ kind: "field_modified", tableName: "User", fieldName: "address", before, after }],
      requiresMigrationScript: true,
    });

    const expected = buildInProgressSnapshot(previous, diff).tables.User!;

    expect(expected.fields.address?.fields?.legacy).toBeDefined();
    expect(computeSourceScriptHash(expected.fields)).toBe(deployedScriptHash(previous, diff));
  });
});

describe("verifyRemoteSchema", () => {
  function migrationsDirWith(tables: Record<string, TailorDBSnapshotType>): string {
    const dir = tempDirForTest("schema-checks-verify-");
    writeInitialSchema(dir, tables);
    return dir;
  }

  function migrationsDirWithUser(): string {
    return migrationsDirWith({ User: snapshotType("User") });
  }

  function remoteClient(
    metadata: MessageInitShape<typeof MetadataSchema>,
    remoteTypes: MessageInitShape<typeof TailorDBTypeSchema>[],
  ) {
    return mockOperatorClient({
      getMetadata: { metadata },
      listTailorDBTypes: { tailordbTypes: remoteTypes, nextPageToken: "" },
      listTailorDBGQLPermissions: { permissions: [], nextPageToken: "" },
    });
  }

  function verify(client: OperatorClient, migrationsDir: string) {
    return verifyRemoteSchema(
      client,
      "workspace",
      [{ namespace: "tailordb", migrationsDir }],
      {} as LoadedConfig,
      [],
    );
  }

  test("verifies a deployed namespace without a checkpoint against 0000", async () => {
    const client = remoteClient({ labels: {} }, [remoteType("User", ["id", "name"])]);

    await expect(verify(client, migrationsDirWithUser())).resolves.toEqual([
      {
        namespace: "tailordb",
        remoteMigrationNumber: 0,
        pendingAfter: 0,
        drifts: [],
        hasDrift: false,
        checkpointUnset: true,
      },
    ]);
  });

  test("reports where a deployed namespace without a checkpoint differs from 0000", async () => {
    const client = remoteClient({ labels: {} }, [remoteType("User", ["id", "name", "legacyCode"])]);

    const [result] = await verify(client, migrationsDirWithUser());

    expect(result).toMatchObject({ hasDrift: true, checkpointUnset: true });
    expect(result?.drifts).toEqual([
      expect.objectContaining({ tableName: "User", fieldName: "legacyCode" }),
    ]);
  });

  test("skips a namespace that has metadata but no tables yet", async () => {
    const client = remoteClient({ labels: {} }, []);

    await expect(verify(client, migrationsDirWithUser())).resolves.toEqual([
      {
        namespace: "tailordb",
        remoteMigrationNumber: 0,
        pendingAfter: 0,
        drifts: [],
        hasDrift: false,
        skipped: "not_deployed",
      },
    ]);
  });

  test("queries the configured namespace even when 0000 records another one", async () => {
    const dir = migrationsDirWithUser();
    const schemaPath = path.join(dir, "0000", "schema.json");
    fs.writeFileSync(
      schemaPath,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(schemaPath, "utf-8")),
        namespace: "elsewhere",
      }),
    );
    const client = remoteClient({ labels: {} }, [remoteType("User", ["id", "name"])]);

    const [result] = await verify(client, dir);

    expect(result).toMatchObject({ hasDrift: false, checkpointUnset: true });
    expect(client.listTailorDBTypes).toHaveBeenCalledWith(
      expect.objectContaining({ namespaceName: "tailordb" }),
    );
  });

  test("accepts field defaults in 0000 that the remote does not carry", async () => {
    const itemFields = { name: snapshotField("string", { required: true, default: "unnamed" }) };
    const dir = migrationsDirWith({
      Item: { name: "Item", pluralForm: "Items", fields: itemFields },
    });
    const item = remoteType("Item", ["name"]);
    const remoteItem: MessageInitShape<typeof TailorDBTypeSchema> = omitUndefined({
      name: item.name,
      schema: omitUndefined({
        fields: item.schema?.fields,
        typeHook: {
          create: { expr: `_value // @sdk-source-hash:${computeSourceScriptHash(itemFields)}` },
        },
      }),
    });
    const client = remoteClient({ labels: {} }, [remoteItem]);

    const [result] = await verify(client, dir);

    expect(result).toMatchObject({ hasDrift: false, checkpointUnset: true });
  });

  describe("a migration left in progress", () => {
    const addStatus = (tableName: string) => ({
      kind: "field_added",
      tableName,
      fieldName: "status",
      after: snapshotField("string", { required: true }),
    });

    function migrationsDirAddingStatus(): string {
      const dir = migrationsDirWithUser();
      writeDiff(dir, 1, [addStatus("User")]);
      return dir;
    }

    function inProgress(record: string) {
      return { labels: { "sdk-migration": "m0000", "sdk-migration-in-progress": record } };
    }

    function withStatus(type: RemoteTailorDBType, required: boolean): RemoteTailorDBType {
      const status = remoteType(type.name ?? "", ["status"]).schema?.fields?.status;
      return {
        ...type,
        schema: omitUndefined({
          fields: { ...type.schema?.fields, status: { ...status, required } },
          settings: type.schema?.settings,
        }),
      };
    }

    function inMaintenanceMode(type: RemoteTailorDBType): RemoteTailorDBType {
      return {
        ...type,
        schema: omitUndefined({
          fields: type.schema?.fields,
          settings: {
            bulkUpsert: false,
            publishRecordEvents: false,
            disableGqlOperations: { create: true, update: true, delete: true, read: false },
          },
        }),
      };
    }

    test("accepts the schema a steps run leaves after its Post-phase", async () => {
      const user = inMaintenanceMode(withStatus(remoteType("User", ["id", "name"]), true));
      const client = remoteClient(inProgress("m0001"), [user]);

      const [result] = await verify(client, migrationsDirAddingStatus());

      expect(result).toMatchObject({ hasDrift: false, drifts: [] });
    });

    test("reports a table the migration removes once it is gone, which happens only after the checkpoint", async () => {
      const dir = migrationsDirWith({ User: snapshotType("User"), Legacy: snapshotType("Legacy") });
      writeDiff(dir, 1, [
        addStatus("User"),
        { kind: "table_removed", tableName: "Legacy", before: snapshotType("Legacy") },
      ]);
      const user = withStatus(remoteType("User", ["id", "name"]), true);
      const client = remoteClient(inProgress("m0001"), [user]);

      const [result] = await verify(client, dir);

      expect(result?.drifts).toEqual([expect.objectContaining({ tableName: "Legacy" })]);
    });

    test("accepts the schema a steps run leaves after its Pre-phase", async () => {
      const user = withStatus(remoteType("User", ["id", "name"]), false);
      const client = remoteClient(inProgress("m0001"), [user]);

      const [result] = await verify(client, migrationsDirAddingStatus());

      expect(result).toMatchObject({ hasDrift: false, drifts: [] });
    });

    test("accepts tables that a stopped Post-phase left in either schema", async () => {
      const dir = migrationsDirWith({ User: snapshotType("User"), Item: snapshotType("Item") });
      writeDiff(dir, 1, [addStatus("User"), addStatus("Item")]);
      const client = remoteClient(inProgress("m0001"), [
        withStatus(remoteType("User", ["id", "name"]), true),
        withStatus(remoteType("Item", ["id", "name"]), false),
      ]);

      const [result] = await verify(client, dir);

      expect(result).toMatchObject({ hasDrift: false, drifts: [] });
    });

    test("reports a table matching neither schema against its Pre-phase schema", async () => {
      const user = withStatus(remoteType("User", ["id", "name", "nickname"]), true);
      const client = remoteClient(inProgress("m0001"), [user]);

      const [result] = await verify(client, migrationsDirAddingStatus());

      expect(result?.drifts).toEqual([
        expect.objectContaining({ fieldName: "nickname" }),
        expect.objectContaining({
          fieldName: "status",
          details: "required: remote=true, expected=false",
        }),
      ]);
    });

    test("expects only the Pre-phase schema while a `main` run is in progress", async () => {
      const user = withStatus(remoteType("User", ["id", "name"]), true);
      const client = remoteClient(inProgress("m0001-main"), [user]);

      const [result] = await verify(client, migrationsDirAddingStatus());

      expect(result?.drifts).toEqual([
        expect.objectContaining({
          fieldName: "status",
          details: "required: remote=true, expected=false",
        }),
      ]);
    });

    describe("a required field the migration removes, which the remote table has as optional", () => {
      const legacy = snapshotField("string", { required: true });
      const optionalDrift = expect.objectContaining({
        fieldName: "legacy",
        details: "required: remote=false, expected=true",
      });

      test.each([
        {
          outcome: "accepted while a steps run is in progress",
          labels: inProgress("m0001").labels,
          drifts: [],
        },
        {
          outcome: "drift while a `main` run is in progress",
          labels: inProgress("m0001-main").labels,
          drifts: [optionalDrift],
        },
        {
          outcome: "drift while no run is in progress",
          labels: { "sdk-migration": "m0000" },
          drifts: [optionalDrift],
        },
      ])("is $outcome", async ({ labels, drifts }) => {
        const user = snapshotType("User");
        const dir = migrationsDirWith({ User: { ...user, fields: { ...user.fields, legacy } } });
        writeDiff(dir, 1, [
          { kind: "field_removed", tableName: "User", fieldName: "legacy", before: legacy },
        ]);
        const client = remoteClient({ labels }, [
          remoteType("User", ["id", "name", "legacy"], ["legacy"]),
        ]);

        const [result] = await verify(client, dir);

        expect(result?.drifts).toEqual(drifts);
      });
    });
  });

  describe("a namespace a deploy left after the Pre-phase of the next migration", () => {
    function withOptionalEmail(type: RemoteTailorDBType): RemoteTailorDBType {
      const fields = type.schema?.fields;
      return {
        ...type,
        schema: omitUndefined({
          fields: { ...fields, email: { ...fields?.name, required: false } },
          settings: type.schema?.settings,
        }),
      };
    }

    function migrationsDirAddingEmail(): string {
      const dir = migrationsDirWithUser();
      writeDiff(dir, 1, [
        {
          kind: "field_added",
          tableName: "User",
          fieldName: "email",
          after: snapshotField("string"),
        },
      ]);
      return dir;
    }

    function verifyAcceptingInterrupted(
      client: OperatorClient,
      migrationsDir: string,
      config = {} as LoadedConfig,
    ) {
      return verifyRemoteSchema(
        client,
        "workspace",
        [{ namespace: "tailordb", migrationsDir }],
        config,
        [],
        { acceptInterruptedMigration: true },
      );
    }

    test("accepts a restricted table in the Pre-phase shape without an in-progress record", async () => {
      const client = remoteClient({ labels: { "sdk-migration": "m0000" } }, [
        withOptionalEmail(restrictedRemoteType("User", ["id", "name"])),
      ]);

      await expect(verifyAcceptingInterrupted(client, migrationsDirAddingEmail())).resolves.toEqual(
        [
          {
            namespace: "tailordb",
            remoteMigrationNumber: 0,
            pendingAfter: 0,
            drifts: [],
            hasDrift: false,
            interruptedMigration: 1,
          },
        ],
      );
    });

    test("accepts tables of which only some reached the Pre-phase", async () => {
      const dir = migrationsDirWith({ User: snapshotType("User"), Post: snapshotType("Post") });
      writeDiff(dir, 1, [
        {
          kind: "field_added",
          tableName: "User",
          fieldName: "email",
          after: snapshotField("string"),
        },
        {
          kind: "field_added",
          tableName: "Post",
          fieldName: "email",
          after: snapshotField("string"),
        },
      ]);
      const client = remoteClient({ labels: { "sdk-migration": "m0000" } }, [
        withOptionalEmail(restrictedRemoteType("User", ["id", "name"])),
        restrictedRemoteType("Post", ["id", "name"]),
      ]);

      const [result] = await verifyAcceptingInterrupted(client, dir);

      expect(result).toMatchObject({ hasDrift: false, interruptedMigration: 1 });
    });

    test("accepts tables left in maintenance mode in the checkpoint's shape", async () => {
      const client = remoteClient({ labels: { "sdk-migration": "m0000" } }, [
        restrictedRemoteType("User", ["id", "name"]),
      ]);

      const [result] = await verifyAcceptingInterrupted(client, migrationsDirAddingEmail());

      expect(result).toMatchObject({ hasDrift: false, interruptedMigration: 1 });
    });

    test.each(["migration", "deploy", false] as const)(
      "accepts a table in the Pre-phase shape that a deploy recorded as started (maintenanceMode: %s)",
      async (maintenanceMode) => {
        const client = remoteClient(
          { labels: { "sdk-migration": "m0000", "sdk-migration-pre-phase": "m0001" } },
          [withOptionalEmail(remoteType("User", ["id", "name"]))],
        );

        const [result] = await verifyAcceptingInterrupted(client, migrationsDirAddingEmail(), {
          maintenanceMode,
        } as LoadedConfig);

        expect(result).toMatchObject({ hasDrift: false, interruptedMigration: 1 });
      },
    );

    test("accepts a restricted table when maintenance mode has been turned off since", async () => {
      const client = remoteClient({ labels: { "sdk-migration": "m0000" } }, [
        withOptionalEmail(restrictedRemoteType("User", ["id", "name"])),
      ]);

      const [result] = await verifyAcceptingInterrupted(client, migrationsDirAddingEmail(), {
        maintenanceMode: false,
      } as LoadedConfig);

      expect(result).toMatchObject({ hasDrift: false, interruptedMigration: 1 });
    });

    test.each([
      ["no started migration", "migration", {}],
      ["no started migration", false, {}],
      [
        "a migration the checkpoint covers as started",
        false,
        { "sdk-migration-pre-phase": "m0000" },
      ],
      ["a later migration as started", false, { "sdk-migration-pre-phase": "m0002" }],
    ] as const)(
      "reports drift for a table in the Pre-phase shape in a namespace that records %s (maintenanceMode: %s)",
      async (_label, maintenanceMode, record) => {
        const client = remoteClient({ labels: { "sdk-migration": "m0000", ...record } }, [
          withOptionalEmail(remoteType("User", ["id", "name"])),
        ]);

        const [result] = await verifyAcceptingInterrupted(client, migrationsDirAddingEmail(), {
          maintenanceMode,
        } as LoadedConfig);

        expect(result).toMatchObject({ hasDrift: true });
        expect(result).not.toHaveProperty("interruptedMigration");
      },
    );

    test("reports drift for a table that matches neither the checkpoint nor the Pre-phase", async () => {
      const client = remoteClient({ labels: { "sdk-migration": "m0000" } }, [
        withOptionalEmail(restrictedRemoteType("User", ["id", "name", "legacyCode"])),
      ]);

      const [result] = await verifyAcceptingInterrupted(client, migrationsDirAddingEmail());

      expect(result).toMatchObject({ hasDrift: true });
      expect(result?.drifts).toContainEqual(
        expect.objectContaining({ tableName: "User", fieldName: "legacyCode" }),
      );
      expect(result).not.toHaveProperty("interruptedMigration");
    });

    test("reports drift unless the caller accepts an interrupted migration", async () => {
      const client = remoteClient({ labels: { "sdk-migration": "m0000" } }, [
        withOptionalEmail(restrictedRemoteType("User", ["id", "name"])),
      ]);

      const [result] = await verify(client, migrationsDirAddingEmail());

      expect(result).toMatchObject({ hasDrift: true });
      expect(result).not.toHaveProperty("interruptedMigration");
    });

    test("accepts a table the Pre-phase created before it wrote the table's GraphQL permission", async () => {
      const dir = migrationsDirWithUser();
      writeDiff(dir, 1, [
        {
          kind: "table_added",
          tableName: "Post",
          after: {
            ...snapshotType("Post"),
            permissions: { gql: [{ conditions: [], actions: ["all"], permit: "allow" }] },
          },
        },
      ]);
      const client = remoteClient({ labels: { "sdk-migration": "m0000" } }, [
        remoteType("User", ["id", "name"]),
        restrictedRemoteType("Post", ["id", "name"]),
      ]);

      const [result] = await verifyAcceptingInterrupted(client, dir);

      expect(result).toMatchObject({ hasDrift: false, interruptedMigration: 1 });
    });

    describe("a read-only table that the next migration adds", () => {
      const readOnly = { gqlOperations: { create: false, update: false, delete: false } };

      type AddingPostOptions = {
        user: RemoteTailorDBType;
        userSettings?: typeof readOnly;
        postSettings?: typeof readOnly;
        namespaceDefault?: "query";
        labels?: Record<string, string>;
      };

      function verifyAddingPost(options: AddingPostOptions) {
        const { user, userSettings, postSettings, namespaceDefault, labels } = options;
        const dir = migrationsDirWith({
          User: { ...snapshotType("User"), ...(userSettings && { settings: userSettings }) },
        });
        writeDiff(dir, 1, [
          {
            kind: "table_added",
            tableName: "Post",
            after: { ...snapshotType("Post"), ...(postSettings && { settings: postSettings }) },
          },
        ]);
        const client = remoteClient({ labels: { "sdk-migration": "m0000", ...labels } }, [
          user,
          restrictedRemoteType("Post", ["id", "name"]),
        ]);
        return verifyAcceptingInterrupted(client, dir, {
          db: { tailordb: { files: [], ...(namespaceDefault && { gqlOperations: "query" }) } },
        } as unknown as LoadedConfig);
      }

      const restrictedUser = restrictedRemoteType("User", ["id", "name"]);

      test.each([
        [
          "the tables that accept writes are not restricted",
          { user: remoteType("User", ["id", "name"]), postSettings: readOnly },
        ],
        [
          "every table is read-only",
          { user: restrictedUser, userSettings: readOnly, postSettings: readOnly },
        ],
        [
          "every table is read-only by the namespace default",
          { user: restrictedUser, namespaceDefault: "query" as const },
        ],
      ])("is drift when %s", async (_label, options) => {
        const [result] = await verifyAddingPost(options);

        expect(result).toMatchObject({
          hasDrift: true,
          drifts: [expect.objectContaining({ tableName: "Post" })],
        });
        expect(result).not.toHaveProperty("interruptedMigration");
      });

      test("is drift when tables are restricted but the record names the checkpoint", async () => {
        const [result] = await verifyAddingPost({
          user: restrictedUser,
          labels: { "sdk-migration-pre-phase": "m0000" },
        });

        expect(result).toMatchObject({ hasDrift: true });
        expect(result?.drifts).toContainEqual(expect.objectContaining({ tableName: "Post" }));
        expect(result).not.toHaveProperty("interruptedMigration");
      });

      test("does not stop a namespace whose default no longer is read-only when no table was added early", async () => {
        const client = remoteClient(
          { labels: { "sdk-migration": "m0000", "sdk-migration-pre-phase": "m0000" } },
          [restrictedUser],
        );

        const [result] = await verifyAcceptingInterrupted(client, migrationsDirAddingEmail());

        expect(result).toMatchObject({ hasDrift: false });
      });

      test.each([
        [
          "a table that accepts writes is restricted",
          { user: restrictedUser, postSettings: readOnly },
        ],
        [
          "the namespace records that a deploy started the migration",
          {
            user: restrictedUser,
            userSettings: readOnly,
            postSettings: readOnly,
            labels: { "sdk-migration-pre-phase": "m0001" },
          },
        ],
      ])("is accepted when %s", async (_label, options) => {
        const [result] = await verifyAddingPost(options);

        expect(result).toMatchObject({ hasDrift: false, interruptedMigration: 1 });
      });
    });

    test.each([
      ["no checkpoint yet", {}, 0],
      [
        "an in-progress record the checkpoint already covers",
        { "sdk-migration": "m0000", "sdk-migration-in-progress": "m0000" },
        0,
      ],
    ])("accepts the state in a namespace with %s", async (_label, labels, checkpoint) => {
      const client = remoteClient({ labels }, [
        withOptionalEmail(restrictedRemoteType("User", ["id", "name"])),
      ]);

      const [result] = await verifyAcceptingInterrupted(client, migrationsDirAddingEmail());

      expect(result).toMatchObject({
        hasDrift: false,
        remoteMigrationNumber: checkpoint,
        interruptedMigration: 1,
      });
    });

    test.each([
      ["records a later migration as in progress", "m0002"],
      ["records an in-progress migration that cannot be read", "not-a-migration"],
    ])("reports drift in a namespace that %s", async (_label, record) => {
      const client = remoteClient(
        { labels: { "sdk-migration": "m0000", "sdk-migration-in-progress": record } },
        [withOptionalEmail(restrictedRemoteType("User", ["id", "name"]))],
      );

      const [result] = await verifyAcceptingInterrupted(client, migrationsDirAddingEmail());

      expect(result).toMatchObject({ hasDrift: true });
      expect(result).not.toHaveProperty("interruptedMigration");
    });

    test.each([
      [
        "removed",
        { kind: "table_removed", tableName: "Post", before: snapshotType("Post") },
        { User: snapshotType("User"), Post: snapshotType("Post") },
      ],
      [
        "renamed away",
        {
          kind: "table_renamed",
          tableName: "Article",
          previousTableName: "Post",
          before: snapshotType("Post"),
          after: snapshotType("Article"),
        },
        { User: snapshotType("User"), Post: snapshotType("Post") },
      ],
    ])(
      "reports drift for a table the checkpoint %s that the next migration adds again",
      async (_label, removal, baseline) => {
        const dir = migrationsDirWith(baseline);
        writeDiff(dir, 1, [removal]);
        writeDiff(dir, 2, [
          { kind: "table_added", tableName: "Post", after: snapshotType("Post") },
        ]);
        const remoteTables = [
          remoteType("User", ["id", "name"]),
          restrictedRemoteType("Post", ["id", "name"]),
          ...(removal.kind === "table_renamed" ? [remoteType("Article", ["id", "name"])] : []),
        ];
        const client = remoteClient({ labels: { "sdk-migration": "m0001" } }, remoteTables);

        const [result] = await verifyAcceptingInterrupted(client, dir);

        expect(result).toMatchObject({ hasDrift: true });
        expect(result).not.toHaveProperty("interruptedMigration");
      },
    );

    test("accepts the state alongside a table whose deletion the checkpoint's migration did not finish", async () => {
      const dir = migrationsDirWith({ User: snapshotType("User"), Legacy: snapshotType("Legacy") });
      writeDiff(dir, 1, [
        { kind: "table_removed", tableName: "Legacy", before: snapshotType("Legacy") },
      ]);
      writeDiff(dir, 2, [
        {
          kind: "field_added",
          tableName: "User",
          fieldName: "email",
          after: snapshotField("string"),
        },
      ]);
      const client = remoteClient(
        { labels: { "sdk-migration": "m0001", "sdk-migration-cleanup": "m0001" } },
        [
          withOptionalEmail(restrictedRemoteType("User", ["id", "name"])),
          restrictedRemoteType("Legacy", ["id", "name"]),
        ],
      );

      const [result] = await verifyRemoteSchema(
        client,
        "workspace",
        [{ namespace: "tailordb", migrationsDir: dir }],
        {} as LoadedConfig,
        [],
        { acceptUnfinishedRemovals: true, acceptInterruptedMigration: true },
      );

      expect(result).toMatchObject({
        hasDrift: false,
        interruptedMigration: 2,
        unfinishedRemovals: ["Legacy"],
      });
    });

    test("accepts a table whose deletion the checkpoint's migration did not finish, though a later migration adds it again", async () => {
      const dir = migrationsDirWith({ User: snapshotType("User"), Post: snapshotType("Post") });
      writeDiff(dir, 1, [
        { kind: "table_removed", tableName: "Post", before: snapshotType("Post") },
      ]);
      writeDiff(dir, 2, [{ kind: "table_added", tableName: "Post", after: snapshotType("Post") }]);
      const client = remoteClient(
        { labels: { "sdk-migration": "m0001", "sdk-migration-cleanup": "m0001" } },
        [remoteType("User", ["id", "name"]), restrictedRemoteType("Post", ["id", "name"])],
      );

      const [result] = await verifyRemoteSchema(
        client,
        "workspace",
        [{ namespace: "tailordb", migrationsDir: dir }],
        {} as LoadedConfig,
        [],
        { acceptUnfinishedRemovals: true, acceptInterruptedMigration: true },
      );

      expect(result).toMatchObject({ hasDrift: false, unfinishedRemovals: ["Post"] });
    });

    test("reports drift when no local migration follows the checkpoint", async () => {
      const client = remoteClient({ labels: { "sdk-migration": "m0000" } }, [
        restrictedRemoteType("User", ["id", "name"]),
      ]);

      const [result] = await verifyAcceptingInterrupted(client, migrationsDirWithUser());

      expect(result).toMatchObject({ hasDrift: true });
      expect(result).not.toHaveProperty("interruptedMigration");
    });
  });
});

describe("formatRemoteVerificationResults", () => {
  test("shows the checkpoint of a namespace without one as unset", () => {
    const output = formatRemoteVerificationResults([
      {
        namespace: "tailordb",
        remoteMigrationNumber: 0,
        pendingAfter: 0,
        drifts: [scriptsDifferDrift],
        hasDrift: true,
        checkpointUnset: true,
      },
    ]);

    expect(output).toContain("Remote migration: <unset>");
  });
});

describe("formatMigrationCheckResults", () => {
  test("reports a namespace without a snapshot and leaves the next command to its caller", () => {
    expect(
      formatMigrationCheckResults([
        {
          namespace: "tailordb",
          migrationsDir: "migrations",
          hasDiff: true,
          diff: undefined,
        },
      ]),
    ).toBe("Namespace: tailordb\n  No migration snapshot found.\n");
  });
});
