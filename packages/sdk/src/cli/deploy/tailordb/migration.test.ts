import * as fs from "node:fs";
import { Code, ConnectError } from "@connectrpc/connect";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import {
  WorkflowExecution_Status,
  WorkflowJobExecution_Status,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";
import * as path from "pathe";
import { describe, expect, test, vi, aroundEach } from "vitest";
import { getErrorDiagnostics, withErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { CLIError } from "#/cli/errors/errors";
import { collectWarnings } from "#/cli/errors/warnings";
import {
  SCHEMA_SNAPSHOT_VERSION,
  type MigrationDiff,
} from "#/cli/tailordb/migrate/diff-calculator";
import { COMPLETED_STEPS_ON_RESUME } from "#/cli/tailordb/migrate/remote-state";
import {
  formatMigrationNumber,
  DIFF_FILE_NAME,
  MIGRATE_FILE_NAME,
} from "#/cli/tailordb/migrate/snapshot";
import { createMockMigrationDiff } from "#/cli/tailordb/migrate/test-helpers/migration-diff";
import {
  MIGRATION_EXECUTION_LABEL_KEY,
  MIGRATION_HISTORY_LABEL_KEY,
  MIGRATION_IN_PROGRESS_LABEL_KEY,
  MIGRATION_LABEL_KEY,
} from "#/cli/tailordb/migrate/types";
import { mockOperatorClient, withOperatorClientMocks } from "#/cli/test-helpers/operator-client";
import { omitUndefined } from "#/utils/omit-undefined";
import { withMetadataWriteBatch } from "../label";
import { withDeployProgress } from "../progress";
import { withDeploySignal } from "../signal";
import { labelCountRejection } from "../test-helpers/label-count-rejection";
import {
  detectPendingMigrations,
  updateMigrationLabel,
  groupMigrationsByNamespace,
  executeMigrations,
  isMigrationPartiallyApplied,
  resolveMigrationMachineUsers,
  rollbackSkippedError,
  rolledBackError,
  type MigrationContext,
} from "./migration";
import { MaintenanceTimeline } from "./migration-timing";
import type { LoadedConfig } from "#/cli/config/config-loader";
import type { OperatorClient } from "#/cli/platform/client";
import type { Application } from "#/cli/services/application";
import type { NamespaceWithMigrations } from "#/cli/tailordb/migrate/config";
import type { MigrationScriptForm } from "#/cli/tailordb/migrate/script-form";
import type { PendingMigration } from "#/cli/tailordb/migrate/types";
import type * as LoggerModule from "#/cli/ui/logger";
import type { DeployProgressEvent } from "../progress-events";
import type * as MigrationWorkflowModule from "./migration-workflow";
import type { MigrationRunEvent } from "./migration-workflow";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { MetadataSchema } from "@tailor-platform/tailor-proto/metadata_resource_pb";

const logger = await vi.hoisted(async () => {
  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
  const actual = await vi.importActual<typeof LoggerModule>("#/cli/ui/logger");
  return mockCliLogger(actual.logger);
});

// Mock logger to suppress output during tests
vi.mock("#/cli/ui/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof LoggerModule>()),
  logger,
  styles: {
    bold: (s: string) => s,
  },
}));

// Mock the bundler and the workflow executor so executeMigrations can run
// without touching the network or building real bundles.
const bundleMigrationScriptMock = vi.fn();
type BundleStepsOptions = {
  temporal?: boolean;
  decimal?: boolean;
  dateDefault?: "legacy" | "temporal";
  skipSteps?: readonly string[];
};
const bundleMigrationStepsMock = vi.fn(async (_options: BundleStepsOptions) => ({
  bundledCode: "// bundled steps",
}));
const bundleSingleStepMigrationMock = vi.fn(async (_options: unknown) => ({
  bundledCode: "// bundled single step",
}));
vi.mock("#/cli/tailordb/migrate/bundler", () => ({
  bundleMigrationScript: (...args: unknown[]) => bundleMigrationScriptMock(...args),
  bundleMigrationSteps: (options: BundleStepsOptions) => bundleMigrationStepsMock(options),
  bundleSingleStepMigration: (options: unknown) => bundleSingleStepMigrationMock(options),
}));
const executeMigrationAsWorkflowMock = vi.fn();
const executeMigrationStepsAsWorkflowMock = vi.fn();
const removeMigrationWorkflowResourcesMock = vi.fn();
vi.mock("./migration-workflow", async (importOriginal) => {
  const actual = await importOriginal<typeof MigrationWorkflowModule>();
  return {
    formatMigrationExecutionsHint: actual.formatMigrationExecutionsHint,
    keepStepsFromRunningAgainAdvice: actual.keepStepsFromRunningAgainAdvice,
    skipCompletedStepsAdvice: actual.skipCompletedStepsAdvice,
    executeMigrationAsWorkflow: (...args: unknown[]) => executeMigrationAsWorkflowMock(...args),
    executeMigrationStepsAsWorkflow: (...args: unknown[]) =>
      executeMigrationStepsAsWorkflowMock(...args),
    removeMigrationWorkflowResources: (...args: unknown[]) =>
      removeMigrationWorkflowResourcesMock(...args),
    migrationStepRunnerName: (name: string) => `${name}--step`,
    migrationWorkflowResourceName: (namespace: string, number: number) =>
      `tailordb-migration--${namespace}--${number}`,
  };
});

function createMockMigration(overrides: Partial<PendingMigration> = {}): PendingMigration {
  return {
    number: 1,
    scriptPath: "/path/0001/migrate.ts",
    hasScript: true,
    scriptForm: { kind: "main" },
    diffPath: "/path/0001/diff.json",
    namespace: "tailordb",
    migrationsDir: "/path",
    diff: createMockMigrationDiff(),
    ...overrides,
  };
}

function makeTestDir(prefix: string): string {
  return tempDirForTest(`tailor-sdk-migration-${prefix}-`);
}

function writeDiffFile(baseDir: string, migrationNumber: number, diff: MigrationDiff): void {
  const migDir = path.join(baseDir, formatMigrationNumber(migrationNumber));
  fs.mkdirSync(migDir, { recursive: true });
  fs.writeFileSync(path.join(migDir, DIFF_FILE_NAME), JSON.stringify(diff, null, 2));
}

function writeMigrateFile(baseDir: string, migrationNumber: number, content = ""): void {
  const migDir = path.join(baseDir, formatMigrationNumber(migrationNumber));
  fs.mkdirSync(migDir, { recursive: true });
  fs.writeFileSync(path.join(migDir, MIGRATE_FILE_NAME), content);
}

function writeSchemaFile(baseDir: string, migrationNumber: number): void {
  const migDir = path.join(baseDir, formatMigrationNumber(migrationNumber));
  fs.mkdirSync(migDir, { recursive: true });
  fs.writeFileSync(
    path.join(migDir, "schema.json"),
    JSON.stringify({
      version: SCHEMA_SNAPSHOT_VERSION,
      namespace: "tailordb",
      createdAt: new Date().toISOString(),
      types: {},
    }),
  );
}

function createMetadataClient(metadata: MessageInitShape<typeof MetadataSchema> | undefined) {
  return mockOperatorClient({
    getMetadata: omitUndefined({ metadata }),
    setMetadata: {},
  });
}

describe("migration", () => {
  let testDir: string;

  aroundEach(async (runTest) => {
    testDir = makeTestDir("test");
    await runTest();
  });

  // ==========================================================================
  // resolveMigrationMachineUsers
  // ==========================================================================
  describe("resolveMigrationMachineUsers", () => {
    function resolve(
      machineUsers: Record<string, object>,
      db: Record<string, { migration: { machineUser?: string } }> = {},
      migrationMachineUserOverride?: string,
    ) {
      return resolveMigrationMachineUsers(
        {
          application: {
            authServices: [{ config: { name: "auth", machineUsers } }],
            env: {},
          } as unknown as Pick<Application, "authServices" | "env">,
          config: { path: "/project/tailor.config.ts", db } as unknown as LoadedConfig,
          ...(migrationMachineUserOverride !== undefined && { migrationMachineUserOverride }),
        },
        [
          createMockMigration({ namespace: "namespace-a" }),
          createMockMigration({ namespace: "namespace-b" }),
          createMockMigration({ namespace: "namespace-c", hasScript: false, scriptForm: null }),
        ],
      );
    }

    test("runs as the Auth service an override names as <auth>/<name>", () => {
      const resolved = resolveMigrationMachineUsers(
        {
          application: {
            authServices: [
              { config: { name: "corp-auth", machineUsers: { admin: {} } } },
              { config: { name: "partner-auth", machineUsers: { admin: {} } } },
            ],
            env: {},
          } as unknown as Pick<Application, "authServices" | "env">,
          config: { path: "/project/tailor.config.ts", db: {} },
          migrationMachineUserOverride: "partner-auth/admin",
        },
        [createMockMigration({ namespace: "namespace-a" })],
      );

      expect(resolved?.byNamespace.get("namespace-a")).toEqual({
        namespace: "partner-auth",
        machineUserName: "admin",
      });
    });

    test("reads migration.machineUser as a bare machine user name", () => {
      expect(() =>
        resolve({ admin: {} }, { "namespace-a": { migration: { machineUser: "auth/admin" } } }),
      ).toThrow(expect.objectContaining({ code: "MACHINE_USER_NOT_FOUND" }));
    });

    test("resolves only the namespaces with a script to run", () => {
      expect(resolve({ migrator: {} })).toEqual({
        byNamespace: new Map([
          ["namespace-a", { namespace: "auth", machineUserName: "migrator" }],
          ["namespace-b", { namespace: "auth", machineUserName: "migrator" }],
        ]),
      });
    });

    test("runs as the first machine user when migration.machineUser is empty", () => {
      expect(
        resolve({ migrator: {} }, { "namespace-a": { migration: { machineUser: "" } } }),
      ).toEqual({
        byNamespace: new Map([
          ["namespace-a", { namespace: "auth", machineUserName: "migrator" }],
          ["namespace-b", { namespace: "auth", machineUserName: "migrator" }],
        ]),
      });
    });

    test("reports every namespace without a machine user together", () => {
      expect(() => resolve({})).toThrow(
        expect.objectContaining({
          code: "MACHINE_USER_REQUIRED",
          message:
            "No machine user available for migration execution in namespaces 'namespace-a', 'namespace-b'.",
        }),
      );
    });

    test("asks to define a configured machine user when auth defines none", () => {
      expect(() =>
        resolve(
          {},
          {
            "namespace-a": { migration: { machineUser: "ghost" } },
            "namespace-b": { migration: { machineUser: "ghost" } },
          },
        ),
      ).toThrow(
        expect.objectContaining({
          code: "MACHINE_USER_NOT_FOUND",
          message:
            "Machine user for migration execution is not defined in auth 'auth': 'ghost' (namespace 'namespace-a'), 'ghost' (namespace 'namespace-b').",
          suggestion: "Add the machine user to auth.machineUsers.",
        }),
      );
    });

    test("names the defined machine users when the configured one is not among them", () => {
      expect(() =>
        resolve(
          { migrator: {}, admin: {} },
          { "namespace-a": { migration: { machineUser: "ghost" } } },
        ),
      ).toThrow(
        expect.objectContaining({
          suggestion:
            "Add the machine user to auth.machineUsers, or use one that is defined: migrator, admin.",
        }),
      );
    });

    test("asks to define the given machine user when auth defines none", () => {
      expect(() => resolve({}, {}, "admin")).toThrow(
        expect.objectContaining({
          code: "MACHINE_USER_NOT_FOUND",
          suggestion: "Add 'admin' to auth.machineUsers.",
        }),
      );
    });

    describe("with several Auth services", () => {
      function resolveAcross(db: Record<string, { migration: { machineUser?: string } }> = {}) {
        return resolveMigrationMachineUsers(
          {
            application: {
              authServices: [
                { config: { name: "shop-auth", machineUsers: { migrator: {}, seeder: {} } } },
                { config: { name: "admin-auth", machineUsers: { batch: {}, seeder: {} } } },
              ],
              env: {},
            } as unknown as Pick<Application, "authServices" | "env">,
            config: { path: "/project/tailor.config.ts", db } as unknown as LoadedConfig,
          },
          [createMockMigration({ namespace: "namespace-a" })],
        );
      }

      test("runs as the configured machine user of the Auth service that defines it", () => {
        expect(resolveAcross({ "namespace-a": { migration: { machineUser: "batch" } } })).toEqual({
          byNamespace: new Map([
            ["namespace-a", { namespace: "admin-auth", machineUserName: "batch" }],
          ]),
        });
      });

      test("names every Auth service when none defines the configured machine user", () => {
        expect(() =>
          resolveAcross({ "namespace-a": { migration: { machineUser: "ghost" } } }),
        ).toThrow(
          expect.objectContaining({
            code: "MACHINE_USER_NOT_FOUND",
            message:
              "Machine user for migration execution is not defined in any of the Auth services shop-auth, admin-auth: 'ghost' (namespace 'namespace-a').",
            context: {
              authNamespaces: ["shop-auth", "admin-auth"],
              machineUsers: [{ namespace: "namespace-a", machineUser: "ghost" }],
              file: "/project/tailor.config.ts",
            },
          }),
        );
      });

      test("asks for migration.machineUser instead of picking one", () => {
        expect(() => resolveAcross()).toThrow(
          expect.objectContaining({ code: "MACHINE_USER_REQUIRED" }),
        );
      });

      test("rejects a configured machine user that two Auth services define", () => {
        expect(() =>
          resolveAcross({ "namespace-a": { migration: { machineUser: "seeder" } } }),
        ).toThrow(
          expect.objectContaining({
            code: "MACHINE_USER_AMBIGUOUS",
            context: {
              machineUsers: [
                {
                  namespace: "namespace-a",
                  machineUser: "seeder",
                  authNamespaces: ["shop-auth", "admin-auth"],
                },
              ],
              file: "/project/tailor.config.ts",
            },
          }),
        );
      });
    });

    test.for([
      {
        code: "AUTH_CONFIG_REQUIRED",
        authServices: [],
        context: { namespaces: ["namespace-a"] },
      },
      {
        code: "MACHINE_USER_REQUIRED",
        authServices: [{ config: { name: "auth", machineUsers: {} } }],
        context: { namespaces: ["namespace-a"] },
      },
    ])("points $code at the config", ({ code, authServices, context }) => {
      let error: unknown;
      try {
        resolveMigrationMachineUsers(
          {
            application: { authServices, env: {} } as unknown as Pick<
              Application,
              "authServices" | "env"
            >,
            config: { path: "/project/tailor.config.ts" },
          },
          [createMockMigration({ namespace: "namespace-a" })],
        );
      } catch (thrown) {
        error = thrown;
      }

      expect(error).toMatchObject({
        code,
        context: { ...context, file: "/project/tailor.config.ts" },
      });
      expect(getErrorDiagnostics(error as Error).location).toEqual({
        file: "/project/tailor.config.ts",
      });
    });
  });

  // ==========================================================================
  // groupMigrationsByNamespace
  // ==========================================================================
  describe("groupMigrationsByNamespace", () => {
    test("groups migrations by namespace", () => {
      const migrations = [
        createMockMigration({ namespace: "namespace-a", number: 1 }),
        createMockMigration({ namespace: "namespace-b", number: 1 }),
        createMockMigration({ namespace: "namespace-a", number: 2 }),
      ];

      const result = groupMigrationsByNamespace(migrations);

      expect(result.size).toBe(2);
      expect(result.get("namespace-a")).toHaveLength(2);
      expect(result.get("namespace-b")).toHaveLength(1);
      expect(result.get("namespace-a")![0]!.number).toBe(1);
      expect(result.get("namespace-a")![1]!.number).toBe(2);
    });

    test("returns empty map for empty input", () => {
      const result = groupMigrationsByNamespace([]);
      expect(result.size).toBe(0);
    });

    test("handles single namespace", () => {
      const migrations = [
        createMockMigration({ namespace: "single", number: 1 }),
        createMockMigration({ namespace: "single", number: 2 }),
      ];

      const result = groupMigrationsByNamespace(migrations);

      expect(result.size).toBe(1);
      expect(result.get("single")).toHaveLength(2);
    });
  });

  // ==========================================================================
  // detectPendingMigrations
  // ==========================================================================
  describe("detectPendingMigrations", () => {
    const workspaceId = "test-workspace";

    function createMockClient(currentMigrations: Record<string, number>) {
      return mockOperatorClient({
        getMetadata: (request) => {
          const namespace = request.trn?.split(":").pop();
          const migrationNumber = namespace ? currentMigrations[namespace] : undefined;
          const labels: Record<string, string> =
            migrationNumber !== undefined
              ? { [MIGRATION_LABEL_KEY]: `m${formatMigrationNumber(migrationNumber)}` }
              : {};
          return { metadata: { labels } };
        },
      });
    }

    test("returns empty array when no pending migrations", async () => {
      const client = createMockClient({ tailordb: 1 });
      writeDiffFile(testDir, 1, createMockMigrationDiff());

      const namespacesWithMigrations: NamespaceWithMigrations[] = [
        { namespace: "tailordb", migrationsDir: testDir },
      ];

      const result = await detectPendingMigrations(client, workspaceId, namespacesWithMigrations);
      expect(result).toHaveLength(0);
    });

    test("treats a missing remote namespace as migration 0", async () => {
      const client = mockOperatorClient({
        getMetadata: () => Promise.reject(new ConnectError("not found", Code.NotFound)),
      });
      writeDiffFile(testDir, 1, createMockMigrationDiff());

      const namespacesWithMigrations: NamespaceWithMigrations[] = [
        { namespace: "tailordb", migrationsDir: testDir },
      ];

      const result = await detectPendingMigrations(client, workspaceId, namespacesWithMigrations);

      expect(result.map((migration) => migration.number)).toEqual([1]);
    });

    test.each([
      ["unavailable", new ConnectError("unavailable", Code.Unavailable)],
      ["permission denied", new ConnectError("permission denied", Code.PermissionDenied)],
    ])("propagates %s errors while reading the migration checkpoint", async (_name, error) => {
      const client = mockOperatorClient({
        getMetadata: () => Promise.reject(error),
      });
      writeDiffFile(testDir, 1, createMockMigrationDiff());

      const namespacesWithMigrations: NamespaceWithMigrations[] = [
        { namespace: "tailordb", migrationsDir: testDir },
      ];

      await expect(
        detectPendingMigrations(client, workspaceId, namespacesWithMigrations),
      ).rejects.toBe(error);
    });

    test("detects single pending migration", async () => {
      const client = createMockClient({ tailordb: 0 });
      writeDiffFile(testDir, 1, createMockMigrationDiff());

      const namespacesWithMigrations: NamespaceWithMigrations[] = [
        { namespace: "tailordb", migrationsDir: testDir },
      ];

      const result = await detectPendingMigrations(client, workspaceId, namespacesWithMigrations);

      expect(result).toHaveLength(1);
      expect(result[0]!.number).toBe(1);
      expect(result[0]!.namespace).toBe("tailordb");
    });

    test("uses an approved checkpoint override without reading remote metadata", async () => {
      const client = createMockClient({ tailordb: 5 });
      writeDiffFile(testDir, 1, createMockMigrationDiff());
      const namespacesWithMigrations: NamespaceWithMigrations[] = [
        { namespace: "tailordb", migrationsDir: testDir },
      ];

      const result = await detectPendingMigrations(
        client,
        workspaceId,
        namespacesWithMigrations,
        undefined,
        new Map([["tailordb", 0]]),
      );

      expect(result.map((migration) => migration.number)).toEqual([1]);
      expect(client.getMetadata).not.toHaveBeenCalled();
    });

    test("detects multiple pending migrations", async () => {
      const client = createMockClient({ tailordb: 1 });
      writeDiffFile(testDir, 2, createMockMigrationDiff());
      writeDiffFile(testDir, 3, createMockMigrationDiff());

      const namespacesWithMigrations: NamespaceWithMigrations[] = [
        { namespace: "tailordb", migrationsDir: testDir },
      ];

      const result = await detectPendingMigrations(client, workspaceId, namespacesWithMigrations);

      expect(result).toHaveLength(2);
      expect(result[0]!.number).toBe(2);
      expect(result[1]!.number).toBe(3);
    });

    test("skips migrations without diff file", async () => {
      const client = createMockClient({ tailordb: 0 });

      // Create migration directory without diff file
      const migDir = path.join(testDir, formatMigrationNumber(1));
      fs.mkdirSync(migDir, { recursive: true });
      // Only write schema.json, no diff.json
      writeSchemaFile(testDir, 0);

      const namespacesWithMigrations: NamespaceWithMigrations[] = [
        { namespace: "tailordb", migrationsDir: testDir },
      ];

      const result = await detectPendingMigrations(client, workspaceId, namespacesWithMigrations);
      expect(result).toHaveLength(0);
    });

    test("throws when breaking change migration missing script", async () => {
      const client = createMockClient({ tailordb: 0 });

      // Create migration with breaking change but no script (no migrate.ts file)
      writeDiffFile(
        testDir,
        1,
        createMockMigrationDiff({ hasBreakingChanges: true, requiresMigrationScript: true }),
      );

      const namespacesWithMigrations: NamespaceWithMigrations[] = [
        { namespace: "tailordb", migrationsDir: testDir },
      ];

      await expect(
        detectPendingMigrations(client, workspaceId, namespacesWithMigrations),
      ).rejects.toThrow(/requires a migration script but migrate\.ts was not found/);
    });

    test("error for missing script mentions both resolution paths", async () => {
      const client = createMockClient({ tailordb: 0 });

      writeDiffFile(
        testDir,
        1,
        createMockMigrationDiff({ hasBreakingChanges: true, requiresMigrationScript: true }),
      );

      const namespacesWithMigrations: NamespaceWithMigrations[] = [
        { namespace: "tailordb", migrationsDir: testDir },
      ];

      const error = await detectPendingMigrations(
        client,
        workspaceId,
        namespacesWithMigrations,
        path.join(process.cwd(), "custom", "tailor.config.ts"),
      ).then(
        () => null,
        (e: unknown) => e as Error,
      );

      expect(error).toMatchObject({ code: "MIGRATION_SCRIPT_REQUIRED" });
      const { suggestion } = error as CLIError;
      expect(suggestion).toContain("tailordb migration script 0001 --namespace tailordb");
      expect(suggestion).toContain("--no-script --reason '<reason>'");
      expect(suggestion).toContain(`--config=${path.join("custom", "tailor.config.ts")}`);
    });

    test("omits --config from the hint for the default config path", async () => {
      const client = createMockClient({ tailordb: 0 });

      writeDiffFile(
        testDir,
        1,
        createMockMigrationDiff({ hasBreakingChanges: true, requiresMigrationScript: true }),
      );

      const namespacesWithMigrations: NamespaceWithMigrations[] = [
        { namespace: "tailordb", migrationsDir: testDir },
      ];

      const error = await detectPendingMigrations(
        client,
        workspaceId,
        namespacesWithMigrations,
        path.join(process.cwd(), "tailor.config.ts"),
      ).then(
        () => null,
        (e: unknown) => e as Error,
      );

      expect(error).toMatchObject({ code: "MIGRATION_SCRIPT_REQUIRED" });
      const { suggestion } = error as CLIError;
      expect(suggestion).toContain("tailordb migration script 0001 --namespace tailordb");
      expect(suggestion).not.toContain("--config");
    });

    test("throws before returning later migrations when a script is missing", async () => {
      const client = createMockClient({ tailordb: 0 });

      writeDiffFile(
        testDir,
        1,
        createMockMigrationDiff({ hasBreakingChanges: true, requiresMigrationScript: true }),
      );
      writeDiffFile(testDir, 2, createMockMigrationDiff());

      const namespacesWithMigrations: NamespaceWithMigrations[] = [
        { namespace: "tailordb", migrationsDir: testDir },
      ];

      await expect(
        detectPendingMigrations(client, workspaceId, namespacesWithMigrations),
      ).rejects.toThrow(/requires a migration script/);
    });

    test("includes migration when script skip is acknowledged", async () => {
      const client = createMockClient({ tailordb: 0 });

      writeDiffFile(
        testDir,
        1,
        createMockMigrationDiff({
          hasBreakingChanges: true,
          requiresMigrationScript: true,
          scriptSkipped: { reason: "no data yet", acknowledgedAt: "2026-07-22T00:00:00.000Z" },
        }),
      );

      const namespacesWithMigrations: NamespaceWithMigrations[] = [
        { namespace: "tailordb", migrationsDir: testDir },
      ];

      const result = await detectPendingMigrations(client, workspaceId, namespacesWithMigrations);

      expect(result).toHaveLength(1);
      expect(result[0]!.hasScript).toBe(false);
    });

    test("throws before anything changes when a pending migration script still calls TODO", async () => {
      const client = createMockClient({ tailordb: 0 });

      writeDiffFile(
        testDir,
        1,
        createMockMigrationDiff({ hasBreakingChanges: true, requiresMigrationScript: true }),
      );
      writeMigrateFile(
        testDir,
        1,
        'import { TODO } from "./db";\nexport async function main() { TODO("fill email"); }',
      );

      const error = await detectPendingMigrations(client, workspaceId, [
        { namespace: "tailordb", migrationsDir: testDir },
      ]).then(
        () => null,
        (e: unknown) => e as Error,
      );

      expect(error).toMatchObject({ code: "MIGRATION_SCRIPT_REVIEW_REQUIRED" });
      expect(error!.message).toContain("tailordb/0001");
      expect((error as CLIError).suggestion).toContain("Replace each TODO() call");
      expect((error as CLIError).suggestion).toContain("TODO(tailor-migration-review)");
    });

    test("accepts a pending migration script that no longer calls TODO", async () => {
      const client = createMockClient({ tailordb: 0 });

      writeDiffFile(
        testDir,
        1,
        createMockMigrationDiff({ hasBreakingChanges: true, requiresMigrationScript: true }),
      );
      writeMigrateFile(testDir, 1, "export async function main() {}");

      const pending = await detectPendingMigrations(client, workspaceId, [
        { namespace: "tailordb", migrationsDir: testDir },
      ]);

      expect(pending.map((migration) => migration.number)).toEqual([1]);
    });

    test("throws when a migration has both a script skip acknowledgment and migrate.ts", async () => {
      const client = createMockClient({ tailordb: 0 });

      writeDiffFile(
        testDir,
        1,
        createMockMigrationDiff({
          hasBreakingChanges: true,
          requiresMigrationScript: true,
          scriptSkipped: { reason: "no data yet", acknowledgedAt: "2026-07-22T00:00:00.000Z" },
        }),
      );
      writeMigrateFile(testDir, 1, "export async function main() {}");

      const namespacesWithMigrations: NamespaceWithMigrations[] = [
        { namespace: "tailordb", migrationsDir: testDir },
      ];

      const error = await detectPendingMigrations(
        client,
        workspaceId,
        namespacesWithMigrations,
      ).then(
        () => null,
        (e: unknown) => e as Error,
      );

      expect(error).toMatchObject({ code: "MIGRATION_SCRIPT_SKIP_CONFLICT" });
      expect(error!.message).toContain("has both a --no-script skip acknowledgment and migrate.ts");
      const { suggestion } = error as CLIError;
      expect(suggestion?.split("\n")).toContain(
        "Keep the script and clear the stale acknowledgment: `tailor tailordb migration script 0001 --namespace tailordb`",
      );
      expect(suggestion).toContain("delete migrate.ts");
    });

    test("runs main when migrate.ts also exports steps", async () => {
      const client = createMockClient({ tailordb: 0 });
      writeDiffFile(testDir, 1, createMockMigrationDiff({ requiresMigrationScript: true }));
      writeMigrateFile(
        testDir,
        1,
        "export async function main() {}\nexport const steps = { backfill: { run: async () => {} } };",
      );

      const result = await detectPendingMigrations(client, workspaceId, [
        { namespace: "tailordb", migrationsDir: testDir },
      ]);

      expect(result[0]!.scriptForm).toEqual({ kind: "main", ignoredSteps: true });
    });

    test("includes breaking change migration with script", async () => {
      const client = createMockClient({ tailordb: 0 });

      writeDiffFile(
        testDir,
        1,
        createMockMigrationDiff({ hasBreakingChanges: true, requiresMigrationScript: true }),
      );
      writeMigrateFile(testDir, 1, "export async function main() {}");

      const namespacesWithMigrations: NamespaceWithMigrations[] = [
        { namespace: "tailordb", migrationsDir: testDir },
      ];

      const result = await detectPendingMigrations(client, workspaceId, namespacesWithMigrations);

      expect(result).toHaveLength(1);
      expect(result[0]!.diff.requiresMigrationScript).toBe(true);
    });

    test("sorts migrations by namespace and number", async () => {
      const testDir2 = makeTestDir("test2");
      const client = createMockClient({ "namespace-a": 0, "namespace-b": 0 });

      // Create migrations in different order
      writeDiffFile(testDir2, 2, createMockMigrationDiff({ namespace: "namespace-b" }));
      writeDiffFile(testDir, 1, createMockMigrationDiff({ namespace: "namespace-a" }));
      writeDiffFile(testDir2, 1, createMockMigrationDiff({ namespace: "namespace-b" }));
      writeDiffFile(testDir, 2, createMockMigrationDiff({ namespace: "namespace-a" }));

      const namespacesWithMigrations: NamespaceWithMigrations[] = [
        { namespace: "namespace-b", migrationsDir: testDir2 },
        { namespace: "namespace-a", migrationsDir: testDir },
      ];

      const result = await detectPendingMigrations(client, workspaceId, namespacesWithMigrations);

      // Should be sorted by namespace first, then by number
      expect(result).toHaveLength(4);
      expect(result.map((m) => [m.namespace, m.number])).toEqual([
        ["namespace-a", 1],
        ["namespace-a", 2],
        ["namespace-b", 1],
        ["namespace-b", 2],
      ]);
    });
  });

  // ==========================================================================
  // updateMigrationLabel
  // ==========================================================================
  describe("updateMigrationLabel", () => {
    const workspaceId = "test-workspace";
    const namespace = "tailordb";
    const expectedTrn = `trn:v1:workspace:${workspaceId}:tailordb:${namespace}`;

    test("updates migration label on service metadata", async () => {
      const client = createMetadataClient({ labels: {} });

      await updateMigrationLabel(client, workspaceId, namespace, 5);

      expect(client.setMetadata).toHaveBeenCalledWith({
        trn: expectedTrn,
        labels: { [MIGRATION_LABEL_KEY]: "m0005", "sdk-migration-pre-phase": "m0005" },
      });
    });

    test("preserves existing labels", async () => {
      const client = createMetadataClient({
        labels: { "existing-label": "value", "another-label": "another-value" },
      });

      await updateMigrationLabel(client, workspaceId, namespace, 3);

      expect(client.setMetadata).toHaveBeenCalledWith({
        trn: expectedTrn,
        labels: {
          "existing-label": "value",
          "another-label": "another-value",
          [MIGRATION_LABEL_KEY]: "m0003",
          "sdk-migration-pre-phase": "m0003",
        },
      });
    });

    test("updates the migration checkpoint and history ID atomically", async () => {
      const client = createMetadataClient({ labels: { "existing-label": "value" } });

      await updateMigrationLabel(client, workspaceId, namespace, 0, "hcurrent");

      expect(client.setMetadata).toHaveBeenCalledWith({
        trn: expectedTrn,
        labels: {
          "existing-label": "value",
          [MIGRATION_LABEL_KEY]: "m0000",
          "sdk-migration-pre-phase": "m0000",
          [MIGRATION_HISTORY_LABEL_KEY]: "hcurrent",
        },
      });
    });

    test("drops sdk-on-app labels to keep the checkpoint when the namespace holds no more labels", async () => {
      const client = createMetadataClient({
        labels: { "sdk-managed": "workspace", "sdk-on-app-admin": "", "sdk-on-app-shop": "" },
      });
      client.setMetadata.mockImplementation(async ({ labels }) => {
        if (Object.keys(labels ?? {}).length > 3) throw labelCountRejection();
        return {};
      });

      await updateMigrationLabel(client, workspaceId, namespace, 2);

      expect(client.setMetadata).toHaveBeenLastCalledWith({
        trn: expectedTrn,
        labels: {
          "sdk-managed": "workspace",
          [MIGRATION_LABEL_KEY]: "m0002",
          "sdk-migration-pre-phase": "m0002",
        },
      });
    });

    test("removes a stale history ID for a markerless local history", async () => {
      const client = createMetadataClient({
        labels: {
          "existing-label": "value",
          [MIGRATION_HISTORY_LABEL_KEY]: "hstale",
        },
      });

      await updateMigrationLabel(client, workspaceId, namespace, 1);

      expect(client.setMetadata).toHaveBeenCalledWith({
        trn: expectedTrn,
        labels: {
          "existing-label": "value",
          [MIGRATION_LABEL_KEY]: "m0001",
          "sdk-migration-pre-phase": "m0001",
        },
      });
    });

    test("records unfinished table deletions atomically with the checkpoint", async () => {
      const client = createMetadataClient({ labels: {} });

      await updateMigrationLabel(client, workspaceId, namespace, 2, undefined, false, true);

      expect(client.setMetadata).toHaveBeenCalledWith({
        trn: expectedTrn,
        labels: {
          [MIGRATION_LABEL_KEY]: "m0002",
          "sdk-migration-pre-phase": "m0002",
          "sdk-migration-cleanup": "m0002",
        },
      });
    });

    test("removes the record of unfinished table deletions with any other checkpoint write", async () => {
      const client = createMetadataClient({
        labels: { [MIGRATION_LABEL_KEY]: "m0001", "sdk-migration-cleanup": "m0001" },
      });

      await updateMigrationLabel(client, workspaceId, namespace, 2);

      expect(client.setMetadata).toHaveBeenCalledWith({
        trn: expectedTrn,
        labels: { [MIGRATION_LABEL_KEY]: "m0002", "sdk-migration-pre-phase": "m0002" },
      });
    });

    test("records the migration that starts next atomically with the checkpoint", async () => {
      const client = createMetadataClient({
        labels: { [MIGRATION_LABEL_KEY]: "m0001", "sdk-migration-pre-phase": "m0002" },
      });

      await updateMigrationLabel(client, workspaceId, namespace, 2, undefined, false, false, 3);

      expect(client.setMetadata).toHaveBeenCalledWith({
        trn: expectedTrn,
        labels: { [MIGRATION_LABEL_KEY]: "m0002", "sdk-migration-pre-phase": "m0003" },
      });
    });

    test("records the checkpoint as the started migration with any other checkpoint write", async () => {
      const client = createMetadataClient({
        labels: { [MIGRATION_LABEL_KEY]: "m0001", "sdk-migration-pre-phase": "m0002" },
      });

      await updateMigrationLabel(client, workspaceId, namespace, 2);

      expect(client.setMetadata).toHaveBeenCalledWith({
        trn: expectedTrn,
        labels: { [MIGRATION_LABEL_KEY]: "m0002", "sdk-migration-pre-phase": "m0002" },
      });
    });

    test("handles missing metadata gracefully", async () => {
      const client = createMetadataClient(undefined);

      await updateMigrationLabel(client, workspaceId, namespace, 1);

      expect(client.setMetadata).toHaveBeenCalledWith({
        trn: expectedTrn,
        labels: { [MIGRATION_LABEL_KEY]: "m0001", "sdk-migration-pre-phase": "m0001" },
      });
    });

    test("commits migration checkpoints immediately inside a resource metadata batch", async () => {
      const client = withOperatorClientMocks(createMetadataClient({ labels: {} }), {
        bulkSetMetadata: {},
      });

      await withMetadataWriteBatch(client, async (batchClient) => {
        await updateMigrationLabel(batchClient, workspaceId, namespace, 2);
        expect(client.setMetadata).toHaveBeenCalledWith({
          trn: expectedTrn,
          labels: { [MIGRATION_LABEL_KEY]: "m0002", "sdk-migration-pre-phase": "m0002" },
        });
      });

      expect(client.bulkSetMetadata).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // executeMigrations
  // ==========================================================================
  describe("executeMigrations", () => {
    const workspaceId = "test-workspace";

    function createMockContext(overrides: Partial<MigrationContext> = {}): MigrationContext {
      return {
        client: mockOperatorClient({}),
        workspaceId,
        invokerByNamespace: new Map([
          ["tailordb", { namespace: "auth", machineUserName: "test-machine-user" }],
        ]),
        env: {},
        configPath: path.join(process.cwd(), "tailor.config.ts"),
        owner: { kind: "application", name: "test-app", id: "test-app-id" },
        maintenanceMode: true,
        migrationHistoryIds: {},
        ...overrides,
      };
    }

    /** What the deploy expects of a namespace the metadata of these tests leaves without a checkpoint. */
    const checkpoints = new Map([["tailordb", { number: null, historyId: null }]]);

    const progress = vi.fn<(event: DeployProgressEvent) => void>();
    const reporting = <T>(run: () => T): T => withDeployProgress(progress, run);
    const reported = <Type extends DeployProgressEvent["type"]>(type: Type) =>
      progress.mock.calls.flatMap(([event]) =>
        event.type === type ? [event as Extract<DeployProgressEvent, { type: Type }>] : [],
      );

    aroundEach(async (runTest) => {
      progress.mockReset();
      bundleMigrationScriptMock.mockReset();
      executeMigrationAsWorkflowMock.mockReset();
      bundleMigrationScriptMock.mockResolvedValue({
        bundledCode: "// bundled",
        warnings: [],
      });
      executeMigrationAsWorkflowMock.mockResolvedValue({
        success: true,
        logs: "",
      });
      await runTest();
    });

    test("runs each namespace's scripts as the machine user resolved for that namespace", async () => {
      await executeMigrations(
        createMockContext({
          client: createMetadataClient({ labels: {} }),
          invokerByNamespace: new Map([
            ["tailordb", { namespace: "auth", machineUserName: "migrator" }],
          ]),
        }),
        [createMockMigration()],
        checkpoints,
      );

      expect(executeMigrationAsWorkflowMock.mock.calls[0]![0]).toMatchObject({
        invoker: { namespace: "auth", machineUserName: "migrator" },
      });
    });

    const stepsForm: MigrationScriptForm = { kind: "steps", order: ["backfill", "recompute"] };

    function stepsContext(
      client: OperatorClient = createMetadataClient({ labels: {} }),
    ): MigrationContext {
      return {
        ...createMockContext(),
        client,
      };
    }

    test("hands the steps to skip to both the bundle and the run for the migration in progress", async () => {
      bundleMigrationStepsMock.mockClear();
      executeMigrationStepsAsWorkflowMock.mockResolvedValueOnce({
        success: true,
        logs: "",
        completedSteps: [],
        failedSteps: [],
        stepsMayHaveCommitted: true,
      });
      const migration = createMockMigration({ number: 3, scriptForm: stepsForm });
      const skipSteps = new Map([["tailordb", ["backfill"]]]);

      await executeMigrations({ ...stepsContext(), skipSteps }, [migration], checkpoints, {
        tailordb: { number: 3, kind: "steps" },
      });

      expect(bundleMigrationStepsMock.mock.calls[0]![0]).toMatchObject({ skipSteps: ["backfill"] });
      expect(executeMigrationStepsAsWorkflowMock.mock.calls.at(-1)![0]).toMatchObject({
        skipSteps: ["backfill"],
      });
    });

    test.each([
      { awaitedRuns: new Set(["exec-1"]), awaited: true },
      { awaitedRuns: new Set(["another"]), awaited: false },
      { awaitedRuns: undefined, awaited: false },
    ])("tells the run whether the deploy waited for it: $awaited", async (scenario) => {
      executeMigrationStepsAsWorkflowMock.mockResolvedValueOnce({
        success: true,
        logs: "",
        completedSteps: [],
        failedSteps: [],
        stepsMayHaveCommitted: true,
      });
      const migration = createMockMigration({ number: 3, scriptForm: stepsForm });
      const { awaitedRuns, awaited } = scenario;

      await executeMigrations({ ...stepsContext(), awaitedRuns }, [migration], checkpoints, {
        tailordb: { number: 3, kind: "steps", executionId: "exec-1" },
      });

      expect(executeMigrationStepsAsWorkflowMock.mock.calls.at(-1)![0]).toMatchObject({
        inProgress: { executionId: "exec-1", awaited },
      });
    });

    test("skips nothing in a migration that is not the one in progress", async () => {
      bundleMigrationStepsMock.mockClear();
      executeMigrationStepsAsWorkflowMock.mockResolvedValueOnce({
        success: true,
        logs: "",
        completedSteps: [],
        failedSteps: [],
        stepsMayHaveCommitted: true,
      });
      const migration = createMockMigration({ number: 4, scriptForm: stepsForm });

      await executeMigrations(
        { ...stepsContext(), skipSteps: new Map([["tailordb", ["backfill"]]]) },
        [migration],
        checkpoints,
        { tailordb: { number: 3, kind: "steps" } },
      );

      expect(bundleMigrationStepsMock.mock.calls[0]![0].skipSteps ?? []).toEqual([]);
    });

    test("reports a notice of the migration with what to do about it, between its start and end", async () => {
      const migration = createMockMigration({ scriptForm: stepsForm });
      executeMigrationStepsAsWorkflowMock.mockImplementationOnce(
        async (options: {
          notify?: (level: "info" | "warn", message: string, suggestion?: string) => void;
        }) => {
          options.notify?.(
            "warn",
            "every step runs again",
            "skip them with --migration-skip-steps",
          );
          options.notify?.("info", "Resuming migration");
          return {
            success: true,
            logs: "",
            completedSteps: [],
            failedSteps: [],
            stepsMayHaveCommitted: true,
          };
        },
      );

      await reporting(() =>
        executeMigrations(stepsContext(), [migration], checkpoints, {
          tailordb: { number: 1, kind: "steps" },
        }),
      );

      expect(progress.mock.calls.map(([event]) => event.type)).toEqual([
        "migrationMachineUserSelected",
        "migrationStarted",
        "migrationNotice",
        "migrationNotice",
        "migrationRunEnded",
        "migrationSucceeded",
      ]);
      expect(reported("migrationNotice")).toEqual([
        {
          type: "migrationNotice",
          namespace: "tailordb",
          migrationNumber: 1,
          level: "warn",
          message: "every step runs again",
          suggestion: "skip them with --migration-skip-steps",
        },
        {
          type: "migrationNotice",
          namespace: "tailordb",
          migrationNumber: 1,
          level: "info",
          message: "Resuming migration",
        },
      ]);
      expect(reported("migrationMachineUserSelected")).toEqual([
        {
          type: "migrationMachineUserSelected",
          namespace: "tailordb",
          authNamespace: "auth",
          machineUser: "test-machine-user",
        },
      ]);
    });

    test("reports a reused earlier steps run with its logs", async () => {
      executeMigrationStepsAsWorkflowMock.mockResolvedValueOnce({
        success: true,
        logs: "[backfill] done",
        completedSteps: ["backfill", "recompute"],
        failedSteps: [],
        stepsMayHaveCommitted: true,
        reusedEarlierRun: true,
      });

      await reporting(() =>
        executeMigrations(
          stepsContext(),
          [createMockMigration({ scriptForm: stepsForm })],
          checkpoints,
          { tailordb: { number: 1, kind: "steps" } },
        ),
      );

      expect(reported("migrationSucceeded")).toEqual([
        expect.objectContaining({
          namespace: "tailordb",
          migrationNumber: 1,
          reusedEarlierRun: true,
          logs: "[backfill] done",
        }),
      ]);
    });

    test("treats another deploy's active run as in progress without touching its records", async () => {
      const client = createMetadataClient({ labels: {} });
      const migration = createMockMigration({ scriptForm: stepsForm });
      executeMigrationStepsAsWorkflowMock.mockRejectedValueOnce(
        CLIError({
          code: "MIGRATION_EXECUTION_ACTIVE",
          message: "Migration tailordb/0001 has an execution that is still running (exec-2).",
        }),
      );

      await expect(
        executeMigrations(stepsContext(client), [migration], checkpoints),
      ).rejects.toMatchObject({ code: "MIGRATION_PARTIALLY_APPLIED" });
      expect(client.setMetadata).not.toHaveBeenCalled();
    });

    interface MetadataFaults {
      /** `getMetadata` calls (0-based; call 0 confirms the checkpoint before the run starts) that fail. */
      failGets?: number[];
      /** `setMetadata` calls that fail before writing. */
      failSets?: number[];
      /** `setMetadata` calls that write, then fail as if the response was lost. */
      loseSetResponses?: number[];
    }

    function createMetadataStore(
      faults: MetadataFaults,
      initialLabels: Record<string, string> = {},
    ) {
      let labels: Record<string, string> = { ...initialLabels };
      let gets = 0;
      let sets = 0;
      const unavailable = () => new ConnectError("unavailable", Code.Unavailable);
      const client = mockOperatorClient({
        getMetadata: async () => {
          if (faults.failGets?.includes(gets++)) throw unavailable();
          return { metadata: { labels: { ...labels } } };
        },
        setMetadata: async (request) => {
          const call = sets++;
          if (faults.failSets?.includes(call)) throw unavailable();
          labels = { ...request.labels };
          if (faults.loseSetResponses?.includes(call)) throw unavailable();
          return {};
        },
      });
      return { client, labels: () => labels };
    }

    interface FailingRunOptions {
      onBeforeStart?: () => Promise<void>;
      onRemovingLeftovers?: () => void;
      onExecutionStarted?: (executionId: string) => Promise<void>;
    }

    const failBeforeStart = async (options: FailingRunOptions) => {
      await options.onBeforeStart?.();
      throw new Error("could not create the workflow");
    };
    const failWithoutCommit = async (options: FailingRunOptions) => {
      await options.onBeforeStart?.();
      return {
        success: false,
        logs: "",
        error: "boom",
        completedSteps: [],
        failedSteps: ["backfill"],
        stepsMayHaveCommitted: false,
      };
    };

    test.each([
      { name: "the record write is lost", run: failBeforeStart, faults: { loseSetResponses: [0] } },
      { name: "the record write fails", run: failBeforeStart, faults: { failSets: [0] } },
      { name: "the record read fails", run: failBeforeStart, faults: { failGets: [1] } },
      {
        name: "the record clear fails",
        run: failBeforeStart,
        faults: { loseSetResponses: [0], failSets: [1] },
      },
      {
        name: "the record clear is lost",
        run: failBeforeStart,
        faults: { loseSetResponses: [0, 1] },
      },
      {
        name: "the record clear and its read-back fail",
        run: failBeforeStart,
        faults: { loseSetResponses: [0], failSets: [1], failGets: [3] },
      },
      {
        name: "no step committed and the record clear is lost",
        run: failWithoutCommit,
        faults: { loseSetResponses: [1] },
      },
      {
        name: "no step committed and the record clear fails",
        run: failWithoutCommit,
        faults: { failSets: [1] },
      },
    ])("keeps the pre-migration schema exactly when the record stays: $name", async (scenario) => {
      const store = createMetadataStore(scenario.faults);
      const migration = createMockMigration({ scriptForm: stepsForm });
      executeMigrationStepsAsWorkflowMock.mockImplementationOnce(scenario.run);

      const error = await executeMigrations(
        { ...createMockContext(), client: store.client },
        [migration],
        checkpoints,
      ).then(
        () => undefined,
        (rejection: unknown) => rejection,
      );

      expect(error).toBeDefined();
      expect(Object.hasOwn(store.labels(), MIGRATION_IN_PROGRESS_LABEL_KEY)).toBe(
        isMigrationPartiallyApplied(error),
      );
    });

    test("keeps the record when it cannot confirm whether the run started", async () => {
      const store = createMetadataStore({});
      const migration = createMockMigration({ number: 3, scriptForm: stepsForm });
      const lost = new ConnectError("lost", Code.Unavailable);
      executeMigrationStepsAsWorkflowMock.mockImplementationOnce(
        async (options: { onBeforeStart?: () => Promise<void> }) => {
          await options.onBeforeStart?.();
          throw CLIError({
            code: "MIGRATION_START_UNCONFIRMED",
            message:
              "Could not confirm whether migration tailordb/0003 started: [unavailable] lost",
            suggestion: "Deploy again.",
            cause: lost,
          });
        },
      );

      await expect(
        executeMigrations(
          { ...createMockContext(), client: store.client },
          [migration],
          checkpoints,
        ),
      ).rejects.toMatchObject({
        code: "MIGRATION_PARTIALLY_APPLIED",
        message: "Could not confirm whether migration tailordb/0003 started: [unavailable] lost",
        suggestion:
          "Deploy again. Until the migration completes, the tables of namespace 'tailordb' stay in maintenance mode, as during the migration.",
      });
      expect(store.labels()).toHaveProperty(MIGRATION_IN_PROGRESS_LABEL_KEY);
    });

    test("does not claim maintenance mode for tables it never restricted", async () => {
      const store = createMetadataStore({});
      const migration = createMockMigration({ number: 3, scriptForm: stepsForm });
      executeMigrationStepsAsWorkflowMock.mockImplementationOnce(
        async (options: { onBeforeStart?: () => Promise<void> }) => {
          await options.onBeforeStart?.();
          throw CLIError({
            code: "MIGRATION_START_UNCONFIRMED",
            message:
              "Could not confirm whether migration tailordb/0003 started: [unavailable] lost",
            suggestion: "Deploy again.",
          });
        },
      );

      await expect(
        executeMigrations(
          { ...createMockContext({ maintenanceMode: false }), client: store.client },
          [migration],
          checkpoints,
        ),
      ).rejects.toMatchObject({
        code: "MIGRATION_PARTIALLY_APPLIED",
        suggestion: "Deploy again.",
      });
    });

    test("points to migration resolve when the record is still in progress after it could not be cleared", async () => {
      const store = createMetadataStore({ failSets: [1] });
      const migration = createMockMigration({ number: 3, scriptForm: stepsForm });
      executeMigrationStepsAsWorkflowMock.mockImplementationOnce(failBeforeStart);

      await expect(
        reporting(() =>
          executeMigrations(
            { ...createMockContext(), client: store.client },
            [migration],
            checkpoints,
          ),
        ),
      ).rejects.toMatchObject({
        code: "MIGRATION_PARTIALLY_APPLIED",
        suggestion: expect.stringContaining(
          "Fix the failure and deploy again, or run `tailor tailordb migration resolve --rollback --namespace tailordb",
        ),
      });
      expect(reported("migrationNotice")).toEqual([
        {
          type: "migrationNotice",
          namespace: "tailordb",
          migrationNumber: 3,
          level: "warn",
          message:
            "Could not clear the in-progress record of migration tailordb/0003: [unavailable] unavailable",
        },
      ]);
    });

    test("asks only to deploy again when the signal stopped the deploy before the run and the record could not be cleared", async () => {
      const store = createMetadataStore({ failSets: [1] });
      const migration = createMockMigration({ number: 3, scriptForm: stepsForm });
      const reason = new Error("stop");
      executeMigrationStepsAsWorkflowMock.mockImplementationOnce(
        async (options: FailingRunOptions) => {
          await options.onBeforeStart?.();
          throw reason;
        },
      );

      const controller = new AbortController();
      const error = await withDeploySignal(controller.signal, () => {
        controller.abort(reason);
        return executeMigrations(
          { ...createMockContext(), client: store.client },
          [migration],
          checkpoints,
        );
      }).catch((rejection: unknown) => rejection);

      expect(error).toMatchObject({
        code: "MIGRATION_PARTIALLY_APPLIED",
        suggestion: expect.stringContaining(
          "the next deploy runs every step again. Deploy again, or run",
        ),
      });
      expect((error as { suggestion?: string }).suggestion).not.toMatch(/fix the failure/i);
    });

    test("asks to check the record when it can be neither cleared nor read", async () => {
      const store = createMetadataStore({ loseSetResponses: [0], failSets: [1], failGets: [3] });
      const migration = createMockMigration({ number: 3, scriptForm: stepsForm });
      executeMigrationStepsAsWorkflowMock.mockImplementationOnce(failBeforeStart);

      await expect(
        executeMigrations(
          {
            ...createMockContext(),
            client: store.client,
            configPath: path.join(process.cwd(), "custom", "tailor.config.ts"),
            migrationRecoveryProfile: "staging",
          },
          [migration],
          checkpoints,
        ),
      ).rejects.toMatchObject({
        code: "MIGRATION_PARTIALLY_APPLIED",
        message:
          "Migration tailordb/0003 failed before any step completed: [unavailable] unavailable",
        suggestion: expect.stringMatching(
          /`tailor tailordb migration status --namespace tailordb --config=\S+ --workspace-id=test-workspace --profile=staging`.*`tailor tailordb migration resolve --rollback --namespace tailordb --config=\S+ --workspace-id=test-workspace --profile=staging`.*`tailor tailordb migration sync 0002 --namespace tailordb --config=\S+ --workspace-id=test-workspace --profile=staging`.* Until then, the tables of namespace 'tailordb' stay in maintenance mode/s,
        ),
      });
    });

    test("reports a partial failure with its logs, printing nothing", async () => {
      const migration = createMockMigration({ scriptForm: stepsForm });
      executeMigrationStepsAsWorkflowMock.mockResolvedValueOnce({
        success: false,
        logs: "[backfill] boom",
        error: "boom",
        executionId: "exec-1",
        completedSteps: ["backfill"],
        failedSteps: [],
        stepsMayHaveCommitted: true,
      });
      vi.mocked(logger.error).mockClear();

      await expect(
        reporting(() =>
          executeMigrations(stepsContext(), [migration], checkpoints, {
            tailordb: { number: 1, kind: "steps" },
          }),
        ),
      ).rejects.toMatchObject({ code: "MIGRATION_PARTIALLY_APPLIED" });

      expect(progress).toHaveBeenCalledWith({
        type: "migrationFailed",
        namespace: "tailordb",
        migrationNumber: 1,
        startRefused: false,
        logs: "[backfill] boom",
      });
      expect(vi.mocked(logger.error)).not.toHaveBeenCalled();
    });

    test("asks to wait for a run the deploy lost track of instead of fixing a step", async () => {
      const migration = createMockMigration({ scriptForm: stepsForm });
      executeMigrationStepsAsWorkflowMock.mockResolvedValueOnce({
        success: false,
        logs: "",
        error: "Lost track of migration workflow execution 'exec-1': stop",
        executionId: "exec-1",
        completedSteps: [],
        failedSteps: [],
        stepsMayHaveCommitted: true,
        runEnded: false,
      });

      const error = await executeMigrations(stepsContext(), [migration], checkpoints, {
        tailordb: { number: 1, kind: "steps" },
      }).catch((rejection: unknown) => rejection);

      expect(error).toMatchObject({ code: "MIGRATION_PARTIALLY_APPLIED" });
      expect((error as { suggestion?: string }).suggestion).toMatch(
        /^Run `tailor workflow executions --workflow-name tailordb-migration--tailordb--0001[^`]*` until its execution has finished, then deploy again; steps that already completed do not run again/,
      );
    });

    const stopReason = new Error("stop");
    test.each([
      {
        ended: "the signal's reason",
        thrown: stopReason,
        suggestion:
          /^This deploy stopped before running the steps\. Deploy again to run them; steps that already completed do not run again/,
      },
      {
        ended: "another error",
        thrown: new Error("boom"),
        suggestion: /^Fix the failing step in migrate\.ts and deploy again; /,
      },
    ])(
      "advises by what ended a deploy whose signal aborted before it ran an earlier deploy's steps: $ended",
      async ({ thrown, suggestion }) => {
        const migration = createMockMigration({ scriptForm: stepsForm });
        executeMigrationStepsAsWorkflowMock.mockRejectedValueOnce(thrown);

        const controller = new AbortController();
        const error = await withDeploySignal(controller.signal, () => {
          controller.abort(stopReason);
          return executeMigrations(stepsContext(), [migration], checkpoints, {
            tailordb: { number: 1, kind: "steps" },
          });
        }).catch((rejection: unknown) => rejection);

        expect(error).toMatchObject({ code: "MIGRATION_PARTIALLY_APPLIED", cause: thrown });
        expect((error as { suggestion?: string }).suggestion).toMatch(suggestion);
      },
    );

    const earlierRunRemoved =
      "This deploy stopped after it removed what was left of the migration's earlier run and before it started a new one, so the next deploy runs every step again, including any that already succeeded, and cannot skip any. " +
      "To keep a step that is not safe to run twice from running again, apply what the steps that have not completed do yourself (for example with `tailor query --engine sql`), " +
      "then run `tailor tailordb migration resolve --complete --namespace tailordb";
    test.each([
      { ended: "the signal's reason", aborts: true, thrown: stopReason, lead: "" },
      { ended: "another error", aborts: false, thrown: new Error("boom"), lead: "" },
      {
        ended: "an error with its own suggestion",
        aborts: false,
        thrown: CLIError({ code: "RPC_UNAVAILABLE", message: "down", suggestion: "Retry later." }),
        lead: "Retry later. ",
      },
    ])(
      "says that the earlier run is gone when the deploy stopped after it began replacing it: $ended",
      async ({ aborts, thrown, lead }) => {
        const migration = createMockMigration({ scriptForm: stepsForm });
        executeMigrationStepsAsWorkflowMock.mockImplementationOnce(
          async (options: FailingRunOptions) => {
            await options.onBeforeStart?.();
            options.onRemovingLeftovers?.();
            throw thrown;
          },
        );

        const controller = new AbortController();
        const error = await withDeploySignal(controller.signal, () => {
          if (aborts) controller.abort(stopReason);
          return executeMigrations(stepsContext(), [migration], checkpoints, {
            tailordb: { number: 1, kind: "steps" },
          });
        }).catch((rejection: unknown) => rejection);

        expect(error).toMatchObject({
          code: "MIGRATION_PARTIALLY_APPLIED",
          message: `Migration tailordb/0001 failed after some steps may have completed: ${thrown.message}`,
          cause: thrown,
        });
        const { suggestion } = error as { suggestion: string };
        expect(suggestion.slice(0, lead.length + earlierRunRemoved.length)).toBe(
          `${lead}${earlierRunRemoved}`,
        );
      },
    );

    test.each([
      {
        failed: "after its new run started",
        failing: async (options: FailingRunOptions) => {
          await options.onBeforeStart?.();
          options.onRemovingLeftovers?.();
          await options.onExecutionStarted?.("exec-new");
          throw new Error("boom");
        },
      },
      {
        failed: "before it began removing the earlier run",
        failing: async (options: FailingRunOptions) => {
          await options.onBeforeStart?.();
          throw new Error("boom");
        },
      },
    ])("keeps the usual advice for a deploy that failed $failed", async ({ failing }) => {
      const migration = createMockMigration({ scriptForm: stepsForm });
      executeMigrationStepsAsWorkflowMock.mockImplementationOnce(failing);

      const error = await executeMigrations(stepsContext(), [migration], checkpoints, {
        tailordb: { number: 1, kind: "steps" },
      }).catch((rejection: unknown) => rejection);

      expect(error).toMatchObject({ code: "MIGRATION_PARTIALLY_APPLIED" });
      expect((error as { suggestion?: string }).suggestion).toMatch(
        /^Fix the failing step in migrate\.ts and deploy again; /,
      );
    });

    test("qualifies the resume advice of a step failure with what runs every step again", async () => {
      const migration = createMockMigration({ scriptForm: stepsForm });
      executeMigrationStepsAsWorkflowMock.mockResolvedValueOnce({
        success: false,
        logs: "",
        error: "boom",
        executionId: "exec-1",
        completedSteps: ["backfill"],
        failedSteps: ["recompute"],
        stepsMayHaveCommitted: true,
      });

      await expect(
        executeMigrations(stepsContext(), [migration], checkpoints, {
          tailordb: { number: 1, kind: "steps" },
        }),
      ).rejects.toMatchObject({
        code: "MIGRATION_PARTIALLY_APPLIED",
        suggestion: expect.stringContaining(
          "Fix the failing step in migrate.ts and deploy again; steps that already completed do not run again unless you add, remove, or rename a step, change the order the steps run in, or the earlier run was canceled or is no longer available.",
        ),
      });
    });

    test.each([
      {
        outcome: "how to skip the completed ones",
        completedSteps: ["backfill"],
        failedSteps: ["recompute"],
        stepsMayHaveCommitted: true,
        suggestion:
          /^The run was canceled, so the next deploy runs every step again\. To keep backfill from running again, pass tailordb\/backfill as `migrationSkipSteps` \/ `--migration-skip-steps` when you deploy\. Skip only the steps that must not run twice: a skipped step does not process rows written since it completed\./,
      },
      {
        outcome: "that each step must be safe to run twice when none completed",
        completedSteps: [],
        failedSteps: ["backfill"],
        stepsMayHaveCommitted: false,
        suggestion:
          /^The run was canceled, so the next deploy runs every step again; each step must be safe to run twice\./,
      },
    ])(
      "tells a canceled run in progress that every step runs again and $outcome",
      async ({ completedSteps, failedSteps, stepsMayHaveCommitted, suggestion }) => {
        const migration = createMockMigration({ scriptForm: stepsForm });
        executeMigrationStepsAsWorkflowMock.mockResolvedValueOnce({
          success: false,
          logs: "",
          error: "Migration workflow execution was canceled.",
          executionId: "exec-1",
          canceled: true,
          completedSteps,
          failedSteps,
          stepsMayHaveCommitted,
          runEnded: true,
        });

        await expect(
          executeMigrations(stepsContext(), [migration], checkpoints, {
            tailordb: { number: 1, kind: "steps" },
          }),
        ).rejects.toMatchObject({
          code: "MIGRATION_PARTIALLY_APPLIED",
          suggestion: expect.stringMatching(suggestion),
          context: expect.objectContaining({ canceled: true }),
        });
      },
    );

    test("marks a run canceled before any step committed as canceled", async () => {
      const migration = createMockMigration({ scriptForm: stepsForm });
      executeMigrationStepsAsWorkflowMock.mockResolvedValueOnce({
        success: false,
        logs: "",
        error: "Migration workflow execution was canceled.",
        executionId: "exec-1",
        canceled: true,
        completedSteps: [],
        failedSteps: ["backfill"],
        stepsMayHaveCommitted: false,
        runEnded: true,
      });

      await expect(
        executeMigrations(stepsContext(), [migration], checkpoints),
      ).rejects.toMatchObject({
        code: "MIGRATION_FAILED",
        context: expect.objectContaining({ canceled: true }),
      });
    });

    test("keeps the remediation of a failure that is not a step's own", async () => {
      const migration = createMockMigration({
        scriptForm: { kind: "steps", order: ["backfill", "recompute"] },
      });
      executeMigrationStepsAsWorkflowMock.mockRejectedValueOnce(
        CLIError({
          code: "MIGRATION_EXECUTION_ACTIVE",
          message: "Migration tailordb/0001 has an execution that is still running (exec-2).",
          suggestion: "Wait for it to finish, then deploy again.",
        }),
      );

      await expect(
        executeMigrations(createMockContext(), [migration], checkpoints, {
          tailordb: { number: 1, kind: "steps" },
        }),
      ).rejects.toMatchObject({
        code: "MIGRATION_PARTIALLY_APPLIED",
        suggestion: expect.stringContaining("Wait for it to finish, then deploy again."),
      });
    });

    test("reports a migration whose outcome is unknown as unconfirmed rather than failed", async () => {
      const unknown = CLIError({
        code: "MIGRATION_OUTCOME_UNKNOWN",
        message: "Could not confirm whether migration tailordb/0001 started: [unavailable] lost",
      });
      executeMigrationAsWorkflowMock.mockRejectedValueOnce(unknown);

      await expect(
        reporting(() =>
          executeMigrations(createMockContext(), [createMockMigration({ number: 1 })], checkpoints),
        ),
      ).rejects.toBe(unknown);
      expect(progress.mock.calls.map(([event]) => event).slice(-2)).toEqual([
        { type: "migrationRunEnded", namespace: "tailordb", migrationNumber: 1 },
        { type: "migrationOutcomeUnknown", namespace: "tailordb", migrationNumber: 1 },
      ]);
    });

    describe("a checkpoint that changed after the deploy read it", () => {
      const runStarted = vi.fn();
      interface StartRunOptions {
        onBeforeStart: () => Promise<void>;
      }
      const startRun = async (options: StartRunOptions) => {
        await options.onBeforeStart();
        runStarted();
        return {
          success: true,
          logs: "",
          completedSteps: [],
          failedSteps: [],
          stepsMayHaveCommitted: true,
        };
      };

      aroundEach(async (runTest) => {
        runStarted.mockClear();
        await runTest();
      });

      test.each([
        { name: "a `main` script", scriptForm: { kind: "main" } as const, steps: false },
        { name: "a multi-step script", scriptForm: stepsForm, steps: true },
      ])("refuses to start $name and records nothing", async ({ scriptForm, steps }) => {
        const store = createMetadataStore({}, { [MIGRATION_LABEL_KEY]: "m0000" });
        (steps
          ? executeMigrationStepsAsWorkflowMock
          : executeMigrationAsWorkflowMock
        ).mockImplementationOnce(startRun);

        const error = await executeMigrations(
          { ...createMockContext(), client: store.client },
          [createMockMigration({ number: 3, scriptForm })],
          new Map([["tailordb", { number: 2, historyId: null }]]),
        ).catch((rejection: unknown) => rejection);

        expect(error).toMatchObject({
          code: "MIGRATION_CHECKPOINT_CONFLICT",
          message:
            "Migration checkpoint tailordb/0002 changed to 0000 before migration tailordb/0003 started.",
        });
        expect(store.labels()).not.toHaveProperty(MIGRATION_IN_PROGRESS_LABEL_KEY);
        expect(runStarted).not.toHaveBeenCalled();
      });

      test("reports the migration as not started rather than failed", async () => {
        const store = createMetadataStore({}, { [MIGRATION_LABEL_KEY]: "m0000" });
        executeMigrationAsWorkflowMock.mockImplementationOnce(startRun);

        await reporting(() =>
          executeMigrations(
            { ...createMockContext(), client: store.client },
            [createMockMigration({ number: 3 })],
            new Map([["tailordb", { number: 2, historyId: null }]]),
          ),
        ).catch(() => undefined);

        expect(reported("migrationFailed")).toEqual([
          {
            type: "migrationFailed",
            namespace: "tailordb",
            migrationNumber: 3,
            startRefused: true,
          },
        ]);
      });

      test.each([
        {
          name: "its migration history changed",
          historyLabel: "hother",
          changedTo: "0002 in a different migration history",
        },
        {
          name: "its migration history label cannot be read",
          historyLabel: "Not a history ID",
          changedTo: "0002 with a migration history label that cannot be read",
        },
      ])(
        "refuses to start when the checkpoint keeps its number but $name, and suggests --force to replace that history",
        async ({ historyLabel, changedTo }) => {
          const store = createMetadataStore(
            {},
            { [MIGRATION_LABEL_KEY]: "m0002", [MIGRATION_HISTORY_LABEL_KEY]: historyLabel },
          );
          executeMigrationAsWorkflowMock.mockImplementationOnce(startRun);

          const error = await executeMigrations(
            {
              ...createMockContext(),
              client: store.client,
              migrationHistoryIds: { tailordb: "hlocal" },
            },
            [createMockMigration({ number: 3 })],
            new Map([["tailordb", { number: 2, historyId: "hlocal" }]]),
          ).catch((rejection: unknown) => rejection);

          expect(error).toMatchObject({
            code: "MIGRATION_CHECKPOINT_CONFLICT",
            message: `Migration checkpoint tailordb/0002 changed to ${changedTo} before migration tailordb/0003 started.`,
            suggestion:
              "Another deploy or a 'tailor tailordb migration' command changed it while this deploy ran. " +
              "Run `tailor tailordb migration status --namespace tailordb --workspace-id=test-workspace` to see it. " +
              "If another deploy is running, wait for it to finish. " +
              "To keep the migration history deployed to the workspace, deploy from a checkout of that history instead; " +
              "to replace it with the local migration history on purpose, run " +
              "`tailor tailordb migration sync 0002 --force --namespace tailordb --workspace-id=test-workspace`, then deploy again.",
            context: { localHistoryId: "hlocal", historyIdMismatch: true },
          });
          expect(store.labels()).not.toHaveProperty(MIGRATION_IN_PROGRESS_LABEL_KEY);
          expect(runStarted).not.toHaveBeenCalled();
        },
      );

      test("reports the refusal itself when it would run an earlier deploy's steps again", async () => {
        const store = createMetadataStore({}, { [MIGRATION_LABEL_KEY]: "m0000" });
        executeMigrationStepsAsWorkflowMock.mockImplementationOnce(startRun);

        const error = await executeMigrations(
          { ...createMockContext(), client: store.client },
          [createMockMigration({ number: 3, scriptForm: stepsForm })],
          new Map([["tailordb", { number: 2, historyId: null }]]),
          { tailordb: { number: 3, kind: "steps" } },
        ).catch((rejection: unknown) => rejection);

        expect(error).toMatchObject({ code: "MIGRATION_CHECKPOINT_CONFLICT" });
        expect(runStarted).not.toHaveBeenCalled();
      });

      test("refuses to start without writing anything when it cannot read the checkpoint", async () => {
        const store = createMetadataStore({ failGets: [0] }, { [MIGRATION_LABEL_KEY]: "m0002" });
        executeMigrationAsWorkflowMock.mockImplementationOnce(startRun);

        const error = await executeMigrations(
          { ...createMockContext(), client: store.client },
          [createMockMigration({ number: 3 })],
          new Map([["tailordb", { number: 2, historyId: null }]]),
        ).catch((rejection: unknown) => rejection);

        expect(error).toMatchObject({
          code: "MIGRATION_CHECKPOINT_UNVERIFIED",
          message:
            "Could not confirm migration checkpoint tailordb/0002 before migration tailordb/0003 started: [unavailable] unavailable",
          suggestion: "Deploy again.",
          cause: expect.objectContaining({ code: Code.Unavailable }),
        });
        expect(store.client.setMetadata).not.toHaveBeenCalled();
        expect(runStarted).not.toHaveBeenCalled();
      });

      test("says who may have changed the checkpoint and how to return the namespace to it in the same migration history", async () => {
        const store = createMetadataStore(
          {},
          { [MIGRATION_LABEL_KEY]: "m0000", [MIGRATION_HISTORY_LABEL_KEY]: "hlocal" },
        );
        executeMigrationAsWorkflowMock.mockImplementationOnce(startRun);

        const error = await executeMigrations(
          {
            ...createMockContext(),
            client: store.client,
            migrationHistoryIds: { tailordb: "hlocal" },
          },
          [createMockMigration({ number: 3 })],
          new Map([["tailordb", { number: 2, historyId: "hlocal" }]]),
        ).catch((rejection: unknown) => rejection);

        expect(error).toMatchObject({
          message:
            "Migration checkpoint tailordb/0002 changed to 0000 before migration tailordb/0003 started.",
          suggestion:
            "Another deploy or a 'tailor tailordb migration' command changed it while this deploy ran. " +
            "Run `tailor tailordb migration status --namespace tailordb --workspace-id=test-workspace` to see it. " +
            "If another deploy is running, wait for it to finish; otherwise return the namespace to the checkpoint with " +
            "`tailor tailordb migration sync 0002 --namespace tailordb --workspace-id=test-workspace`. Then deploy again.",
          context: {
            namespace: "tailordb",
            migrationNumber: 3,
            expectedCheckpoint: 2,
            remoteCheckpoint: 0,
            expectedHistoryId: "hlocal",
            remoteHistoryId: "hlocal",
            remoteHistoryIdInvalid: false,
            localHistoryId: "hlocal",
            historyIdMismatch: false,
          },
        });
      });

      test.each<{
        name: string;
        expected: { number: number | null; historyId: string | null };
        labels: Record<string, string>;
        changed: string;
        syncCommand: string;
        historyIdMismatch: boolean;
      }>([
        {
          name: "a namespace without a checkpoint now records the local migration history",
          expected: { number: null, historyId: null },
          labels: { [MIGRATION_LABEL_KEY]: "m0001", [MIGRATION_HISTORY_LABEL_KEY]: "hlocal" },
          changed: "<unset> changed to 0001",
          syncCommand:
            "`tailor tailordb migration sync 0000 --namespace tailordb --workspace-id=test-workspace`",
          historyIdMismatch: false,
        },
        {
          name: "a namespace without a checkpoint now records one without the local migration history ID",
          expected: { number: null, historyId: null },
          labels: { [MIGRATION_LABEL_KEY]: "m0001" },
          changed: "<unset> changed to 0001 in a different migration history",
          syncCommand:
            "`tailor tailordb migration sync 0000 --force --namespace tailordb --workspace-id=test-workspace`",
          historyIdMismatch: true,
        },
        {
          name: "a namespace lost both its checkpoint and its migration history ID",
          expected: { number: 2, historyId: "hlocal" },
          labels: {},
          changed: "0002 changed to <unset>",
          syncCommand:
            "`tailor tailordb migration sync 0002 --namespace tailordb --workspace-id=test-workspace`",
          historyIdMismatch: false,
        },
      ])(
        "compares the changed checkpoint with the local migration history when $name",
        async ({ expected, labels, changed, syncCommand, historyIdMismatch }) => {
          const store = createMetadataStore({}, labels);
          executeMigrationAsWorkflowMock.mockImplementationOnce(startRun);

          const error = await executeMigrations(
            {
              ...createMockContext(),
              client: store.client,
              migrationHistoryIds: { tailordb: "hlocal" },
            },
            [createMockMigration({ number: 3 })],
            new Map([["tailordb", expected]]),
          ).catch((rejection: unknown) => rejection);

          expect(error).toMatchObject({
            code: "MIGRATION_CHECKPOINT_CONFLICT",
            message: `Migration checkpoint tailordb/${changed} before migration tailordb/0003 started.`,
            suggestion: expect.stringContaining(syncCommand),
            context: { historyIdMismatch },
          });
        },
      );
    });

    test("records a run of steps without the `main` suffix", async () => {
      const store = createMetadataStore({});
      const recorded: Record<string, string>[] = [];
      executeMigrationStepsAsWorkflowMock.mockImplementationOnce(
        async (options: {
          onBeforeStart: () => Promise<void>;
          onExecutionStarted: (executionId: string) => Promise<void>;
        }) => {
          await options.onBeforeStart();
          recorded.push({ ...store.labels() });
          await options.onExecutionStarted("0190f3a2-7c1e-7d4b-9a6f-1b2c3d4e5f60");
          recorded.push({ ...store.labels() });
          return {
            success: true,
            logs: "",
            completedSteps: ["backfill", "recompute"],
            failedSteps: [],
            stepsMayHaveCommitted: true,
          };
        },
      );

      await executeMigrations(
        { ...createMockContext(), client: store.client },
        [createMockMigration({ number: 3, scriptForm: stepsForm })],
        checkpoints,
      );

      expect(recorded).toEqual([
        { [MIGRATION_IN_PROGRESS_LABEL_KEY]: "m0003" },
        {
          [MIGRATION_IN_PROGRESS_LABEL_KEY]: "m0003",
          [MIGRATION_EXECUTION_LABEL_KEY]: "e0190f3a27c1e7d4b9a6f1b2c3d4e5f60",
        },
      ]);
    });

    describe("the record of a `main` run", () => {
      const executionId = "0190f3a2-7c1e-7d4b-9a6f-1b2c3d4e5f60";
      const executionLabel = "e0190f3a27c1e7d4b9a6f1b2c3d4e5f60";

      interface RecordingOptions {
        onBeforeStart: () => Promise<void>;
        onExecutionStarted: (executionId: string) => Promise<void>;
      }

      function runThat(finish: () => unknown) {
        return async (options: RecordingOptions) => {
          await options.onBeforeStart();
          await options.onExecutionStarted(executionId);
          return finish();
        };
      }

      aroundEach(async (runTest) => {
        removeMigrationWorkflowResourcesMock.mockReset();
        removeMigrationWorkflowResourcesMock.mockResolvedValue(undefined);
        await runTest();
      });

      test.each<{ name: string; scriptForm: MigrationScriptForm }>([
        { name: "a `main` script", scriptForm: { kind: "main" } },
        { name: "a script with a single step", scriptForm: { kind: "steps", order: ["backfill"] } },
      ])(
        "records the run of $name before it starts, adds its execution once started, and keeps the record for the checkpoint to clear",
        async ({ scriptForm }) => {
          const store = createMetadataStore({});
          const recorded: Record<string, string>[] = [];
          executeMigrationAsWorkflowMock.mockImplementationOnce(
            async (options: RecordingOptions) => {
              await options.onBeforeStart();
              recorded.push({ ...store.labels() });
              await options.onExecutionStarted(executionId);
              recorded.push({ ...store.labels() });
              return { success: true, logs: "" };
            },
          );

          await executeMigrations(
            { ...createMockContext(), client: store.client },
            [createMockMigration({ number: 3, scriptForm })],
            checkpoints,
          );

          expect(recorded).toEqual([
            { [MIGRATION_IN_PROGRESS_LABEL_KEY]: "m0003-main" },
            {
              [MIGRATION_IN_PROGRESS_LABEL_KEY]: "m0003-main",
              [MIGRATION_EXECUTION_LABEL_KEY]: executionLabel,
            },
          ]);
          expect(store.labels()).toHaveProperty(MIGRATION_IN_PROGRESS_LABEL_KEY, "m0003-main");
          expect(removeMigrationWorkflowResourcesMock).not.toHaveBeenCalled();
        },
      );

      test("clears the record and removes the run's resources when the run fails, warning when they cannot be removed", async () => {
        const store = createMetadataStore({});
        executeMigrationAsWorkflowMock.mockImplementationOnce(
          runThat(() => ({ success: false, logs: "", error: "boom" })),
        );
        removeMigrationWorkflowResourcesMock.mockRejectedValueOnce(new Error("cleanup failed"));

        const { warnings } = await collectWarnings(() =>
          expect(
            executeMigrations(
              { ...createMockContext(), client: store.client },
              [createMockMigration({ number: 3 })],
              checkpoints,
            ),
          ).rejects.toMatchObject({
            code: "MIGRATION_FAILED",
            message: "Migration tailordb/0003 failed: boom",
            context: { namespace: "tailordb", migrationNumber: 3 },
          }),
        );

        expect(store.labels()).not.toHaveProperty(MIGRATION_IN_PROGRESS_LABEL_KEY);
        expect(store.labels()).not.toHaveProperty(MIGRATION_EXECUTION_LABEL_KEY);
        expect(removeMigrationWorkflowResourcesMock).toHaveBeenCalledWith(
          store.client,
          workspaceId,
          "tailordb",
          3,
        );
        expect(warnings).toEqual([
          {
            type: "temporaryResourcesRemain",
            message:
              "Could not remove the temporary resources of migration tailordb/0003: cleanup failed",
            suggestion: "A later deploy removes them.",
            context: {
              subject: "migration",
              namespace: "tailordb",
              migrationNumber: 3,
              error: { code: "UNEXPECTED_ERROR", message: "cleanup failed" },
            },
          },
        ]);
      });

      test("names the migration when the failed run reports no error", async () => {
        const store = createMetadataStore({});
        executeMigrationAsWorkflowMock.mockImplementationOnce(
          runThat(() => ({ success: false, logs: "" })),
        );

        await expect(
          executeMigrations(
            { ...createMockContext(), client: store.client },
            [createMockMigration({ number: 3 })],
            checkpoints,
          ),
        ).rejects.toMatchObject({
          code: "MIGRATION_FAILED",
          message: "Migration tailordb/0003 failed",
          context: { namespace: "tailordb", migrationNumber: 3 },
        });
      });

      test("clears the record when the run fails before it starts", async () => {
        const store = createMetadataStore({});
        executeMigrationAsWorkflowMock.mockImplementationOnce(async (options: RecordingOptions) => {
          await options.onBeforeStart();
          throw new Error("could not create the workflow");
        });

        await expect(
          executeMigrations(
            { ...createMockContext(), client: store.client },
            [createMockMigration({ number: 3 })],
            checkpoints,
          ),
        ).rejects.toThrow("could not create the workflow");
        expect(store.labels()).not.toHaveProperty(MIGRATION_IN_PROGRESS_LABEL_KEY);
      });

      test("keeps the record and the run's resources when the outcome of the run is unknown", async () => {
        const store = createMetadataStore({});
        const unknown = CLIError({ code: "MIGRATION_OUTCOME_UNKNOWN", message: "lost track" });
        executeMigrationAsWorkflowMock.mockImplementationOnce(
          runThat(() => {
            throw unknown;
          }),
        );

        await expect(
          executeMigrations(
            { ...createMockContext(), client: store.client },
            [createMockMigration({ number: 3 })],
            checkpoints,
          ),
        ).rejects.toBe(unknown);
        expect(store.labels()).toEqual({
          [MIGRATION_IN_PROGRESS_LABEL_KEY]: "m0003-main",
          [MIGRATION_EXECUTION_LABEL_KEY]: executionLabel,
        });
        expect(removeMigrationWorkflowResourcesMock).not.toHaveBeenCalled();
      });

      test("keeps the pre-migration schema and points to migration resolve when the record of a failed run cannot be cleared", async () => {
        // Writes: the record, its execution, then the clear that fails.
        const store = createMetadataStore({ failSets: [2] });
        executeMigrationAsWorkflowMock.mockImplementationOnce(
          runThat(() => ({ success: false, logs: "", error: "boom" })),
        );

        await expect(
          executeMigrations(
            { ...createMockContext(), client: store.client },
            [createMockMigration({ number: 3 })],
            checkpoints,
          ),
        ).rejects.toMatchObject({
          code: "MIGRATION_PARTIALLY_APPLIED",
          message: "Migration tailordb/0003 failed: boom",
          suggestion: expect.stringContaining(
            "`tailor tailordb migration resolve --rollback --namespace tailordb --workspace-id=test-workspace`",
          ),
        });
        expect(store.labels()).toHaveProperty(MIGRATION_IN_PROGRESS_LABEL_KEY, "m0003-main");
        expect(removeMigrationWorkflowResourcesMock).not.toHaveBeenCalled();
      });
    });

    test("runs a migration as a workflow rather than a synchronous script execution", async () => {
      const migrations = [createMockMigration({ number: 1, hasScript: true })];

      await executeMigrations(createMockContext(), migrations, checkpoints);

      expect(executeMigrationAsWorkflowMock).toHaveBeenCalledTimes(1);
      expect(executeMigrationAsWorkflowMock.mock.calls[0]![0]).toMatchObject({
        namespace: "tailordb",
        migrationNumber: 1,
        code: "// bundled",
        owner: { kind: "application", name: "test-app", id: "test-app-id" },
        commandContext: { contextArgs: ["--workspace-id=test-workspace"] },
      });
    });

    test("runs a script with a single step like a main script", async () => {
      const migration = createMockMigration({
        number: 1,
        hasScript: true,
        scriptForm: { kind: "steps", order: ["backfill"] },
      });

      await executeMigrations(createMockContext(), [migration], checkpoints);

      expect(bundleSingleStepMigrationMock).toHaveBeenCalledWith(
        expect.objectContaining({ namespace: "tailordb", migrationNumber: 1, step: "backfill" }),
      );
      expect(executeMigrationAsWorkflowMock).toHaveBeenCalledWith(
        expect.objectContaining({ code: "// bundled single step" }),
      );
      expect(executeMigrationStepsAsWorkflowMock).not.toHaveBeenCalled();
    });

    test("bundles a single-step script with the date default recorded for its migration", async () => {
      const migration = createMockMigration({
        number: 1,
        hasScript: true,
        scriptForm: { kind: "steps", order: ["backfill"] },
        diff: createMockMigrationDiff({ dateRepresentation: "temporal" }),
      });

      await executeMigrations(createMockContext(), [migration], checkpoints);

      expect(bundleSingleStepMigrationMock).toHaveBeenCalledWith(
        expect.objectContaining({ dateDefault: "temporal" }),
      );
    });

    test("keeps running a single-step script through the step runner when an earlier deploy left it in progress", async () => {
      const migration = createMockMigration({
        number: 1,
        hasScript: true,
        scriptForm: { kind: "steps", order: ["backfill"] },
      });
      executeMigrationStepsAsWorkflowMock.mockResolvedValueOnce({
        success: true,
        logs: "",
        executionId: "exec-1",
        completedSteps: ["backfill"],
        failedSteps: [],
        stepsMayHaveCommitted: true,
      });

      await executeMigrations(stepsContext(), [migration], checkpoints, {
        tailordb: { number: 1, kind: "steps" },
      });

      expect(executeMigrationStepsAsWorkflowMock).toHaveBeenCalledTimes(1);
      expect(executeMigrationAsWorkflowMock).not.toHaveBeenCalled();
    });

    test("surfaces a failed workflow migration as a migration failure", async () => {
      executeMigrationAsWorkflowMock.mockResolvedValue({
        success: false,
        logs: "boom",
        error: "workflow failed",
      });
      const migrations = [createMockMigration({ number: 1, hasScript: true })];

      await expect(executeMigrations(createMockContext(), migrations, checkpoints)).rejects.toThrow(
        "workflow failed",
      );
    });

    test("skips migrations without a script file on disk", async () => {
      const migrations = [
        createMockMigration({ number: 1, hasScript: false }),
        createMockMigration({ number: 2, hasScript: false }),
      ];

      await executeMigrations(createMockContext(), migrations, checkpoints);

      expect(bundleMigrationScriptMock).not.toHaveBeenCalled();
      expect(executeMigrationAsWorkflowMock).not.toHaveBeenCalled();
    });

    test("executes warning-tier migrations whose script exists even when not required", async () => {
      // requiresMigrationScript=false but hasScript=true represents the
      // warning-tier case (e.g. field_removed) where the user opted in by
      // running `tailordb migration script`. The optional script must still
      // run during deploy.
      const migrations = [
        createMockMigration({
          number: 1,
          hasScript: true,
          diff: createMockMigrationDiff({ hasWarnings: true, requiresMigrationScript: false }),
        }),
        createMockMigration({
          number: 2,
          hasScript: false,
          diff: createMockMigrationDiff({ hasWarnings: true, requiresMigrationScript: false }),
        }),
      ];

      await executeMigrations(createMockContext(), migrations, checkpoints);

      expect(bundleMigrationScriptMock).toHaveBeenCalledTimes(1);
      expect(executeMigrationAsWorkflowMock).toHaveBeenCalledTimes(1);
      expect(executeMigrationAsWorkflowMock.mock.calls[0]![0]).toMatchObject({
        migrationNumber: 1,
      });
    });

    test("runs each migration script with the temporal mode recorded in its diff", async () => {
      const migrations = [
        createMockMigration({
          number: 1,
          hasScript: true,
          diff: createMockMigrationDiff({ temporal: true }),
        }),
        createMockMigration({ number: 2, hasScript: true }),
      ];

      await executeMigrations(createMockContext(), migrations, checkpoints);

      expect(
        bundleMigrationScriptMock.mock.calls.map((call) => call[5]?.temporal === true),
      ).toEqual([true, false]);
    });

    test("runs each migration script with the decimal mode recorded in its diff", async () => {
      const migrations = [
        createMockMigration({
          number: 1,
          hasScript: true,
          diff: createMockMigrationDiff({ decimal: true }),
        }),
        createMockMigration({ number: 2, hasScript: true }),
      ];

      await executeMigrations(createMockContext(), migrations, checkpoints);

      expect(bundleMigrationScriptMock.mock.calls.map((call) => call[5]?.decimal === true)).toEqual(
        [true, false],
      );
    });

    test("runs each migration script with the date default recorded in its diff", async () => {
      const migrations = [
        createMockMigration({
          number: 1,
          hasScript: true,
          diff: createMockMigrationDiff({ dateRepresentation: "temporal" }),
        }),
        createMockMigration({ number: 2, hasScript: true }),
      ];

      await executeMigrations(createMockContext(), migrations, checkpoints);

      expect(bundleMigrationScriptMock.mock.calls.map((call) => call[6])).toEqual([
        "temporal",
        "legacy",
      ]);
    });

    test("runs each steps script with the temporal mode recorded in its diff", async () => {
      const migrations = [
        createMockMigration({
          number: 1,
          scriptForm: stepsForm,
          diff: createMockMigrationDiff({ temporal: true }),
        }),
        createMockMigration({ number: 2, scriptForm: stepsForm }),
      ];
      const completed = {
        success: true,
        logs: "",
        completedSteps: ["backfill"],
        failedSteps: [],
        stepsMayHaveCommitted: true,
      };
      bundleMigrationStepsMock.mockClear();
      executeMigrationStepsAsWorkflowMock
        .mockResolvedValueOnce(completed)
        .mockResolvedValueOnce(completed);

      await executeMigrations(stepsContext(), migrations, checkpoints);

      expect(
        bundleMigrationStepsMock.mock.calls.map(([options]) => options.temporal === true),
      ).toEqual([true, false]);
    });

    test("runs each steps script with the decimal mode recorded in its diff", async () => {
      const migrations = [
        createMockMigration({
          number: 1,
          scriptForm: stepsForm,
          diff: createMockMigrationDiff({ decimal: true }),
        }),
        createMockMigration({ number: 2, scriptForm: stepsForm }),
      ];
      const completed = {
        success: true,
        logs: "",
        completedSteps: ["backfill"],
        failedSteps: [],
        stepsMayHaveCommitted: true,
      };
      bundleMigrationStepsMock.mockClear();
      executeMigrationStepsAsWorkflowMock
        .mockResolvedValueOnce(completed)
        .mockResolvedValueOnce(completed);

      await executeMigrations(stepsContext(), migrations, checkpoints);

      expect(
        bundleMigrationStepsMock.mock.calls.map(([options]) => options.decimal === true),
      ).toEqual([true, false]);
    });

    test("runs each steps script with the date default recorded in its diff", async () => {
      const migrations = [
        createMockMigration({
          number: 1,
          scriptForm: stepsForm,
          diff: createMockMigrationDiff({ dateRepresentation: "temporal" }),
        }),
        createMockMigration({ number: 2, scriptForm: stepsForm }),
      ];
      const completed = {
        success: true,
        logs: "",
        completedSteps: ["backfill"],
        failedSteps: [],
        stepsMayHaveCommitted: true,
      };
      bundleMigrationStepsMock.mockClear();
      executeMigrationStepsAsWorkflowMock
        .mockResolvedValueOnce(completed)
        .mockResolvedValueOnce(completed);

      await executeMigrations(stepsContext(), migrations, checkpoints);

      expect(bundleMigrationStepsMock.mock.calls.map(([options]) => options.dateDefault)).toEqual([
        "temporal",
        "legacy",
      ]);
    });

    test("executes only the subset with hasScript=true when mixed with breaking changes", async () => {
      const migrations = [
        createMockMigration({
          number: 1,
          hasScript: true,
          diff: createMockMigrationDiff({
            hasBreakingChanges: true,
            requiresMigrationScript: true,
          }),
        }),
        createMockMigration({
          number: 2,
          hasScript: false,
          diff: createMockMigrationDiff({ hasWarnings: true, requiresMigrationScript: false }),
        }),
        createMockMigration({
          number: 3,
          hasScript: true,
          diff: createMockMigrationDiff({ hasWarnings: true, requiresMigrationScript: false }),
        }),
      ];

      await executeMigrations(createMockContext(), migrations, checkpoints);

      expect(executeMigrationAsWorkflowMock).toHaveBeenCalledTimes(2);
      const executedNumbers = executeMigrationAsWorkflowMock.mock.calls.map(
        (call) => (call[0] as { migrationNumber: number }).migrationNumber,
      );
      expect(executedNumbers).toEqual([1, 3]);
    });

    describe("timing", () => {
      let clock = 0;
      aroundEach(async (runTest) => {
        clock = 0;
        const now = vi.spyOn(performance, "now").mockImplementation(() => clock);
        vi.mocked(logger.debug).mockClear();
        try {
          await runTest();
        } finally {
          now.mockRestore();
        }
      });

      function emitting(events: (MigrationRunEvent | { advanceTo: number })[]) {
        executeMigrationAsWorkflowMock.mockImplementationOnce(
          async (options: { onRunEvent?: (event: MigrationRunEvent) => void }) => {
            for (const event of events) {
              if ("advanceTo" in event) {
                clock = event.advanceTo;
                continue;
              }
              clock = event.at;
              options.onRunEvent?.(event);
            }
            return { success: true, logs: "" };
          },
        );
      }

      const runUpdates = () =>
        reported("migrationRunUpdated").map(({ phase, phaseElapsedMs, steps }) => ({
          phase,
          phaseElapsedMs,
          ...(steps ? { steps } : {}),
        }));

      const polled = (at: number, job: WorkflowJobExecution_Status): MigrationRunEvent => ({
        type: "polled",
        at,
        execution: {
          status: WorkflowExecution_Status.RUNNING,
          jobExecutions: [{ status: job, kind: { case: "jobFunction", value: { name: "job" } } }],
        } as never,
      });

      test("reports how long the script waited for its job to start and how long it ran", async () => {
        emitting([
          { advanceTo: 2_000 },
          { type: "waiting", at: 2_000 },
          { type: "running", at: 62_000 },
          { type: "finished", at: 71_000, scriptStarted: true },
          { advanceTo: 72_000 },
        ]);
        const timeline = new MaintenanceTimeline();
        timeline.enter("preMigration", 0);

        await reporting(() =>
          executeMigrations(
            createMockContext(),
            [createMockMigration()],
            checkpoints,
            {},
            timeline,
          ),
        );
        timeline.finish(72_000);

        expect(reported("migrationScriptStarted")).toEqual([
          {
            type: "migrationScriptStarted",
            namespace: "tailordb",
            migrationNumber: 1,
            waitedMs: 60_000,
          },
        ]);
        expect(reported("migrationSucceeded")).toEqual([
          {
            type: "migrationSucceeded",
            namespace: "tailordb",
            migrationNumber: 1,
            reusedEarlierRun: false,
            startObserved: true,
            waitedMs: 60_000,
            ranMs: 9_000,
            unobservedMs: 0,
            logs: "",
          },
        ]);
        expect(timeline.report(["tailordb"])).toMatchObject({
          phases: { jobSetup: 2_000, waitingToStart: 60_000, running: 9_000, jobCleanup: 1_000 },
          migrations: [
            {
              namespace: "tailordb",
              migrationNumber: 1,
              startObserved: true,
              waitingToStartMs: 60_000,
              runningMs: 9_000,
            },
          ],
        });
      });

      test("does not split a run whose script was never seen starting", async () => {
        emitting([
          { type: "waiting", at: 1_000 },
          { type: "finished", at: 5_000, scriptStarted: false },
        ]);
        const timeline = new MaintenanceTimeline();
        timeline.enter("preMigration", 0);

        await reporting(() =>
          executeMigrations(
            createMockContext(),
            [createMockMigration()],
            checkpoints,
            {},
            timeline,
          ),
        );
        timeline.finish(6_000);

        expect(reported("migrationScriptStarted")).toEqual([]);
        expect(reported("migrationSucceeded")).toEqual([
          expect.objectContaining({
            startObserved: false,
            waitedMs: 0,
            ranMs: 0,
            unobservedMs: 4_000,
          }),
        ]);
        expect(timeline.report(["tailordb"]).migrations).toEqual([
          expect.objectContaining({
            startObserved: false,
            waitingToStartMs: 0,
            runningMs: 0,
            waitingOrRunningMs: 4_000,
          }),
        ]);
      });

      test("reports the stretches it could not observe apart from waiting and running", async () => {
        emitting([
          { type: "waiting", at: 1_000 },
          { type: "running", at: 5_000 },
          { type: "unknown", at: 8_000 },
          { type: "finished", at: 20_000, scriptStarted: true },
        ]);

        await reporting(() =>
          executeMigrations(createMockContext(), [createMockMigration()], checkpoints),
        );

        expect(runUpdates()[2]).toEqual({ phase: "waitingOrRunning", phaseElapsedMs: 0 });
        expect(reported("migrationRunStatusUnknown")).toEqual([
          { type: "migrationRunStatusUnknown", namespace: "tailordb", migrationNumber: 1 },
        ]);
        expect(reported("migrationSucceeded")).toEqual([
          expect.objectContaining({
            startObserved: true,
            waitedMs: 4_000,
            ranMs: 3_000,
            unobservedMs: 12_000,
          }),
        ]);
      });

      test("reports the end of the run before logging the run's phases", async () => {
        emitting([
          { type: "waiting", at: 1_000 },
          { type: "running", at: 16_000 },
          { type: "finished", at: 20_000, scriptStarted: true },
        ]);
        const timeline = new MaintenanceTimeline();
        timeline.enter("preMigration", 0);

        await reporting(() =>
          executeMigrations(
            createMockContext(),
            [createMockMigration()],
            checkpoints,
            {},
            timeline,
          ),
        );

        const debug = vi.mocked(logger.debug).mock;
        const firstPhaseLine = debug.calls.findIndex(([message]) =>
          message.startsWith("Maintenance phase"),
        );
        expect(firstPhaseLine).toBeGreaterThanOrEqual(0);
        const ended = progress.mock.calls.findIndex(
          ([event]) => event.type === "migrationRunEnded",
        );
        expect(progress.mock.invocationCallOrder[ended]).toBeLessThan(
          debug.invocationCallOrder[firstPhaseLine] ?? Number.NaN,
        );
        const succeeded = progress.mock.calls.findIndex(
          ([event]) => event.type === "migrationSucceeded",
        );
        expect(progress.mock.invocationCallOrder[succeeded]).toBeGreaterThan(
          debug.invocationCallOrder.at(-1) ?? Number.NaN,
        );
      });

      test("reports what the run is doing and for how long, before that the script started running", async () => {
        emitting([
          { type: "waiting", at: 1_000 },
          polled(13_000, WorkflowJobExecution_Status.RUNNING),
          { type: "running", at: 16_000 },
          polled(16_000, WorkflowJobExecution_Status.RUNNING),
          polled(21_000, WorkflowJobExecution_Status.RUNNING),
        ]);

        await reporting(() =>
          executeMigrations(createMockContext(), [createMockMigration()], checkpoints),
        );

        expect(runUpdates()).toEqual([
          { phase: "waitingToStart", phaseElapsedMs: 0 },
          { phase: "waitingToStart", phaseElapsedMs: 12_000 },
          { phase: "running", phaseElapsedMs: 0 },
          { phase: "running", phaseElapsedMs: 0 },
          { phase: "running", phaseElapsedMs: 5_000 },
        ]);
        const types = progress.mock.calls.map(([event]) => event.type);
        const started = types.indexOf("migrationScriptStarted");
        expect(types[started - 1]).toBe("migrationRunUpdated");
        expect(progress.mock.calls[started - 1]?.[0]).toMatchObject({
          phase: "running",
          phaseElapsedMs: 0,
        });
      });

      test("reports each change of the run's status", async () => {
        emitting([
          { type: "waiting", at: 1_000 },
          polled(2_000, WorkflowJobExecution_Status.RUNNING),
          polled(5_000, WorkflowJobExecution_Status.RUNNING),
          polled(8_000, WorkflowJobExecution_Status.SUCCESS),
        ]);

        await reporting(() =>
          executeMigrations(createMockContext(), [createMockMigration()], checkpoints),
        );

        expect(reported("migrationRunStatusChanged")).toEqual([
          {
            type: "migrationRunStatusChanged",
            namespace: "tailordb",
            migrationNumber: 1,
            executionStatus: "RUNNING",
            jobs: [{ name: "job", status: "RUNNING" }],
          },
          {
            type: "migrationRunStatusChanged",
            namespace: "tailordb",
            migrationNumber: 1,
            executionStatus: "RUNNING",
            jobs: [{ name: "job", status: "SUCCESS" }],
          },
        ]);
      });

      test("reports a run whose script was never seen starting as unobserved", async () => {
        emitting([
          { type: "waiting", at: 1_000 },
          { type: "running", at: 2_000 },
          { type: "finished", at: 3_000, scriptStarted: true },
        ]);
        emitting([
          { type: "waiting", at: 4_000 },
          { type: "finished", at: 5_000, scriptStarted: false },
        ]);

        await reporting(() =>
          executeMigrations(
            createMockContext(),
            [createMockMigration({ number: 1 }), createMockMigration({ number: 2 })],
            checkpoints,
          ),
        );

        expect(reported("migrationRunStartUnobserved")).toEqual([
          { type: "migrationRunStartUnobserved", namespace: "tailordb", migrationNumber: 2 },
        ]);
      });

      test("reports a steps migration's progress next to how long it has run", async () => {
        executeMigrationStepsAsWorkflowMock.mockImplementationOnce(
          async (options: {
            onRunEvent: (event: MigrationRunEvent) => void;
            onStepsCompleted: (completed: number, total: number) => void;
          }) => {
            clock = 1_000;
            options.onRunEvent({ type: "waiting", at: clock });
            clock = 16_000;
            options.onRunEvent({ type: "running", at: clock });
            clock = 21_000;
            options.onStepsCompleted(0, 1);
            return {
              success: true,
              logs: "",
              completedSteps: ["backfill"],
              failedSteps: [],
              stepsMayHaveCommitted: true,
            };
          },
        );

        await reporting(() =>
          executeMigrations(
            createMockContext(),
            [createMockMigration({ scriptForm: stepsForm })],
            checkpoints,
          ),
        );

        expect(runUpdates().at(-1)).toEqual({
          phase: "running",
          phaseElapsedMs: 5_000,
          steps: { completed: 0, total: 1 },
        });
      });
    });
  });
});

describe("rolledBackError", () => {
  test("keeps the recovery advice of a Platform failure next to what the rollback did", () => {
    const error = rolledBackError(
      createMockMigration({ number: 3 }),
      new ConnectError("connection lost", Code.Unavailable),
    );

    expect(error).toMatchObject({
      code: "MIGRATION_ROLLED_BACK",
      message: expect.stringContaining("connection lost"),
      suggestion: expect.stringMatching(
        /rolled back to migration 0002.*runs every step again.*Check network connectivity/s,
      ),
    });
  });

  test("replaces the resume advice of a partially applied failure", () => {
    const error = rolledBackError(
      createMockMigration({ number: 3 }),
      CLIError({
        code: "MIGRATION_PARTIALLY_APPLIED",
        message: "Migration tailordb/0003 failed at recompute: boom",
        suggestion: `Fix the failing step in migrate.ts and deploy again; ${COMPLETED_STEPS_ON_RESUME}.`,
      }),
    );

    expect((error as { suggestion?: string }).suggestion).not.toContain("do not run again");
  });

  test.each(["MIGRATION_PARTIALLY_APPLIED", "MIGRATION_FAILED"] as const)(
    "does not ask to fix migrate.ts after a canceled run was rolled back (%s)",
    (code) => {
      const error = rolledBackError(
        createMockMigration({ number: 3 }),
        CLIError({
          code,
          message: "Migration tailordb/0003 failed: Migration workflow execution was canceled.",
          context: { canceled: true },
        }),
      );

      expect(error).toMatchObject({
        code: "MIGRATION_ROLLED_BACK",
        suggestion: expect.stringMatching(
          /rolled back to migration 0002.* The run was canceled; deploy again to run every step from the beginning\.$/s,
        ),
        context: expect.objectContaining({ canceled: true }),
      });
      expect((error as { suggestion?: string }).suggestion).not.toContain("Fix the failure");
    },
  );
});

describe("rollbackSkippedError", () => {
  test("keeps the recovery advice of the failure after how to settle the migration", () => {
    const error = rollbackSkippedError(
      createMockMigration({ number: 3 }),
      withErrorDiagnostics(new ConnectError("refused", Code.FailedPrecondition), {
        suggestion: "Fill in the records.",
      }),
      true,
      { confirmed: true, kind: "steps" },
      {},
    );

    expect(error).toMatchObject({
      code: "MIGRATION_PARTIALLY_APPLIED",
      suggestion: expect.stringMatching(
        /Deploy again to resume it.*stay in maintenance mode.*Fill in the records\.$/s,
      ),
    });
  });

  test("leaves out advice attached to a CLI error", () => {
    const error = rollbackSkippedError(
      createMockMigration({ number: 3 }),
      withErrorDiagnostics(CLIError({ code: "MIGRATION_FAILED", message: "boom" }), {
        suggestion: "Fix the failure in migrate.ts.",
      }),
      false,
      { confirmed: true, kind: "steps" },
      {},
    );

    expect((error as { suggestion?: string }).suggestion).not.toContain("Fix the failure");
  });
});
