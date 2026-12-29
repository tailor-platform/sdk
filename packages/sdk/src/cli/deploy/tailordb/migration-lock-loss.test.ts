import { Code, ConnectError } from "@connectrpc/connect";
import { assert, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { isCLIError } from "#/cli/errors/errors";
import { collectWarnings } from "#/cli/errors/warnings";
import { currentDeployLock, withDeployLock } from "#/cli/platform/deploy-lock";
import { getNamespacesWithMigrations } from "#/cli/tailordb/migrate/config";
import { reconstructSnapshotFromMigrations } from "#/cli/tailordb/migrate/snapshot";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { deployLockRpcs, heldDeployLock } from "#/cli/test-helpers/deploy-lock";
import { platformLoginForTest } from "#/cli/test-helpers/platform-login";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { withDeployProgress } from "../progress";
import { withDeploySignal } from "../signal";
import * as migrationModule from "./migration";
import {
  createPlanResult,
  createRemoteCheckpoint,
  mkPendingMigration,
  mockConfig,
  mockPendingMigrations,
  type RemoteCheckpoint,
  snapshotAt,
  snapshotTable,
  tailordbTypeWrites,
  typeEntry,
} from "./test-helpers/migration-apply";
import { applyTailorDB, type MaintenanceModeRelease } from "./index";
import type { TailorDBSnapshotType } from "#/cli/tailordb/migrate/snapshot-types";
import type { MigrationInProgress, PendingMigration } from "#/cli/tailordb/migrate/types";
import type { DeployProgressEvent } from "../progress-events";

vi.mock("./migration", async (importOriginal) => ({
  ...(await importOriginal()),
  detectPendingMigrations: vi.fn(),
  executeMigrations: vi.fn().mockResolvedValue(undefined),
  updateMigrationLabel: vi.fn(),
}));

vi.mock("#/cli/tailordb/migrate/config", () => ({
  getNamespacesWithMigrations: vi.fn(),
}));

vi.mock("#/cli/tailordb/migrate/snapshot", async (importOriginal) => ({
  ...(await importOriginal()),
  assertValidMigrationFiles: vi.fn(),
  reconstructSnapshotFromMigrations: vi.fn(),
}));

const workspaceId = "test-workspace-id";
const name = { type: "string", required: true } as const;
const optional = { type: "string", required: false } as const;
const userTables = [
  snapshotTable("User", { name }),
  snapshotTable("User", { name, nickname: optional }),
  snapshotTable("User", { name, nickname: optional, email: optional }),
];

const addField = (number: number, fieldName: string, namespace = "test-ns") =>
  mkPendingMigration([{ kind: "field_added", tableName: "User", fieldName, after: optional }], {
    number,
    namespace,
    hasScript: false,
  });

type DeployOptions = {
  testAgain?: string;
  maintenanceMode?: "migration" | "deploy" | false;
  migrations?: PendingMigration[];
  inProgress?: MigrationInProgress;
  local?: TailorDBSnapshotType[];
  /** Runs between the deploy's TailorDB changes and the end of a held maintenance mode. */
  beforeRelease?: () => Promise<void>;
};

type TableWrite = Partial<Pick<ReturnType<typeof tailordbTypeWrites>[number], "tailordbType">>;

const isRestricted = (write: TableWrite | undefined) =>
  write?.tailordbType?.schema?.settings?.disableGqlOperations?.create === true;

describe("losing the deploy lock", () => {
  let checkpoint: RemoteCheckpoint;
  let client: ReturnType<typeof mockClient>;
  let written: ReturnType<typeof tailordbTypeWrites>;

  function mockClient() {
    const mocked = checkpoint.createMockClient({
      ...deployLockRpcs(),
      listTailorDBTypes: async () => ({
        tailordbTypes: [
          {
            name: "User",
            schema: { settings: { bulkUpsert: false, publishRecordEvents: false } },
          },
        ],
      }),
    });
    const update = mocked.updateTailorDBType.getMockImplementation();
    const setMetadata = mocked.setMetadata.getMockImplementation();
    assert(update && setMetadata);
    mocked.updateTailorDBType.mockImplementation(async (...args) => {
      currentDeployLock()?.signal.throwIfAborted();
      const response = await update(...args);
      written.push(...tailordbTypeWrites(mocked).slice(-1));
      return response;
    });
    mocked.setMetadata.mockImplementation(async (...args) => {
      currentDeployLock()?.signal.throwIfAborted();
      return await setMetadata(...args);
    });
    return mocked;
  }

  const lastWriteIn = (namespace: string) =>
    written.findLast((write) => write.namespaceName === namespace);

  /** Let the Platform end the lock, and the run notice at its next renewal. */
  async function loseLock() {
    client.renewDeployLock.mockRejectedValueOnce(new ConnectError("no match", Code.Aborted));
    await vi.advanceTimersByTimeAsync(20_000);
  }

  async function deployWithLock({
    testAgain,
    maintenanceMode = "migration",
    migrations = [addField(1, "nickname"), addField(2, "email")],
    inProgress,
    local = userTables.slice(-1),
    beforeRelease = async () => {},
  }: DeployOptions = {}) {
    using _logger = silenceLogger("info", "warn", "success", "log");
    const namespacesWithMigrations = migrations.filter(({ number }) => number === 1);
    vi.mocked(getNamespacesWithMigrations).mockReturnValue(namespacesWithMigrations);
    const namespaces = namespacesWithMigrations.map(({ namespace }) => namespace);
    const planResult = createPlanResult({
      type: { updates: namespaces.map((namespace) => typeEntry("User", { namespace })) },
      local,
      context: {
        config: { ...mockConfig, maintenanceMode },
        namespacesWithMigrations,
      },
    });
    const { context } = planResult;
    if (testAgain) context.testAgain = testAgain;
    context.tailorDBInputs = namespaces.flatMap((namespace) =>
      context.tailorDBInputs.map((input) => ({ ...input, namespace })),
    );
    context.pendingMigrations = mockPendingMigrations(migrations, () => ({
      number: checkpoint.state.number,
      historyId: checkpoint.state.historyId,
      ...(inProgress && { inProgress }),
    }));
    const progress: DeployProgressEvent[] = [];
    const { value, warnings } = await collectWarnings(() =>
      withDeployLock(
        { deps: fakeCliDeps({ client }), workspaceId, operation: "deploy" },
        async ({ signal }) => {
          const releases: MaintenanceModeRelease[] = [];
          await withDeployProgress(
            (event) => progress.push(event),
            () =>
              withDeploySignal(signal, () =>
                applyTailorDB(client, planResult, "create-update", {
                  holdMaintenanceMode: (release) => releases.push(release),
                }),
              ),
          );
          await beforeRelease();
          for (const release of releases) await release(client);
        },
      ).catch((reason: unknown) => reason),
    );
    assert(isCLIError(value));
    expect(value.code).toBe("DEPLOY_LOCK_LOST");
    const ended = progress.flatMap((event) =>
      event.type === "maintenanceModeEnded" ? [event.report.namespaces] : [],
    );
    return { error: value, warnings, ended };
  }

  /**
   * Lose the lock as soon as a migration's checkpoint is recorded.
   * @param migrationNumber - The migration
   * @param then - What happens in the workspace right after
   */
  function loseLockAfterCommitOf(migrationNumber: number, then = () => {}) {
    vi.mocked(migrationModule.updateMigrationLabel).mockImplementation(async (...args) => {
      const updated = await checkpoint.record(...args);
      if (args[3] !== migrationNumber) return updated;
      await loseLock();
      then();
      return updated;
    });
  }

  const advance = () => {
    checkpoint.state.number = 3;
  };

  beforeEach(() => {
    platformLoginForTest({ workspaceId });
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date", "performance"] });
    onTestFinished(() => void vi.useRealTimers());
    checkpoint = createRemoteCheckpoint(0);
    written = [];
    client = mockClient();
    vi.mocked(migrationModule.updateMigrationLabel).mockImplementation(checkpoint.record);
    vi.mocked(reconstructSnapshotFromMigrations).mockImplementation((_dir, maxVersion) =>
      snapshotAt(
        Object.fromEntries(userTables.map((table, number) => [number, { User: table }])),
        maxVersion,
      ),
    );
  });

  test("ends maintenance mode when it can take the lock back", async () => {
    loseLockAfterCommitOf(2);
    const beforeRelease = vi.fn();

    const { error, warnings, ended } = await deployWithLock({ beforeRelease });

    expect(ended).toEqual([["test-ns"]]);
    const last = written.at(-1);
    expect(isRestricted(last)).toBe(false);
    expect(Object.keys(last?.tailordbType.schema?.fields ?? {})).toContain("email");
    expect(checkpoint.state.maintenanceMode).toBeNull();
    expect(client.acquireDeployLock).toHaveBeenCalledTimes(2);
    expect(client.releaseDeployLock).toHaveBeenCalledOnce();
    expect(warnings).toEqual([]);
    expect(error.details).toBeUndefined();
    expect(beforeRelease).not.toHaveBeenCalled();
  });

  test("says that a namespace left maintenance mode when only its record remains", async () => {
    const update = client.updateTailorDBType.getMockImplementation();
    assert(update);
    client.updateTailorDBType.mockImplementation(async (...args) => {
      const response = await update(...args);
      if (!isRestricted(written.at(-1))) await loseLock();
      return response;
    });

    const { warnings } = await deployWithLock();

    expect(isRestricted(written.at(-1))).toBe(false);
    expect(warnings).toEqual([
      expect.objectContaining({
        type: "migrationRecordNotRemoved",
        message: expect.stringContaining("Namespace 'test-ns' left maintenance mode"),
      }),
    ]);
  });

  test("keeps what the migration failed with", async () => {
    vi.mocked(migrationModule.updateMigrationLabel).mockImplementation(async (...args) => {
      if (args[3] !== 2) return await checkpoint.record(...args);
      await loseLock();
      throw new Error("label rejected");
    });

    const { error } = await deployWithLock();

    expect(error.details).toContain("label rejected");
  });

  test("does not take the lock back without a maintenance mode to end", async () => {
    loseLockAfterCommitOf(2);

    const { warnings, ended } = await deployWithLock({ maintenanceMode: false });

    expect(client.acquireDeployLock).toHaveBeenCalledOnce();
    expect(warnings).toEqual([]);
    expect(ended).toEqual([]);
  });

  test("ends maintenance mode at the last committed migration when others are left", async () => {
    loseLockAfterCommitOf(1);

    const { warnings, ended } = await deployWithLock();

    expect(checkpoint.state.number).toBe(1);
    expect(isRestricted(written.at(-1))).toBe(false);
    expect(Object.keys(written.at(-1)?.tailordbType.schema?.fields ?? {})).toEqual([
      "name",
      "nickname",
    ]);
    expect(warnings).toEqual([]);
    expect(ended).toEqual([["test-ns"]]);
  });

  describe("with a namespace whose migration it stopped in", () => {
    const partial = expect.objectContaining({
      type: "migrationPartiallyApplied",
      context: expect.objectContaining({
        restrictedTables: [{ namespace: "other-ns", tables: ["User"] }],
      }),
    });

    beforeEach(() => {
      const other = createRemoteCheckpoint(0).createMockClient();
      const read = client.getMetadata.getMockImplementation();
      assert(read);
      client.getMetadata.mockImplementation(async (request, options) =>
        request.trn?.endsWith("other-ns")
          ? await other.getMetadata(request, options)
          : await read(request, options),
      );
      vi.mocked(migrationModule.updateMigrationLabel).mockImplementation(async (...args) => {
        if (args[2] === "test-ns") return await checkpoint.record(...args);
        await loseLock();
        throw currentDeployLock()?.signal.reason;
      });
    });

    const migrations = [
      addField(1, "nickname"),
      addField(2, "email"),
      addField(1, "nickname", "other-ns"),
    ];

    test("ends maintenance mode in the others only", async () => {
      const { warnings, ended } = await deployWithLock({ migrations });

      expect(isRestricted(lastWriteIn("test-ns"))).toBe(false);
      expect(isRestricted(lastWriteIn("other-ns"))).toBe(true);
      expect(warnings).toEqual([partial]);
      expect(ended).toEqual([["test-ns"]]);
    });

    test.each([
      {
        before: "were open",
        settings: {},
        restrictedTables: [{ namespace: "other-ns", tables: ["User"] }],
      },
      {
        before: "had these operations off already",
        settings: { disableGqlOperations: { create: true, update: true, delete: true } },
        restrictedTables: [],
      },
    ])(
      "leaves the tables of a namespace whose migrations had not started, which $before",
      async ({ settings, restrictedTables }) => {
        loseLockAfterCommitOf(2);
        client.listTailorDBTypes.mockResolvedValue({
          tailordbTypes: [
            {
              name: "User",
              schema: { settings: { bulkUpsert: false, publishRecordEvents: false, ...settings } },
            },
          ],
        });

        const { warnings, ended } = await deployWithLock({ migrations });

        expect(warnings).toEqual([
          expect.objectContaining({
            type: "migrationRestorationFailed",
            suggestion: expect.stringContaining("Deploy again"),
            context: expect.objectContaining({ restrictedTables }),
          }),
        ]);
        expect(ended).toEqual([["test-ns"]]);
      },
    );

    test("names the tables of each once when it cannot take the lock back", async () => {
      client.acquireDeployLock
        .mockImplementationOnce(deployLockRpcs().acquireDeployLock)
        .mockRejectedValueOnce(heldDeployLock());

      const { warnings, ended } = await deployWithLock({ migrations });

      expect(isRestricted(lastWriteIn("test-ns"))).toBe(true);
      expect(warnings).toEqual([
        partial,
        expect.objectContaining({
          type: "migrationRestorationFailed",
          context: expect.objectContaining({
            restrictedTables: [{ namespace: "test-ns", tables: ["User"] }],
          }),
        }),
      ]);
      expect(ended).toEqual([]);
    });
  });

  // karaburi-ignore: the advice of `tailor deploy` must stay
  test.each<{ command: string; options: DeployOptions; next: RegExp }>([
    { command: "a deploy", options: {}, next: /^Deploy again: once it finishes, [^.]+\./ },
    {
      command: "a migration test",
      options: { testAgain: "Test again." },
      next: /^Test again\./,
    },
  ])(
    "names the tables $command could not release after taking the lock back",
    async ({ options, next }) => {
      loseLockAfterCommitOf(2, () =>
        client.updateTailorDBType.mockImplementation(async () => {
          throw new ConnectError("denied", Code.PermissionDenied);
        }),
      );

      const { warnings } = await deployWithLock(options);

      expect(warnings).toEqual([
        expect.objectContaining({
          type: "migrationRestorationFailed",
          message: expect.stringContaining("denied"),
          suggestion: expect.stringMatching(next),
          context: expect.objectContaining({
            error: expect.objectContaining({
              suggestion: expect.stringMatching(
                new RegExp(
                  `${next.source} Tables that stay restricted: namespace 'test-ns': User\\. Check the active identity`,
                ),
              ),
            }),
            restrictedTables: [{ namespace: "test-ns", tables: ["User"] }],
          }),
        }),
      ]);
    },
  );

  // karaburi-ignore: the advice of `tailor deploy` must stay
  test.each<{ command: string; options: DeployOptions; next: string }>([
    { command: "a deploy", options: {}, next: "Deploy again" },
    {
      command: "a migration test",
      options: { testAgain: "Test again." },
      next: "Test again.",
    },
  ])(
    "names the tables $command leaves in maintenance mode and the run that holds the lock now",
    async ({ options, next }) => {
      loseLockAfterCommitOf(2, () =>
        client.acquireDeployLock.mockRejectedValueOnce(
          heldDeployLock({ holderEmail: "bob@example.com" }),
        ),
      );

      const { warnings } = await deployWithLock(options);

      expect(isRestricted(written.at(-1))).toBe(true);
      expect(warnings).toEqual([
        expect.objectContaining({
          type: "migrationRestorationFailed",
          message: expect.stringContaining("bob@example.com"),
          suggestion: expect.stringContaining(next),
          context: expect.objectContaining({
            restrictedTables: [{ namespace: "test-ns", tables: ["User"] }],
          }),
        }),
      ]);
    },
  );

  test.each([
    {
      when: "the maintenance mode it finds recorded is another deploy's",
      afterLoss: () => void (checkpoint.state.maintenanceMode = "m0001"),
      reason: "Lost the deploy lock",
    },
    {
      when: "it cannot read whose maintenance mode is recorded",
      afterLoss: () => {
        const read = client.getMetadata.getMockImplementation();
        assert(read);
        client.getMetadata
          .mockImplementationOnce(read)
          .mockRejectedValueOnce(new ConnectError("denied", Code.PermissionDenied));
      },
      reason: "denied",
    },
    {
      when: "it loses the lock again while it writes the tables back",
      afterLoss: () => {
        client.updateTailorDBType.mockImplementation(async () => {
          currentDeployLock()?.signal.throwIfAborted();
          await loseLock();
          throw currentDeployLock()?.signal.reason;
        });
      },
      reason: "Lost the deploy lock",
    },
  ])("names the tables left in maintenance mode when $when", async ({ afterLoss, reason }) => {
    loseLockAfterCommitOf(2, afterLoss);

    const { warnings, ended } = await deployWithLock();

    expect(warnings).toEqual([
      expect.objectContaining({
        type: "migrationRestorationFailed",
        message: expect.stringContaining(reason),
        suggestion: expect.stringContaining("Deploy again"),
        context: expect.objectContaining({
          restrictedTables: [{ namespace: "test-ns", tables: ["User"] }],
        }),
      }),
    ]);
    expect(ended).toEqual([]);
  });

  test.each<DeployOptions & { arrange: () => void }>([
    { maintenanceMode: "migration", arrange: () => loseLockAfterCommitOf(2, advance) },
    { maintenanceMode: "deploy", arrange: () => {}, beforeRelease: () => loseLock().then(advance) },
  ])(
    "leaves the tables to a deploy that moved the checkpoint meanwhile: $maintenanceMode",
    async (mode) => {
      mode.arrange();

      const { warnings } = await deployWithLock(mode);

      expect(isRestricted(written.at(-1))).toBe(true);
      expect(warnings).toEqual([
        expect.objectContaining({
          type: "migrationRestorationSkipped",
          context: expect.objectContaining({ remoteCheckpoint: 3, tables: ["User"] }),
        }),
      ]);
    },
  );

  test("leaves the tables as they are when another deploy ended the maintenance mode", async () => {
    loseLockAfterCommitOf(2, () => (checkpoint.state.maintenanceMode = null));

    const { warnings, ended } = await deployWithLock();

    expect(isRestricted(written.at(-1))).toBe(true);
    expect(warnings).toEqual([]);
    expect(ended).toEqual([]);
  });

  test.each([
    {
      when: "while it writes the migration's final schema",
      arrange: () => {
        const update = client.updateTailorDBType.getMockImplementation();
        assert(update);
        client.updateTailorDBType.mockImplementation(async (request, options) => {
          const response = await update(request, options);
          if (request.tailordbType?.schema?.fields?.email) await loseLock();
          return response;
        });
      },
    },
    {
      when: "before it records the checkpoint",
      arrange: () => {
        vi.mocked(migrationModule.updateMigrationLabel).mockImplementation(async (...args) => {
          if (args[3] === 2) await loseLock();
          currentDeployLock()?.signal.throwIfAborted();
          return await checkpoint.record(...args);
        });
      },
    },
  ])(
    "neither rolls back nor releases a migration it lost the lock in: $when",
    async ({ arrange }) => {
      arrange();

      const { warnings } = await deployWithLock();

      expect(checkpoint.state.number).toBe(1);
      expect(client.acquireDeployLock).toHaveBeenCalledOnce();
      expect(written.map(isRestricted)).toEqual(written.map(() => true));
      expect(warnings).toEqual([
        expect.objectContaining({
          type: "migrationPartiallyApplied",
          context: expect.objectContaining({
            namespace: "test-ns",
            migrationNumber: 2,
            restrictedTables: [{ namespace: "test-ns", tables: ["User"] }],
          }),
        }),
      ]);
    },
  );

  const settleFirst = (then: string) =>
    new RegExp(
      `^Run \`tailor tailordb migration status --namespace test-ns .*--workspace-id=test-workspace\`, and settle .* Then deploy again${then}`,
    );

  test.each([
    { form: "no script", suggestion: /^Deploy again/ },
    { form: "steps", suggestion: /^Deploy again/ },
    { form: "one step", suggestion: settleFirst(": once it finishes") },
    {
      form: "one step, left in progress",
      inProgress: { number: 1, executionId: "exec-1", kind: "steps" as const },
      suggestion: /^Deploy again/,
    },
    { form: "main", suggestion: settleFirst(": once it finishes") },
    { form: "main", maintenanceMode: false as const, suggestion: settleFirst("\\.$") },
    { form: "main", testAgain: "Test again.", suggestion: /^Test again\.$/ },
  ])(
    "says how to go on with a migration it lost the lock in: $form, maintenance mode $maintenanceMode, test advice $testAgain",
    async ({ form, maintenanceMode, inProgress, testAgain, suggestion }) => {
      vi.mocked(migrationModule.executeMigrations).mockImplementationOnce(loseLock);
      const migration = mkPendingMigration(
        [{ kind: "field_added", tableName: "User", fieldName: "nickname", after: optional }],
        { hasScript: form !== "no script" },
      );
      if (form === "steps") migration.scriptForm = { kind: "steps", order: ["first", "second"] };
      if (form.startsWith("one step")) migration.scriptForm = { kind: "steps", order: ["first"] };
      if (form === "no script") {
        const update = client.updateTailorDBType.getMockImplementation();
        assert(update);
        client.updateTailorDBType.mockImplementation(async (request, options) => {
          const response = await update(request, options);
          if (request.tailordbType?.schema?.fields?.nickname) await loseLock();
          return response;
        });
      }

      const { warnings } = await deployWithLock({
        migrations: [migration],
        maintenanceMode,
        inProgress,
        testAgain,
      });

      expect(warnings).toEqual([
        expect.objectContaining({
          type: "migrationPartiallyApplied",
          suggestion: expect.stringMatching(suggestion),
        }),
      ]);
    },
  );

  test("ends the maintenance mode held for the rest of the deploy", async () => {
    const { warnings } = await deployWithLock({
      maintenanceMode: "deploy",
      beforeRelease: loseLock,
    });

    expect(isRestricted(written.at(-1))).toBe(false);
    expect(checkpoint.state.maintenanceMode).toBeNull();
    expect(client.acquireDeployLock).toHaveBeenCalledTimes(2);
    expect(warnings).toEqual([]);
  });

  test.each<{ lost: string; arrange: () => DeployOptions }>([
    {
      lost: "before a table leaves maintenance mode",
      arrange: () => {
        const update = client.updateTailorDBType.getMockImplementation();
        assert(update);
        let lost = false;
        client.updateTailorDBType.mockImplementation(async (...args) => {
          if (!lost && !isRestricted(args[0])) {
            lost = true;
            await loseLock();
          }
          return await update(...args);
        });
        return {};
      },
    },
    {
      lost: "before a held maintenance mode ends",
      arrange: () => ({ maintenanceMode: "deploy", beforeRelease: loseLock }),
    },
  ])("leaves an index in the code's field order when it loses the lock $lost", async (lockLoss) => {
    const withIndex = (table: TailorDBSnapshotType, ...fields: string[]) => ({
      ...table,
      indexes: { byFields: { fields } },
    });
    const recorded = userTables.map((table) => withIndex(table, "nickname", "name"));
    vi.mocked(reconstructSnapshotFromMigrations).mockImplementation((_dir, maxVersion) =>
      snapshotAt(
        Object.fromEntries(recorded.map((table, number) => [number, { User: table }])),
        maxVersion,
      ),
    );
    client.listTailorDBTypes.mockResolvedValue({
      tailordbTypes: [
        {
          name: "User",
          schema: { indexes: { byFields: { fieldNames: ["nickname", "name"], unique: false } } },
        },
      ],
    });

    await deployWithLock({
      ...lockLoss.arrange(),
      local: userTables.slice(-1).map((table) => withIndex(table, "name", "nickname")),
    });

    expect(client.acquireDeployLock).toHaveBeenCalledTimes(2);
    expect(isRestricted(written.at(-1))).toBe(false);
    expect(written.at(-1)?.tailordbType.schema?.indexes?.byFields?.fieldNames).toEqual([
      "name",
      "nickname",
    ]);
  });
});
