import * as fs from "node:fs";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand, type AnyCommand } from "@politty/zod";
import { tempDir, tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import {
  TailorDBGQLPermissionSchema,
  TailorDBTypeSchema,
  type TailorDBGQLPermission,
  type TailorDBType,
} from "@tailor-platform/tailor-proto/tailordb_resource_pb";
import { WorkflowExecution_Status } from "@tailor-platform/tailor-proto/workflow_resource_pb";
import * as path from "pathe";
import {
  afterEach,
  aroundAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest";
import { resourceTrn } from "#/cli/deploy/label";
import { loadSnapshot, reconstructSnapshotFromMigrations } from "#/cli/tailordb/migrate/snapshot";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { deployLockRpcs, heldDeployLock } from "#/cli/test-helpers/deploy-lock";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testProfileToken } from "#/cli/test-helpers/platform-login";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { writeWorkspaceProject } from "#/cli/test-helpers/workspace-config";
import { logger } from "#/cli/ui/logger";
import { assertDefined } from "#/utils/assert";
import { generate } from "./generate";
import { rebaselineCommand } from "./rebaseline";
import { resolveCommand } from "./resolve";
import { scriptCommand } from "./script";
import { applySnapshotPlan, planSnapshotApply } from "./snapshot-apply";
import { statusCommand } from "./status";
import { syncCommand } from "./sync";
import { validateCommand } from "./validate";

const platform = {
  workspaceId: "12345678-1234-4abc-8def-123456789012",
};

const LEDGER = "ledger-db";
const LEDGER_TRN = resourceTrn(platform.workspaceId, "tailordb", LEDGER);

const ENTRY_WITH_NOTE = `import { db, unsafeAllowAllGqlPermission, unsafeAllowAllTypePermission } from "@tailor-platform/sdk";
export const table = db
  .table("Entry", { title: db.string(), note: db.string({ optional: true }) })
  .permission(unsafeAllowAllTypePermission)
  .gqlPermission(unsafeAllowAllGqlPermission);
`;

/** A request that writes a table. */
interface TableWrite {
  namespaceName?: string;
  tailordbType?: MessageInitShape<typeof TailorDBTypeSchema>;
}

/** A request that writes the GraphQL permission of a table. */
interface GqlPermissionWrite {
  namespaceName?: string;
  typeName?: string;
  permission?: MessageInitShape<typeof TailorDBGQLPermissionSchema>;
}

function namespaceStore<T>(stores: Map<string, Map<string, T>>, namespace = ""): Map<string, T> {
  const store = stores.get(namespace) ?? new Map<string, T>();
  stores.set(namespace, store);
  return store;
}

/**
 * A Platform workspace keeping the TailorDB tables, GraphQL permissions and metadata labels written to it.
 * @returns The client, and the state it keeps
 */
function fakePlatform() {
  const tables = new Map<string, Map<string, TailorDBType>>();
  const gqlPermissions = new Map<string, Map<string, TailorDBGQLPermission>>();
  const labels = new Map<string, Record<string, string>>();
  const putTable = async (request: TableWrite) => {
    const table = create(TailorDBTypeSchema, request.tailordbType);
    namespaceStore(tables, request.namespaceName).set(table.name, table);
    return { tailordbType: table };
  };
  const putGqlPermission = async (request: GqlPermissionWrite) => {
    namespaceStore(gqlPermissions, request.namespaceName).set(
      request.typeName ?? "",
      create(TailorDBGQLPermissionSchema, request.permission),
    );
    return {};
  };
  const client = mockOperatorClient({
    ...deployLockRpcs(),
    listTailorDBTypes: async ({ namespaceName }) => ({
      tailordbTypes: [...namespaceStore(tables, namespaceName).values()],
      nextPageToken: "",
    }),
    createTailorDBType: putTable,
    updateTailorDBType: putTable,
    listTailorDBGQLPermissions: async ({ namespaceName }) => ({
      permissions: [...namespaceStore(gqlPermissions, namespaceName)].map(
        ([typeName, permission]) => ({ typeName, permission }),
      ),
      nextPageToken: "",
    }),
    deleteTailorDBType: async ({ namespaceName, tailordbTypeName }) => {
      namespaceStore(tables, namespaceName).delete(tailordbTypeName ?? "");
      return {};
    },
    deleteTailorDBGQLPermission: async ({ namespaceName, typeName }) => {
      namespaceStore(gqlPermissions, namespaceName).delete(typeName ?? "");
      return {};
    },
    createTailorDBGQLPermission: putGqlPermission,
    updateTailorDBGQLPermission: putGqlPermission,
    getMetadata: async ({ trn }) => {
      const current = labels.get(trn ?? "");
      if (!current) throw new ConnectError("metadata not found", Code.NotFound);
      return { metadata: { trn, labels: current } };
    },
    listMetadata: async ({ labels: wanted }) => ({
      results: [...labels]
        .filter(([, current]) =>
          Object.entries(wanted ?? {}).every(([key, value]) => current[key] === value),
        )
        .map(([trn, current]) => ({ trn, metadata: { trn, labels: current } })),
      nextPageToken: "",
    }),
    setMetadata: async (request) => {
      labels.set(request.trn ?? "", { ...request.labels });
      return {};
    },
    listWorkflowExecutions: notFound,
    getWorkflowByName: notFound,
    deleteWorkflowJobFunction: notFound,
    deleteFunctionRegistry: notFound,
  });
  return { client, tables, gqlPermissions, labels };
}

async function notFound(): Promise<never> {
  throw new ConnectError("not found", Code.NotFound);
}

function silenceCommandLogs(): Disposable {
  return silenceLogger("log", "info", "success", "warn", "newline", "debug");
}

function stubProjectEnv(dir: string): void {
  vi.stubEnv("TAILOR_BUILD_OUTPUT_DIR", path.join(dir, ".tailor"));
  vi.stubEnv("TAILOR_PLATFORM_PROFILE", "");
  vi.stubEnv("EDITOR", undefined);
  vi.stubEnv("VISUAL", undefined);
}

describe("tailordb migration commands with a workspace config", () => {
  let template: string;
  let dir: string;
  let configPath: string;
  let migrationsDir: string;
  let remote: ReturnType<typeof fakePlatform>;
  let logs: Disposable;

  aroundAll(async (runSuite) => {
    using tmp = tempDir(".workspace-migration-", { parent: import.meta.dirname });
    template = tmp.dir;
    await runSuite();
  });

  beforeAll(async () => {
    const templateConfig = writeWorkspaceProject(template, {
      db: `{
    "customer-db": { files: ["./db/customer/*.ts"] },
    "order-db": { files: ["./db/order/*.ts"] },
    "ledger-db": { files: ["./db/ledger/*.ts"], migration: { directory: "./migrations/ledger" } },
  }`,
      plugins: `{
  id: "notify",
  description: "Notifies about new entries",
  importPath: "./notify",
  onTailorDBNamespaceLoaded: ({ namespace }) => ({
    executors: namespace === "ledger-db" ? [{
      name: "notify-entry",
      trigger: { kind: "tailordb", events: ["tailordb.type_record.created"], tableName: "Entry" },
      operation: { kind: "function", body: "() => {}" },
    }] : [],
  }),
}`,
    });
    stubProjectEnv(template);
    using _logs = silenceCommandLogs();
    await generate({ configPath: templateConfig, confirm: () => true });
    fs.rmSync(path.join(template, "db", "ledger", "table.ts"));
    fs.writeFileSync(path.join(template, "db", "ledger", "entry.ts"), ENTRY_WITH_NOTE);
    await generate({ configPath: templateConfig, confirm: () => true });
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    dir = tempDirForTest(".workspace-migration-", { parent: import.meta.dirname });
    fs.cpSync(template, dir, { recursive: true });
    configPath = path.join(dir, "tailor.config.ts");
    migrationsDir = path.join(dir, "migrations", "ledger");
    stubProjectEnv(dir);
    platformLoginForTest({ workspaceId: platform.workspaceId });
    logs = silenceCommandLogs();
    remote = fakePlatform();
  });

  afterEach(() => {
    logs[Symbol.dispose]();
    vi.unstubAllEnvs();
  });

  async function run(
    command: AnyCommand,
    args: string[],
    deps = fakeCliDeps({ client: remote.client }),
  ): Promise<void> {
    const result = await runCommand(command, [...args, "--config", configPath], { deps });
    if (!result.success) throw result.error;
  }

  async function runJson(command: AnyCommand, args: string[]): Promise<unknown> {
    using _json = jsonMode();
    using stdout = captureStdout();
    await run(command, args);
    return JSON.parse(stdout.output);
  }

  async function deployLedger(migrationNumber: number, labels: Record<string, string>) {
    const snapshot = assertDefined(
      reconstructSnapshotFromMigrations(migrationsDir, migrationNumber),
      `snapshot of migration ${migrationNumber}`,
    );
    const target = {
      client: remote.client,
      workspaceId: platform.workspaceId,
      namespace: LEDGER,
      snapshot,
    };
    const plan = await planSnapshotApply(target);
    await applySnapshotPlan({
      ...target,
      manifestOptions: {},
      plan,
      keepsRemoteIndexOrder: false,
    });
    remote.labels.set(LEDGER_TRN, labels);
  }

  const entryFields = () =>
    Object.keys(remote.tables.get(LEDGER)?.get("Entry")?.schema?.fields ?? {}).toSorted();

  test("status reports a namespace no application lists", async () => {
    await deployLedger(0, { "sdk-migration": "m0000" });

    await expect(runJson(statusCommand, [])).resolves.toMatchObject([
      { status: "ok", namespace: LEDGER, currentMigration: 0, pendingMigrations: [{ number: 1 }] },
    ]);
  });

  test("validate checks a namespace no application lists", async () => {
    await deployLedger(0, { "sdk-migration": "m0000" });

    await expect(runJson(validateCommand, [])).resolves.toMatchObject([
      { namespace: LEDGER, valid: true },
    ]);
  });

  test("validate asks for table names unique across the namespaces of an application", async () => {
    fs.writeFileSync(
      path.join(dir, "db", "customer", "other.ts"),
      fs.readFileSync(path.join(dir, "db", "order", "table.ts"), "utf8"),
    );

    await expect(run(validateCommand, [])).rejects.toMatchObject({
      suggestion:
        'Give each TailorDB type a name that is unique across all TailorDB namespaces of application "shop".',
    });
  });

  test("sync applies a migration of a namespace no application lists, publishing record events for a plugin executor", async () => {
    await run(syncCommand, ["1", "--yes"]);

    expect(entryFields()).toEqual(["note", "title"]);
    expect(remote.tables.get(LEDGER)?.get("Entry")?.schema?.settings?.publishRecordEvents).toBe(
      true,
    );
    expect(remote.labels.get(LEDGER_TRN)).toMatchObject({ "sdk-migration": "m0001" });
  });

  test("resolve rolls back a migration of a namespace no application lists", async () => {
    await deployLedger(1, { "sdk-migration": "m0000", "sdk-migration-in-progress": "m0001" });

    await run(resolveCommand, ["--rollback", "--yes"]);

    expect(entryFields()).toEqual(["title"]);
    expect(remote.labels.get(LEDGER_TRN)).toEqual({ "sdk-migration": "m0000" });
  });

  describe("a protected table the migration history does not define", () => {
    const externalTrn = `${LEDGER_TRN}:type:External`;
    const keptExternal = [
      { resourceType: "tailordb.type", name: "External", namespace: LEDGER },
      { resourceType: "tailordb.gql_permission", name: "External", namespace: LEDGER },
    ];

    async function addTable(name: string, { permission = true } = {}): Promise<void> {
      await remote.client.createTailorDBType({ namespaceName: LEDGER, tailordbType: { name } });
      if (!permission) return;
      await remote.client.createTailorDBGQLPermission({
        namespaceName: LEDGER,
        typeName: name,
        permission: {},
      });
    }
    const expectListedAsKept = () =>
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('TailorDB table "External"'));
    const remoteNames = () => ({
      tables: [...assertDefined(remote.tables.get(LEDGER), "tables").keys()].toSorted(),
      permissions: [
        ...assertDefined(remote.gqlPermissions.get(LEDGER), "permissions").keys(),
      ].toSorted(),
    });

    test("stays through a sync", async () => {
      await deployLedger(0, { "sdk-migration": "m0000" });
      await addTable("External");
      remote.labels.set(externalTrn, { "sdk-keep": "true" });

      await expect(runJson(syncCommand, ["1", "--yes"])).resolves.toMatchObject({
        tables: { deleted: [] },
        gqlPermissions: { deleted: [] },
        kept: keptExternal,
      });

      expect(remoteNames()).toEqual({
        tables: ["Entry", "External"],
        permissions: ["Entry", "External"],
      });
      expectListedAsKept();
    });

    test("stays through a rollback, which deletes an unprotected one beside it", async () => {
      await deployLedger(1, { "sdk-migration": "m0000", "sdk-migration-in-progress": "m0001" });
      await addTable("External", { permission: false });
      await addTable("Stray");
      remote.labels.set(externalTrn, { "sdk-keep": "true" });

      await expect(runJson(resolveCommand, ["--rollback", "--yes"])).resolves.toMatchObject({
        tables: { deleted: ["Stray"] },
        kept: [keptExternal[0]],
      });

      expect(remoteNames().tables).toEqual(["Entry", "External"]);
      expectListedAsKept();
    });

    test("stays when the namespace leaves maintenance mode", async () => {
      await deployLedger(1, { "sdk-migration": "m0001", "sdk-maintenance-mode": "m0001" });
      await addTable("External", { permission: false });
      remote.labels.set(externalTrn, { "sdk-keep": "true" });

      await expect(runJson(resolveCommand, ["--maintenance", "--yes"])).resolves.toMatchObject({
        tables: { deleted: [] },
        kept: [keptExternal[0]],
      });

      expect(remoteNames().tables).toEqual(["Entry", "External"]);
      expectListedAsKept();
    });

    test("does not stop a sync that sets a GraphQL permission whose label outlived it", async () => {
      await deployLedger(0, { "sdk-migration": "m0000" });
      await remote.client.deleteTailorDBGQLPermission({ namespaceName: LEDGER, typeName: "Entry" });
      remote.labels.set(`${LEDGER_TRN}:type:Entry:gql_permission`, { "sdk-keep": "true" });

      const result = await runJson(syncCommand, ["1", "--yes"]);

      expect(result).not.toHaveProperty("kept");
      expect(remoteNames().permissions).toEqual(["Entry"]);
    });

    test.for([
      {
        resource: { resourceType: "tailordb.service", name: LEDGER },
        trn: LEDGER_TRN,
        suggestion:
          /first put the label on each table to keep .+ leaving its other labels.+ Before the next deploy, also label/,
      },
      {
        resource: { resourceType: "tailordb.type", name: "Entry", namespace: LEDGER },
        trn: `${LEDGER_TRN}:type:Entry`,
        suggestion: /add the label again before the next deploy/,
      },
      {
        resource: { resourceType: "tailordb.gql_permission", name: "Entry", namespace: LEDGER },
        trn: `${LEDGER_TRN}:type:Entry:gql_permission`,
        suggestion: /add the label again before the next deploy/,
      },
    ])(
      "stops a sync that would write the protected $resource.resourceType",
      async ({ resource, trn, suggestion }) => {
        await deployLedger(0, { "sdk-migration": "m0000" });
        remote.labels.set(trn, { ...remote.labels.get(trn), "sdk-keep": "true" });

        await expect(run(syncCommand, ["1", "--yes"])).rejects.toMatchObject({
          code: "PROTECTED_RESOURCE_CONFLICT",
          suggestion: expect.stringMatching(suggestion),
          context: { resources: [resource] },
        });
        expect(entryFields()).toEqual(["title"]);
      },
    );

    test("stops a rollback to a schema that has a protected table, saying to add the label again", async () => {
      await deployLedger(1, { "sdk-migration": "m0000", "sdk-migration-in-progress": "m0001" });
      remote.labels.set(`${LEDGER_TRN}:type:Entry`, { "sdk-keep": "true" });

      await expect(run(resolveCommand, ["--rollback", "--yes"])).rejects.toMatchObject({
        code: "PROTECTED_RESOURCE_CONFLICT",
        suggestion: expect.stringMatching(/add the label again before the next deploy/),
      });
      expect(entryFields()).toEqual(["note", "title"]);
    });

    test("stops a sync that would delete the table holding a protected GraphQL permission", async () => {
      await deployLedger(0, { "sdk-migration": "m0000" });
      await addTable("External");
      remote.labels.set(`${externalTrn}:gql_permission`, { "sdk-keep": "true" });

      await expect(run(syncCommand, ["1", "--yes"])).rejects.toMatchObject({
        code: "PROTECTED_RESOURCE_PARENT_DELETED",
        context: {
          resources: [{ resourceType: "tailordb.type", name: "External", namespace: LEDGER }],
        },
      });
      expect(remoteNames().tables).toEqual(["Entry", "External"]);
    });
  });

  test("rebaseline collapses the migrations of a namespace no application lists", async () => {
    await deployLedger(1, { "sdk-migration": "m0001" });

    await run(rebaselineCommand, ["--yes"]);

    expect(fs.readdirSync(migrationsDir)).toEqual(["0000"]);
    const { rebaseline } = loadSnapshot(path.join(migrationsDir, "0000", "schema.json"));
    expect(remote.labels.get(LEDGER_TRN)).toEqual({
      "sdk-migration": "m0000",
      "sdk-migration-history": rebaseline?.historyId,
    });
  });

  describe.each([
    { name: "sync", command: syncCommand, args: ["1", "--yes"], checkpoint: 0 },
    { name: "resolve", command: resolveCommand, args: ["--rollback", "--yes"], checkpoint: 0 },
    { name: "rebaseline", command: rebaselineCommand, args: ["--yes"], checkpoint: 1 },
  ])("$name and the deploy lock", ({ name, command, args, checkpoint }) => {
    beforeEach(async () => {
      const inProgress = name === "resolve" ? { "sdk-migration-in-progress": "m0001" } : undefined;
      await deployLedger(checkpoint, { "sdk-migration": `m000${checkpoint}`, ...inProgress });
      vi.clearAllMocks();
    });

    test("changes the workspace only while it holds the lock, taken with the login of --profile, waiting for it as long as --lock-wait-timeout says", async () => {
      vi.useFakeTimers({ toFake: ["Date", "hrtime"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const { acquireDeployLock, releaseDeployLock, setMetadata } = remote.client;
      acquireDeployLock.mockRejectedValueOnce(heldDeployLock());
      platformLoginForTest({ profiles: { staging: { workspaceId: platform.workspaceId } } });
      const deps = fakeCliDeps({ client: remote.client });

      await run(command, [...args, "--profile", "staging", "--lock-wait-timeout", "100ms"], deps);

      const tokens = deps.initOperatorClient.mock.calls.map(([token]) => token);
      expect(new Set(tokens)).toEqual(new Set([testProfileToken("staging")]));
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("alice@example.com"));
      expect(acquireDeployLock).toHaveBeenCalledTimes(2);
      expect(acquireDeployLock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          workspaceId: platform.workspaceId,
          operation: `tailordb migration ${name}`,
        }),
        expect.anything(),
      );
      const acquired = acquireDeployLock.mock.invocationCallOrder[1]!;
      const [released = 0] = releaseDeployLock.mock.invocationCallOrder;
      const writes = setMetadata.mock.invocationCallOrder;
      expect(writes).not.toEqual([]);
      expect(acquired).toBeLessThan(Math.min(...writes));
      expect(released).toBeGreaterThan(Math.max(...writes));
    });

    test("changes nothing while another run holds it, or while a migration runs", async () => {
      const { client } = remote;
      client.acquireDeployLock.mockRejectedValueOnce(heldDeployLock());
      await expect(run(command, args)).rejects.toMatchObject({ code: "DEPLOY_LOCK_HELD" });

      client.listWorkflows.mockResolvedValueOnce({
        workflows: [{ name: "tailordb-migration--customer-db--0001" }],
        nextPageToken: "",
      });
      client.listWorkflowExecutions.mockResolvedValueOnce({
        executions: [{ id: "run-id", status: WorkflowExecution_Status.RUNNING }],
      });
      await expect(run(command, args)).rejects.toMatchObject({
        code: "MIGRATION_EXECUTION_ACTIVE",
      });

      expect(client.setMetadata).not.toHaveBeenCalled();
    });
  });

  test("script adds a migration script to a namespace no application lists", async () => {
    await run(scriptCommand, ["1"]);

    expect(fs.existsSync(path.join(migrationsDir, "0001", "migrate.ts"))).toBe(true);
  });
});
