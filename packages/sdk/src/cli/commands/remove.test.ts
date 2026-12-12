import * as fs from "node:fs";
import { create } from "@bufbuild/protobuf";
import { runCommand } from "@politty/zod";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import { Subgraph_ServiceType } from "@tailor-platform/tailor-proto/application_resource_pb";
import { ExecutorExecutorSchema } from "@tailor-platform/tailor-proto/executor_resource_pb";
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
import { initOperatorClient, type OperatorClient } from "#/cli/platform/client";
import { defineApplication } from "#/cli/services/application";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import {
  mockOperatorClient,
  type OperatorClientMocks,
  withOperatorClientMocks,
} from "#/cli/test-helpers/operator-client";
import { tailorArgv } from "#/cli/test-helpers/process-argv";
import { brandedDefault } from "#/cli/test-helpers/workspace-config";
import { prompt } from "#/cli/ui/prompt";
import { remove, removeCommand } from "./remove";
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
vi.mock("#/cli/deploy/idp", () => ({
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
vi.mock("#/cli/platform/client", async (importOriginal) => ({
  ...(await importOriginal()),
  initOperatorClient: vi.fn(),
}));
vi.mock("#/cli/config/config-loader", async (importOriginal) => ({
  ...(await importOriginal()),
  loadConfigFile: vi.fn(async () => ({
    kind: "config",
    config: { path: "/tailor.config.ts" },
    plugins: [],
  })),
}));
vi.mock("#/cli/platform/context", async (importOriginal) => ({
  ...(await importOriginal()),
  loadAccessToken: vi.fn(async () => "token"),
  loadWorkspaceId: vi.fn(async () => "workspace-id"),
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
  },
  symbols: {
    create: "+",
    delete: "-",
    update: "~",
    replace: "±",
  },
}));
vi.mock("#/cli/args/readonly-guard", () => ({ assertWritable: vi.fn() }));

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
      listWorkflowJobFunctionExecutionPolicies: { policies: [], nextPageToken: "" },
    }),
    methods,
  );
  vi.mocked(initOperatorClient).mockResolvedValue(client);
  return client;
}

describe("remove command", () => {
  beforeEach(() => {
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

    await runCommand(removeCommand, ["--yes"]);

    expect(logger.log).toHaveBeenCalledWith(
      expect.stringContaining("Workflow execution policies:\n  - premium"),
    );
    expect(client.deleteWorkflowJobFunctionExecutionPolicy).toHaveBeenCalledWith({
      workspaceId: "workspace-id",
      executionPolicyName: "premium",
    });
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

  test("deletes nothing when the confirmation is declined", async () => {
    mockClient();
    mocks.plans.executor.changeSet.deletes.push({ ...PLANNED_ITEM, name: "old-executor" });
    using confirm = vi.spyOn(prompt, "confirm").mockResolvedValue(false);

    const result = await runCommand(removeCommand, []);

    expect(confirm).toHaveBeenCalledExactlyOnceWith({
      message: "Are you sure you want to remove all resources?",
      default: false,
    });
    expect(result.error).toMatchObject({
      code: "REMOVE_CANCELLED",
      message: "Remove cancelled. No resources were deleted.",
      suggestion: "Run the command again and confirm, or pass --yes to skip the confirmation.",
    });
    expect(Object.values(APPLY_BY_PLAN).flatMap((apply) => apply.mock.calls)).toEqual([]);
  });

  test("deletes each plan kind, one at a time, after the kinds whose resources can use it", async () => {
    mockClient({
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

    await runCommand(removeCommand, ["--yes"]);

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
    mockClient({
      listWorkflowJobFunctionExecutionPolicies: {
        policies: [{ name: "premium" }],
        nextPageToken: "",
      },
      getMetadata: { metadata: { labels: { "sdk-name": "my-app" } } },
      deleteWorkflowJobFunctionExecutionPolicy: {},
    });
    using _json = jsonMode();

    await runCommand(removeCommand, ["--yes"]);

    expect(logger.out).toHaveBeenCalledWith({
      changed: true,
      workspaceId: "workspace-id",
      application: "my-app",
      complete: true,
      removed: [{ resourceType: "workflow_job_function_execution_policy", name: "premium" }],
    });
  });

  test("reports no change under JSON output when nothing is left to remove", async () => {
    mockClient();
    using _json = jsonMode();

    await runCommand(removeCommand, ["--yes"]);

    expect(logger.out).toHaveBeenCalledWith({
      changed: false,
      workspaceId: "workspace-id",
      application: "my-app",
      complete: true,
      removed: [],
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
    vi.mocked(initOperatorClient).mockResolvedValue(
      mockOperatorClient({
        deleteWorkflowJobFunctionExecutionPolicy: {},
        listOTLPExporters: { otlpExporters: [], nextPageToken: "" },
      }),
    );
    vi.mocked(planWorkflowJobFunctionExecutionPolicy).mockImplementation(
      async () => mocks.plans.workflowExecutionPolicy,
    );
    plannedDeleteLists(mocks.plans).get(path)!.push(PLANNED_ITEM);
    const kind = path.split(".")[0] as keyof PlanResults;
    using _json = jsonMode();

    await runCommand(removeCommand, ["--yes"]);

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
    mockClient();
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

    const result = await runCommand(removeCommand, ["--yes"]);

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
    mockClient();
    mocks.plans.workflow.changeSet.deletes.push({
      name: "order-flow",
      workspaceId: "ws",
      workflowId: "id",
      usedJobNames: [],
    });
    mocks.plans.executor.existingExecutors = {
      notify: {
        resource: create(ExecutorExecutorSchema, {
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

    const result = await runCommand(removeCommand, ["--yes"]);

    expect(result.error).toMatchObject({
      code: "SERVICE_IN_USE",
      message:
        'Workflow "order-flow" cannot be deleted: executor "notify" of application "portal" still uses it.',
    });
    expect(logger.log).not.toHaveBeenCalledWith(expect.stringContaining("Workflows:"));
    expect(Object.values(APPLY_BY_PLAN).flatMap((apply) => apply.mock.calls)).toEqual([]);
  });

  test("lists workflow job functions under their own heading, and returns the removed resources in listing order", async () => {
    mockClient();
    mocks.plans.workflow.jobFunctionDeletes.push({
      workspaceId: "workspace-id",
      jobFunctionName: "process-order",
    });
    mocks.plans.tailorDB.changeSet.type.deletes.push({
      name: "Order",
      request: { namespaceName: "main" },
    });
    mocks.plans.functionRegistry.changeSet.deletes.push({ ...PLANNED_ITEM, name: "order-script" });

    const result = await remove();

    expect(logger.log).toHaveBeenCalledWith(
      expect.stringContaining("Workflow job functions:\n  - process-order"),
    );
    expect(result.removed).toEqual([
      { resourceType: "function_registry", name: "order-script" },
      { resourceType: "tailordb.type", name: "Order", namespace: "main" },
      { resourceType: "workflow_job_function", name: "process-order" },
    ]);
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
    mockClient();

    await runCommand(removeCommand, ["--yes"]);

    expect(defineApplication).toHaveBeenCalledWith({
      config: expect.objectContaining({ id: lockedId }),
    });
  });

  test("does not claim success when same-name resources were left behind", async () => {
    // A resource tagged with this application's name that it does not own by id
    // is skipped. Reporting success would say the workspace is clean when it is not.
    mockClient({ getMetadata: { metadata: { labels: {} } } });
    mocks.plans.executor.resourceOwners.add("my-app");

    await runCommand(removeCommand, ["--yes"]);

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
    mockClient({ getMetadata: { metadata: { labels: {} } } });
    mocks.plans.executor.resourceOwners.add("my-app");
    using _json = jsonMode();

    await runCommand(removeCommand, ["--yes"]);

    expect(logger.out).toHaveBeenCalledWith({
      changed: false,
      workspaceId: "workspace-id",
      application: "my-app",
      complete: false,
      removed: [],
    });
  });

  test("returns a removal that left same-name resources behind as changed but incomplete", async () => {
    mockClient({
      listWorkflowJobFunctionExecutionPolicies: {
        policies: [{ name: "premium" }],
        nextPageToken: "",
      },
      getMetadata: { metadata: { labels: { "sdk-name": "my-app" } } },
      deleteWorkflowJobFunctionExecutionPolicy: {},
    });
    mocks.plans.executor.resourceOwners.add("my-app");

    const result = await remove();

    expect(result).toEqual({
      changed: true,
      workspaceId: "workspace-id",
      application: "my-app",
      complete: false,
      removed: [{ resourceType: "workflow_job_function_execution_policy", name: "premium" }],
    });
  });

  test("rejects a workspace config before reaching the Platform, pointing to deploy and workspace delete", async () => {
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
    vi.mocked(initOperatorClient).mockClear();

    const workspaceId = "33333333-3333-4333-8333-333333333333";
    using _argv = tailorArgv(["remove", "-e", ".env"]);
    const envFileArg = `--env-file=${path.resolve(".env")}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    const result = await runCommand(removeCommand, [
      "--config",
      configPath,
      "--workspace-id",
      workspaceId,
      "--profile",
      "dev",
      "--yes",
    ]);

    expect(result.error).toMatchObject({
      code: "CONFIG_KIND_UNSUPPORTED",
      suggestion: expect.stringMatching(
        new RegExp(
          `\`tailor deploy ${envFileArg} --workspace-id=${workspaceId} --profile=dev --config=[^\`]+\`.*\`tailor workspace delete ${envFileArg} --workspace-id=${workspaceId}\``,
          "s",
        ),
      ),
    });
    expect(initOperatorClient).not.toHaveBeenCalled();
    expect(defineApplication).not.toHaveBeenCalled();
  });
});
