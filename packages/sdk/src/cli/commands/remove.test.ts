import * as fs from "node:fs";
import { create } from "@bufbuild/protobuf";
import { runCommand } from "@politty/zod";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import { Subgraph_ServiceType } from "@tailor-platform/tailor-proto/application_resource_pb";
import { ExecutorExecutorSummarySchema } from "@tailor-platform/tailor-proto/executor_resource_pb";
import * as path from "pathe";
import { beforeEach, describe, expect, type Mock, onTestFinished, test, vi } from "vitest";
import { loadConfigFile } from "#/cli/config/config-loader";
import {
  emptyPlanResults,
  plannedDeleteLists,
  PLANNED_ITEM,
} from "#/cli/deploy/test-helpers/plan-results";
import {
  applyWorkflowJobFunctionExecutionPolicy,
  planWorkflowJobFunctionExecutionPolicy,
} from "#/cli/deploy/workflow-execution-policy";
import { type OperatorClient } from "#/cli/platform/client";
import { defineApplication } from "#/cli/services/application";
import { captureStderr, captureStdoutStream } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { neverAnswers } from "#/cli/test-helpers/deadline-read";
import { deployLockRpcs, heldDeployLock } from "#/cli/test-helpers/deploy-lock";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import {
  mockOperatorClient,
  type OperatorClientMocks,
  withOperatorClientMocks,
} from "#/cli/test-helpers/operator-client";
import {
  platformLoginForTest,
  testProfileToken,
  testWorkspaceId,
} from "#/cli/test-helpers/platform-login";
import { tailorArgv } from "#/cli/test-helpers/process-argv";
import { brandedDefault } from "#/cli/test-helpers/workspace-config";
import { prompt } from "#/cli/ui/prompt";
import { removeCommand, removeWith } from "./remove";
import type * as ConfigLoader from "#/cli/config/config-loader";
import type { PlanResults } from "#/cli/deploy/apply-phases";
import type * as LoggerModule from "#/cli/ui/logger";

const mocks = vi.hoisted(() => ({
  plans: undefined as unknown as PlanResults,
  applyAIGateway: vi.fn(),
  applyTailorDBReplication: vi.fn(),
  applyApplication: vi.fn(),
  applyAuth: vi.fn(),
  applyExecutor: vi.fn(),
  applyFunctionRegistry: vi.fn(),
  applyIdP: vi.fn(),
  applyPipeline: vi.fn(),
  applySecretManager: vi.fn(),
  applyStaticWebsite: vi.fn(),
  applyTailorDB: vi.fn(),
  applyWorkflow: vi.fn(),
}));

vi.mock("#/cli/deploy/aigateway", () => ({
  planAIGateway: async () => mocks.plans.aiGateway,
  applyAIGateway: mocks.applyAIGateway,
}));
vi.mock("#/cli/deploy/tailordb-replication", () => ({
  planTailorDBReplication: async () => mocks.plans.tailorDBReplication,
  applyTailorDBReplication: mocks.applyTailorDBReplication,
}));
vi.mock("#/cli/deploy/application", () => ({
  planApplication: async () => mocks.plans.app,
  applyApplication: mocks.applyApplication,
}));
vi.mock("#/cli/deploy/auth", () => ({
  planAuth: async () => mocks.plans.auth,
  applyAuth: mocks.applyAuth,
}));
vi.mock("#/cli/deploy/executor", () => ({
  planExecutor: async () => mocks.plans.executor,
  applyExecutor: mocks.applyExecutor,
}));
vi.mock("#/cli/deploy/function-registry", () => ({
  planFunctionRegistry: async () => mocks.plans.functionRegistry,
  applyFunctionRegistry: mocks.applyFunctionRegistry,
}));
vi.mock(import("#/cli/deploy/idp"), async (original) => ({
  ...(await original()),
  planIdP: async () => mocks.plans.idp,
  applyIdP: mocks.applyIdP,
}));
vi.mock("#/cli/deploy/resolver", () => ({
  planPipeline: async () => mocks.plans.pipeline,
  applyPipeline: mocks.applyPipeline,
}));
vi.mock("#/cli/deploy/secret-manager", () => ({
  planSecretManager: async () => mocks.plans.secretManager,
  applySecretManager: mocks.applySecretManager,
}));
vi.mock("#/cli/deploy/staticwebsite", async (importOriginal) => ({
  ...(await importOriginal()),
  planStaticWebsite: async () => mocks.plans.staticWebsite,
  applyStaticWebsite: mocks.applyStaticWebsite,
}));
vi.mock("#/cli/deploy/tailordb/index", () => ({
  planTailorDB: async () => mocks.plans.tailorDB,
  applyTailorDB: mocks.applyTailorDB,
}));
vi.mock("#/cli/deploy/workflow", () => ({
  planWorkflow: async () => mocks.plans.workflow,
  applyWorkflow: mocks.applyWorkflow,
}));
vi.mock(import("#/cli/deploy/workflow-execution-policy"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    planWorkflowJobFunctionExecutionPolicy: vi.fn(actual.planWorkflowJobFunctionExecutionPolicy),
    applyWorkflowJobFunctionExecutionPolicy: vi.fn(actual.applyWorkflowJobFunctionExecutionPolicy),
  };
});
vi.mock("#/cli/services/application", () => ({
  defineApplication: vi.fn(() => ({
    name: "my-app",
    id: "app-id",
    config: {},
    subgraphs: [],
    authServices: [],
  })),
}));
vi.mock("#/cli/config/config-loader", async (importOriginal) => ({
  ...(await importOriginal()),
  loadConfigFile: vi.fn(async () => ({
    kind: "config",
    config: { path: "/tailor.config.ts" },
    plugins: [],
  })),
}));
const logger = await vi.hoisted(async () => {
  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
  const actual = await vi.importActual<typeof LoggerModule>("#/cli/ui/logger");
  return mockCliLogger(actual.logger);
});
vi.mock("#/cli/ui/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof LoggerModule>()),
  logger,
  styles: {
    bold: (value: string) => value,
    dim: (value: string) => value,
  },
  symbols: {
    create: "+",
    delete: "-",
    update: "~",
    replace: "±",
  },
}));

const PRINTING_METHODS = ["info", "success", "warn", "error", "log", "newline", "out"] as const;

async function printThroughRealLogger(): Promise<void> {
  const { logger: real } = await vi.importActual<typeof LoggerModule>("#/cli/ui/logger");
  for (const method of PRINTING_METHODS) {
    vi.mocked(logger[method]).mockImplementation(real[method].bind(real) as never);
  }
  onTestFinished(() => {
    for (const method of PRINTING_METHODS) vi.mocked(logger[method]).mockReset();
  });
}

const APP_ID_MISSING = expect.objectContaining({
  type: "appIdMissing",
  context: { configPath: "/tailor.config.ts" },
});

// Removal desires no static website, so it plans no custom domain change.
const DELETE_LISTS_REMOVAL_NEVER_PLANS = new Set([
  "staticWebsite.customDomainChangeSet",
  "staticWebsite.customDomainTransferChangeSet",
]);

const APPLY_BY_PLAN: Record<keyof PlanResults, Mock> = {
  functionRegistry: mocks.applyFunctionRegistry,
  tailorDB: mocks.applyTailorDB,
  staticWebsite: mocks.applyStaticWebsite,
  aiGateway: mocks.applyAIGateway,
  tailorDBReplication: mocks.applyTailorDBReplication,
  idp: mocks.applyIdP,
  auth: mocks.applyAuth,
  pipeline: mocks.applyPipeline,
  app: mocks.applyApplication,
  executor: mocks.applyExecutor,
  workflow: mocks.applyWorkflow,
  workflowExecutionPolicy: vi.mocked(applyWorkflowJobFunctionExecutionPolicy),
  secretManager: mocks.applySecretManager,
};

function mockClient<K extends keyof OperatorClient = never>(methods?: OperatorClientMocks<K>) {
  const client = withOperatorClientMocks(
    mockOperatorClient({
      ...deployLockRpcs(),
      listWorkflowJobFunctionExecutionPolicies: { policies: [], nextPageToken: "" },
      listMetadata: { results: [], nextPageToken: "" },
    }),
    methods,
  );
  return client;
}

function runRemove(client: OperatorClient) {
  return runCommand(removeCommand, ["--yes"], {
    deps: fakeCliDeps({ client }),
  });
}

describe("remove command", () => {
  beforeEach(() => {
    platformLoginForTest({ workspaceId: testWorkspaceId });
    mocks.plans = emptyPlanResults();
    vi.mocked(planWorkflowJobFunctionExecutionPolicy).mockReset();
    vi.mocked(applyWorkflowJobFunctionExecutionPolicy).mockReset();
  });

  test("deletes a managed workflow execution policy when it is the only remaining resource", async () => {
    const client = mockClient({
      listWorkflowJobFunctionExecutionPolicies: {
        policies: [{ name: "premium" }],
        nextPageToken: "",
      },
      getMetadata: { metadata: { labels: { "sdk-name": "my-app" } } },
      deleteWorkflowJobFunctionExecutionPolicy: {},
    });

    await runRemove(client);

    expect(logger.log).toHaveBeenCalledWith(
      expect.stringContaining("Workflow execution policies:\n  - premium"),
    );
    expect(client.deleteWorkflowJobFunctionExecutionPolicy.mock.calls).toEqual([
      [{ workspaceId: testWorkspaceId, executionPolicyName: "premium" }, undefined],
    ]);
    expect(logger.success).toHaveBeenNthCalledWith(
      1,
      "Removing all resources (--yes flag specified)...",
      { mode: "plain" },
    );
    expect(logger.success).toHaveBeenNthCalledWith(
      2,
      'Successfully removed all resources managed by "my-app".',
    );
  });

  test("deletes only while it holds the deploy lock, taken with the login of --profile, waiting as long as --lock-wait-timeout says", async () => {
    vi.useFakeTimers({ toFake: ["Date", "hrtime"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const client = mockClient();
    client.acquireDeployLock.mockRejectedValueOnce(heldDeployLock());
    mocks.plans.executor.changeSet.deletes.push({ ...PLANNED_ITEM, name: "old-executor" });

    await expect(runRemove(client)).resolves.toMatchObject({
      success: false,
      error: { code: "DEPLOY_LOCK_HELD" },
    });
    expect(mocks.applyExecutor).not.toHaveBeenCalled();

    client.acquireDeployLock.mockRejectedValueOnce(heldDeployLock());
    platformLoginForTest({ profiles: { staging: { workspaceId: testWorkspaceId } } });
    const deps = fakeCliDeps({ client });
    const removed = await runCommand(
      removeCommand,
      ["--yes", "--profile", "staging", "--lock-wait-timeout", "200ms"],
      { deps },
    );

    expect(removed).toMatchObject({ success: true });
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("alice@example.com"));
    expect(client.acquireDeployLock).toHaveBeenLastCalledWith(
      expect.objectContaining({ workspaceId: testWorkspaceId, operation: "remove" }),
      expect.anything(),
    );
    const applied = mocks.applyExecutor.mock.invocationCallOrder[0]!;
    expect(client.acquireDeployLock.mock.invocationCallOrder.at(-1)).toBeLessThan(applied);
    expect(client.releaseDeployLock.mock.invocationCallOrder[0]).toBeGreaterThan(applied);
    const tokens = deps.initOperatorClient.mock.calls.map(([token]) => token);
    expect(new Set(tokens)).toEqual(new Set([testProfileToken("staging")]));
  });

  test("deletes nothing when the confirmation is declined", async () => {
    const client = mockClient();
    mocks.plans.executor.changeSet.deletes.push({ ...PLANNED_ITEM, name: "old-executor" });
    using confirm = vi.spyOn(prompt, "confirm").mockResolvedValue(false);

    const result = await runCommand(removeCommand, [], { deps: fakeCliDeps({ client }) });

    expect(confirm).toHaveBeenCalledExactlyOnceWith({
      message: "Are you sure you want to remove all resources?",
      default: false,
    });
    expect(logger.log).toHaveBeenCalledWith(
      expect.stringContaining("Executors:\n  - old-executor"),
    );
    expect(vi.mocked(logger.log).mock.invocationCallOrder[0]).toBeLessThan(
      confirm.mock.invocationCallOrder[0]!,
    );
    expect(result.error).toMatchObject({
      code: "REMOVE_CANCELLED",
      message: "Remove cancelled. No resources were deleted.",
      suggestion: "Run the command again and confirm, or pass --yes to skip the confirmation.",
    });
    expect(Object.values(APPLY_BY_PLAN).flatMap((apply) => apply.mock.calls)).toEqual([]);
  });

  test("deletes each plan kind, one at a time, after the kinds whose resources can use it", async () => {
    const client = mockClient({
      listWorkflowJobFunctionExecutionPolicies: {
        policies: [{ name: "premium" }],
        nextPageToken: "",
      },
      getMetadata: { metadata: { labels: { "sdk-name": "my-app" } } },
      deleteWorkflowJobFunctionExecutionPolicy: {},
    });
    let pending = 0;
    const overlapping: string[] = [];
    for (const [kind, apply] of Object.entries(APPLY_BY_PLAN)) {
      apply.mockImplementation(async (...args: unknown[]) => {
        if (pending > 0) overlapping.push(`${kind}:${String(args[2])}`);
        pending++;
        await new Promise((resolve) => setTimeout(resolve));
        pending--;
      });
    }
    onTestFinished(() => {
      for (const apply of Object.values(APPLY_BY_PLAN)) apply.mockReset();
    });

    await runRemove(client);

    const applied = Object.entries(APPLY_BY_PLAN).flatMap(([kind, { mock }]) =>
      mock.calls.map((args, index) => ({
        order: mock.invocationCallOrder[index]!,
        call: `${kind}:${String(args[2])}`,
      })),
    );
    expect(applied.toSorted((a, b) => a.order - b.order).map(({ call }) => call)).toEqual([
      "workflow:delete",
      "workflowExecutionPolicy:delete",
      "executor:delete",
      "staticWebsite:delete",
      "aiGateway:delete",
      "tailorDBReplication:prepare",
      "tailorDBReplication:delete",
      "app:delete",
      "pipeline:delete-resources",
      "pipeline:delete-services",
      "auth:delete-resources",
      "auth:delete-services",
      "idp:delete-resources",
      "idp:delete-services",
      "tailorDB:delete-resources",
      "tailorDB:delete-services",
      "functionRegistry:delete",
      "secretManager:delete",
    ]);
    expect(overlapping).toEqual([]);
  });

  test("prints the removal under JSON output", async () => {
    const client = mockClient({
      listWorkflowJobFunctionExecutionPolicies: {
        policies: [{ name: "premium" }],
        nextPageToken: "",
      },
      getMetadata: { metadata: { labels: { "sdk-name": "my-app" } } },
      deleteWorkflowJobFunctionExecutionPolicy: {},
    });
    using _json = jsonMode();

    await runRemove(client);

    expect(logger.out).toHaveBeenCalledWith({
      changed: true,
      workspaceId: testWorkspaceId,
      application: "my-app",
      complete: true,
      removed: [{ resourceType: "workflow_job_function_execution_policy", name: "premium" }],
      warnings: [APP_ID_MISSING],
    });
  });

  test("reports no change under JSON output when nothing is left to remove", async () => {
    const client = mockClient();
    using _json = jsonMode();

    await runRemove(client);

    expect(logger.out).toHaveBeenCalledWith({
      changed: false,
      workspaceId: testWorkspaceId,
      application: "my-app",
      complete: true,
      removed: [],
      warnings: [APP_ID_MISSING],
    });
  });

  test("names only delete lists that plan results contain as never planned by removal", () => {
    const paths = new Set(plannedDeleteLists(emptyPlanResults()).keys());

    expect([...DELETE_LISTS_REMOVAL_NEVER_PLANS].filter((path) => !paths.has(path))).toEqual([]);
  });

  test.each(
    [...plannedDeleteLists(emptyPlanResults()).keys()].filter(
      (path) => !DELETE_LISTS_REMOVAL_NEVER_PLANS.has(path),
    ),
  )("lists and applies a planned delete from %s when it is the only one", async (path) => {
    const client = mockClient({
      deleteWorkflowJobFunctionExecutionPolicy: {},
      listOTLPExporters: { otlpExporters: [], nextPageToken: "" },
      listMetadata: { results: [], nextPageToken: "" },
    });
    vi.mocked(planWorkflowJobFunctionExecutionPolicy).mockImplementation(
      async () => mocks.plans.workflowExecutionPolicy,
    );
    plannedDeleteLists(mocks.plans).get(path)!.push(PLANNED_ITEM);
    const kind = path.split(".")[0] as keyof PlanResults;
    using _json = jsonMode();

    await runRemove(client);

    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining(`- ${PLANNED_ITEM.name}`));
    expect(APPLY_BY_PLAN[kind].mock.calls.flat()).toContain(mocks.plans[kind]);
    expect(logger.out).toHaveBeenCalledWith(
      expect.objectContaining({
        changed: true,
        removed: [expect.objectContaining({ name: PLANNED_ITEM.name })],
      }),
    );
  });

  test("stops before listing or deleting anything when another application uses a service it deletes", async () => {
    const client = mockClient();
    mocks.plans.app.deletes.push({ ...PLANNED_ITEM, name: "my-app" });
    mocks.plans.app.existingApplications = [
      {
        name: "my-app",
        authNamespace: "shared-auth",
        subgraphs: [{ serviceType: Subgraph_ServiceType.TAILORDB, serviceNamespace: "main" }],
      },
      {
        name: "portal",
        authNamespace: "shared-auth",
        subgraphs: [
          { serviceType: Subgraph_ServiceType.PIPELINE, serviceNamespace: "my-resolvers" },
          { serviceType: Subgraph_ServiceType.IDP, serviceNamespace: "my-idp" },
        ],
      },
    ] as never;
    mocks.plans.auth.changeSet.service.deletes.push({ ...PLANNED_ITEM, name: "shared-auth" });
    mocks.plans.auth.changeSet.machineUser.deletes.push({ ...PLANNED_ITEM, name: "admin" });
    mocks.plans.tailorDB.changeSet.service.deletes.push({ ...PLANNED_ITEM, name: "main" });
    mocks.plans.pipeline.changeSet.service.deletes.push({
      ...PLANNED_ITEM,
      name: "my-resolvers",
    });
    mocks.plans.idp.changeSet.service.deletes.push({ ...PLANNED_ITEM, name: "my-idp" });

    const result = await runRemove(client);

    expect(result.error).toMatchObject({
      code: "SERVICE_IN_USE",
      message: [
        'Auth service "shared-auth" cannot be deleted: application "portal" still uses it.',
        'Resolver namespace "my-resolvers" cannot be deleted: application "portal" still uses it.',
        'IdP service "my-idp" cannot be deleted: application "portal" still uses it.',
      ].join("\n"),
      suggestion: expect.stringContaining("then run remove again"),
    });
    expect(logger.log).not.toHaveBeenCalledWith(expect.stringContaining("Auth services:"));
    expect(Object.values(APPLY_BY_PLAN).flatMap((apply) => apply.mock.calls)).toEqual([]);
  });

  test("stops before listing or deleting anything when another application's executor subscribes to a workflow it deletes", async () => {
    const client = mockClient({ getExecutorExecutor: { executor: { name: "notify" } } });
    mocks.plans.workflow.changeSet.deletes.push({
      name: "order-flow",
      workspaceId: "ws",
      workflowId: "id",
      usedJobNames: [],
    });
    mocks.plans.executor.existingExecutors = {
      notify: {
        resource: create(ExecutorExecutorSummarySchema, {
          name: "notify",
          triggerConfig: {
            config: {
              case: "event",
              value: { typedConfig: { case: "workflow", value: { workflowName: "order-flow" } } },
            },
          },
        }),
        allLabels: { "sdk-name": "portal" },
      },
    };

    const result = await runRemove(client);

    expect(result.error).toMatchObject({
      code: "SERVICE_IN_USE",
      message:
        'Workflow "order-flow" cannot be deleted: executor "notify" of application "portal" still uses it.',
    });
    expect(logger.log).not.toHaveBeenCalledWith(expect.stringContaining("Workflows:"));
    expect(Object.values(APPLY_BY_PLAN).flatMap((apply) => apply.mock.calls)).toEqual([]);
  });

  test("lists workflow job functions under their own heading, and returns the removed resources in listing order", async () => {
    const client = mockClient();
    mocks.plans.workflow.jobFunctionDeletes.push({
      workspaceId: testWorkspaceId,
      jobFunctionName: "process-order",
    });
    mocks.plans.tailorDB.changeSet.type.deletes.push({
      name: "Order",
      request: { namespaceName: "main" },
    });
    mocks.plans.functionRegistry.changeSet.deletes.push({ ...PLANNED_ITEM, name: "order-script" });

    await runRemove(client);
    const result = await removeWith(fakeCliDeps({ client }));

    expect(logger.log).toHaveBeenCalledWith(
      expect.stringContaining("Workflow job functions:\n  - process-order"),
    );
    expect(result.removed).toEqual([
      { resourceType: "function_registry", name: "order-script" },
      { resourceType: "tailordb.type", name: "Order", namespace: "main" },
      { resourceType: "workflow_job_function", name: "process-order" },
    ]);
  });

  test("remove() prints nothing while it removes", async () => {
    vi.mocked(loadConfigFile).mockResolvedValueOnce({
      kind: "config",
      config: {
        name: "my-app",
        path: "/tailor.config.ts",
        id: "11111111-1111-4111-8111-111111111111",
      },
      plugins: [],
    });
    const client = mockClient();
    mocks.plans.executor.changeSet.deletes.push({ ...PLANNED_ITEM, name: "old-executor" });
    await printThroughRealLogger();
    using stdout = captureStdoutStream();
    using stderr = captureStderr();

    const result = await removeWith(fakeCliDeps({ client }));

    expect(result).toMatchObject({
      changed: true,
      removed: [{ resourceType: "executor", name: "old-executor" }],
    });
    expect(mocks.applyExecutor).toHaveBeenCalledTimes(1);
    expect(stdout.output).toBe("");
    expect(stderr.output).toBe("");
  });

  test("remove() loads nothing when its signal already aborted", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    controller.abort(reason);

    await expect(
      removeWith(fakeCliDeps({ client: mockClient() }), { signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(loadConfigFile).not.toHaveBeenCalled();
  });

  test("remove() stops before deleting anything when its signal aborts while it loads", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    vi.mocked(loadConfigFile).mockImplementationOnce(async () => {
      controller.abort(reason);
      return {
        kind: "config",
        config: {
          name: "my-app",
          path: "/tailor.config.ts",
          id: "11111111-1111-4111-8111-111111111111",
        },
        plugins: [],
      };
    });
    const client = mockClient();
    mocks.plans.executor.changeSet.deletes.push({ ...PLANNED_ITEM, name: "old-executor" });

    await expect(removeWith(fakeCliDeps({ client }), { signal: controller.signal })).rejects.toBe(
      reason,
    );
    expect(mocks.applyExecutor).not.toHaveBeenCalled();
  });

  test("remove() rejects with its signal's reason when the signal aborts while it reads what to remove", async () => {
    const controller = new AbortController();
    const sent = Promise.withResolvers<void>();
    const client = mockClient({
      listWorkflowJobFunctionExecutionPolicies: (_request, options) => {
        sent.resolve();
        return neverAnswers(options?.signal);
      },
    });

    const removing = removeWith(fakeCliDeps({ client }), { signal: controller.signal });
    await sent.promise;
    controller.abort("stopped");

    await expect(removing).rejects.toBe("stopped");
  });

  test("removes by the app id recorded in the governing lock", async () => {
    using tmp = tempDir("remove-lock-");
    const root = tmp.dir;
    const lockedId = "22222222-2222-4222-8222-222222222222";
    fs.mkdirSync(path.join(root, ".github"));
    fs.writeFileSync(
      path.join(root, ".github/tailor.lock"),
      JSON.stringify({ version: 2, targets: [], appIds: { "tailor.config.ts": lockedId } }),
    );
    const configPath = path.join(root, "tailor.config.ts");
    fs.writeFileSync(configPath, "");
    vi.mocked(loadConfigFile).mockResolvedValueOnce({
      kind: "config",
      config: { name: "my-app", path: configPath },
      plugins: [],
    });
    const client = mockClient();

    await runRemove(client);

    expect(defineApplication).toHaveBeenCalledWith({
      config: expect.objectContaining({ id: lockedId }),
    });
  });

  test("does not claim success when same-name resources were left behind", async () => {
    // A resource tagged with this application's name that it does not own by id
    // is skipped. Reporting success would say the workspace is clean when it is not.
    const client = mockClient({ getMetadata: { metadata: { labels: {} } } });
    mocks.plans.executor.resourceOwners.add("my-app");

    await runRemove(client);

    expect(logger.success).not.toHaveBeenCalledWith(
      'Successfully removed all resources managed by "my-app".',
    );
    // The mismatch happens both when the config has no id and when it carries a
    // different one, so the message must not presuppose a missing id.
    const warned = vi
      .mocked(logger.warn)
      .mock.calls.map((call) => String(call[0]))
      .join("\n");
    expect(warned).toContain("my-app");
    expect(warned).toContain("does not match");
    expect(warned).toContain("deploy");
  });

  test("reports an incomplete removal under JSON output when resources were left behind", async () => {
    const client = mockClient({ getMetadata: { metadata: { labels: {} } } });
    mocks.plans.executor.resourceOwners.add("my-app");
    using _json = jsonMode();

    await runRemove(client);

    expect(logger.out).toHaveBeenCalledWith({
      changed: false,
      workspaceId: testWorkspaceId,
      application: "my-app",
      complete: false,
      removed: [],
      warnings: [APP_ID_MISSING],
    });
  });

  describe("protected resources", () => {
    const externalPolicy = {
      resourceType: "workflow_job_function_execution_policy",
      name: "external",
    };

    function clientWithPolicies(...names: string[]) {
      return mockClient({
        listWorkflowJobFunctionExecutionPolicies: {
          policies: names.map((name) => ({ name })),
          nextPageToken: "",
        },
        getMetadata: async ({ trn }) => ({
          metadata: {
            labels: {
              "sdk-name": "my-app",
              ...(trn?.endsWith(":external") && { "sdk-keep": "true" }),
            },
          },
        }),
        listMetadata: {
          results: [
            {
              trn: `trn:v1:workspace:${testWorkspaceId}:workflow_job_function_execution_policy:external`,
            },
          ],
          nextPageToken: "",
        },
        deleteWorkflowJobFunctionExecutionPolicy: {},
      });
    }

    test("stay in place and are listed while the others are removed", async () => {
      const client = clientWithPolicies("external", "premium");

      await runRemove(client);

      expect(
        client.deleteWorkflowJobFunctionExecutionPolicy.mock.calls.map(
          ([{ executionPolicyName }]) => executionPolicyName,
        ),
      ).toEqual(["premium"]);
      expect(
        vi.mocked(logger.log).mock.calls.filter(([text]) => /"external"/.test(String(text))),
      ).toEqual([[expect.stringMatching(/- premium[^]*Protected resources[^]*"external"/)]]);
      expect(logger.success).toHaveBeenCalledWith(
        'Successfully removed the resources managed by "my-app", except the protected ones listed above.',
      );
    });

    test("are returned and listed when they are all that is left", async () => {
      const client = clientWithPolicies("external");

      await expect(removeWith(fakeCliDeps({ client }))).resolves.toMatchObject({
        changed: false,
        removed: [],
        kept: [externalPolicy],
      });
      await runRemove(client);

      expect(logger.log).toHaveBeenCalledWith(
        expect.stringMatching(/^Protected resources[^]*\n.*"external"$/),
      );
      expect(client.deleteWorkflowJobFunctionExecutionPolicy).not.toHaveBeenCalled();
    });

    test("stop the removal of the resource that contains them", async () => {
      const client = mockClient({
        listMetadata: {
          results: [{ trn: `trn:v1:workspace:${testWorkspaceId}:vault:api-keys:secret:external` }],
          nextPageToken: "",
        },
      });
      mocks.plans.secretManager.vaultChangeSet.deletes.push({
        name: "api-keys",
        workspaceId: testWorkspaceId,
      });

      await expect(removeWith(fakeCliDeps({ client }))).rejects.toMatchObject({
        code: "PROTECTED_RESOURCE_PARENT_DELETED",
      });
      expect(mocks.applySecretManager).not.toHaveBeenCalled();
    });
  });

  test("returns a removal that left same-name resources behind as changed but incomplete", async () => {
    const client = mockClient({
      listWorkflowJobFunctionExecutionPolicies: {
        policies: [{ name: "premium" }],
        nextPageToken: "",
      },
      getMetadata: { metadata: { labels: { "sdk-name": "my-app" } } },
      deleteWorkflowJobFunctionExecutionPolicy: {},
    });
    mocks.plans.executor.resourceOwners.add("my-app");

    const result = await removeWith(fakeCliDeps({ client }));

    expect(result).toEqual({
      changed: true,
      workspaceId: testWorkspaceId,
      application: "my-app",
      complete: false,
      removed: [{ resourceType: "workflow_job_function_execution_policy", name: "premium" }],
      warnings: [APP_ID_MISSING],
    });
  });

  test.each([
    {
      name: "with --workspace-id",
      selection: ["--workspace-id", "33333333-3333-4333-8333-333333333333"],
      workspaceIdArg: "--workspace-id=33333333-3333-4333-8333-333333333333",
    },
    {
      name: "with a profile for another workspace than TAILOR_PLATFORM_WORKSPACE_ID",
      selection: [],
      workspaceIdArg: "'--workspace-id=<workspace-id>'",
    },
  ])(
    "rejects a workspace config before reaching the Platform, pointing to deploy and workspace delete, $name",
    async ({ selection, workspaceIdArg }) => {
      platformLoginForTest({
        workspaceId: testWorkspaceId,
        profiles: { dev: { workspaceId: "22222222-2222-4222-8222-222222222222" } },
      });
      using tmp = tempDir("remove-workspace-");
      const root = tmp.dir;
      const configPath = path.join(root, "tailor.config.ts");
      fs.writeFileSync(
        configPath,
        brandedDefault(
          "workspace-config",
          `{ db: { "main-db": { files: [] } }, apps: { shop: { db: ["main-db"] } } }`,
        ),
      );
      const actual = await vi.importActual<typeof ConfigLoader>("#/cli/config/config-loader");
      vi.mocked(loadConfigFile).mockImplementationOnce(actual.loadConfigFile);
      const deps = fakeCliDeps();

      using _argv = tailorArgv(["remove", "-e", ".env"]);
      const envFileArg = `--env-file=${path.resolve(".env")}`.replace(
        /[.*+?^${}()|[\]\\]/g,
        "\\$&",
      );

      const result = await runCommand(
        removeCommand,
        ["--config", configPath, ...selection, "--profile", "dev", "--yes"],
        { deps },
      );

      expect(result.error).toMatchObject({
        code: "CONFIG_KIND_UNSUPPORTED",
        suggestion: expect.stringMatching(
          new RegExp(
            `\`tailor deploy ${envFileArg} ${workspaceIdArg} --profile=dev --config=[^\`]+\`.*\`tailor workspace delete ${envFileArg} ${workspaceIdArg}\``,
            "s",
          ),
        ),
      });
      expect(deps.initOperatorClient).not.toHaveBeenCalled();
      expect(defineApplication).not.toHaveBeenCalled();
    },
  );
});
