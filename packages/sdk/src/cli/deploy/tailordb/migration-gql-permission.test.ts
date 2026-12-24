import * as fs from "node:fs";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, test, vi } from "vitest";
import { compareSnapshots } from "#/cli/tailordb/migrate/snapshot-comparison";
import { protoGqlPermission } from "#/cli/tailordb/migrate/snapshot-manifest";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { snapshotAt, snapshotTable } from "./test-helpers/migration-apply";
import {
  createRecoverableNamespace,
  EMPTY_WORKSPACE,
  type RemoteNamespace,
} from "./test-helpers/recoverable-namespace";
import { applyTailorDB, type MaintenanceModeRelease, planTailorDB } from "./index";
import type { LoadedConfig } from "#/cli/config/config-loader";
import type { Application } from "#/cli/services/application";
import type { TailorDBSnapshotType } from "#/cli/tailordb/migrate/snapshot";

const NAMESPACE = "test-ns";
const APP_NAME = "test-app";

type Action = "all" | "read" | "create";
type Tables = Record<string, TailorDBSnapshotType>;

const gqlPermission = (action: Action) => [
  { conditions: [], actions: [action], permit: "allow" as const },
];

const table = (name: string, action: Action): TailorDBSnapshotType => ({
  ...snapshotTable(name, { name: { type: "string", required: true } }),
  permissions: { gql: gqlPermission(action) },
});

const user = { User: table("User", "all") };
const memo = (action: Action) => ({ ...user, Memo: table("Memo", action) });

const withoutPermission = ({ permissions: _, ...rest }: TailorDBSnapshotType) => rest;

interface DeployOptions {
  /** Tables of the local definitions, deployed with `--no-schema-check`. */
  local?: Tables;
  /** Told of each write; throwing reports that write as failed. */
  onWrite?: (name: string) => void;
}

interface Write {
  name: string;
  state: RemoteNamespace;
}

/**
 * Set up a namespace whose migrations 0000, 0001, ... leave the given tables.
 * @param dir - Directory the migrations are written to
 * @param versions - Tables after each migration
 * @returns The platform holding the namespace, and a deploy to it
 */
function migratedNamespace(dir: string, versions: Tables[]) {
  const migrationsDir = path.join(dir, "migrations");
  const { client, platform } = createRecoverableNamespace(NAMESPACE);
  const db = { [NAMESPACE]: { files: [], migration: { directory: "migrations" } } };
  const config = {
    path: path.join(dir, "tailor.config.ts"),
    name: APP_NAME,
    db,
  } as unknown as LoadedConfig;
  const application = {
    name: APP_NAME,
    env: {},
    tailorDBServices: [
      {
        namespace: NAMESPACE,
        config: db[NAMESPACE],
        types: {},
        typeSourceInfo: {},
        loadTypes: vi.fn(),
      },
    ],
    authServices: [],
  } as unknown as Application;
  const write = (number: number, file: string, content: unknown) => {
    const migration = path.join(migrationsDir, String(number).padStart(4, "0"));
    fs.mkdirSync(migration, { recursive: true });
    fs.writeFileSync(path.join(migration, file), JSON.stringify(content));
  };

  platform.reset(structuredClone(EMPTY_WORKSPACE));
  return {
    platform,
    async deploy(latest: number, { local, onWrite }: DeployOptions = {}): Promise<Write[]> {
      write(0, "schema.json", snapshotAt(versions, 0));
      for (let number = 1; number <= latest; number++) {
        write(
          number,
          "diff.json",
          compareSnapshots(snapshotAt(versions, number - 1), snapshotAt(versions, number)),
        );
      }
      const writes: Write[] = [];
      platform.wrote = (name) => {
        writes.push({ name, state: structuredClone(platform.read()) });
        onWrite?.(name);
      };
      const latestSnapshot = snapshotAt(versions, latest);
      const plan = await planTailorDB({
        client,
        workspaceId: "test-workspace",
        application,
        applications: [],
        owner: { kind: "application", name: APP_NAME, id: undefined },
        forRemoval: false,
        config,
        noSchemaCheck: local !== undefined,
        migrationTestSnapshots: new Map([
          [NAMESPACE, { ...latestSnapshot, tables: local ?? latestSnapshot.tables }],
        ]),
      });
      const releases: MaintenanceModeRelease[] = [];
      await applyTailorDB(client, plan, "create-update", {
        holdMaintenanceMode: (release) => releases.push(release),
      });
      for (const release of releases) await release(client);
      return writes;
    },
  };
}

const checkpointOf = (state: RemoteNamespace) =>
  Object.values(state.labels)
    .map((labels) => labels["sdk-migration"])
    .find((label) => label !== undefined);

const permissionsAtCheckpoints = (writes: Write[]) =>
  Object.fromEntries(
    writes
      .filter(({ name }) => name.startsWith("label"))
      .map(({ state }) => [checkpointOf(state), state.tables.Memo?.permission]),
  );

const holds = (action: Action) =>
  expect.objectContaining(protoGqlPermission(gqlPermission(action)));

describe("the GraphQL permission a migration writes", () => {
  test("is the one its own version defines", async () => {
    using _logger = silenceLogger("info", "success", "warn", "log", "newline");
    using dir = tempDir("migration-gql-permission-");
    const namespace = migratedNamespace(dir.dir, [user, memo("all"), memo("read"), memo("all")]);
    await namespace.deploy(0);

    expect(permissionsAtCheckpoints(await namespace.deploy(3))).toEqual({
      m0001: holds("all"),
      m0002: holds("read"),
      m0003: holds("all"),
    });
  });

  test("follows the history when the last migration restores the deployed one", async () => {
    using _logger = silenceLogger("info", "success", "warn", "log", "newline");
    using dir = tempDir("migration-gql-permission-");
    const namespace = migratedNamespace(dir.dir, [memo("all"), memo("read"), memo("all")]);
    await namespace.deploy(0);

    expect(permissionsAtCheckpoints(await namespace.deploy(2))).toEqual({
      m0001: holds("read"),
      m0002: holds("all"),
    });
  });

  test("lets the next deploy run after the process died right behind it", async () => {
    using _logger = silenceLogger("info", "success", "warn", "log", "newline");
    using dir = tempDir("migration-gql-permission-");
    const namespace = migratedNamespace(dir.dir, [user, memo("all"), memo("read")]);
    await namespace.deploy(0);
    const writes = await namespace.deploy(2);
    const settled = structuredClone(namespace.platform.read());
    const died = writes.find(({ state }) => state.tables.Memo?.permission);

    namespace.platform.reset(structuredClone(died!.state));
    await namespace.deploy(2);

    expect(checkpointOf(died!.state)).toBe("m0000");
    expect(namespace.platform.read()).toEqual(settled);
  });

  test("is written for a table that an earlier deploy left without one and a later migration removes", async () => {
    using _logger = silenceLogger("info", "success", "warn", "log", "newline");
    using dir = tempDir("migration-gql-permission-");
    const namespace = migratedNamespace(dir.dir, [user, memo("all"), user]);
    await namespace.deploy(0);
    const writes = await namespace.deploy(2);
    const settled = structuredClone(namespace.platform.read());
    const died = writes.find(({ state }) => state.tables.Memo);

    namespace.platform.reset(structuredClone(died!.state));
    const rerun = await namespace.deploy(2);

    expect(died!.state.tables.Memo?.permission).toBeNull();
    expect(permissionsAtCheckpoints(rerun)).toMatchObject({ m0001: holds("all") });
    expect(namespace.platform.read()).toEqual(settled);
  });

  test("is written for a table the deploy created that only a later migration changes", async () => {
    using _logger = silenceLogger("info", "success", "warn", "log", "newline");
    using dir = tempDir("migration-gql-permission-");
    const userWith = (...fields: string[]) => ({
      ...user.User,
      fields: {
        ...user.User.fields,
        ...Object.fromEntries(fields.map((name) => [name, { type: "string", required: false }])),
      },
    });
    const permitted = table("Memo", "all");
    const namespace = migratedNamespace(dir.dir, [
      { User: userWith(), Memo: permitted },
      { User: userWith("a"), Memo: permitted },
      { User: userWith("a", "b"), Memo: permitted },
      { User: userWith("a", "b"), Memo: withoutPermission(permitted) },
    ]);
    const writes = await namespace.deploy(3);
    const settled = structuredClone(namespace.platform.read());
    const died = writes.find(({ state }) => checkpointOf(state) === "m0001");

    namespace.platform.reset(structuredClone(died!.state));
    await namespace.deploy(3);

    expect(namespace.platform.read()).toEqual(settled);
  });

  test("is taken away before maintenance mode ends when the local definition has none", async () => {
    using _logger = silenceLogger("info", "success", "warn", "log", "newline");
    using dir = tempDir("migration-gql-permission-");
    const unpermitted = { ...user, Memo: withoutPermission(table("Memo", "all")) };
    const namespace = migratedNamespace(dir.dir, [unpermitted, memo("all")]);
    await namespace.deploy(0);

    const names = (await namespace.deploy(1, { local: unpermitted })).map(({ name }) => name);

    expect(namespace.platform.read().tables.Memo?.permission).toBeNull();
    expect(names).toContain("revoke Memo");
    expect(names.lastIndexOf("update Memo")).toBeGreaterThan(names.indexOf("revoke Memo"));
  });

  test("does not keep the tables restricted when it cannot be taken away", async () => {
    using _logger = silenceLogger("info", "success", "warn", "log", "newline");
    using dir = tempDir("migration-gql-permission-");
    const unpermitted = { ...user, Memo: withoutPermission(table("Memo", "all")) };
    const namespace = migratedNamespace(dir.dir, [unpermitted, memo("all")]);
    await namespace.deploy(0);
    const unrestricted = structuredClone(namespace.platform.read().tables.Memo!.type);

    const deploy = namespace.deploy(1, {
      local: unpermitted,
      onWrite: (name) => {
        if (name === "revoke Memo") throw new Error("connection lost");
      },
    });

    await expect(deploy).rejects.toThrow("connection lost");
    expect(namespace.platform.read().tables.Memo?.type).toEqual(unrestricted);
  });

  test("gives way on failure to the one the workspace had, not to a wider one of the checkpoint", async () => {
    using _logger = silenceLogger("info", "success", "warn", "log", "newline");
    using dir = tempDir("migration-gql-permission-");
    const namespace = migratedNamespace(dir.dir, [memo("all"), memo("create")]);
    await namespace.deploy(0);
    const narrowed = protoGqlPermission(gqlPermission("read"));
    namespace.platform.read().tables.Memo!.permission = narrowed;

    let failed = false;
    const deploy = namespace.deploy(1, {
      local: memo("create"),
      onWrite: (name) => {
        if (failed || name !== "change permission of Memo") return;
        failed = true;
        throw new Error("connection lost");
      },
    });

    await expect(deploy).rejects.toThrow("connection lost");
    expect(namespace.platform.read().tables.Memo?.permission).toMatchObject(narrowed);
  });

  test("is taken away before maintenance mode ends when the local definitions omit the table", async () => {
    using _logger = silenceLogger("info", "success", "warn", "log", "newline");
    using dir = tempDir("migration-gql-permission-");
    const unpermitted = { ...user, Memo: withoutPermission(table("Memo", "all")) };
    const namespace = migratedNamespace(dir.dir, [unpermitted, memo("all")]);
    await namespace.deploy(0);

    const names = (await namespace.deploy(1, { local: user })).map(({ name }) => name);

    expect(namespace.platform.read().tables.Memo).toBeUndefined();
    expect(names).toContain("revoke Memo");
    expect(names.lastIndexOf("update Memo")).toBeGreaterThan(names.indexOf("revoke Memo"));
  });

  test("leaves the one the workspace had on failure when the failed migration defines the same", async () => {
    using _logger = silenceLogger("info", "success", "warn", "log", "newline");
    using dir = tempDir("migration-gql-permission-");
    const withNote = (action: Action) => {
      const { Memo } = memo(action);
      const note = { type: "string" as const, required: false };
      return { ...user, Memo: { ...Memo, fields: { ...Memo.fields, note } } };
    };
    const namespace = migratedNamespace(dir.dir, [
      memo("all"),
      withNote("read"),
      withNote("create"),
    ]);
    await namespace.deploy(0);
    const narrowed = protoGqlPermission(gqlPermission("read"));
    namespace.platform.read().tables.Memo!.permission = narrowed;

    let failed = false;
    const deploy = namespace.deploy(2, {
      local: withNote("create"),
      onWrite: () => {
        if (failed || !namespace.platform.read().tables.Memo?.type.schema?.fields?.note) return;
        failed = true;
        throw new Error("connection lost");
      },
    });

    await expect(deploy).rejects.toThrow("connection lost");
    expect(namespace.platform.read().tables.Memo?.type.schema?.fields).not.toHaveProperty("note");
    expect(namespace.platform.read().tables.Memo?.permission).toMatchObject(narrowed);
  });

  test("gives way on failure to none when neither the workspace nor the last migration has one", async () => {
    using _logger = silenceLogger("info", "success", "warn", "log", "newline");
    using dir = tempDir("migration-gql-permission-");
    const unpermitted = { ...user, Memo: withoutPermission(table("Memo", "all")) };
    const namespace = migratedNamespace(dir.dir, [memo("all"), memo("read"), unpermitted]);
    await namespace.deploy(0);
    namespace.platform.read().tables.Memo!.permission = null;

    let failed = false;
    const deploy = namespace.deploy(2, {
      local: unpermitted,
      onWrite: (name) => {
        if (failed || name !== "permit Memo") return;
        failed = true;
        throw new Error("connection lost");
      },
    });

    await expect(deploy).rejects.toThrow("connection lost");
    expect(namespace.platform.read().tables.Memo?.permission).toBeNull();
  });
});
