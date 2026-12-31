import * as path from "pathe";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { resolverBundleKey } from "#/cli/bundler/resolver-bundle-key";
import { createConcurrencyProbe } from "#/cli/test-helpers/concurrency-probe";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { logger, plainRedacted, symbols } from "#/cli/ui/logger";
import { prompt } from "#/cli/ui/prompt";
import { collectHttpAdapterScripts, mergeBundledScripts } from "./bundled-scripts";
import { askConfirmations } from "./cli-deploy";
import {
  adjustApplicationForMigrationTest,
  assertEnvResolvedAfterRebuild,
  assertUniqueTargetTailorDBTypeNames,
  collectExpectedLocalStaticWebsiteNamesFromConfigs,
  collectExternalAuthIdpConfigNames,
  collectPlannedMachineUsers,
  needsEnvRebuild,
  planDeploymentTargets,
  shouldForceApplyAll,
} from "./deploy";
import { buildDeploymentTargets, parseDeployConfigPaths } from "./deployment-target";
import { resourceTrn } from "./label";
import {
  assertUniqueGlobalResourceNames,
  computeRenamedAppDeletions,
  dropCrossDeploymentManagedDeletes,
  scheduleRenamedAppDeletes,
} from "./managed-resources";
import {
  collectPendingConfirmations,
  type CollectPendingConfirmationsParams,
} from "./pending-confirmations";
import {
  buildDeploymentPlans,
  type DeploymentPlanOptions,
  printDeploymentPlanTexts,
  summarizePlanResults,
} from "./plan-report";
import {
  emptyPlanResults,
  plannedChangeSets,
  plannedDeleteLists,
  PLANNED_ITEM,
} from "./test-helpers/plan-results";
import {
  collectVisibleIdpNames,
  collectVisibleResolverNamespaces,
  collectVisibleTailorDBTypeNamespaces,
} from "./visible-resources";
import type { PlannedDeployment } from "./apply-phases";
import type { UpdateAnnotation } from "./change-set";
import type { GroupedDisplayEntry, NamespaceAction } from "./grouped-display";
import type { DeployOwner } from "./label";
import type { ManagedResourceType } from "./managed-resource-type";

type PlanResults = Parameters<typeof summarizePlanResults>[0];

function entry(action: GroupedDisplayEntry["action"], name: string): GroupedDisplayEntry {
  return { action, symbol: "+", name, labels: [] };
}

function plannedDeployment(
  name: string,
  results: PlanResults,
  owner: DeployOwner = { kind: "application", name, id: undefined },
): PlannedDeployment {
  return {
    source: {
      kind: "config",
      config: { name, path: `/${name}/tailor.config.ts` },
      application: { name },
    },
    application: {},
    envOverrides: { resolver: {}, auth: {} },
    applications: [{ name, subgraphs: [], authNamespace: undefined, settings: {} }],
    owner,
    kept: [],
    ...results,
  } as unknown as PlannedDeployment;
}

const legacyStaticWebsite = (action: "update" | "delete") => ({
  resourceType: "staticwebsite" as const,
  resourceLabel: "StaticWebsite",
  resourceName: "old-site",
  action,
  currentOwner: "shop",
});

const workflowDelete = (name: string, openExecutions: number | "unknown") => ({
  name,
  workspaceId: "ws",
  workflowId: `${name}-id`,
  usedJobNames: [],
  openExecutions,
});

describe("shouldForceApplyAll", () => {
  type Target = Parameters<typeof shouldForceApplyAll>[3];
  const appOwner: DeployOwner = { kind: "application", name: "test-app", id: "test-app-id" };

  function minimalTarget(
    applications: ReadonlyArray<{ name: string; subgraphs: unknown[] }> = [
      { name: "test-app", subgraphs: [] },
    ],
    services: Record<string, unknown> = {},
  ): Target {
    return {
      application: {
        staticWebsiteServices: [],
        aiGatewayServices: [],
        dbReplicationDestinations: [],
        dbReplications: [],
        resolverServices: [],
        idpServices: [],
        authServices: [],
        executorService: undefined,
        workflowService: undefined,
        tailorDBServices: [],
        secrets: [],
        ...services,
      },
      applications,
    } as unknown as Target;
  }

  test("fetches candidate metadata concurrently", async () => {
    const probe = createConcurrencyProbe();
    const client = mockOperatorClient({
      getMetadata: async () => {
        await probe.run();
        return { metadata: { labels: {} } };
      },
    });

    const result = await shouldForceApplyAll(client, "test-workspace", appOwner, minimalTarget(), [
      { name: "fn-a" },
      { name: "fn-b" },
      { name: "fn-c" },
    ]);

    expect(result).toBe(false);
    expect(client.getMetadata).toHaveBeenCalledTimes(3);
    expect(probe.maxInFlight()).toBeGreaterThan(1);
  });

  test("returns true when an owned resource has a different sdk-version", async () => {
    const client = mockOperatorClient({
      getMetadata: {
        metadata: { labels: { "sdk-name": "test-app", "sdk-version": "v0-0-0-other" } },
      },
    });

    const result = await shouldForceApplyAll(client, "test-workspace", appOwner, minimalTarget(), [
      { name: "fn-a" },
    ]);

    expect(result).toBe(true);
  });

  test("for the workspace, checks the resources carrying its mark", async () => {
    const client = mockOperatorClient({
      getMetadata: {
        metadata: { labels: { "sdk-managed": "workspace", "sdk-version": "v0-0-0-other" } },
      },
    });

    const workspace = await shouldForceApplyAll(
      client,
      "test-workspace",
      { kind: "workspace" },
      minimalTarget(),
      [{ name: "fn-a" }],
    );
    const application = await shouldForceApplyAll(
      client,
      "test-workspace",
      appOwner,
      minimalTarget(),
      [{ name: "fn-a" }],
    );

    expect({ workspace, application }).toEqual({ workspace: true, application: false });
  });

  test("prefers a detected sdk-version mismatch over an unrelated fetch failure", async () => {
    const client = mockOperatorClient({
      getMetadata: () => Promise.reject(new Error("unavailable")),
    });
    vi.when(client.getMetadata)
      .calledWith(expect.objectContaining({ trn: expect.stringMatching(/:fn-a$/) }))
      .thenResolve({
        metadata: { labels: { "sdk-name": "test-app", "sdk-version": "v0-0-0-other" } },
      });

    const result = await shouldForceApplyAll(client, "test-workspace", appOwner, minimalTarget(), [
      { name: "fn-a" },
      { name: "fn-b" },
    ]);

    expect(result).toBe(true);
  });

  test("checks each top-level service and each app with subgraphs, in a fixed order", async () => {
    const client = mockOperatorClient({ getMetadata: { metadata: { labels: {} } } });

    await shouldForceApplyAll(
      client,
      "test-workspace",
      { kind: "workspace" },
      minimalTarget(
        [
          { name: "shop", subgraphs: [{ Type: "tailordb", Name: "main" }] },
          { name: "backoffice", subgraphs: [{ Type: "pipeline", Name: "api" }] },
          { name: "landing", subgraphs: [] },
        ],
        {
          staticWebsiteServices: [{ name: "site" }],
          aiGatewayServices: [{ name: "gateway" }],
          dbReplicationDestinations: [{ name: "destination" }],
          dbReplications: [{ name: "replication" }],
          resolverServices: [{ namespace: "api" }],
          idpServices: [{ name: "idp" }],
          authServices: [{ config: { name: "auth" }, connections: { connection: {} } }],
          executorService: { executors: { notify: { name: "executor" } } },
          workflowService: { workflows: { sync: { name: "workflow" } } },
          tailorDBServices: [{ namespace: "db" }],
          secrets: [{ vaultName: "vault" }],
        },
      ),
      [{ name: "function" }],
    );

    expect(client.getMetadata.mock.calls.map(([request]) => request.trn)).toEqual([
      resourceTrn("test-workspace", "application", "shop"),
      resourceTrn("test-workspace", "application", "backoffice"),
      resourceTrn("test-workspace", "staticwebsite", "site"),
      resourceTrn("test-workspace", "aigateway", "gateway"),
      resourceTrn("test-workspace", "tailordb_replication_destination", "destination"),
      resourceTrn("test-workspace", "tailordb_replication", "replication"),
      resourceTrn("test-workspace", "pipeline", "api"),
      resourceTrn("test-workspace", "idp", "idp"),
      resourceTrn("test-workspace", "auth", "auth"),
      resourceTrn("test-workspace", "executor", "executor"),
      resourceTrn("test-workspace", "workflow", "workflow"),
      resourceTrn("test-workspace", "tailordb", "db"),
      resourceTrn("test-workspace", "vault", "vault"),
      resourceTrn("test-workspace", "function_registry", "function"),
    ]);
  });

  test("propagates a fetch failure when no mismatch was detected", async () => {
    const client = mockOperatorClient({
      getMetadata: () => Promise.reject(new Error("unavailable")),
    });

    await expect(
      shouldForceApplyAll(client, "test-workspace", appOwner, minimalTarget(), [{ name: "fn-a" }]),
    ).rejects.toThrow("unavailable");
  });
});

describe("summarizePlanResults", () => {
  test("counts display entries and service actions", () => {
    const displayEntries: GroupedDisplayEntry[] = [
      entry("create", "Project"),
      entry("update", "Customer"),
      entry("update", "add"),
      entry("delete", "old-executor"),
    ];
    const serviceActions: NamespaceAction[] = [
      { name: "tailordb", action: "update" },
      { name: "my-resolver", action: "update" },
    ];

    const summary = summarizePlanResults(emptyPlanResults(), displayEntries, serviceActions);

    expect(summary).toEqual({
      create: 1,
      update: 4,
      delete: 1,
      replace: 0,
      forcedBySdkVersion: 0,
      labelRefreshes: 0,
    });
  });

  test("includes non-grouped changesets in counts", () => {
    const results = emptyPlanResults();
    results.staticWebsite.changeSet.creates.push({ name: "my-site" } as never);
    results.app.updates.push({ name: "my-app" } as never);

    const summary = summarizePlanResults(results, [], []);

    expect(summary).toEqual({
      create: 1,
      update: 1,
      delete: 0,
      replace: 0,
      forcedBySdkVersion: 0,
      labelRefreshes: 0,
    });
  });

  test("counts other function registry changes not split into resource groups", () => {
    const results = emptyPlanResults();
    results.functionRegistry.changeSet.creates.push({ name: "custom-function" } as never);

    const summary = summarizePlanResults(results, [], []);

    expect(summary).toEqual({
      create: 1,
      update: 0,
      delete: 0,
      replace: 0,
      forcedBySdkVersion: 0,
      labelRefreshes: 0,
    });
  });

  test("does not double-count function registry entries that are split into resource groups", () => {
    const results = emptyPlanResults();
    // These are split by splitFunctionRegistryChanges into resource-specific groups
    results.functionRegistry.changeSet.updates.push({ name: "resolver--ns--add" } as never);
    results.functionRegistry.changeSet.updates.push({ name: "executor--user-created" } as never);

    // The display entries already include these via formatChangeEntriesWithFunctionRegistry
    const displayEntries: GroupedDisplayEntry[] = [
      entry("update", "add"),
      entry("update", "user-created"),
    ];

    const summary = summarizePlanResults(results, displayEntries, []);

    // Should be 2 (from display entries), not 4 (display + raw function registry)
    expect(summary).toEqual({
      create: 0,
      update: 2,
      delete: 0,
      replace: 0,
      forcedBySdkVersion: 0,
      labelRefreshes: 0,
    });
  });

  test("counts unchanged resources whose labels are refreshed across kinds", () => {
    const results = emptyPlanResults();
    const labelRefresh = { trn: "trn:a", labels: {} };
    results.functionRegistry.changeSet.unchanged.push({ name: "resolver--ns--add", labelRefresh });
    results.tailorDB.changeSet.service.unchanged.push({ name: "main", labelRefresh });
    results.executor.changeSet.unchanged.push({ name: "nightly" });

    const summary = summarizePlanResults(results, [], []);

    expect(summary).toEqual({
      create: 0,
      update: 0,
      delete: 0,
      replace: 0,
      forcedBySdkVersion: 0,
      labelRefreshes: 2,
    });
  });

  test("counts updates forced by the SDK version across entries, services, and change sets", () => {
    const results = emptyPlanResults();
    results.staticWebsite.changeSet.updates.push({
      name: "my-site",
      forcedBySdkVersion: true,
    } as never);
    results.aiGateway.changeSet.updates.push({ name: "my-gateway" } as never);
    const displayEntries: GroupedDisplayEntry[] = [
      { ...entry("update", "Customer"), forcedBySdkVersion: true },
      entry("update", "Order"),
    ];
    const serviceActions: NamespaceAction[] = [
      { name: "tailordb", action: "update", forcedBySdkVersion: true },
    ];

    const summary = summarizePlanResults(results, displayEntries, serviceActions);

    expect(summary).toEqual({
      create: 0,
      update: 5,
      delete: 0,
      replace: 0,
      forcedBySdkVersion: 3,
      labelRefreshes: 0,
    });
  });
});

describe("computeRenamedAppDeletions", () => {
  test.each<{
    name: string;
    conflicts: Array<{ currentOwner: string }>;
    resourceOwners: Set<string>;
    protectedAppNames: Set<string>;
    expected: string[];
  }>([
    {
      name: "returns renamed-away apps whose resources have all moved",
      conflicts: [{ currentOwner: "old-app" }, { currentOwner: "old-app" }],
      resourceOwners: new Set(),
      protectedAppNames: new Set(["new-app"]),
      expected: ["old-app"],
    },
    {
      name: "skips the target app itself even if its id was regenerated",
      conflicts: [{ currentOwner: "my-app" }, { currentOwner: "my-app" }],
      resourceOwners: new Set(),
      protectedAppNames: new Set(["my-app"]),
      expected: [],
    },
    {
      name: "skips peer target apps in the same multi-config deploy",
      conflicts: [{ currentOwner: "supplier" }],
      resourceOwners: new Set(),
      protectedAppNames: new Set(["buyer", "supplier"]),
      expected: [],
    },
    {
      name: "keeps the old app when some of its resources still remain unmanaged",
      conflicts: [{ currentOwner: "old-app" }],
      resourceOwners: new Set(["old-app"]),
      protectedAppNames: new Set(["new-app"]),
      expected: [],
    },
    {
      name: "returns empty when there are no conflicts",
      conflicts: [],
      resourceOwners: new Set(),
      protectedAppNames: new Set(["my-app"]),
      expected: [],
    },
  ])("$name", ({ conflicts, resourceOwners, protectedAppNames, expected }) => {
    const result = computeRenamedAppDeletions({
      conflicts,
      resourceOwners,
      protectedAppNames,
    });
    expect(result).toEqual(expected);
  });
});

describe("parseDeployConfigPaths", () => {
  test("preserves default config lookup when no path is provided", () => {
    vi.stubEnv("TAILOR_CONFIG_PATH", undefined);
    try {
      expect(parseDeployConfigPaths()).toEqual([undefined]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test.each([
    {
      name: "reads TAILOR_CONFIG_PATH when no path is provided",
      env: { TAILOR_CONFIG_PATH: "buyer/tailor.config.ts,supplier/tailor.config.ts" },
      configPath: undefined,
      expected: ["buyer/tailor.config.ts", "supplier/tailor.config.ts"],
    },
    {
      name: "prefers a provided path over TAILOR_CONFIG_PATH",
      env: { TAILOR_CONFIG_PATH: "env/tailor.config.ts" },
      configPath: "given/tailor.config.ts",
      expected: ["given/tailor.config.ts"],
    },
    {
      name: "takes several config paths as an array, without splitting them",
      env: { TAILOR_CONFIG_PATH: "env/tailor.config.ts" },
      configPath: ["buyer/tailor.config.ts", "a,b/tailor.config.ts"],
      expected: ["buyer/tailor.config.ts", "a,b/tailor.config.ts"],
    },
  ])("$name", ({ env, configPath, expected }) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    try {
      expect(parseDeployConfigPaths(configPath)).toEqual(expected);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("splits comma-separated config paths", () => {
    expect(parseDeployConfigPaths("buyer/tailor.config.ts, supplier/tailor.config.ts")).toEqual([
      "buyer/tailor.config.ts",
      "supplier/tailor.config.ts",
    ]);
  });

  test.each([
    { configPath: "buyer/tailor.config.ts," },
    { configPath: [] },
    { configPath: ["buyer/tailor.config.ts", " "] },
  ])("rejects $configPath for lacking a config path", ({ configPath }) => {
    expect(() => parseDeployConfigPaths(configPath)).toThrow(
      expect.objectContaining({
        code: "DEPLOY_CONFIG_REQUIRED",
        message: "`configPath` / `--config` must contain one or more non-empty config paths.",
      }),
    );
  });
});

describe("visible same-run namespaces", () => {
  type VisibleConfig = Parameters<typeof collectVisibleIdpNames>[0];
  const visibleConfig = (
    services: object,
    subgraphs: VisibleConfig["applications"][number]["subgraphs"] = [],
  ): VisibleConfig => ({
    application: services as VisibleConfig["application"],
    applications: [{ subgraphs }],
  });

  test("ignores TailorDB tables in namespaces not visible to the current app", () => {
    const current = visibleConfig({ tailorDBServices: [], externalTailorDBNamespaces: ["shared"] });
    const sharedOwner = visibleConfig({
      tailorDBServices: [{ namespace: "shared", types: { User: {} } }],
      externalTailorDBNamespaces: [],
    });
    const unrelated = visibleConfig({
      tailorDBServices: [{ namespace: "analytics", types: { User: {} } }],
      externalTailorDBNamespaces: [],
    });

    const result = collectVisibleTailorDBTypeNamespaces(current, [current, sharedOwner, unrelated]);

    expect(result.get("User")).toEqual(new Set(["shared"]));
  });

  test("ignores resolvers in namespaces not visible to the current app", () => {
    const current = visibleConfig({ resolverServices: [] }, [
      { Type: "pipeline", Name: "shared-pipeline" },
    ]);
    const sharedOwner = visibleConfig(
      {
        resolverServices: [
          { namespace: "shared-pipeline", resolvers: { findUser: { name: "findUser" } } },
        ],
      },
      [{ Type: "pipeline", Name: "shared-pipeline" }],
    );
    const unrelated = visibleConfig(
      {
        resolverServices: [
          { namespace: "analytics-pipeline", resolvers: { findUser: { name: "findUser" } } },
        ],
      },
      [{ Type: "pipeline", Name: "analytics-pipeline" }],
    );

    const result = collectVisibleResolverNamespaces(current, [current, sharedOwner, unrelated]);

    expect(result.get("findUser")).toEqual(new Set(["shared-pipeline"]));
  });

  test("sees the resolver namespaces every application of the current config exposes", () => {
    const current: VisibleConfig = {
      application: { resolverServices: [] } as unknown as VisibleConfig["application"],
      applications: [
        { subgraphs: [{ Type: "pipeline", Name: "shop-pipeline" }] },
        { subgraphs: [{ Type: "pipeline", Name: "admin-pipeline" }] },
      ],
    };
    const peer = visibleConfig({
      resolverServices: [
        { namespace: "admin-pipeline", resolvers: { listUsers: { name: "listUsers" } } },
      ],
    });

    const result = collectVisibleResolverNamespaces(current, [current, peer]);

    expect(result.get("listUsers")).toEqual(new Set(["admin-pipeline"]));
  });

  test("collects IdP names declared by peer configs when the current app references them", () => {
    const current = visibleConfig({ idpServices: [] }, [{ Type: "idp", Name: "peer-idp" }]);
    const peer = visibleConfig({ idpServices: [{ name: "peer-idp" }] });

    const result = collectVisibleIdpNames(current, [current, peer]);

    expect(result.has("peer-idp")).toBe(true);
  });

  test("sees an IdP any application of the current config exposes", () => {
    const current: VisibleConfig = {
      application: { idpServices: [] } as unknown as VisibleConfig["application"],
      applications: [{ subgraphs: [] }, { subgraphs: [{ Type: "idp", Name: "peer-idp" }] }],
    };

    expect(collectVisibleIdpNames(current, [current]).has("peer-idp")).toBe(true);
  });

  test("collects IdPs owned by peer configs even when the current app declares none", () => {
    const current = visibleConfig({ idpServices: [] });
    const peer = visibleConfig({ idpServices: [{ name: "peer-idp" }] });

    const result = collectVisibleIdpNames(current, [current, peer]);

    expect(result.has("peer-idp")).toBe(true);
  });
});

describe("dropCrossDeploymentManagedDeletes", () => {
  test("drops stale deletes for resources claimed by another deployment", () => {
    const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
    const previousOwner = emptyPlanResults();
    previousOwner.tailorDB.changeSet.service.deletes.push({ name: "shared" } as never);
    previousOwner.tailorDB.changeSet.type.deletes.push({
      name: "User",
      request: { namespaceName: "shared" },
    });
    previousOwner.tailorDB.changeSet.gqlPermission.deletes.push({
      name: "User",
      request: { namespaceName: "shared" },
    });

    const nextOwner = emptyPlanResults();
    nextOwner.tailorDB.changeSet.service.updates.push({ name: "shared" } as never);
    nextOwner.tailorDB.changeSet.type.updates.push({
      name: "User",
      request: { namespaceName: "shared" },
    } as never);
    nextOwner.tailorDB.changeSet.gqlPermission.unchanged.push({
      name: "User",
      request: { namespaceName: "shared" },
    });

    dropCrossDeploymentManagedDeletes([
      plannedDeployment("previous", previousOwner),
      plannedDeployment("next", nextOwner),
    ]);

    expect(previousOwner.tailorDB.changeSet.service.deletes).toEqual([]);
    expect(previousOwner.tailorDB.changeSet.type.deletes).toEqual([]);
    expect(previousOwner.tailorDB.changeSet.gqlPermission.deletes).toEqual([]);
    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining("still managed by another config"),
    );
    debugSpy.mockRestore();
  });

  test("keeps deletes that are not claimed by another deployment", () => {
    const previousOwner = emptyPlanResults();
    previousOwner.tailorDB.changeSet.type.deletes.push({
      name: "User",
      request: { namespaceName: "old" },
    });

    const nextOwner = emptyPlanResults();
    nextOwner.tailorDB.changeSet.type.updates.push({
      name: "User",
      request: { namespaceName: "new" },
    } as never);

    dropCrossDeploymentManagedDeletes([
      plannedDeployment("previous", previousOwner),
      plannedDeployment("next", nextOwner),
    ]);

    expect(previousOwner.tailorDB.changeSet.type.deletes).toHaveLength(1);
  });

  test("drops nested deletes when another deployment claims the owning namespace", () => {
    const previousOwner = emptyPlanResults();
    previousOwner.tailorDB.changeSet.service.deletes.push({ name: "shared" } as never);
    previousOwner.tailorDB.changeSet.type.deletes.push({
      name: "User",
      request: { namespaceName: "shared" },
    });

    const nextOwner = emptyPlanResults();
    nextOwner.tailorDB.changeSet.service.unchanged.push({ name: "shared" });
    nextOwner.tailorDB.changeSet.type.unchanged.push({
      name: "User",
      request: { namespaceName: "shared" },
    });

    dropCrossDeploymentManagedDeletes([
      plannedDeployment("previous", previousOwner),
      plannedDeployment("next", nextOwner),
    ]);

    expect(previousOwner.tailorDB.changeSet.service.deletes).toEqual([]);
    expect(previousOwner.tailorDB.changeSet.type.deletes).toEqual([]);
  });

  test("mutates filtered delete arrays in place", () => {
    const previousOwner = emptyPlanResults();
    previousOwner.staticWebsite.changeSet.deletes.push({ name: "shared-site" } as never);
    const deletes = previousOwner.staticWebsite.changeSet.deletes;

    const nextOwner = emptyPlanResults();
    nextOwner.staticWebsite.changeSet.unchanged.push({ name: "shared-site" });

    dropCrossDeploymentManagedDeletes([
      plannedDeployment("previous", previousOwner),
      plannedDeployment("next", nextOwner),
    ]);

    expect(previousOwner.staticWebsite.changeSet.deletes).toBe(deletes);
    expect(previousOwner.staticWebsite.changeSet.deletes).toEqual([]);
    expect(previousOwner.staticWebsite.changeSet.lines()).toEqual([]);
  });

  test("drops workflow job function deletes claimed by another deployment", () => {
    const previousOwner = emptyPlanResults();
    previousOwner.workflow.jobFunctionDeletes.push({
      workspaceId: "ws",
      jobFunctionName: "shared-job",
    });
    const jobFunctionDeletes = previousOwner.workflow.jobFunctionDeletes;

    const nextOwner = emptyPlanResults();
    nextOwner.workflow.jobFunctionChanges.creates.push({
      name: "shared-job",
      request: { workspaceId: "ws", jobFunctionName: "shared-job" },
      metaRequest: { trn: "trn:v1:workspace:ws:workflow_job_function:shared-job" },
    });

    dropCrossDeploymentManagedDeletes([
      plannedDeployment("previous", previousOwner),
      plannedDeployment("next", nextOwner),
    ]);

    expect(previousOwner.workflow.jobFunctionDeletes).toBe(jobFunctionDeletes);
    expect(previousOwner.workflow.jobFunctionDeletes).toEqual([]);
  });

  test("drops workflow job function deletes claimed by another unchanged deployment", () => {
    const previousOwner = emptyPlanResults();
    previousOwner.workflow.jobFunctionDeletes.push(
      {
        workspaceId: "ws",
        jobFunctionName: "shared-job",
      },
      {
        workspaceId: "ws",
        jobFunctionName: "orphaned-job",
      },
    );

    const nextOwner = emptyPlanResults();
    nextOwner.workflow.jobFunctionChanges.unchanged.push({ name: "shared-job" });

    dropCrossDeploymentManagedDeletes([
      plannedDeployment("previous", previousOwner),
      plannedDeployment("next", nextOwner),
    ]);

    expect(previousOwner.workflow.jobFunctionDeletes).toEqual([
      {
        workspaceId: "ws",
        jobFunctionName: "orphaned-job",
      },
    ]);
  });

  test("drops workflow execution policy deletes claimed by another deployment", () => {
    const previousOwner = emptyPlanResults();
    previousOwner.workflowExecutionPolicy.changeSet.deletes.push({ name: "premium" } as never);
    const deletes = previousOwner.workflowExecutionPolicy.changeSet.deletes;

    const nextOwner = emptyPlanResults();
    nextOwner.workflowExecutionPolicy.changeSet.unchanged.push({ name: "premium" });

    dropCrossDeploymentManagedDeletes([
      plannedDeployment("previous", previousOwner),
      plannedDeployment("next", nextOwner),
    ]);

    expect(previousOwner.workflowExecutionPolicy.changeSet.deletes).toBe(deletes);
    expect(previousOwner.workflowExecutionPolicy.changeSet.deletes).toEqual([]);
  });

  test("drops an app delete claimed by another deployment that creates that app", () => {
    const previousOwner = emptyPlanResults();
    previousOwner.app.deletes.push({
      name: "shared-app",
      request: { workspaceId: "ws", applicationName: "shared-app" },
    });
    const appDeletes = previousOwner.app.deletes;

    const nextOwner = emptyPlanResults();
    nextOwner.app.creates.push({ name: "shared-app" } as never);

    dropCrossDeploymentManagedDeletes([
      plannedDeployment("previous", previousOwner),
      plannedDeployment("next", nextOwner),
    ]);

    expect(previousOwner.app.deletes).toBe(appDeletes);
    expect(previousOwner.app.deletes).toEqual([]);
  });

  test("drops an app delete claimed by another deployment that leaves that app unchanged", () => {
    const previousOwner = emptyPlanResults();
    previousOwner.app.deletes.push({
      name: "shared-app",
      request: { workspaceId: "ws", applicationName: "shared-app" },
    });

    const nextOwner = emptyPlanResults();
    nextOwner.app.unchanged.push({ name: "shared-app" } as never);

    dropCrossDeploymentManagedDeletes([
      plannedDeployment("previous", previousOwner),
      plannedDeployment("next", nextOwner),
    ]);

    expect(previousOwner.app.deletes).toEqual([]);
  });

  test("keeps an app delete not claimed by another deployment", () => {
    const previousOwner = emptyPlanResults();
    previousOwner.app.deletes.push({
      name: "old-app",
      request: { workspaceId: "ws", applicationName: "old-app" },
    });

    const nextOwner = emptyPlanResults();
    nextOwner.app.creates.push({ name: "different-app" } as never);

    dropCrossDeploymentManagedDeletes([
      plannedDeployment("previous", previousOwner),
      plannedDeployment("next", nextOwner),
    ]);

    expect(previousOwner.app.deletes).toHaveLength(1);
  });
});

describe("scheduleRenamedAppDeletes", () => {
  test("uses resource owners from all deployments before deleting renamed apps", () => {
    const renamedTarget = emptyPlanResults();
    renamedTarget.tailorDB.conflicts.push({
      resourceType: "tailordb.service",
      resourceLabel: "TailorDB namespace",
      resourceName: "shared",
      currentOwner: "old-app",
    });

    const peer = emptyPlanResults();
    peer.staticWebsite.resourceOwners.add("old-app");

    scheduleRenamedAppDeletes([
      plannedDeployment("new-app", renamedTarget),
      plannedDeployment("peer-app", peer),
    ]);

    expect(renamedTarget.app.deletes).toEqual([]);
  });

  test("deduplicates renamed app deletions across deployments", () => {
    const first = emptyPlanResults();
    first.tailorDB.conflicts.push({
      resourceType: "tailordb.service",
      resourceLabel: "TailorDB namespace",
      resourceName: "shared",
      currentOwner: "old-app",
    });
    const second = emptyPlanResults();
    second.pipeline.conflicts.push({
      resourceType: "pipeline.service",
      resourceLabel: "Resolver namespace",
      resourceName: "shared-pipeline",
      currentOwner: "old-app",
    });

    scheduleRenamedAppDeletes([
      plannedDeployment("new-app-a", first),
      plannedDeployment("new-app-b", second),
    ]);

    expect([...first.app.deletes, ...second.app.deletes].map((item) => item.name)).toEqual([
      "old-app",
    ]);
  });

  test("keeps every application a deployment plans", () => {
    const results = emptyPlanResults();
    results.tailorDB.conflicts.push({
      resourceType: "tailordb.service",
      resourceLabel: "TailorDB namespace",
      resourceName: "shared",
      currentOwner: "backoffice",
    });

    scheduleRenamedAppDeletes([
      {
        ...plannedDeployment("shop", results),
        applications: [
          { name: "shop", subgraphs: [], authNamespace: undefined, settings: {} },
          { name: "backoffice", subgraphs: [], authNamespace: undefined, settings: {} },
        ],
      },
    ]);

    expect(results.app.deletes).toEqual([]);
  });

  test("does not add a delete the application plan already carries under the same name", () => {
    const results = emptyPlanResults();
    results.tailorDB.conflicts.push({
      resourceType: "tailordb.service",
      resourceLabel: "TailorDB namespace",
      resourceName: "shared",
      currentOwner: "old-app",
    });
    const planned = { name: "old-app", request: { workspaceId: "ws", applicationName: "old-app" } };
    results.app.deletes.push(planned);

    scheduleRenamedAppDeletes([plannedDeployment("new-app", results)]);

    expect(results.app.deletes).toEqual([planned]);
  });
});

type ConfirmDeploymentPlansParams = CollectPendingConfirmationsParams &
  Omit<Parameters<typeof askConfirmations>[0], "confirmations">;

async function confirmDeploymentPlans(params: ConfirmDeploymentPlansParams): Promise<void> {
  await askConfirmations({ ...params, confirmations: collectPendingConfirmations(params) });
}

function pendingConfirmations(
  deployments: PlannedDeployment[],
  missingDependentApps?: CollectPendingConfirmationsParams["missingDependentApps"],
) {
  return collectPendingConfirmations({ deployments, missingDependentApps });
}

function printDeploymentPlans(
  confirmations: ReturnType<typeof collectPendingConfirmations>,
  opts?: DeploymentPlanOptions,
) {
  const texts = buildDeploymentPlans(confirmations, opts);
  printDeploymentPlanTexts(texts);
  return texts.plan;
}

function printPlan(results: PlanResults, opts: DeploymentPlanOptions | undefined) {
  return printDeploymentPlans(pendingConfirmations([plannedDeployment("app", results)]), opts);
}

describe("confirmDeploymentPlans", () => {
  const appDelete = (name: string) => ({
    name,
    request: { workspaceId: "ws", applicationName: name },
  });

  test.for([
    {
      listed: 'TailorDB table "Order"',
      addDelete: (results: PlanResults) =>
        results.tailorDB.changeSet.type.deletes.push({ name: "Order", request: {} }),
    },
    {
      listed: 'Application "my-app"',
      addDelete: (results: PlanResults) => results.app.deletes.push(appDelete("my-app")),
    },
    {
      listed: 'Workflow "approval" with 1 execution that has not ended',
      addDelete: (results: PlanResults) =>
        results.workflow.changeSet.deletes.push(workflowDelete("approval", 1)),
    },
    {
      listed: 'Workflow "approval" with an unknown number of executions that have not ended',
      addDelete: (results: PlanResults) =>
        results.workflow.changeSet.deletes.push(workflowDelete("approval", "unknown")),
    },
  ])("asks before deleting $listed", async ({ listed, addDelete }) => {
    using _logger = silenceLogger("warn", "success", "newline");
    using logSpy = vi.spyOn(logger, "log").mockImplementation(() => {});
    using confirm = vi.spyOn(prompt, "confirm").mockResolvedValue(true);
    const results = emptyPlanResults();
    addDelete(results);

    await confirmDeploymentPlans({
      deployments: [plannedDeployment("my-app", results)],
      yes: false,
    });

    expect(confirm).toHaveBeenCalledOnce();

    const plain = plainRedacted(logSpy.mock.calls.flat().join("\n"));
    expect(plain).toContain(listed);
  });

  test.for(["creates", "updates", "unchanged"] as const)(
    "does not ask before deleting the previous name of a renamed application the plan %s",
    async (kept) => {
      using _logger = silenceLogger("warn", "log", "success", "newline");
      using confirm = vi.spyOn(prompt, "confirm").mockResolvedValue(false);
      const results = emptyPlanResults();
      results.app[kept].push({ name: "new-app" } as never);
      results.app.deletes.push(appDelete("old-app"));

      await confirmDeploymentPlans({
        deployments: [plannedDeployment("new-app", results)],
        yes: false,
      });

      expect(confirm).not.toHaveBeenCalled();
    },
  );

  const DEFAULT_CANCEL_SUGGESTION = "Run again and confirm, or skip the confirmation with --yes.";
  const ownerConflict = (currentOwner: string) => ({
    resourceType: "tailordb.service" as const,
    resourceLabel: "TailorDB namespace",
    resourceName: "shared",
    currentOwner,
  });

  const confirmationWarnings: Array<{
    warning: string;
    question: string;
    yesLine: string;
    cancelled: { message: string; suggestion: string };
    plan: () => Pick<
      Parameters<typeof confirmDeploymentPlans>[0],
      "deployments" | "missingDependentApps"
    >;
  }> = [
    {
      warning:
        "TailorDB migration checkpoints and history IDs need to be updated before this deployment:",
      question:
        "Reset these migration checkpoints, align their history IDs, and continue with the deployment?",
      yesLine: "Resetting these migration checkpoints (--yes flag specified)...",
      cancelled: {
        message: "Apply cancelled: migration checkpoint reset was not confirmed.",
        suggestion: DEFAULT_CANCEL_SUGGESTION,
      },
      plan: () => {
        const results = emptyPlanResults();
        results.tailorDB.context.checkpointRepairs = [
          {
            namespace: "tailordb",
            from: 5,
            to: 0,
            fromHistoryId: null,
            toHistoryId: "htailordb",
          },
        ];
        return { deployments: [plannedDeployment("my-app", results)] };
      },
    },
    {
      warning: "Applications recorded as depending on this deploy are missing:",
      question: "Continue without them?",
      yesLine: "Continuing without them, which turns publishing off (--yes flag specified)...",
      cancelled: {
        message: "Apply cancelled: applications recorded as depending on this deploy are missing.",
        suggestion:
          "Add the missing configs to --config, or set publishEvents explicitly on the resources that should keep publishing.",
      },
      plan: () => ({
        deployments: [plannedDeployment("my-app", emptyPlanResults())],
        missingDependentApps: [
          {
            resource: 'TailorDB table "Order"',
            resourceType: "tailordb.type",
            namespace: "tailordb",
            name: "Order",
            scope: "resource",
            appId: "subscriber-id",
            reason: "subscribes",
          },
        ],
      }),
    },
    {
      warning: 'Application id was regenerated for "my-app":',
      question:
        'Re-tag these resources with the new id for "my-app"?\n(The app id recorded for this config was removed since the previous deploy, so a new one was generated)',
      yesLine: "Re-tagging resources with the new id (--yes flag specified)...",
      cancelled: {
        message: "Apply cancelled. Resources remain tagged with the previous id.",
        suggestion: DEFAULT_CANCEL_SUGGESTION,
      },
      plan: () => {
        const results = emptyPlanResults();
        results.tailorDB.conflicts.push(ownerConflict("my-app"));
        return {
          deployments: [
            plannedDeployment("my-app", results, {
              kind: "application",
              name: "my-app",
              id: "id-2",
            }),
          ],
        };
      },
    },
    {
      warning: 'No application id resolved for "my-app":',
      question:
        "Drop that id and manage these resources by name for \"my-app\"?\n(the config resolves without an 'id', so ownership falls back to the application name)",
      yesLine: "Managing these resources by name (--yes flag specified)...",
      cancelled: {
        message: "Apply cancelled. Resources remain tagged with their current id.",
        suggestion:
          "Restore the app id for this config (in .github/tailor.lock, or the config's 'id') to keep owning them by id, or run again and confirm to own them by name.",
      },
      plan: () => {
        const results = emptyPlanResults();
        results.tailorDB.conflicts.push(ownerConflict("my-app"));
        return { deployments: [plannedDeployment("my-app", results)] };
      },
    },
    {
      warning: "Application name mismatch detected:",
      question:
        'Update these resources to be managed by "my-app"?\n(Common when renaming your application)',
      yesLine: "Updating resources (--yes flag specified)...",
      cancelled: {
        message: "Apply cancelled. Resources remain managed by their current applications.",
        suggestion: DEFAULT_CANCEL_SUGGESTION,
      },
      plan: () => {
        const results = emptyPlanResults();
        results.tailorDB.conflicts.push(ownerConflict("old-app"));
        return { deployments: [plannedDeployment("my-app", results)] };
      },
    },
    {
      warning: "Existing resources not tracked by tailor were found:",
      question: 'Allow tailor to manage these resources for "my-app"?',
      yesLine: 'Adding to "my-app" (--yes flag specified)...',
      cancelled: {
        message: "Apply cancelled. Resources were left as they are.",
        suggestion: DEFAULT_CANCEL_SUGGESTION,
      },
      plan: () => {
        const results = emptyPlanResults();
        results.tailorDB.unmanaged.push({
          resourceType: "tailordb.service",
          resourceLabel: "TailorDB namespace",
          resourceName: "legacy",
        });
        return { deployments: [plannedDeployment("my-app", results)] };
      },
    },
    {
      warning: "The following resources will be deleted:",
      question: "Are you sure you want to delete these resources?",
      yesLine: "Deleting resources (--yes flag specified)...",
      cancelled: {
        message: "Apply cancelled. Resources will not be deleted.",
        suggestion: DEFAULT_CANCEL_SUGGESTION,
      },
      plan: () => {
        const results = emptyPlanResults();
        results.tailorDB.changeSet.type.deletes.push({ name: "Order", request: {} });
        return { deployments: [plannedDeployment("my-app", results)] };
      },
    },
    {
      warning: "Resources deployed by an application config were found:",
      question: "Move these resources under this workspace config's management?",
      yesLine: "Moving these resources under this workspace config (--yes flag specified)...",
      cancelled: {
        message: "Apply cancelled: the workspace config did not take over these resources.",
        suggestion: DEFAULT_CANCEL_SUGGESTION,
      },
      plan: () => {
        const results = emptyPlanResults();
        results.staticWebsite.takeovers.push(legacyStaticWebsite("update"));
        return {
          deployments: [plannedDeployment("my-workspace", results, { kind: "workspace" })],
        };
      },
    },
    {
      warning: "Resources deployed by an application config were found:",
      question: "Take over these resources and delete the ones listed as deleted?",
      yesLine:
        "Taking over these resources and deleting the ones listed as deleted (--yes flag specified)...",
      cancelled: {
        message: "Apply cancelled: the workspace config did not take over these resources.",
        suggestion: DEFAULT_CANCEL_SUGGESTION,
      },
      plan: () => {
        const results = emptyPlanResults();
        results.staticWebsite.changeSet.deletes.push({ name: "old-site" } as never);
        results.staticWebsite.takeovers.push(legacyStaticWebsite("delete"));
        return {
          deployments: [plannedDeployment("my-workspace", results, { kind: "workspace" })],
        };
      },
    },
  ];

  test.for(
    confirmationWarnings.flatMap((testCase) => [false, true].map((yes) => ({ ...testCase, yes }))),
  )(
    "dry-run warns '$warning' without confirming it (yes: $yes)",
    async ({ warning, plan, yes }) => {
      using _logger = silenceLogger("warn", "log", "success", "newline");
      using confirm = vi.spyOn(prompt, "confirm").mockResolvedValue(false);

      await confirmDeploymentPlans({ ...plan(), yes, dryRun: true });

      expect(confirm).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(warning);
      expect(
        [...vi.mocked(logger.warn).mock.calls, ...vi.mocked(logger.success).mock.calls]
          .flat()
          .join("\n"),
      ).not.toContain("--yes flag specified");
    },
  );

  test.for(confirmationWarnings)(
    "--yes reports going past '$warning' without prompting",
    async ({ plan, yesLine }) => {
      using _logger = silenceLogger("warn", "log", "success", "newline");
      using confirm = vi.spyOn(prompt, "confirm").mockResolvedValue(false);

      await confirmDeploymentPlans({ ...plan(), yes: true });

      expect(confirm).not.toHaveBeenCalled();
      expect(logger.success).toHaveBeenCalledExactlyOnceWith(yesLine, { mode: "plain" });
    },
  );

  test.for(confirmationWarnings)(
    "declining '$warning' cancels the deploy",
    async ({ plan, question, cancelled }) => {
      using _logger = silenceLogger("warn", "log", "success", "newline");
      using confirm = vi.spyOn(prompt, "confirm").mockResolvedValue(false);

      await expect(confirmDeploymentPlans({ ...plan(), yes: false })).rejects.toMatchObject({
        code: "DEPLOY_CANCELLED",
        ...cancelled,
      });
      expect(confirm).toHaveBeenCalledOnce();
      expect(plainRedacted(confirm.mock.calls[0]![0].message)).toBe(question);
    },
  );

  test.for(confirmationWarnings.filter(({ plan }) => !plan().missingDependentApps))(
    "does not repeat '$warning' for what the application already confirmed",
    async ({ warning, plan }) => {
      using _logger = silenceLogger("warn", "log", "success", "newline");
      using confirm = vi.spyOn(prompt, "confirm").mockResolvedValue(false);

      await confirmDeploymentPlans({
        deployments: plan().deployments,
        yes: false,
        confirmedDeployments: plan().deployments,
      });

      expect(confirm).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalledWith(warning);
    },
  );

  test("asks once about a resource the takeover deletes that is also an important deletion", async () => {
    using _logger = silenceLogger("warn", "success", "newline");
    using logSpy = vi.spyOn(logger, "log").mockImplementation(() => {});
    using confirm = vi.spyOn(prompt, "confirm").mockResolvedValue(true);
    const results = emptyPlanResults();
    results.staticWebsite.changeSet.deletes.push({ name: "old-site" } as never);
    results.staticWebsite.takeovers.push(legacyStaticWebsite("delete"));

    await confirmDeploymentPlans({
      deployments: [plannedDeployment("my-workspace", results, { kind: "workspace" })],
      yes: false,
    });

    expect(confirm).toHaveBeenCalledExactlyOnceWith({
      message: "Take over these resources and delete the ones listed as deleted?",
      default: false,
    });
    expect(logger.warn).toHaveBeenCalledWith(
      "Resources deployed by an application config were found:",
    );
    expect(logger.warn).not.toHaveBeenCalledWith("The following resources will be deleted:");
    expect(plainRedacted(logSpy.mock.calls.flat().join("\n"))).toContain(
      "Deleting these resources will permanently remove all associated data.",
    );
  });

  test.for([
    { label: "a workspace config asks", owner: { kind: "workspace" } as const, asked: true },
    { label: "a renamed application config does not ask", owner: undefined, asked: false },
  ])("deleting an application while keeping another: $label", async ({ owner, asked }) => {
    using _logger = silenceLogger("warn", "log", "success", "newline");
    using confirm = vi.spyOn(prompt, "confirm").mockResolvedValue(true);
    const results = emptyPlanResults();
    results.app.updates.push({ name: "shop" } as never);
    results.app.deletes.push({ name: "landing", request: {} });

    await confirmDeploymentPlans({
      deployments: [plannedDeployment("my-config", results, owner)],
      yes: false,
    });

    expect(confirm).toHaveBeenCalledTimes(asked ? 1 : 0);
  });

  test("still asks before deleting a table in a namespace the workspace config takes over", async () => {
    using _logger = silenceLogger("warn", "log", "success", "newline");
    using confirm = vi.spyOn(prompt, "confirm").mockResolvedValue(true);
    const results = emptyPlanResults();
    results.tailorDB.changeSet.type.deletes.push({
      name: "Order",
      request: { workspaceId: "ws", namespaceName: "main", tailordbTypeName: "Order" },
    });
    results.tailorDB.takeovers.push({
      resourceType: "tailordb.service",
      resourceLabel: "TailorDB namespace",
      resourceName: "main",
      action: "update",
      currentOwner: "shop",
    });

    await confirmDeploymentPlans({
      deployments: [plannedDeployment("my-workspace", results, { kind: "workspace" })],
      yes: false,
    });

    expect(confirm).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledWith("The following resources will be deleted:");
  });

  test.for([
    {
      parent: 'Secret Manager vault "old-vault" (application "shop")',
      children: [
        'Secret Manager secret "old-vault/DB_PASSWORD"',
        'Secret Manager secret "old-vault/API_KEY"',
      ],
      plan: (results: PlanResults) => {
        results.secretManager.vaultChangeSet.deletes.push({ name: "old-vault", workspaceId: "ws" });
        for (const secretName of ["DB_PASSWORD", "API_KEY"]) {
          results.secretManager.secretChangeSet.deletes.push({
            name: `old-vault/${secretName}`,
            secretName,
            workspaceId: "ws",
            vaultName: "old-vault",
          });
        }
        results.secretManager.takeovers.push({
          resourceType: "secret.vault",
          resourceLabel: "Secret Manager vault",
          resourceName: "old-vault",
          action: "delete",
          currentOwner: "shop",
        });
      },
    },
    {
      parent: 'TailorDB namespace "old-db" (application "shop")',
      children: ['TailorDB table "Order"', 'TailorDB table "Customer"'],
      plan: (results: PlanResults) => {
        results.tailorDB.changeSet.service.deletes.push({
          name: "old-db",
          request: { workspaceId: "ws", namespaceName: "old-db" },
        });
        for (const tailordbTypeName of ["Order", "Customer"]) {
          results.tailorDB.changeSet.type.deletes.push({
            name: tailordbTypeName,
            request: { workspaceId: "ws", namespaceName: "old-db", tailordbTypeName },
          });
        }
        results.tailorDB.takeovers.push({
          resourceType: "tailordb.service",
          resourceLabel: "TailorDB namespace",
          resourceName: "old-db",
          action: "delete",
          currentOwner: "shop",
        });
      },
    },
    {
      parent: 'Auth service "old-auth" (application "shop")',
      children: ['OAuth2 client "web"', 'OAuth2 client "mobile"'],
      plan: (results: PlanResults) => {
        results.auth.changeSet.service.deletes.push({
          name: "old-auth",
          request: { workspaceId: "ws", namespaceName: "old-auth" },
        });
        for (const name of ["web", "mobile"]) {
          results.auth.changeSet.oauth2Client.deletes.push({
            name,
            request: { workspaceId: "ws", namespaceName: "old-auth", name },
          });
        }
        results.auth.takeovers.push({
          resourceType: "auth.service",
          resourceLabel: "Auth service",
          resourceName: "old-auth",
          action: "delete",
          currentOwner: "shop",
        });
      },
    },
  ])(
    "asks once about $parent the takeover deletes, listing what goes with it",
    async ({ parent, children, plan }) => {
      using _logger = silenceLogger("warn", "success", "newline");
      using logSpy = vi.spyOn(logger, "log").mockImplementation(() => {});
      using confirm = vi.spyOn(prompt, "confirm").mockResolvedValue(true);
      const results = emptyPlanResults();
      plan(results);

      await confirmDeploymentPlans({
        deployments: [plannedDeployment("my-workspace", results, { kind: "workspace" })],
        yes: false,
      });

      expect(confirm).toHaveBeenCalledOnce();
      const lines = plainRedacted(logSpy.mock.calls.flat().join("\n")).split("\n");
      const parentLine = lines.findIndex((line) => line.includes(parent));
      expect(lines.slice(parentLine + 1, parentLine + 1 + children.length)).toEqual(
        children.map((child) => expect.stringContaining(child)),
      );
      expect(lines).toContain(
        "  Deleting these resources will permanently remove all associated data.",
      );
    },
  );

  test("asks about a conflict that only another application confirmed", async () => {
    using _logger = silenceLogger("warn", "log", "success", "newline");
    using confirm = vi.spyOn(prompt, "confirm").mockResolvedValue(true);
    const withConflict = () => {
      const results = emptyPlanResults();
      results.tailorDB.conflicts.push({
        resourceType: "tailordb.service",
        resourceLabel: "TailorDB namespace",
        resourceName: "shared",
        currentOwner: "old-app",
      });
      return results;
    };

    await confirmDeploymentPlans({
      deployments: [plannedDeployment("app-b", withConflict())],
      yes: false,
      confirmedDeployments: [plannedDeployment("app-a", withConflict())],
    });

    expect(confirm).toHaveBeenCalledOnce();
  });
});

describe("printDeploymentPlans for one config", () => {
  let outSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;

  aroundEach(async (runTest) => {
    outSpy = vi.spyOn(logger, "out").mockImplementation(() => {});
    logSpy = vi.spyOn(logger, "log").mockImplementation(() => {});
    await runTest();
    outSpy.mockRestore();
    logSpy.mockRestore();
  });

  test("routes dry-run output to stdout via logger.out", () => {
    printPlan(emptyPlanResults(), { dryRun: true });

    expect(outSpy).toHaveBeenCalledOnce();
    expect(logSpy).not.toHaveBeenCalled();
  });

  test("routes apply output to stderr via logger.log", () => {
    printPlan(emptyPlanResults(), { dryRun: false });

    expect(logSpy).toHaveBeenCalledOnce();
    expect(outSpy).not.toHaveBeenCalled();
  });

  test("includes unmanaged resources and skipped secrets in warnings", () => {
    const results = emptyPlanResults();
    results.tailorDB.unmanaged = [
      {
        resourceType: "tailordb.service",
        resourceLabel: "TailorDB namespace",
        resourceName: "legacy",
      },
      {
        resourceType: "tailordb.service",
        resourceLabel: "TailorDB namespace",
        resourceName: "shared",
        managedBy: "workspace",
      },
    ];
    results.secretManager.skippedSecrets = ["my-vault/DB_PASSWORD"];

    expect(printPlan(results, { dryRun: true }).warnings).toEqual([
      { type: "unmanaged", resourceType: "tailordb.service", name: "legacy" },
      {
        type: "unmanaged",
        resourceType: "tailordb.service",
        name: "shared",
        managedBy: "workspace",
      },
      { type: "skippedSecret", resourceType: "secret.secret", name: "my-vault/DB_PASSWORD" },
    ]);
  });

  test("includes owner conflicts in conflicts", () => {
    const results = emptyPlanResults();
    results.tailorDB.conflicts = [
      {
        resourceType: "tailordb.service",
        resourceLabel: "TailorDB namespace",
        resourceName: "tailordb",
        currentOwner: "other-app",
      },
    ];

    expect(printPlan(results, { dryRun: true }).conflicts).toEqual([
      { resourceType: "tailordb.service", name: "tailordb", currentOwner: "other-app" },
    ]);
  });

  test("lists the resources a workspace config takes over only when there are any", () => {
    const withoutTakeovers = printDeploymentPlans(
      pendingConfirmations([plannedDeployment("app", emptyPlanResults())]),
      { dryRun: true },
    );
    const workspace = emptyPlanResults();
    workspace.staticWebsite.takeovers.push(legacyStaticWebsite("update"));
    workspace.executor.takeovers.push({
      resourceType: "executor",
      resourceLabel: "Executor",
      resourceName: "old-sync",
      action: "delete",
    });
    const withTakeovers = printDeploymentPlans(
      pendingConfirmations([
        plannedDeployment("workspace", workspace, { kind: "workspace" }),
        plannedDeployment("app", emptyPlanResults()),
      ]),
      { dryRun: true },
    );

    expect(withoutTakeovers).not.toHaveProperty("takeovers");
    expect(withTakeovers.takeovers).toEqual([
      { resourceType: "staticwebsite", name: "old-site", action: "update", currentOwner: "shop" },
      { resourceType: "executor", name: "old-sync", action: "delete" },
    ]);
  });

  test("lists the migrations in progress of every config only when there are any", () => {
    const inProgress = {
      namespace: "tailordb",
      migrationNumber: 1,
      nextDeploy: "wait",
      message: "Migration tailordb/0001 is still running.",
    } as const;
    const resuming = emptyPlanResults();
    resuming.tailorDB.context.stepsInProgress = [inProgress];
    const idle = plannedDeployment("idle", emptyPlanResults());

    const plan = printDeploymentPlans(
      pendingConfirmations([idle, plannedDeployment("resuming", resuming)]),
      { dryRun: true },
    );

    expect(plan.inProgressMigrations).toEqual([inProgress]);
    expect(printDeploymentPlans(pendingConfirmations([idle]), { dryRun: true })).not.toHaveProperty(
      "inProgressMigrations",
    );
  });

  test("includes migration checkpoint repairs in the plan's changes and summary", () => {
    const results = emptyPlanResults();
    results.tailorDB.context.checkpointRepairs = [
      {
        namespace: "tailordb",
        from: 5,
        to: 0,
        fromHistoryId: null,
        toHistoryId: "htailordb",
      },
    ];

    const plan = printPlan(results, { dryRun: true });

    expect(plan.summary.update).toBe(1);
    expect(plan.changes).toContainEqual({
      action: "update",
      name: "migration checkpoint 0005 → 0000",
      labels: ["migrationCheckpoint"],
      namespace: "tailordb",
    });
  });

  test("includes migration checkpoint repairs in human dry-run output", () => {
    const results = emptyPlanResults();
    results.tailorDB.context.checkpointRepairs = [
      {
        namespace: "tailordb",
        from: 5,
        to: 0,
        fromHistoryId: null,
        toHistoryId: "htailordb",
      },
    ];

    printPlan(results, { dryRun: true });

    expect(String(outSpy.mock.calls[0]?.[0])).toContain("migration checkpoint 0005 → 0000");
  });

  test("lists workflow execution policy changes in the Workflow section of human output", () => {
    const results = emptyPlanResults();
    results.workflowExecutionPolicy.changeSet.updates.push({ name: "premium" } as never);
    results.workflowExecutionPolicy.changeSet.replaces.push({ name: "tenant-api" } as never);

    const { summary } = printPlan(results, { dryRun: true });

    const lines = String(outSpy.mock.calls[0]?.[0]).split("\n");
    const workflowSection = lines.slice(lines.findIndex((line) => line.includes("Workflow:")));
    expect(workflowSection).toContain(`  ${symbols.update} premium (executionPolicy)`);
    expect(workflowSection).toContain(`  ${symbols.replace} tenant-api (executionPolicy)`);
    expect(summary).toMatchObject({ create: 0, update: 1, delete: 0, replace: 1 });
  });

  test("lists workflow job function deletes in the Workflow section of human output", () => {
    const results = emptyPlanResults();
    results.workflow.jobFunctionDeletes.push({
      workspaceId: "ws",
      jobFunctionName: "orphaned-job",
    });

    printPlan(results, { dryRun: true });

    const lines = String(outSpy.mock.calls[0]?.[0]).split("\n");
    const workflowSection = lines.slice(lines.findIndex((line) => line.includes("Workflow:")));
    expect(workflowSection).toContain(`  ${symbols.delete} orphaned-job (jobFunction)`);
  });

  test.each([
    ...[...plannedDeleteLists(emptyPlanResults()).keys()].map((path) => ({
      path,
      action: "delete" as const,
    })),
    ...[...plannedChangeSets(emptyPlanResults()).keys()].flatMap((path) =>
      (["create", "update"] as const).map((action) => ({ path, action })),
    ),
  ])(
    "reports a planned $action from $path in the text plan, the summary, and the changes",
    ({ path, action }) => {
      const results = emptyPlanResults();
      const list =
        action === "delete"
          ? plannedDeleteLists(results).get(path)
          : plannedChangeSets(results).get(path)?.[`${action}s`];
      list!.push(PLANNED_ITEM);

      const plan = printPlan(results, { dryRun: true });

      expect(String(outSpy.mock.calls[0]?.[0])).toContain(` ${PLANNED_ITEM.name}`);
      expect(plan.summary).toMatchObject({
        create: 0,
        update: 0,
        delete: 0,
        replace: 0,
        [action]: 1,
      });
      expect(plan.changes).toContainEqual(
        expect.objectContaining({ action, name: PLANNED_ITEM.name }),
      );
    },
  );

  test("reports an OAuth2 client replacement under its Auth service", () => {
    const results = emptyPlanResults();
    results.auth.changeSet.oauth2Client.replaces.push({
      name: "web",
      deleteRequest: { workspaceId: "ws", namespaceName: "main-auth", name: "web" },
      createRequest: {
        workspaceId: "ws",
        namespaceName: "main-auth",
        oauth2Client: { name: "web" },
      },
    });

    expect(printPlan(results, { dryRun: true }).changes).toContainEqual({
      action: "replace",
      name: "web",
      labels: ["oauth2Client"],
      namespace: "main-auth",
    });
  });

  test("reports unmanaged resources and owner conflicts of every plan kind", () => {
    const results = emptyPlanResults();
    const kinds = Object.keys(results) as Array<keyof PlanResults>;
    const resourceTypes: Record<keyof PlanResults, ManagedResourceType> = {
      aiGateway: "aigateway",
      app: "application",
      auth: "auth.service",
      executor: "executor",
      functionRegistry: "function_registry",
      idp: "idp.service",
      pipeline: "pipeline.service",
      secretManager: "secret.vault",
      staticWebsite: "staticwebsite",
      tailorDB: "tailordb.service",
      tailorDBReplication: "tailordb.replication",
      workflow: "workflow",
      workflowExecutionPolicy: "workflow_job_function_execution_policy",
    };
    for (const kind of kinds) {
      results[kind].unmanaged = [
        {
          resourceType: resourceTypes[kind],
          resourceLabel: `${kind} label`,
          resourceName: `unmanaged-${kind}`,
        },
      ];
      results[kind].conflicts = [
        {
          resourceType: resourceTypes[kind],
          resourceLabel: `${kind} label`,
          resourceName: `conflict-${kind}`,
          currentOwner: "other-app",
        },
      ];
    }

    const plan = printPlan(results, { dryRun: true });
    const human = String(outSpy.mock.calls[0]?.[0]);

    expect(plan.warnings).toEqual(
      kinds.map((kind) => ({
        type: "unmanaged",
        resourceType: resourceTypes[kind],
        name: `unmanaged-${kind}`,
      })),
    );
    expect(plan.conflicts).toEqual(
      kinds.map((kind) => ({
        resourceType: resourceTypes[kind],
        name: `conflict-${kind}`,
        currentOwner: "other-app",
      })),
    );
    for (const kind of kinds) {
      expect(human).toContain(`${kind} label`);
      expect(human).toContain(`"unmanaged-${kind}"`);
      expect(human).toContain(`"conflict-${kind}"`);
    }
  });

  test("marks updates forced by the SDK version in human output and summary", () => {
    const results = emptyPlanResults();
    results.tailorDB.changeSet.service.updates.push({
      name: "tailordb",
      forcedBySdkVersion: true,
    } as never);
    results.tailorDB.changeSet.type.updates.push({
      name: "Customer",
      request: { namespaceName: "tailordb" },
      forcedBySdkVersion: true,
    } as never);
    results.tailorDB.changeSet.type.updates.push({
      name: "Order",
      request: { namespaceName: "tailordb" },
    } as never);
    results.staticWebsite.changeSet.updates.push({
      name: "my-site",
      forcedBySdkVersion: true,
    } as never);

    const { summary } = printPlan(results, { dryRun: true });

    const lines = String(outSpy.mock.calls[0]?.[0]).split("\n");
    expect(lines.find((line) => line.includes("tailordb"))).toContain("[forced by SDK version]");
    expect(lines.find((line) => line.includes("Customer"))).toContain("[forced by SDK version]");
    expect(lines.find((line) => line.includes("Order"))).not.toContain("forced by SDK version");
    expect(lines.find((line) => line.includes("my-site"))).toContain("[forced by SDK version]");
    expect(lines).toContain(
      "Plan: 0 to create, 4 to update (3 forced by SDK version), 0 to delete",
    );
    expect(summary.forcedBySdkVersion).toBe(3);
  });

  test("marks updates forced by the SDK version in the plan's changes and summary", () => {
    const results = emptyPlanResults();
    results.tailorDB.changeSet.service.updates.push({
      name: "tailordb",
      forcedBySdkVersion: true,
    } as never);
    results.aiGateway.changeSet.updates.push({ name: "my-gateway" } as never);

    const payload = printPlan(results, { dryRun: true });
    expect(payload.summary).toMatchObject({ update: 2, forcedBySdkVersion: 1, labelRefreshes: 0 });
    expect(payload.changes).toContainEqual({
      action: "update",
      name: "tailordb",
      labels: ["tailorDB"],
      namespace: undefined,
      forcedBySdkVersion: true,
    });
    const gatewayChange = payload.changes.find((change) => change.name === "my-gateway");
    expect(gatewayChange).toBeDefined();
    expect(gatewayChange).not.toHaveProperty("forcedBySdkVersion");
  });

  test.each<{
    name: string;
    table: UpdateAnnotation;
    permission?: UpdateAnnotation;
    expected: UpdateAnnotation;
  }>([
    {
      name: "a forced table with a changed gqlPermission",
      table: { forcedBySdkVersion: true },
      permission: {},
      expected: {},
    },
    {
      name: "a forced table with a forced gqlPermission",
      table: { forcedBySdkVersion: true },
      permission: { forcedBySdkVersion: true },
      expected: { forcedBySdkVersion: true },
    },
    { name: "a changed table", table: {}, expected: {} },
    {
      name: "a table that leaves maintenance mode",
      table: { leavesMaintenanceMode: true },
      expected: { leavesMaintenanceMode: true },
    },
    {
      name: "a table that leaves maintenance mode with a changed gqlPermission",
      table: { leavesMaintenanceMode: true },
      permission: {},
      expected: {},
    },
    {
      name: "a table that leaves maintenance mode with a forced gqlPermission",
      table: { leavesMaintenanceMode: true },
      permission: { forcedBySdkVersion: true },
      expected: { leavesMaintenanceMode: true },
    },
  ])("prints $name as one entry marked $expected", ({ table, permission, expected }) => {
    const results = emptyPlanResults();
    const customer = { name: "Customer", request: { namespaceName: "tailordb" } };
    results.tailorDB.changeSet.type.updates.push({ ...customer, ...table } as never);
    if (permission) {
      results.tailorDB.changeSet.gqlPermission.updates.push({
        ...customer,
        ...permission,
      } as never);
    }

    const { changes, summary } = printPlan(results, { dryRun: true });

    expect(changes).toEqual([
      {
        action: "update",
        name: "Customer",
        labels: permission ? ["table", "gqlPermission"] : ["table"],
        namespace: "tailordb",
        ...expected,
      },
    ]);
    expect(summary).toMatchObject({
      update: 1,
      forcedBySdkVersion: expected.forcedBySdkVersion ? 1 : 0,
    });
    const lines = String(outSpy.mock.calls[0]?.[0]).split("\n");
    expect(
      lines.find((line) => line.includes("Customer"))?.includes("[leaves maintenance mode]"),
    ).toBe(expected.leavesMaintenanceMode ?? false);
  });

  test("keeps a gqlPermission-only update's forced marker", () => {
    const results = emptyPlanResults();
    results.tailorDB.changeSet.gqlPermission.updates.push({
      name: "Customer",
      request: { namespaceName: "tailordb" },
      forcedBySdkVersion: true,
    } as never);

    expect(printPlan(results, { dryRun: true }).changes).toEqual([
      expect.objectContaining({ labels: ["gqlPermission"], forcedBySdkVersion: true }),
    ]);
  });

  test("marks a forced service update that has no child entries", () => {
    const results = emptyPlanResults();
    results.pipeline.changeSet.service.updates.push({
      name: "my-pipeline",
      forcedBySdkVersion: true,
    } as never);

    printPlan(results, { dryRun: true });

    const lines = String(outSpy.mock.calls[0]?.[0]).split("\n");
    expect(lines.find((line) => line.includes("my-pipeline"))).toContain("[forced by SDK version]");
  });

  test("keeps the forced marker on plain change-set entries in the plan's changes", () => {
    const results = emptyPlanResults();
    results.staticWebsite.changeSet.updates.push({
      name: "my-site",
      forcedBySdkVersion: true,
    } as never);
    results.idp.changeSet.client.updates.push({
      name: "my-client",
      namespaceName: "my-idp",
      forcedBySdkVersion: true,
    } as never);

    const payload = printPlan(results, { dryRun: true });
    expect(payload.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "my-site", forcedBySdkVersion: true }),
        expect.objectContaining({ name: "my-client", forcedBySdkVersion: true }),
      ]),
    );
    expect(payload.summary).toMatchObject({ update: 2, forcedBySdkVersion: 2, labelRefreshes: 0 });
  });

  test("does not emit JSON for apply --json; still prints plan to stderr", () => {
    using _json = jsonMode();

    printPlan(emptyPlanResults(), { dryRun: false });

    expect(outSpy).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledOnce();
  });
});

describe("printDeploymentPlans", () => {
  test("a plan of several configs lists what one of them keeps", () => {
    using _logger = silenceLogger("out");
    const kept = [{ resourceType: "secret.vault", name: "external" }] as const;

    const plan = printDeploymentPlans(
      pendingConfirmations([
        { ...plannedDeployment("buyer", emptyPlanResults()), kept: [...kept] },
        plannedDeployment("supplier", emptyPlanResults()),
      ]),
      { dryRun: true },
    );

    expect(plan.kept).toEqual(kept);
  });

  test("returns one aggregate plan for a multi-config dry run", () => {
    using _logger = silenceLogger("out");

    const first = emptyPlanResults();
    first.staticWebsite.changeSet.creates.push({ name: "buyer-site" } as never);
    const second = emptyPlanResults();
    second.aiGateway.changeSet.creates.push({ name: "supplier-gateway" } as never);

    const payload = printDeploymentPlans(
      pendingConfirmations([
        plannedDeployment("buyer", first),
        plannedDeployment("supplier", second),
      ]),
      { dryRun: true },
    );

    expect(payload.summary.create).toBe(2);
    expect(payload.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "create", name: "buyer-site" }),
        expect.objectContaining({ action: "create", name: "supplier-gateway" }),
      ]),
    );
    expect(payload.warnings).toEqual([]);
    expect(payload.conflicts).toEqual([]);
    expect(payload.confirmations).toEqual([]);
  });

  test("sums updates forced by the SDK version across configs", () => {
    using _logger = silenceLogger("out");

    const first = emptyPlanResults();
    first.staticWebsite.changeSet.updates.push({
      name: "buyer-site",
      forcedBySdkVersion: true,
    } as never);
    const second = emptyPlanResults();
    second.aiGateway.changeSet.updates.push({
      name: "supplier-gateway",
      forcedBySdkVersion: true,
    } as never);

    const { summary } = printDeploymentPlans(
      pendingConfirmations([
        plannedDeployment("buyer", first),
        plannedDeployment("supplier", second),
      ]),
      { dryRun: true },
    );

    expect(summary).toMatchObject({ update: 2, forcedBySdkVersion: 2, labelRefreshes: 0 });
  });

  test("lists missing dependent applications in warnings, with scope only for a workflow's jobs", () => {
    using _logger = silenceLogger("out");
    const appId = "0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b81";

    const { warnings } = printDeploymentPlans(
      pendingConfirmations(
        [plannedDeployment("supplier", emptyPlanResults())],
        [
          {
            resource: 'TailorDB table "Order"',
            resourceType: "tailordb.type",
            namespace: "db",
            name: "Order",
            scope: "resource",
            appId,
            reason: "publish-events",
          },
          {
            resource: 'Jobs of workflow "nightly"',
            resourceType: "workflow",
            name: "nightly",
            scope: "jobs",
            appId,
            reason: "publish-events",
          },
        ],
      ),
      { dryRun: true },
    );

    expect(warnings).toEqual([
      {
        type: "missingDependentApp",
        resourceType: "tailordb.type",
        namespace: "db",
        name: "Order",
        appId,
        reason: "publish-events",
      },
      {
        type: "missingDependentApp",
        resourceType: "workflow",
        name: "nightly",
        scope: "jobs",
        appId,
        reason: "publish-events",
      },
    ]);
  });

  const MISSING_APP_ID = "0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b81";
  const missingOrderSubscriber = {
    resource: 'TailorDB table "Order"',
    resourceType: "tailordb.type" as const,
    namespace: "db",
    name: "Order",
    scope: "resource" as const,
    appId: MISSING_APP_ID,
    reason: "publish-events",
  };

  function resultsNeedingConfirmation(): PlanResults {
    const results = emptyPlanResults();
    results.tailorDB.context.checkpointRepairs = [
      { namespace: "main", from: 5, to: 0, fromHistoryId: null, toHistoryId: "hmain" },
    ];
    results.tailorDB.conflicts.push({
      resourceType: "tailordb.service",
      resourceLabel: "TailorDB namespace",
      resourceName: "shared",
      currentOwner: "old-app",
    });
    results.tailorDB.unmanaged.push({
      resourceType: "tailordb.service",
      resourceLabel: "TailorDB namespace",
      resourceName: "shared-db",
      managedBy: "workspace",
    });
    results.staticWebsite.unmanaged.push({
      resourceType: "staticwebsite",
      resourceLabel: "StaticWebsite",
      resourceName: "legacy-site",
    });
    results.tailorDB.changeSet.type.deletes.push({
      name: "Item",
      request: { workspaceId: "ws", namespaceName: "main", tailordbTypeName: "Item" },
    });
    results.auth.changeSet.oauth2Client.replaces.push({
      name: "web",
      deleteRequest: { workspaceId: "ws", namespaceName: "main-auth", name: "web" },
      createRequest: {
        workspaceId: "ws",
        namespaceName: "main-auth",
        oauth2Client: { name: "web" },
      },
    });
    results.tailorDBReplication.changeSet.replication.replaces.push({
      name: "warehouse",
    } as never);
    results.workflow.changeSet.deletes.push(
      workflowDelete("approval", 2),
      workflowDelete("finished", 0),
    );
    return results;
  }

  function workspaceTakeovers(): PlanResults {
    const results = emptyPlanResults();
    results.tailorDB.changeSet.service.deletes.push({
      name: "old-db",
      request: { workspaceId: "ws", namespaceName: "old-db" },
    });
    for (const tailordbTypeName of ["Order", "Customer"]) {
      results.tailorDB.changeSet.type.deletes.push({
        name: tailordbTypeName,
        request: { workspaceId: "ws", namespaceName: "old-db", tailordbTypeName },
      });
    }
    results.tailorDB.changeSet.type.deletes.push({
      name: "Legacy",
      request: { workspaceId: "ws", namespaceName: "main", tailordbTypeName: "Legacy" },
    });
    const namespace = {
      resourceType: "tailordb.service" as const,
      resourceLabel: "TailorDB namespace",
    };
    results.tailorDB.takeovers.push(
      { ...namespace, resourceName: "old-db", action: "delete", currentOwner: "shop" },
      { ...namespace, resourceName: "main", action: "update", currentOwner: "shop" },
    );
    results.staticWebsite.takeovers.push(legacyStaticWebsite("update"));
    results.staticWebsite.changeSet.deletes.push({ name: "gone" } as never);
    results.staticWebsite.changeSet.deletes.push({ name: "other" } as never);
    results.staticWebsite.takeovers.push({
      ...legacyStaticWebsite("delete"),
      resourceName: "gone",
    });
    const executor = { resourceType: "executor" as const, resourceLabel: "Executor" };
    results.executor.takeovers.push(
      { ...executor, resourceName: "old-sync", action: "delete" },
      { ...executor, resourceName: "kept-sync", action: "update" },
    );
    results.secretManager.vaultChangeSet.deletes.push({ name: "gone", workspaceId: "ws" });
    results.workflow.changeSet.deletes.push(workflowDelete("old-approval", 2));
    results.workflow.takeovers.push({
      resourceType: "workflow",
      resourceLabel: "Workflow",
      resourceName: "old-approval",
      action: "delete",
      currentOwner: "shop",
    });
    return results;
  }

  function stdoutLines(calls: unknown[][]): string[] {
    return plainRedacted(calls.map(([text]) => String(text)).join("\n")).split("\n");
  }

  test("lists what applying would ask to confirm in a dry run's confirmations", () => {
    using _logger = silenceLogger("out");

    const { confirmations } = printDeploymentPlans(
      pendingConfirmations(
        [plannedDeployment("my-app", resultsNeedingConfirmation())],
        [missingOrderSubscriber],
      ),
      { dryRun: true },
    );

    expect(confirmations).toStrictEqual([
      {
        type: "migrationCheckpointReset",
        resourceType: "tailordb.service",
        name: "main",
        from: 5,
        to: 0,
      },
      {
        type: "ownerConflict",
        resourceType: "tailordb.service",
        name: "shared",
        currentOwner: "old-app",
      },
      {
        type: "unmanaged",
        resourceType: "tailordb.service",
        name: "shared-db",
        managedBy: "workspace",
      },
      { type: "unmanaged", resourceType: "staticwebsite", name: "legacy-site" },
      { type: "replace", resourceType: "auth.oauth2_client", name: "web", namespace: "main-auth" },
      { type: "replace", resourceType: "tailordb.replication", name: "warehouse" },
      { type: "delete", resourceType: "tailordb.type", name: "Item", namespace: "main" },
      { type: "delete", resourceType: "workflow", name: "approval", openExecutions: 2 },
      {
        type: "missingDependentApp",
        resourceType: "tailordb.type",
        namespace: "db",
        name: "Order",
        appId: MISSING_APP_ID,
        reason: "publish-events",
      },
    ]);
  });

  test("lists what applying would ask to confirm in the dry-run plan on stdout", () => {
    using outSpy = vi.spyOn(logger, "out").mockImplementation(() => {});
    using logSpy = vi.spyOn(logger, "log").mockImplementation(() => {});

    printDeploymentPlans(
      pendingConfirmations(
        [plannedDeployment("my-app", resultsNeedingConfirmation())],
        [missingOrderSubscriber],
      ),
      { dryRun: true },
    );

    expect(logSpy).not.toHaveBeenCalled();
    const lines = stdoutLines(outSpy.mock.calls);
    const headings = lines.flatMap((line, index) =>
      line === "Confirmation required on apply:" ? [index] : [],
    );
    expect(headings).toHaveLength(2);
    const [inPlan, afterPlans] = headings as [number, number];
    expect(lines.slice(inPlan + 1, inPlan + 9)).toEqual([
      '  ! TailorDB namespace "main" — migration checkpoint reset 0005 → 0000',
      '  ! TailorDB namespace "shared" — owned by "old-app"',
      '  ! TailorDB namespace "shared-db" — managed by a workspace config',
      '  ! StaticWebsite "legacy-site" — not tracked by tailor',
      '  ! OAuth2 client (client type change) "web" — deleted and recreated',
      '  ! TailorDB replication (replaced, which rewrites all its tables) "warehouse" — deleted and recreated',
      '  ! TailorDB table "Item" — deleted',
      '  ! Workflow "approval" — deleted with 2 executions that have not ended',
    ]);
    expect(lines[inPlan + 9]).toMatch(/^Plan: /);
    expect(lines.slice(afterPlans + 1)).toEqual([
      `  ! TailorDB table "Order" — application id ${MISSING_APP_ID} that depends on it is missing (publish-events)`,
    ]);
  });

  test("lists each config's confirmations in that config's plan", () => {
    using outSpy = vi.spyOn(logger, "out").mockImplementation(() => {});
    const unmanagedSite = (resourceName: string) => {
      const results = emptyPlanResults();
      results.staticWebsite.unmanaged.push({
        resourceType: "staticwebsite",
        resourceLabel: "StaticWebsite",
        resourceName,
      });
      return results;
    };

    printDeploymentPlans(
      pendingConfirmations([
        plannedDeployment("app-a", unmanagedSite("site-a")),
        plannedDeployment("app-b", unmanagedSite("site-b")),
      ]),
      { dryRun: true },
    );

    const lines = stdoutLines(outSpy.mock.calls).filter(
      (line) => line.includes("!") || line.startsWith("Plan: "),
    );
    expect(lines).toEqual([
      '  ! StaticWebsite "site-a" — not tracked by tailor',
      expect.stringMatching(/^Plan: /),
      '  ! StaticWebsite "site-b" — not tracked by tailor',
      expect.stringMatching(/^Plan: /),
    ]);
  });

  test("lists a resource a workspace config takes over and deletes once, with what goes with it", () => {
    using outSpy = vi.spyOn(logger, "out").mockImplementation(() => {});
    const confirmations = pendingConfirmations([
      plannedDeployment("my-workspace", workspaceTakeovers(), { kind: "workspace" }),
    ]);

    const plan = printDeploymentPlans(confirmations, { dryRun: true });
    const lines = stdoutLines(outSpy.mock.calls);

    const heading = lines.indexOf("Confirmation required on apply:");
    expect(lines.slice(heading + 1, heading + 13)).toEqual([
      '  ! TailorDB namespace "old-db" — deleted (deployed by "shop")',
      '    - TailorDB table "Order"',
      '    - TailorDB table "Customer"',
      '  ! TailorDB namespace "main" — taken over from "shop"',
      '  ! StaticWebsite "old-site" — taken over from "shop"',
      '  ! StaticWebsite "gone" — deleted (deployed by "shop")',
      '  ! Executor "old-sync" — deleted',
      '  ! Executor "kept-sync" — taken over',
      '  ! Workflow "old-approval" — deleted with 2 executions that have not ended (deployed by "shop")',
      '  ! Secret Manager vault "gone" — deleted',
      '  ! StaticWebsite "other" — deleted',
      '  ! TailorDB table "Legacy" — deleted',
    ]);
    expect(lines[heading + 13]).toMatch(/^Plan: /);
    expect(plan.confirmations).toStrictEqual([
      {
        type: "takeover",
        resourceType: "tailordb.service",
        name: "old-db",
        action: "delete",
        currentOwner: "shop",
      },
      { type: "delete", resourceType: "tailordb.type", name: "Order", namespace: "old-db" },
      { type: "delete", resourceType: "tailordb.type", name: "Customer", namespace: "old-db" },
      {
        type: "takeover",
        resourceType: "tailordb.service",
        name: "main",
        action: "update",
        currentOwner: "shop",
      },
      {
        type: "takeover",
        resourceType: "staticwebsite",
        name: "old-site",
        action: "update",
        currentOwner: "shop",
      },
      {
        type: "takeover",
        resourceType: "staticwebsite",
        name: "gone",
        action: "delete",
        currentOwner: "shop",
      },
      { type: "takeover", resourceType: "executor", name: "old-sync", action: "delete" },
      { type: "takeover", resourceType: "executor", name: "kept-sync", action: "update" },
      {
        type: "takeover",
        resourceType: "workflow",
        name: "old-approval",
        action: "delete",
        currentOwner: "shop",
        openExecutions: 2,
      },
      { type: "delete", resourceType: "secret.vault", name: "gone" },
      { type: "delete", resourceType: "staticwebsite", name: "other" },
      { type: "delete", resourceType: "tailordb.type", name: "Legacy", namespace: "main" },
    ]);
  });

  test.for([{ dryRun: false }, {}])(
    "leaves the confirmations out of the plan an apply prints, since it asks for them next (%o)",
    (opts) => {
      using outSpy = vi.spyOn(logger, "out").mockImplementation(() => {});
      using logSpy = vi.spyOn(logger, "log").mockImplementation(() => {});

      printDeploymentPlans(
        pendingConfirmations(
          [plannedDeployment("my-workspace", workspaceTakeovers(), { kind: "workspace" })],
          [missingOrderSubscriber],
        ),
        opts,
      );

      expect(outSpy).not.toHaveBeenCalled();
      const plain = plainRedacted(logSpy.mock.calls.flat().join("\n"));
      expect(plain).not.toContain("Confirmation required on apply");
      expect(plain).not.toContain('"old-site"');
    },
  );
});

type FakeBundledScripts = {
  configDir?: string;
  appName?: string | undefined;
  resolvers?: Record<string, string>;
  executors?: Record<string, string>;
  workflowJobs?: Record<string, string>;
  authHooks?: Record<string, string>;
  httpAdapters?: { inputs: Record<string, string>; outputs?: Record<string, string> };
  executorNames?: string[];
  staticWebsiteNames?: string[];
  tailorDBNamespaces?: string[];
  authNamespace?: string;
  authConnectionNames?: string[];
  idpNames?: string[];
  resolverNamespaces?: string[];
  aiGatewayNames?: string[];
  vaultNames?: string[];
  workflowNames?: string[];
  executionPolicyNames?: string[];
  replicationNames?: string[];
  replicationDestinations?: Array<{ name: string; bigquery: { project: string; dataset: string } }>;
};

let fakeTargetSequence = 0;

function fakeConfigPath(configDir: string): string {
  return path.join(process.cwd(), configDir, "tailor.config.ts");
}

function fakeTarget(
  bundles: FakeBundledScripts,
): Parameters<typeof assertUniqueGlobalResourceNames>[0][number] {
  fakeTargetSequence += 1;
  const executorNames = bundles.executorNames ?? Object.keys(bundles.executors ?? {});
  const resolverNames = Object.keys(bundles.resolvers ?? {});
  const appName = bundles.appName ?? `fake-app-${fakeTargetSequence}`;
  const configPath = fakeConfigPath(bundles.configDir ?? `apps/fake-app-${fakeTargetSequence}`);
  return {
    source: {
      kind: "config",
      config: { name: appName, path: configPath },
      application: { name: appName },
    },
    envOverrides: { resolver: {}, auth: {} },
    owner: { kind: "application", name: appName, id: undefined },
    applications: [
      { name: appName, subgraphs: [], authNamespace: bundles.authNamespace, settings: {} },
    ],
    application: {
      name: appName,
      executorService: {
        executors: Object.fromEntries(executorNames.map((name) => [`/${name}.ts`, { name }])),
      },
      workflowService: {
        workflows: Object.fromEntries(
          (bundles.workflowNames ?? []).map((name, index) => [`/workflow-${index}.ts`, { name }]),
        ),
      },
      staticWebsiteServices: (bundles.staticWebsiteNames ?? []).map((name) => ({ name })),
      dbReplicationDestinations: bundles.replicationDestinations ?? [],
      dbReplications: (bundles.replicationNames ?? []).map((name) => ({ name })),
      tailorDBServices: (bundles.tailorDBNamespaces ?? []).map((namespace) => ({ namespace })),
      authServices: bundles.authNamespace
        ? [
            {
              config: { name: bundles.authNamespace },
              connections: Object.fromEntries(
                (bundles.authConnectionNames ?? []).map((name) => [name, {}]),
              ),
            },
          ]
        : [],
      idpServices: (bundles.idpNames ?? []).map((name) => ({ name })),
      resolverServices: (bundles.resolverNamespaces ?? []).map((namespace) => ({
        namespace,
        resolvers: Object.fromEntries(resolverNames.map((name) => [name, { name }])),
      })),
      aiGatewayServices: (bundles.aiGatewayNames ?? []).map((name) => ({ name })),
      secrets: (bundles.vaultNames ?? []).map((vaultName) => ({ vaultName })),
    },
    config: {
      path: configPath,
      workflow: {
        executionPolicies: Object.fromEntries(
          (bundles.executionPolicyNames ?? []).map((name) => [name, { name }]),
        ),
      },
    },
    bundledScripts: {
      resolvers: new Map(Object.entries(bundles.resolvers ?? {})),
      executors: new Map(Object.entries(bundles.executors ?? {})),
      workflowJobs: new Map(Object.entries(bundles.workflowJobs ?? {})),
      authHooks: new Map(Object.entries(bundles.authHooks ?? {})),
    },
    httpAdapterBuildResult: bundles.httpAdapters && {
      bundledInputs: new Map(Object.entries(bundles.httpAdapters.inputs)),
      bundledOutputs: new Map(Object.entries(bundles.httpAdapters.outputs ?? {})),
    },
  } as unknown as Parameters<typeof assertUniqueGlobalResourceNames>[0][number];
}

describe("multi-config deployment orchestration", () => {
  test("forwards client, workspaceId, and expectedLocalStaticWebsiteNames to every config build", async () => {
    const client = mockOperatorClient({});
    const expectedLocalStaticWebsiteNames = new Set(["buyer-site"]);
    const received: unknown[] = [];

    await buildDeploymentTargets({
      configPaths: ["buyer/tailor.config.ts"],
      dryRun: false,
      buildOnly: false,
      noCache: false,
      cacheDir: "cache",
      client,
      workspaceId: "workspace-id",
      expectedLocalStaticWebsiteNames,
      buildTarget: async (params) => {
        received.push(params.client, params.workspaceId, params.expectedLocalStaticWebsiteNames);
        return fakeTarget({ appName: params.configPath });
      },
    });

    expect(received).toEqual([client, "workspace-id", expectedLocalStaticWebsiteNames]);
  });

  test("starts every config build before awaiting a build result", async () => {
    const started: Array<string | undefined> = [];
    const releases: Array<() => void> = [];

    const buildPromise = buildDeploymentTargets({
      configPaths: ["buyer/tailor.config.ts", "supplier/tailor.config.ts"],
      dryRun: false,
      buildOnly: false,
      noCache: false,
      cacheDir: "cache",
      buildTarget: async (params) => {
        started.push(params.configPath);
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        return fakeTarget({ appName: params.configPath });
      },
    });

    await vi.waitFor(() =>
      expect(started).toEqual(["buyer/tailor.config.ts", "supplier/tailor.config.ts"]),
    );
    releases.forEach((release) => release());

    await expect(buildPromise).resolves.toHaveLength(2);
  });

  test("starts every config plan before awaiting a plan result", async () => {
    const targets = [fakeTarget({ appName: "buyer" }), fakeTarget({ appName: "supplier" })];
    const started: string[] = [];
    const releases: Array<() => void> = [];

    const planPromise = planDeploymentTargets({
      targets: targets,
      runInputs: {} as never,
      client: mockOperatorClient({}),
      workspaceId: "workspace-id",
      tailorDBPlanInputs: {},
      planTarget: async (params) => {
        started.push(params.target.applications[0]!.name);
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        return plannedDeployment(params.target.applications[0]!.name, emptyPlanResults());
      },
    });

    await vi.waitFor(() => expect(started).toEqual(["buyer", "supplier"]));
    releases.forEach((release) => release());

    await expect(planPromise).resolves.toHaveLength(2);
  });

  test("forwards skip and matches previous deployments by config path", async () => {
    const targets = [fakeTarget({ appName: "buyer" }), fakeTarget({ appName: "supplier" })];
    const skip = new Set(["staticWebsite"] as const);
    const previousBuyer = { ...plannedDeployment("buyer", emptyPlanResults()), ...targets[0] };
    const previousSupplier = {
      ...plannedDeployment("supplier", emptyPlanResults()),
      ...targets[1],
    };
    const received: Array<{ appName: string; skip: unknown; previous: unknown }> = [];

    await planDeploymentTargets({
      targets,
      runInputs: {} as never,
      client: mockOperatorClient({}),
      workspaceId: "workspace-id",
      tailorDBPlanInputs: {},
      skip,
      previousDeployments: [previousSupplier, previousBuyer],
      planTarget: async (params) => {
        received.push({
          appName: params.target.applications[0]!.name,
          skip: params.skip,
          previous: params.previous,
        });
        return plannedDeployment(params.target.applications[0]!.name, emptyPlanResults());
      },
    });

    expect(received).toEqual([
      { appName: "buyer", skip, previous: previousBuyer },
      { appName: "supplier", skip, previous: previousSupplier },
    ]);
  });
});

describe("needsEnvRebuild", () => {
  function deploymentWithEnv(
    env: Record<string, string | number | boolean>,
    envOverrides: PlannedDeployment["envOverrides"] = { resolver: {}, auth: {} },
  ): PlannedDeployment {
    return { application: { env }, envOverrides } as unknown as PlannedDeployment;
  }

  test("is true when only an env override references a site this deploy declares", () => {
    const deployments = [
      deploymentWithEnv(
        { siteUrl: "https://already-resolved.example.com" },
        { resolver: {}, auth: { "shop-auth": { callbackUrl: "my-site:url/callback" } } },
      ),
    ];

    expect(needsEnvRebuild(deployments, new Set(["my-site"]))).toBe(true);
  });

  test("is true when env references a site this deploy declares", () => {
    const deployments = [deploymentWithEnv({ siteUrl: "my-site:url" })];

    expect(needsEnvRebuild(deployments, new Set(["my-site"]))).toBe(true);
  });

  test("is false when env has no placeholder at all", () => {
    const deployments = [deploymentWithEnv({ siteUrl: "https://already-resolved.example.com" })];

    expect(needsEnvRebuild(deployments, new Set(["my-site"]))).toBe(false);
  });

  test("is false when the placeholder names a site this deploy does not declare", () => {
    const deployments = [deploymentWithEnv({ siteUrl: "typo-site:url" })];

    expect(needsEnvRebuild(deployments, new Set(["my-site"]))).toBe(false);
  });

  test("is true when only one of several deployments has a matching placeholder", () => {
    const deployments = [
      deploymentWithEnv({ siteUrl: "https://already-resolved.example.com" }),
      deploymentWithEnv({ otherUrl: "my-site:url/callback" }),
    ];

    expect(needsEnvRebuild(deployments, new Set(["my-site"]))).toBe(true);
  });
});

describe("assertEnvResolvedAfterRebuild", () => {
  function deploymentWithEnv(env: Record<string, string | number | boolean>): PlannedDeployment {
    return {
      application: { env },
      envOverrides: { resolver: {}, auth: {} },
    } as unknown as PlannedDeployment;
  }

  test("does not throw when env holds no placeholder for a locally declared site", () => {
    const deployments = [deploymentWithEnv({ siteUrl: "https://my-site.example.com" })];

    expect(() => assertEnvResolvedAfterRebuild(deployments, new Set(["my-site"]))).not.toThrow();
  });

  test("throws when env still holds an unresolved placeholder after the rebuild", () => {
    const deployments = [deploymentWithEnv({ siteUrl: "my-site:url" })];

    expect(() => assertEnvResolvedAfterRebuild(deployments, new Set(["my-site"]))).toThrow(
      "still has no URL after rebuilding",
    );
  });
});

describe("adjustApplicationForMigrationTest", () => {
  type AdjustedApplication = ReturnType<typeof adjustApplicationForMigrationTest>;

  function migrationTestApplication(): AdjustedApplication {
    const application = {
      name: "app",
      executorService: { executors: {} },
      authServices: [{ config: { name: "auth-a" }, userProfile: { namespace: "tailordb" } }],
      staticWebsiteServices: [{ name: "site", customDomains: ["example.com"] }],
    } as unknown as AdjustedApplication;
    return application;
  }

  test("returns the application unchanged outside migration test deploys", () => {
    const application = migrationTestApplication();

    expect(adjustApplicationForMigrationTest(application, undefined)).toBe(application);
    expect(adjustApplicationForMigrationTest(application, {})).toBe(application);
  });

  test("strips executors, user profiles, and custom domains for a baseline deploy", () => {
    const adjusted = adjustApplicationForMigrationTest(migrationTestApplication(), {
      migrationTestBaselines: new Map(),
      migrationTestSnapshots: new Map(),
    });

    expect(adjusted.executorService).toBeUndefined();
    expect(adjusted.authServices[0]?.userProfile).toBeUndefined();
    expect(adjusted.authServices[0]?.config.name).toBe("auth-a");
    expect(adjusted.staticWebsiteServices[0]?.customDomains).toBeUndefined();
  });

  test("keeps executors and user profiles for the final migration deploy", () => {
    const adjusted = adjustApplicationForMigrationTest(migrationTestApplication(), {
      migrationTestSnapshots: new Map(),
    });

    expect(adjusted.executorService).toBeDefined();
    expect(adjusted.authServices[0]?.userProfile).toBeDefined();
    expect(adjusted.staticWebsiteServices[0]?.customDomains).toBeUndefined();
  });
});

describe("mergeBundledScripts", () => {
  test("merges same-named resolvers and auth hooks from different namespaces across configs", () => {
    const bundledScripts = mergeBundledScripts([
      fakeTarget({
        resolverNamespaces: ["buyer"],
        resolvers: { [resolverBundleKey("buyer", "get")]: "buyer" },
        authNamespace: "buyer-auth",
        authHooks: { "auth-hook--buyer-auth--before-login": "buyer-auth" },
      }),
      fakeTarget({
        resolverNamespaces: ["supplier"],
        resolvers: { [resolverBundleKey("supplier", "get")]: "supplier" },
        authNamespace: "supplier-auth",
        authHooks: { "auth-hook--supplier-auth--before-login": "supplier-auth" },
      }),
    ]);

    expect([...bundledScripts.resolvers]).toEqual([
      [resolverBundleKey("buyer", "get"), "buyer"],
      [resolverBundleKey("supplier", "get"), "supplier"],
    ]);
    expect([...bundledScripts.authHooks]).toEqual([
      ["auth-hook--buyer-auth--before-login", "buyer-auth"],
      ["auth-hook--supplier-auth--before-login", "supplier-auth"],
    ]);
  });

  test("merges executor and workflow job bundles from every config", () => {
    const bundledScripts = mergeBundledScripts([
      fakeTarget({
        executors: { "sync-buyer": "buyer" },
        workflowJobs: { "notify-buyer": "buyer" },
      }),
      fakeTarget({
        executors: { "sync-supplier": "supplier" },
        workflowJobs: { "notify-supplier": "supplier" },
      }),
    ]);

    expect([...bundledScripts.executors]).toEqual([
      ["sync-buyer", "buyer"],
      ["sync-supplier", "supplier"],
    ]);
    expect([...bundledScripts.workflowJobs]).toEqual([
      ["notify-buyer", "buyer"],
      ["notify-supplier", "supplier"],
    ]);
  });

  test("rejects the same resolver bundle key across configs", () => {
    expect(() =>
      mergeBundledScripts([
        fakeTarget({
          resolverNamespaces: ["shared"],
          resolvers: { [resolverBundleKey("shared", "get")]: "a" },
        }),
        fakeTarget({
          resolverNamespaces: ["shared"],
          resolvers: { [resolverBundleKey("shared", "get")]: "b" },
        }),
      ]),
    ).toThrow(`- Resolver bundle "${resolverBundleKey("shared", "get")}": `);
  });

  test("reports every duplicate bundle name in one error with the config paths", () => {
    const configPaths = [fakeConfigPath("apps/buyer"), fakeConfigPath("apps/supplier")];

    expect(() =>
      mergeBundledScripts([
        fakeTarget({
          configDir: "apps/buyer",
          resolverNamespaces: ["shared"],
          resolvers: { [resolverBundleKey("shared", "get")]: "buyer" },
          executors: { sync: "buyer" },
          workflowJobs: { notify: "buyer" },
          authHooks: { "auth-hook--shared--before-login": "buyer" },
        }),
        fakeTarget({
          configDir: "apps/supplier",
          resolverNamespaces: ["shared"],
          resolvers: { [resolverBundleKey("shared", "get")]: "supplier" },
          executors: { sync: "supplier" },
          workflowJobs: { notify: "supplier" },
          authHooks: { "auth-hook--shared--before-login": "supplier" },
        }),
      ]),
    ).toThrow(
      expect.objectContaining({
        code: "DEPLOY_DUPLICATE_RESOURCE_NAME",
        message: [
          "Duplicate resource names in this deploy:",
          `  - Resolver bundle "${resolverBundleKey("shared", "get")}": apps/buyer/tailor.config.ts, apps/supplier/tailor.config.ts`,
          '  - Executor bundle "sync": apps/buyer/tailor.config.ts, apps/supplier/tailor.config.ts',
          '  - Workflow job bundle "notify": apps/buyer/tailor.config.ts, apps/supplier/tailor.config.ts',
          '  - Auth hook bundle "auth-hook--shared--before-login": apps/buyer/tailor.config.ts, apps/supplier/tailor.config.ts',
        ].join("\n"),
        suggestion:
          "Rename the duplicates so each name is defined once across all configs in a single deploy.",
        context: {
          duplicates: [
            {
              resourceType: "pipeline.resolver",
              name: resolverBundleKey("shared", "get"),
              configPaths,
            },
            { resourceType: "executor", name: "sync", configPaths },
            { resourceType: "workflow_job_function", name: "notify", configPaths },
            {
              resourceType: "auth.hook",
              name: "auth-hook--shared--before-login",
              configPaths,
            },
          ],
        },
      }),
    );
  });
});

describe("collectHttpAdapterScripts", () => {
  test("groups HTTP adapter bundles by application so same-named adapters stay apart", () => {
    const httpAdapterScripts = collectHttpAdapterScripts([
      fakeTarget({
        appName: "buyer",
        httpAdapters: { inputs: { echo: "buyer-in" }, outputs: { echo: "buyer-out" } },
      }),
      fakeTarget({ appName: "supplier", httpAdapters: { inputs: { echo: "supplier-in" } } }),
      fakeTarget({ appName: "no-adapters" }),
    ]);

    expect(httpAdapterScripts).toEqual(
      new Map([
        [
          "buyer",
          {
            bundledInputs: new Map([["echo", "buyer-in"]]),
            bundledOutputs: new Map([["echo", "buyer-out"]]),
          },
        ],
        [
          "supplier",
          { bundledInputs: new Map([["echo", "supplier-in"]]), bundledOutputs: new Map() },
        ],
      ]),
    );
  });

  test("ignores configs without HTTP adapters when checking application names", () => {
    const httpAdapterScripts = collectHttpAdapterScripts([
      fakeTarget({ appName: "shared", httpAdapters: { inputs: { echo: "in" } } }),
      fakeTarget({ appName: "shared" }),
    ]);

    expect([...httpAdapterScripts.keys()]).toEqual(["shared"]);
  });

  test("rejects HTTP adapter bundles of the same application name across configs", () => {
    const configPaths = [fakeConfigPath("apps/buyer"), fakeConfigPath("apps/supplier")];

    expect(() =>
      collectHttpAdapterScripts([
        fakeTarget({
          configDir: "apps/buyer",
          appName: "shared",
          httpAdapters: { inputs: { echo: "buyer" } },
        }),
        fakeTarget({
          configDir: "apps/supplier",
          appName: "shared",
          httpAdapters: { inputs: { echo: "supplier" } },
        }),
      ]),
    ).toThrow(
      expect.objectContaining({
        code: "DEPLOY_DUPLICATE_RESOURCE_NAME",
        context: { duplicates: [{ resourceType: "application", name: "shared", configPaths }] },
      }),
    );
  });
});

describe("assertUniqueGlobalResourceNames", () => {
  test("reports every duplicate name in one error with the config paths, in resource type order", () => {
    const shared = {
      appName: "shared-app",
      aiGatewayNames: ["shared-gateway"],
      authNamespace: "default",
      authConnectionNames: ["google-sso"],
      executorNames: ["sync-order"],
      idpNames: ["default"],
      resolverNamespaces: ["shared-pipeline"],
      vaultNames: ["shared-vault"],
      staticWebsiteNames: ["default-web"],
      replicationNames: ["warehouse-sync"],
      tailorDBNamespaces: ["main-db"],
      workflowNames: ["order-processing"],
      executionPolicyNames: ["premium"],
    };
    const destination = (dataset: string) => [
      { name: "warehouse", bigquery: { project: "acme-analytics", dataset } },
    ];
    const erp = fakeTarget({
      ...shared,
      configDir: "apps/erp",
      workflowJobs: { "notify-job": "erp" },
      replicationDestinations: destination("erp"),
    });
    const userManagement = fakeTarget({
      ...shared,
      configDir: "apps/user-management",
      workflowJobs: { "notify-job": "user-management" },
      replicationDestinations: destination("user_management"),
    });
    const configPaths = [fakeConfigPath("apps/erp"), fakeConfigPath("apps/user-management")];
    const duplicates = [
      { resourceType: "aigateway", label: "AIGateway", name: "shared-gateway" },
      { resourceType: "application", label: "Application", name: "shared-app" },
      { resourceType: "auth.connection", label: "Auth connection", name: "google-sso" },
      { resourceType: "auth.service", label: "Auth service", name: "default" },
      { resourceType: "executor", label: "Executor", name: "sync-order" },
      { resourceType: "idp.service", label: "IdP service", name: "default" },
      { resourceType: "pipeline.service", label: "Resolver namespace", name: "shared-pipeline" },
      { resourceType: "secret.vault", label: "Secret Manager vault", name: "shared-vault" },
      { resourceType: "staticwebsite", label: "StaticWebsite", name: "default-web" },
      {
        resourceType: "tailordb.replication",
        label: "TailorDB replication",
        name: "warehouse-sync",
      },
      {
        resourceType: "tailordb.replication_destination",
        label: "TailorDB replication destination",
        name: "warehouse",
      },
      { resourceType: "tailordb.service", label: "TailorDB namespace", name: "main-db" },
      { resourceType: "workflow", label: "Workflow", name: "order-processing" },
      { resourceType: "workflow_job_function", label: "Workflow job", name: "notify-job" },
      {
        resourceType: "workflow_job_function_execution_policy",
        label: "Workflow execution policy",
        name: "premium",
      },
    ];

    expect(() => assertUniqueGlobalResourceNames([erp, userManagement])).toThrow(
      expect.objectContaining({
        code: "DEPLOY_DUPLICATE_RESOURCE_NAME",
        message: [
          "Duplicate resource names in this deploy:",
          ...duplicates.map(
            ({ label, name }) =>
              `  - ${label} "${name}": apps/erp/tailor.config.ts, apps/user-management/tailor.config.ts`,
          ),
        ].join("\n"),
        suggestion:
          "Rename the duplicates so each name is defined once across all configs in a single deploy. " +
          "To share a service namespace across configs, define it in one config and declare it with `external: true` in the others.",
        context: {
          duplicates: duplicates.map(({ resourceType, name }) => ({
            resourceType,
            name,
            configPaths,
          })),
        },
      }),
    );
  });

  test("reports two configs' replication destinations on one dataset", () => {
    expect(() =>
      assertUniqueGlobalResourceNames([
        fakeTarget({
          configDir: "apps/a",
          replicationDestinations: [
            { name: "warehouse", bigquery: { project: "acme-analytics", dataset: "tailor" } },
          ],
        }),
        fakeTarget({
          configDir: "apps/b",
          replicationDestinations: [
            { name: "lake", bigquery: { project: "acme-analytics", dataset: "TAILOR" } },
          ],
        }),
      ]),
    ).toThrow(
      expect.objectContaining({
        message: [
          "Duplicate resource names in this deploy:",
          '  - BigQuery dataset of TailorDB replication destinations "acme-analytics.tailor": apps/a/tailor.config.ts, apps/b/tailor.config.ts',
        ].join("\n"),
      }),
    );
  });

  test("suggests only renaming when no service namespace is duplicated", () => {
    expect(() =>
      assertUniqueGlobalResourceNames([
        fakeTarget({ configDir: "apps/a", executorNames: ["sync-user"] }),
        fakeTarget({ configDir: "apps/b", executorNames: ["sync-user"] }),
      ]),
    ).toThrow(
      expect.objectContaining({
        suggestion:
          "Rename the duplicates so each name is defined once across all configs in a single deploy.",
      }),
    );
  });

  test("suggests only renaming when a service namespace is duplicated within one config", () => {
    expect(() =>
      assertUniqueGlobalResourceNames([
        fakeTarget({
          configDir: "apps/a",
          executorNames: ["sync-user"],
          idpNames: ["default", "default"],
        }),
        fakeTarget({ configDir: "apps/b", executorNames: ["sync-user"] }),
      ]),
    ).toThrow(
      expect.objectContaining({
        suggestion:
          "Rename the duplicates so each name is defined once across all configs in a single deploy.",
      }),
    );
  });

  test("reports every duplicate name of the same resource type", () => {
    expect(() =>
      assertUniqueGlobalResourceNames([
        fakeTarget({ configDir: "apps/a", executorNames: ["sync-user", "sync-order"] }),
        fakeTarget({ configDir: "apps/b", executorNames: ["sync-user", "sync-order"] }),
      ]),
    ).toThrow(
      expect.objectContaining({
        message: [
          "Duplicate resource names in this deploy:",
          '  - Executor "sync-user": apps/a/tailor.config.ts, apps/b/tailor.config.ts',
          '  - Executor "sync-order": apps/a/tailor.config.ts, apps/b/tailor.config.ts',
        ].join("\n"),
      }),
    );
  });

  test("lists every config that defines a duplicate name", () => {
    expect(() =>
      assertUniqueGlobalResourceNames([
        fakeTarget({ configDir: "apps/a", tailorDBNamespaces: ["shared-db"] }),
        fakeTarget({ configDir: "apps/b", tailorDBNamespaces: ["other-db"] }),
        fakeTarget({ configDir: "apps/c", tailorDBNamespaces: ["shared-db"] }),
        fakeTarget({ configDir: "apps/d", tailorDBNamespaces: ["shared-db"] }),
      ]),
    ).toThrow(
      '  - TailorDB namespace "shared-db": apps/a/tailor.config.ts, apps/c/tailor.config.ts, apps/d/tailor.config.ts',
    );
  });

  test("lists a config once when it defines the same name more than once", () => {
    expect(() =>
      assertUniqueGlobalResourceNames([
        fakeTarget({
          configDir: "apps/a",
          workflowNames: ["order-processing", "order-processing"],
        }),
      ]),
    ).toThrow(
      expect.objectContaining({
        message: [
          "Duplicate resource names in this deploy:",
          '  - Workflow "order-processing": apps/a/tailor.config.ts',
        ].join("\n"),
      }),
    );
  });

  test("throws when another config defines the name of any application a config deploys", () => {
    const twoApplications = {
      ...fakeTarget({ appName: "shop" }),
      applications: [
        { name: "shop", subgraphs: [], authNamespace: undefined, settings: {} },
        { name: "backoffice", subgraphs: [], authNamespace: undefined, settings: {} },
      ],
    };

    expect(() =>
      assertUniqueGlobalResourceNames([twoApplications, fakeTarget({ appName: "backoffice" })]),
    ).toThrow('- Application "backoffice": ');
  });

  test("accepts distinct executor names across configs", () => {
    expect(() =>
      assertUniqueGlobalResourceNames([
        fakeTarget({ executorNames: ["sync-user"] }),
        fakeTarget({ executorNames: ["sync-order"] }),
      ]),
    ).not.toThrow();
  });

  test("accepts a single config with unique names", () => {
    expect(() =>
      assertUniqueGlobalResourceNames([fakeTarget({ executorNames: ["sync-user"] })]),
    ).not.toThrow();
  });

  test("accepts the same resolver name in different namespaces", () => {
    expect(() =>
      assertUniqueGlobalResourceNames([
        fakeTarget({ resolverNamespaces: ["buyer"], resolvers: { get: "buyer" } }),
        fakeTarget({ resolverNamespaces: ["supplier"], resolvers: { get: "supplier" } }),
      ]),
    ).not.toThrow();
  });

  test("ignores duplicate auth hook bundle names across configs", () => {
    expect(() =>
      assertUniqueGlobalResourceNames([
        fakeTarget({ authHooks: { "before-login": "a" } }),
        fakeTarget({ authHooks: { "before-login": "b" } }),
      ]),
    ).not.toThrow();
  });
});

function fakeAuthTarget(
  name: string,
  idpConfigName?: string,
): Parameters<typeof collectExternalAuthIdpConfigNames>[0][number] {
  return {
    application: {
      authServices: [
        {
          config: {
            name,
            idProvider: idpConfigName === undefined ? undefined : { name: idpConfigName },
          },
        },
      ],
    },
  } as unknown as Parameters<typeof collectExternalAuthIdpConfigNames>[0][number];
}

describe("collectExternalAuthIdpConfigNames", () => {
  test("collects the IdP config name declared by each auth namespace", () => {
    const result = collectExternalAuthIdpConfigNames([fakeAuthTarget("shared-auth", "my-idp")]);

    expect(result.get("shared-auth")).toBe("my-idp");
  });
});

describe("collectPlannedMachineUsers", () => {
  function targetWithMachineUsers(
    name: string,
    machineUsers: ReadonlyArray<string>,
  ): Parameters<typeof collectPlannedMachineUsers>[0][number] {
    return {
      application: {
        authServices: [
          {
            config: { name, machineUsers: Object.fromEntries(machineUsers.map((m) => [m, {}])) },
          },
        ],
      },
    } as unknown as Parameters<typeof collectPlannedMachineUsers>[0][number];
  }

  test("collects the machine users each config declares, keyed by auth namespace", () => {
    const result = collectPlannedMachineUsers([
      targetWithMachineUsers("core-auth", ["customer-portal"]),
      targetWithMachineUsers("other-auth", ["batch"]),
    ]);

    expect(result.get("core-auth")).toEqual(new Set(["customer-portal"]));
    expect(result.get("other-auth")).toEqual(new Set(["batch"]));
  });

  test("ignores configs that only reference an external auth", () => {
    const externalOnly = {
      application: {
        authServices: [],
        config: { auth: { name: "core-auth", external: true } },
      },
    } as unknown as Parameters<typeof collectPlannedMachineUsers>[0][number];

    expect(collectPlannedMachineUsers([externalOnly]).size).toBe(0);
  });
});

describe("assertUniqueTargetTailorDBTypeNames", () => {
  type Target = Parameters<typeof assertUniqueTargetTailorDBTypeNames>[0]["target"];

  const customerIn = (namespace: string) => ({
    namespace,
    types: { Customer: {} },
    typeSourceInfo: {
      Customer: { filePath: `/app/${namespace}/customer.ts`, exportName: "customer" },
    },
  });

  function assertWorkspace(apps: Record<string, string[]>) {
    const tailorDBServices = [customerIn("shop-db"), customerIn("crm-db")];
    const target = {
      source: {
        kind: "workspace",
        workspace: {
          apps: Object.fromEntries(Object.entries(apps).map(([name, db]) => [name, { db }])),
        },
      },
      application: { tailorDBServices, externalTailorDBNamespaces: [] },
    } as unknown as Target;
    return assertUniqueTargetTailorDBTypeNames({
      client: mockOperatorClient({}),
      workspaceId: "workspace-id",
      target,
      targets: [target],
      tailorDBServices: target.application.tailorDBServices,
    });
  }

  test("accepts a table name that namespaces of different applications of a workspace config share", async () => {
    await expect(assertWorkspace({ shop: ["shop-db"], crm: ["crm-db"] })).resolves.toBeUndefined();
  });

  test("rejects a table name that namespaces of one application of a workspace config share", async () => {
    await expect(assertWorkspace({ shop: ["shop-db", "crm-db"] })).rejects.toMatchObject({
      code: "DEFINITION_NAME_DUPLICATE",
      suggestion: expect.stringContaining('application "shop"'),
    });
  });
});

describe("collectExpectedLocalStaticWebsiteNamesFromConfigs", () => {
  function loadedConfig(staticWebsites: ReadonlyArray<{ name: string }>) {
    return { kind: "config", config: { staticWebsites } } as never;
  }

  test("collects static website names across every config", () => {
    const result = collectExpectedLocalStaticWebsiteNamesFromConfigs([
      loadedConfig([{ name: "buyer-site" }]),
      loadedConfig([{ name: "supplier-site" }]),
    ]);

    expect(result).toEqual(new Set(["buyer-site", "supplier-site"]));
  });

  test("returns an empty set when no config declares a static website", () => {
    const result = collectExpectedLocalStaticWebsiteNamesFromConfigs([loadedConfig([])]);

    expect(result).toEqual(new Set());
  });
});

describe("custom domain notes", () => {
  function resultsWithNote(): PlanResults {
    const results = emptyPlanResults();
    results.staticWebsite.customDomainNotes.push({
      kind: "transfer-pending",
      staticWebsiteName: "site-a",
      domain: "app.example.com",
      message: "transfer to workspace ws-b is pending; the receiving site cannot accept it yet",
    });
    return results;
  }

  test("a notes-only plan changes nothing in the summary", () => {
    const summary = summarizePlanResults(resultsWithNote(), [], []);

    expect(summary).toMatchObject({ create: 0, update: 0, delete: 0, replace: 0 });
  });

  test("notes are printed under their own heading", () => {
    const logSpy = vi.spyOn(logger, "log").mockImplementation(() => {});

    printPlan(resultsWithNote(), { dryRun: false });

    const printed = logSpy.mock.calls.map((call) => String(call[0])).join("\n");
    expect(printed).toContain("Custom domains (no change):");
    expect(printed).toContain("app.example.com");
    expect(printed).toContain("cannot accept it yet");
  });

  test("the returned plan carries the same notes", () => {
    using _logger = silenceLogger("out");

    const { notes } = printDeploymentPlans(
      pendingConfirmations([plannedDeployment("buyer", resultsWithNote())]),
      { dryRun: true },
    );

    expect(notes).toEqual([
      {
        type: "transfer-pending",
        resourceType: "staticwebsite.custom_domain_transfer",
        name: "app.example.com",
        message: "transfer to workspace ws-b is pending; the receiving site cannot accept it yet",
      },
    ]);
  });

  test("a plan with no notes still reports an empty array", () => {
    using _logger = silenceLogger("out");

    const { notes } = printDeploymentPlans(
      pendingConfirmations([plannedDeployment("buyer", emptyPlanResults())]),
      { dryRun: true },
    );

    expect(notes).toEqual([]);
  });
});
