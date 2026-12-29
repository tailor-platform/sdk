import { describe, expect, test } from "vitest";
import { collectWarnings } from "#/cli/errors/warnings";
import { namespacedNames } from "#/cli/tailordb/publish-events";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { RESTRICTION_EFFECT } from "./migration-execution";
import { releaseHeldMaintenanceMode } from "./migration-restoration";
import { snapshotAt, snapshotTable } from "./test-helpers/migration-apply";
import type { MigrationFlow, MigrationRunLog, RestorationState } from "./migration-flow";

describe("releaseHeldMaintenanceMode", () => {
  const order = snapshotTable("Order", { status: { type: "string", required: true } });

  /**
   * Hold the maintenance mode of namespaces whose migrations committed checkpoint 0001.
   * @param remoteCheckpoints - The checkpoint label each namespace has when the release runs
   * @returns What the release takes
   */
  function heldMaintenanceMode(remoteCheckpoints: Record<string, string>) {
    const namespaces = Object.keys(remoteCheckpoints);
    const flow = {
      migrationContext: {
        workspaceId: "test-workspace",
        tailorDBInputs: namespaces.map((namespace) => ({
          namespace,
          config: { files: [] },
          types: { Order: order },
        })),
        executorUsedTables: namespacedNames([]),
      },
      phaseSettings: { restricted: true },
      keptTables: namespacedNames([]),
      settingsBeforeMaintenanceMode: new Map(),
      validation: {
        inProgressMigrations: {},
        interruptedMigrations: {},
        maintenanceModeCheckpoints: {},
      },
      timeline: undefined,
    } as unknown as MigrationFlow;
    const restoration: RestorationState = {
      snapshots: new Map(
        namespaces.map((namespace) => [namespace, snapshotAt({ 1: { Order: order } })]),
      ),
      settings: new Map(),
      liveTables: undefined,
      checkpoints: new Map(
        namespaces.map((namespace) => [namespace, { number: 1, historyId: null }]),
      ),
      skipped: new Set(),
    };
    const runLog: MigrationRunLog = {
      reached: new Set(),
      partial: new Map(),
      unrolledBack: [],
      touchedTables: [],
      recordedNamespaces: new Set(),
    };
    const labelsOf = (trn: string | undefined): Record<string, string> => {
      const checkpoint = remoteCheckpoints[trn?.split(":").pop() ?? ""];
      return checkpoint === undefined ? {} : { "sdk-migration": checkpoint };
    };
    return { flow, restoration, runLog, labelsOf };
  }

  test("returns a warning for each namespace whose checkpoint changed besides the one it throws for", async () => {
    const { flow, restoration, runLog, labelsOf } = heldMaintenanceMode({
      "a-ns": "m0002",
      "b-ns": "m0003",
    });
    const client = mockOperatorClient({
      getMetadata: (request) => ({ metadata: { labels: labelsOf(request.trn) } }),
      updateTailorDBType: {},
    });
    using _logger = silenceLogger("warn");

    const { warnings } = await collectWarnings(() =>
      expect(releaseHeldMaintenanceMode(flow, restoration, runLog, client)).rejects.toMatchObject({
        code: "MIGRATION_CHECKPOINT_CONFLICT",
        message:
          "Migration checkpoint a-ns/0001 advanced concurrently to 0002. Leaving its table settings unchanged.",
      }),
    );

    expect(warnings).toEqual([
      {
        type: "migrationRestorationSkipped",
        message:
          "Migration checkpoint b-ns/0001 advanced concurrently to 0003. Leaving its table settings unchanged.",
        context: {
          code: "MIGRATION_CHECKPOINT_CONFLICT",
          namespace: "b-ns",
          expectedCheckpoint: 1,
          remoteCheckpoint: 3,
        },
      },
    ]);
  });

  test("names the tables that stay restricted and says to test again in a migration test", async () => {
    const { flow, restoration, runLog, labelsOf } = heldMaintenanceMode({
      "a-ns": "m0002",
      "b-ns": "m0003",
    });
    flow.migrationContext.testAgain = "Test again.";
    const client = mockOperatorClient({
      getMetadata: async (request) => {
        if (request.trn?.endsWith("b-ns")) throw new Error("metadata unavailable");
        return { metadata: { labels: labelsOf(request.trn) } };
      },
    });
    using _logger = silenceLogger("warn", "log");
    const advice = (namespace: string) =>
      `The tables of namespace '${namespace}' keep the restrictions this deploy set (${RESTRICTION_EFFECT}). Restricted tables: Order. Test again.`;

    const { warnings } = await collectWarnings(() =>
      expect(releaseHeldMaintenanceMode(flow, restoration, runLog, client)).rejects.toMatchObject({
        code: "MIGRATION_CHECKPOINT_CONFLICT",
        suggestion: advice("a-ns"),
      }),
    );

    expect(warnings).toEqual([
      expect.objectContaining({
        type: "migrationRestorationSkipped",
        suggestion: advice("b-ns"),
        context: expect.objectContaining({ code: "MIGRATION_CHECKPOINT_UNVERIFIED" }),
      }),
    ]);
  });

  // karaburi-ignore: the advice of `tailor deploy` must stay
  test.each([
    {
      command: "a deploy",
      testAgain: undefined,
      next: "Deploy again: once it finishes, the deploy writes the tables' configured settings back.",
      suggestion: undefined,
    },
    {
      command: "a migration test",
      testAgain: "Test again.",
      next: "Test again.",
      suggestion: "Test again. Tables that stay restricted: namespace 'b-ns': Order.",
    },
  ])(
    "returns a warning when restoring the namespaces $command still owns fails before it throws for one it does not",
    async ({ testAgain, next, suggestion }) => {
      const { flow, restoration, runLog, labelsOf } = heldMaintenanceMode({
        "a-ns": "m0002",
        "b-ns": "m0001",
      });
      flow.migrationContext.testAgain = testAgain;
      const client = mockOperatorClient({
        getMetadata: (request) => ({ metadata: { labels: labelsOf(request.trn) } }),
        updateTailorDBType: async () => {
          throw new Error("settings write refused");
        },
      });
      using _logger = silenceLogger("warn");

      const { warnings } = await collectWarnings(() =>
        expect(releaseHeldMaintenanceMode(flow, restoration, runLog, client)).rejects.toMatchObject(
          {
            code: "MIGRATION_CHECKPOINT_CONFLICT",
          },
        ),
      );

      expect(warnings).toEqual([
        {
          type: "migrationRestorationFailed",
          message: "Could not restore every TailorDB table: settings write refused",
          suggestion,
          context: {
            error: {
              code: "MIGRATION_RESTORE_FAILED",
              message: "settings write refused",
              suggestion: `${next} Tables that stay restricted: namespace 'b-ns': Order.`,
              context: { unrestored: [{ namespace: "b-ns", tables: ["Order"] }] },
            },
          },
        },
      ]);
    },
  );

  test("throws the restoration failure itself when the deploy still owns every checkpoint", async () => {
    const { flow, restoration, runLog, labelsOf } = heldMaintenanceMode({ "b-ns": "m0001" });
    const client = mockOperatorClient({
      getMetadata: (request) => ({ metadata: { labels: labelsOf(request.trn) } }),
      updateTailorDBType: async () => {
        throw new Error("settings write refused");
      },
    });

    const { warnings } = await collectWarnings(() =>
      expect(releaseHeldMaintenanceMode(flow, restoration, runLog, client)).rejects.toThrow(
        "settings write refused",
      ),
    );

    expect(warnings).toEqual([]);
  });
});
