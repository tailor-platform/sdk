import { Code, ConnectError } from "@connectrpc/connect";
import { WorkflowExecution_Status } from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { defaultCliDeps } from "#/cli/platform/deps";
import { captureStderr, captureStdoutStream } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import {
  DEPLOY_LOCK_TOKEN,
  deployLock,
  deployLockRpcs,
  heldDeployLock,
} from "#/cli/test-helpers/deploy-lock";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import {
  mockOperatorClient,
  withOperatorClientMocks,
  withSendGate,
} from "#/cli/test-helpers/operator-client";
import {
  platformLoginForTest,
  testProfileToken,
  testWorkspaceId,
} from "#/cli/test-helpers/platform-login";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { logger } from "#/cli/ui/logger";
import { prompt } from "#/cli/ui/prompt";
import { defineStaticWebSite } from "#/configure/services/staticwebsite/index";
import {
  applicationLabelRejection,
  labelCountRejection,
} from "./test-helpers/label-count-rejection";
import { emptyPlanResults } from "./test-helpers/plan-results";
import type { OperatorClient } from "#/cli/platform/client";
import type { Plugin } from "#/plugin/types";
import type {
  applyPrerequisiteResources,
  applyRemainingResources,
  PlanResults,
} from "./apply-phases";
import type { BuiltDeploymentTarget } from "./deployment-target";
const mocks = vi.hoisted(() => ({
  target: undefined as unknown as BuiltDeploymentTarget,
  results: undefined as unknown as PlanResults,
  apply: vi.fn<typeof applyRemainingResources>(),
  preflight: vi.fn(async () => {}),
  prerequisite: vi.fn<typeof applyPrerequisiteResources>(),
  fetchMissingDependentApps: vi.fn(),
  planTailorDB: vi.fn(),
  dropCrossDeploymentManagedDeletes: vi.fn(),
  scheduleRenamedAppDeletes: vi.fn(),
  assertResourcesNotInUse: vi.fn(),
  buildDeploymentTargets: vi.fn(),
  loadDeployConfigs: vi.fn(),
  resolveDeployWorkspace: vi.fn(),
  canPrompt: vi.fn(),
}));
vi.mock(import("./deployment-target"), async (original) => ({
  ...(await original()),
  loadDeployConfigs: mocks.loadDeployConfigs,
  buildDeploymentTargets: mocks.buildDeploymentTargets,
}));
function loadedConfigs() {
  return [
    mocks.target.source.kind === "workspace"
      ? {
          kind: "workspace",
          workspace: mocks.target.source.workspace,
          plugins: [...mocks.target.plugins],
        }
      : {
          kind: "config",
          config: mocks.target.config as never,
          plugins: [...mocks.target.plugins],
        },
  ];
}
vi.mock(import("#/cli/ui/prompt"), async (original) => ({
  ...(await original()),
  canPrompt: mocks.canPrompt,
}));
vi.mock("#/cli/process/package-json", () => ({
  readPackageJson: async () => ({ version: "1.2.3" }),
}));
const client = mockOperatorClient({
  ...deployLockRpcs(),
  getApplication: {},
  getStaticWebsite: {},
  getAIGateway: {},
  listAuthOAuth2Clients: {},
  getMetadata: {},
  listMetadata: { results: [], nextPageToken: "" },
  setMetadata: {},
  listWorkflowExecutions: async () => ({ executions: [] }),
  getWorkflowExecution: {},
});
vi.mock("./workspace", () => ({
  resolveDeployWorkspace: mocks.resolveDeployWorkspace,
}));
vi.mock("./metadata-lookup", () => ({
  createMetadataLookupClient: async () =>
    mockOperatorClient({ getMetadata: { metadata: { labels: {} } } }),
}));
vi.mock(import("./dependency-records"), async (original) => ({
  ...(await original()),
  fetchMissingDependentApps: mocks.fetchMissingDependentApps,
}));
vi.mock(import("./apply-phases"), async (original) => ({
  ...(await original()),
  preflightAllTailorDB: mocks.preflight,
  applyPrerequisiteResources: mocks.prerequisite,
  applyRemainingResources: mocks.apply,
}));
vi.mock(import("./managed-resources"), async (original) => {
  const actual = await original();
  mocks.dropCrossDeploymentManagedDeletes.mockImplementation(
    actual.dropCrossDeploymentManagedDeletes,
  );
  mocks.scheduleRenamedAppDeletes.mockImplementation(actual.scheduleRenamedAppDeletes);
  return {
    ...actual,
    dropCrossDeploymentManagedDeletes: mocks.dropCrossDeploymentManagedDeletes,
    scheduleRenamedAppDeletes: mocks.scheduleRenamedAppDeletes,
  };
});
vi.mock(import("./resources-in-use"), async (original) => ({
  ...(await original()),
  assertResourcesNotInUse: mocks.assertResourcesNotInUse,
}));
vi.mock(import("./function-registry"), async (original) => ({
  ...(await original()),
  planFunctionRegistry: async () => mocks.results.functionRegistry,
}));
vi.mock(import("./tailordb"), async (original) => ({
  ...(await original()),
  planTailorDB: mocks.planTailorDB,
}));
vi.mock(import("./staticwebsite"), async (original) => ({
  ...(await original()),
  planStaticWebsite: async () => mocks.results.staticWebsite,
}));
vi.mock(import("./aigateway"), async (original) => ({
  ...(await original()),
  planAIGateway: async () => mocks.results.aiGateway,
}));
vi.mock(import("./tailordb-replication"), async (original) => ({
  ...(await original()),
  planTailorDBReplication: async () => mocks.results.tailorDBReplication,
}));
vi.mock(import("./idp"), async (original) => ({
  ...(await original()),
  planIdP: async () => mocks.results.idp,
}));
vi.mock(import("./auth"), async (original) => ({
  ...(await original()),
  planAuth: async () => mocks.results.auth,
}));
vi.mock(import("./resolver"), async (original) => ({
  ...(await original()),
  planPipeline: async () => mocks.results.pipeline,
}));
vi.mock(import("./application"), async (original) => ({
  ...(await original()),
  planApplication: async () => mocks.results.app,
}));
vi.mock(import("./executor"), async (original) => ({
  ...(await original()),
  planExecutor: async () => mocks.results.executor,
}));
vi.mock(import("./workflow"), async (original) => ({
  ...(await original()),
  planWorkflow: async () => mocks.results.workflow,
}));
vi.mock(import("./workflow-execution-policy"), async (original) => ({
  ...(await original()),
  planWorkflowJobFunctionExecutionPolicy: async () => mocks.results.workflowExecutionPolicy,
}));
vi.mock(import("./secret-manager"), async (original) => ({
  ...(await original()),
  planSecretManager: async () => mocks.results.secretManager,
}));
import { errorToJson } from "#/cli/errors/error-json";
import { CLIError } from "#/cli/errors/errors";
import { reportWarning } from "#/cli/errors/warnings";
import { loadWorkspaceId } from "#/cli/platform/context";
import { promptAppIdMove } from "./app-id-move-prompt";
import {
  deployFromCLI,
  deployWorkspacePrompts,
  deployMigrationTestBaseline,
  deployMigrationTestTarget,
  printDeployResult,
  type DeployCLIOptions,
} from "./cli-deploy";
import { deploy } from "./deploy";
import { reportDeployProgress } from "./progress";
import { deployCall } from "./signal";
import type { DeployPlan } from "./plan-report";
import type { DeployProgressEvent } from "./progress-events";
beforeEach(() => {
  const application = {
    name: "app",
    id: undefined,
    config: {},
    subgraphs: [],
    tailorDBServices: [],
    externalTailorDBNamespaces: [],
    resolverServices: [],
    idpServices: [],
    authServices: [],
    staticWebsiteServices: [{ name: "web" }],
    aiGatewayServices: [],
    dbReplicationDestinations: [],
    dbReplications: [],
    secrets: [],
    env: {},
  };
  mocks.target = {
    source: {
      kind: "config",
      config: { path: "/repo/tailor.config.ts", name: "app" },
      application: { ...application, name: "app" },
    },
    config: { path: "/repo/tailor.config.ts", name: "app" },
    application,
    envOverrides: { resolver: {}, auth: {} },
    owner: { kind: "application", name: "app", id: undefined },
    applications: [{ name: "app", subgraphs: [], authNamespace: undefined, settings: {} }],
    plugins: [],
    bundledScripts: {
      resolvers: new Map(),
      executors: new Map(),
      workflowJobs: new Map(),
      authHooks: new Map(),
    },
  } as unknown as BuiltDeploymentTarget;
  platformLoginForTest({ profiles: { ci: { workspaceId: "ws" } } });
  vi.spyOn(defaultCliDeps, "initOperatorClient").mockResolvedValue(client);
  mocks.results = emptyPlanResults();
  mocks.buildDeploymentTargets.mockImplementation(async () => [mocks.target]);
  mocks.loadDeployConfigs.mockImplementation(async () => loadedConfigs());
  mocks.resolveDeployWorkspace.mockResolvedValue({ workspaceId: "ws", client });
  mocks.canPrompt.mockReturnValue(false);
  mocks.planTailorDB.mockImplementation(async () => mocks.results.tailorDB);
  mocks.apply.mockResolvedValue({ maintenance: [], labelRejections: [] });
  mocks.prerequisite.mockResolvedValue(undefined);
  mocks.fetchMissingDependentApps.mockResolvedValue([]);
  client.getApplication
    .mockReset()
    .mockResolvedValue({ application: { url: "https://app", domain: "app" } });
  client.getStaticWebsite.mockResolvedValue({ staticwebsite: { url: "https://web" } });
  client.getAIGateway.mockResolvedValue({ aigateway: { name: "ai", url: "https://ai" } });
  client.listAuthOAuth2Clients.mockResolvedValue({
    oauth2Clients: [{ name: "web", clientId: "public-id" }],
    nextPageToken: "",
  });
  client.getMetadata.mockReset().mockResolvedValue({ metadata: { labels: {} } });
  client.listMetadata.mockReset().mockResolvedValue({ results: [], nextPageToken: "" });
  client.setMetadata.mockReset().mockResolvedValue({});
});
function register(hook: NonNullable<Plugin["onDeployed"]>) {
  mocks.target.plugins = [{ id: "hook", description: "deploy test", onDeployed: hook }];
}
async function runDeployCommand(options: DeployCLIOptions) {
  const result = await deployFromCLI(fakeCliDeps({ client }), options, {});
  printDeployResult(result);
  return result;
}
const givenWorkspaceId = "33333333-3333-4333-8333-333333333333";
const ciWorkspaceId = "22222222-2222-4222-8222-222222222222";
const outputModes = [
  { mode: "JSON", json: true },
  { mode: "human", json: false },
];
test("runs a hook once after remaining resources are applied even when the plan is empty", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  const hook = vi.fn(() => {
    expect(mocks.apply).toHaveBeenCalledOnce();
  });
  register(hook);
  await deploy({ confirm: () => true, validate: false });
  expect(hook).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      application: expect.objectContaining({
        url: "https://app",
        staticWebsites: { web: expect.objectContaining({ name: "web", url: "https://web" }) },
      }),
    }),
  );
});
test("lets a hook see the profile the deploy ran with", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  const hook = vi.fn();
  register(hook);
  await deploy({ confirm: () => true, validate: false, profile: "ci" });
  expect(hook).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ profile: "ci" }));
});
test.each([
  {
    call: "the profile it receives",
    options: { workspaceId: givenWorkspaceId, profile: "ci" },
    variable: testWorkspaceId,
    load: (profile?: string) => loadWorkspaceId({ profile }),
    expected: givenWorkspaceId,
  },
  {
    call: "no options",
    options: { workspaceId: givenWorkspaceId, profile: "ci" },
    variable: testWorkspaceId,
    load: () => loadWorkspaceId(),
    expected: givenWorkspaceId,
  },
  {
    call: "an empty profile",
    options: { workspaceId: givenWorkspaceId, profile: "ci" },
    variable: testWorkspaceId,
    load: () => loadWorkspaceId({ profile: "" }),
    expected: givenWorkspaceId,
  },
  {
    call: "no options, when deploy() was given only a profile",
    options: { profile: "ci" },
    load: () => loadWorkspaceId(),
    expected: ciWorkspaceId,
  },
])(
  "gives a hook the workspace of deploy() for a call with $call",
  async ({ options, variable, load, expected }) => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log");
    platformLoginForTest({
      workspaceId: variable,
      profiles: { ci: { workspaceId: ciWorkspaceId }, other: { workspaceId: testWorkspaceId } },
    });
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", "other");
    let loaded: string | undefined;
    register(async ({ profile }) => {
      loaded = await load(profile);
    });
    await deploy({ confirm: () => true, validate: false, ...options });
    expect(loaded).toBe(expected);
  },
);
test("checks resources in use after the plan drops claimed deletes and schedules renamed applications' deletes", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  await deploy({ dryRun: true, validate: false });
  expect(mocks.assertResourcesNotInUse).toHaveBeenCalledExactlyOnceWith({
    deployments: expect.any(Array),
    command: "deploy",
    protection: expect.objectContaining({ covers: expect.any(Function) }),
    client: expect.objectContaining({ getApplication: client.getApplication }),
    workspaceId: "ws",
  });
  const [checked] = mocks.assertResourcesNotInUse.mock.invocationCallOrder;
  const [dropped] = mocks.dropCrossDeploymentManagedDeletes.mock.invocationCallOrder;
  const [scheduledBefore] = mocks.scheduleRenamedAppDeletes.mock.invocationCallOrder;
  expect(dropped).toBeLessThan(checked!);
  expect(scheduledBefore).toBeLessThan(checked!);
});
test("lists the pending hook during dry-run without executing it or reporting an apply", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  const hook = vi.fn();
  register(hook);
  await expect(runDeployCommand({ dryRun: true, validate: false })).resolves.toMatchObject({
    status: "dryRun",
    pendingDeployedHooks: [{ application: "app", pluginId: "hook" }],
  });
  expect(hook).not.toHaveBeenCalled();
  expect(client.getApplication).not.toHaveBeenCalled();
  expect(logger.success).not.toHaveBeenCalled();
});
test("includes pending hooks in the JSON dry-run result", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  using _json = jsonMode();
  register(vi.fn());
  await runDeployCommand({ dryRun: true, validate: false });
  expect(logger.out).toHaveBeenCalledWith(
    expect.objectContaining({ pendingDeployedHooks: [{ application: "app", pluginId: "hook" }] }),
  );
  expect(client.getApplication).not.toHaveBeenCalled();
});
test("omits pendingDeployedHooks from the JSON dry-run result without deploy hooks", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  using _json = jsonMode();
  await runDeployCommand({ dryRun: true, validate: false });
  expect(logger.out).toHaveBeenCalledWith(
    expect.not.objectContaining({ pendingDeployedHooks: expect.anything() }),
  );
});
test("returns the bundles of a build-only run without executing hooks or printing", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  using _json = jsonMode();
  const hook = vi.fn();
  register(hook);
  await expect(deploy({ buildOnly: true })).resolves.toEqual({
    status: "buildOnly",
    bundledScripts: {
      resolvers: new Map(),
      executors: new Map(),
      workflowJobs: new Map(),
      authHooks: new Map(),
    },
    httpAdapterScripts: new Map(),
  });
  expect(hook).not.toHaveBeenCalled();
  expect(client.getApplication).not.toHaveBeenCalled();
  expect(client.acquireDeployLock).not.toHaveBeenCalled();
  expect(client.getDeployLock).not.toHaveBeenCalled();
  expect(logger.out).not.toHaveBeenCalled();
});
test.each(
  outputModes.flatMap(({ mode, json }) => [
    {
      mode,
      json,
      entry: "baseline",
      planned: {
        migrationTestBaselines: new Map(),
        migrationTestSnapshots: new Map(),
        testAgain: "Test again.",
      },
      run: () =>
        deployMigrationTestBaseline(
          fakeCliDeps({ client }),
          { yes: true, validate: false },
          new Map(),
          new Map(),
          "Test again.",
        ),
    },
    {
      mode,
      json,
      entry: "target",
      planned: { migrationTestSnapshots: new Map(), testAgain: "Test again." },
      run: () =>
        deployMigrationTestTarget(
          fakeCliDeps({ client }),
          { yes: true, validate: false },
          new Map(),
          "Test again.",
        ),
    },
  ]),
)(
  "returns the result of a migration $entry deploy in $mode mode without saving the workspace, running hooks, loading the deployed applications, or printing it",
  async ({ json, planned, run }) => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log");
    using _json = jsonMode(json);
    const hook = vi.fn();
    register(hook);
    await expect(run()).resolves.toEqual({
      summary: expect.any(Object),
      status: "applied",
      workspaceId: "ws",
      changes: [],
    });
    expect(mocks.planTailorDB).toHaveBeenCalledWith(expect.objectContaining(planned));
    expect(mocks.resolveDeployWorkspace).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ keepSavedSelection: true }),
    );
    expect(hook).not.toHaveBeenCalled();
    expect(client.getApplication).not.toHaveBeenCalled();
    expect(logger.out).not.toHaveBeenCalled();
    expect(logger.success).not.toHaveBeenCalled();
  },
);
test("plans a migration target deploy with its snapshots, skipped steps, profile, and machine user", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  const migrationSkipSteps = new Map([["tailordb", ["backfill"]]]);
  const snapshots = new Map([["tailordb", { tables: { Committed: {} } } as never]]);
  mocks.results.tailorDB.context.tailorDBInputs = [{ namespace: "tailordb" } as never];
  Object.assign(mocks.target.application, {
    // Both namespaces define User, so the table-name check passes only on the snapshot.
    tailorDBServices: [
      { namespace: "tailordb", types: { User: {} }, typeSourceInfo: {} },
      { namespace: "audit", types: { User: {} }, typeSourceInfo: {} },
    ],
    staticWebsiteServices: [{ name: "web", customDomains: ["example.com"] }],
  });
  Object.assign(mocks.target.config, { staticWebsites: [{ name: "web" }] });
  await deployMigrationTestTarget(
    fakeCliDeps({ client }),
    { yes: true, validate: false, profile: "ci", migrationSkipSteps },
    snapshots,
    "Test again.",
    "admin",
  );
  expect(mocks.planTailorDB).toHaveBeenCalledWith(
    expect.objectContaining({
      application: expect.objectContaining({ staticWebsiteServices: [{ name: "web" }] }),
      expectedLocalStaticWebsiteNames: new Set(["web"]),
      noSchemaCheck: false,
      migrationSkipSteps,
      migrationRecoveryProfile: "ci",
      migrationTestSnapshots: snapshots,
      migrationMachineUserOverride: "admin",
    }),
  );
});
test("adds hook outputs to the JSON deployment result", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  using _json = jsonMode();
  register(() => ({ outputs: { value: 42 } }));
  await expect(
    deployFromCLI(fakeCliDeps({ client }), { yes: true, validate: false }, {}),
  ).resolves.toMatchObject({
    status: "applied",
    applications: [expect.objectContaining({ url: "https://app" })],
    deployedHooks: [{ application: "app", pluginId: "hook", outputs: { value: 42 } }],
  });
});
const MISSING_ORDER_APP = {
  resource: 'TailorDB table "Order"',
  resourceType: "tailordb.type",
  namespace: "db",
  name: "Order",
  scope: "resource",
  appId: "0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b81",
  reason: "publish-events",
} as const;

const deployedApplication = {
  name: "app",
  configPath: "/repo/tailor.config.ts",
  url: "https://app",
  domain: "app",
  aiGateways: [],
  staticWebsites: { web: { name: "web", url: "https://web" } },
};
const hookWithoutOutputs: Plugin = { id: "hook", description: "deploy test", onDeployed: () => {} };
const pluginWithoutHook: Plugin = { id: "plain", description: "deploy test" };
test.each([
  {
    mode: "JSON",
    json: true,
    plugins: "no plugin",
    registered: [],
    applications: [deployedApplication],
    lookups: 1,
  },
  {
    mode: "JSON",
    json: true,
    plugins: "a hook returning no outputs",
    registered: [hookWithoutOutputs],
    applications: [deployedApplication],
    lookups: 1,
  },
  { mode: "human", json: false, plugins: "no plugin", registered: [], lookups: 0 },
  {
    mode: "human",
    json: false,
    plugins: "a plugin without a hook",
    registered: [pluginWithoutHook],
    lookups: 0,
  },
  {
    mode: "human",
    json: false,
    plugins: "a hook returning no outputs",
    registered: [hookWithoutOutputs],
    lookups: 1,
  },
])(
  "returns the applied result in $mode mode with $plugins, loading the deployed applications $lookups time(s), without printing it",
  async ({ json, registered, applications, lookups }) => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log");
    using _json = jsonMode(json);
    mocks.target.plugins = registered;
    await expect(
      deployFromCLI(fakeCliDeps({ client }), { yes: true, validate: false }, {}),
    ).resolves.toEqual({
      summary: expect.any(Object),
      status: "applied",
      workspaceId: "ws",
      changes: [],
      applications,
    });
    expect(client.getApplication.mock.calls).toEqual(
      Array.from({ length: lookups }, () => [{ workspaceId: "ws", applicationName: "app" }]),
    );
    expect(client.getStaticWebsite.mock.calls).toEqual(
      Array.from({ length: lookups }, () => [{ workspaceId: "ws", name: "web" }]),
    );
    expect(logger.out).not.toHaveBeenCalled();
    expect(logger.success).not.toHaveBeenCalled();
  },
);
test("deploy() returns the applied changes and the deployed applications in human mode without a hook", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  mocks.results.staticWebsite.changeSet.creates.push({ name: "web" } as never);
  await expect(deploy({ confirm: () => true, validate: false })).resolves.toEqual({
    summary: expect.objectContaining({ create: 1 }),
    status: "applied",
    workspaceId: "ws",
    changes: [expect.objectContaining({ action: "create", name: "web" })],
    applications: [deployedApplication],
  });
  expect(logger.success).not.toHaveBeenCalled();
  expect(logger.out).not.toHaveBeenCalled();
});

function referenceWebsiteUrlFromEnv(
  onPrerequisite?: (client: OperatorClient) => Promise<void> | void,
) {
  mocks.target.config = {
    ...mocks.target.config,
    staticWebsites: [defineStaticWebSite("web", {})],
  };
  mocks.target.application = { ...mocks.target.application, env: { website: "web:url" } };
  mocks.prerequisite.mockImplementationOnce(async (bound) => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    mocks.target = {
      ...mocks.target,
      application: { ...mocks.target.application, env: { website: "https://web" } },
    };
    await onPrerequisite?.(bound);
  });
}

test("runs the original plugin once after the URL rebuild has been applied", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  referenceWebsiteUrlFromEnv();
  const hook = vi.fn(() => {
    expect(mocks.apply).toHaveBeenCalledOnce();
  });
  register(hook);
  await deploy({ confirm: () => true, validate: false });
  expect(hook).toHaveBeenCalledOnce();
});

test("applies a renamed application's cleanup delete from the plan the URL rebuild makes", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log", "newline");
  mocks.results.tailorDB.conflicts.push({
    resourceType: "tailordb.service",
    resourceLabel: "TailorDB namespace",
    resourceName: "db",
    currentOwner: "old-app",
  });
  referenceWebsiteUrlFromEnv(() => {
    mocks.results = { ...mocks.results, app: emptyPlanResults().app };
  });

  await deploy({ confirm: () => true, validate: false });

  const [, applied] = mocks.apply.mock.calls[0]!;
  expect(applied[0]!.app.deletes.map((del) => del.name)).toEqual(["old-app"]);
});

function planPrintedAt(): number | undefined {
  const { calls, invocationCallOrder } = vi.mocked(logger.log).mock;
  const index = calls.findIndex(([message]) => String(message).includes("Plan: "));
  return index === -1 ? undefined : invocationCallOrder[index];
}

test("prints the plan before asking to confirm a table deletion that is then declined", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log", "newline");
  using confirm = vi.spyOn(prompt, "confirm").mockResolvedValue(false);
  mocks.results.tailorDB.changeSet.type.deletes.push({ name: "Order", request: {} });

  await expect(
    deployFromCLI(fakeCliDeps({ client }), { validate: false }, {}),
  ).rejects.toMatchObject({
    code: "DEPLOY_CANCELLED",
  });

  expect(planPrintedAt()).toBeLessThan(confirm.mock.invocationCallOrder[0]!);
  expect(mocks.prerequisite).not.toHaveBeenCalled();
});

test("confirms a deletion against the printed plan before applying what the URL rebuild waits for", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log", "newline");
  using confirm = vi.spyOn(prompt, "confirm").mockResolvedValue(true);
  referenceWebsiteUrlFromEnv();
  mocks.results.tailorDB.changeSet.type.deletes.push({ name: "Order", request: {} });

  await deployFromCLI(fakeCliDeps({ client }), { validate: false }, {});

  expect(confirm).toHaveBeenCalledOnce();
  expect(planPrintedAt()).toBeLessThan(confirm.mock.invocationCallOrder[0]!);
  expect(confirm.mock.invocationCallOrder[0]).toBeLessThan(
    mocks.prerequisite.mock.invocationCallOrder[0]!,
  );
});

test("asks again only about what the URL rebuild's plan adds, and reports the warnings of both plans", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log", "newline");
  using confirm = vi.spyOn(prompt, "confirm").mockResolvedValue(true);
  mocks.results.tailorDB.changeSet.type.deletes.push({ name: "Order", request: {} });
  mocks.fetchMissingDependentApps.mockResolvedValue([MISSING_ORDER_APP]);
  referenceWebsiteUrlFromEnv(() => {
    mocks.results = {
      ...mocks.results,
      functionRegistry: {
        ...mocks.results.functionRegistry,
        unmanaged: [
          {
            resourceType: "function_registry",
            resourceLabel: "Function",
            resourceName: "legacy",
          },
        ],
      },
    };
  });

  const result = await deployFromCLI(fakeCliDeps({ client }), { validate: false }, {});

  expect(confirm.mock.calls.map(([options]) => options.message)).toEqual([
    "Continue without them?",
    "Are you sure you want to delete these resources?",
    'Allow tailor to manage these resources for "app"?',
  ]);
  expect(result).toMatchObject({
    status: "applied",
    warnings: [
      { type: "unmanaged", resourceType: "function_registry", name: "legacy" },
      { type: "missingDependentApp", resourceType: "tailordb.type", name: "Order" },
    ],
  });
  expect(confirm.mock.invocationCallOrder[2]).toBeGreaterThan(
    mocks.prerequisite.mock.invocationCallOrder[0]!,
  );
  expect(mocks.apply).toHaveBeenCalledOnce();
});

describe("a protected resource", () => {
  const externalSecret = {
    name: "api-keys/external",
    secretName: "external",
    workspaceId: "ws",
    vaultName: "api-keys",
  };
  const kept = [
    { resourceType: "secret.secret", name: "api-keys/external", namespace: "api-keys" },
  ];

  beforeEach(() => {
    client.listMetadata.mockResolvedValue({
      results: [{ trn: "trn:v1:workspace:ws:vault:api-keys:secret:external" }],
      nextPageToken: "",
    });
  });

  test("is left out of the deletions without asking, and reported once after the URL rebuild reuses its plan", async () => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log", "newline");
    const keptWhilePlanning = [
      { resourceType: "auth.machine_user", name: "external", namespace: "auth" },
      { resourceType: "auth.oauth2_client", name: "external", namespace: "auth" },
      { resourceType: "auth.oauth2_client", name: "external", namespace: "staff" },
    ] as const;
    mocks.results.auth.kept.push(...keptWhilePlanning);
    mocks.results.secretManager.secretChangeSet.deletes.push(externalSecret);
    referenceWebsiteUrlFromEnv();

    const result = await deploy({ validate: false });

    expect(result).toMatchObject({
      status: "applied",
      changes: [],
      kept: [...keptWhilePlanning, ...kept],
    });
    const [, applied] = mocks.apply.mock.calls[0]!;
    expect(applied[0]!.secretManager.secretChangeSet.deletes).toEqual([]);
    expect(applied[0]!.kept).toEqual([...keptWhilePlanning, ...kept]);
  });

  test("does not stop a deploy that is already applying when the label is added", async () => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log", "newline");
    client.listMetadata.mockResolvedValueOnce({ results: [], nextPageToken: "" });
    mocks.results.secretManager.secretChangeSet.updates.push({ ...externalSecret, value: "value" });
    referenceWebsiteUrlFromEnv();

    await expect(deploy({ confirm: () => true, validate: false })).resolves.toMatchObject({
      status: "applied",
    });
  });

  test("is listed in the text plan", async () => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log", "newline");
    mocks.results.secretManager.secretChangeSet.deletes.push(externalSecret);

    await runDeployCommand({ dryRun: true, validate: false });
    const text = vi.mocked(logger.out).mock.calls.flat().join("\n");
    expect(text).toContain('Secret Manager secret "api-keys/external"');
  });

  test("is listed in the JSON plan", async () => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log", "newline");
    using _json = jsonMode();
    mocks.results.secretManager.secretChangeSet.deletes.push(externalSecret);

    await runDeployCommand({ dryRun: true, validate: false });
    expect(logger.out).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: expect.objectContaining({ delete: 0 }),
        confirmations: [],
        kept,
      }),
    );
  });

  test.for([{ dryRun: true }, { yes: true }])(
    "stops a deploy with %o whose config declares it, before anything is applied",
    async (options) => {
      using _logger = silenceLogger("info", "warn", "success", "out", "log", "newline");
      mocks.results.secretManager.secretChangeSet.updates.push({
        ...externalSecret,
        value: "value",
      });

      await expect(
        deployFromCLI(fakeCliDeps({ client }), { validate: false, ...options }, {}),
      ).rejects.toMatchObject({
        code: "PROTECTED_RESOURCE_CONFLICT",
        context: { resources: kept },
      });
      expect(mocks.prerequisite).not.toHaveBeenCalled();
      expect(mocks.apply).not.toHaveBeenCalled();
    },
  );

  test("stops the deploy when the labels cannot be read", async () => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log", "newline");
    client.listMetadata.mockRejectedValue(new Error("labels unavailable"));

    await expect(deploy({ confirm: () => true, validate: false })).rejects.toThrow(
      "labels unavailable",
    );
    expect(mocks.apply).not.toHaveBeenCalled();
  });
});

const confirmMovedApp = () => true;

test.each([
  {
    entry: "deploy() where the CLI could ask",
    interactive: true,
    run: () => deploy({ dryRun: true, validate: false }),
    asks: false,
  },
  {
    entry: "tailor deploy at a terminal",
    interactive: true,
    run: () => deployFromCLI(fakeCliDeps({ client }), { dryRun: true, validate: false }, {}),
    asks: true,
  },
  {
    entry: "deploy() with confirmAppIdMove",
    interactive: false,
    run: () => deploy({ dryRun: true, validate: false, confirmAppIdMove: confirmMovedApp }),
    asks: confirmMovedApp,
  },
  {
    entry: "tailor deploy off a terminal",
    interactive: false,
    run: () => deployFromCLI(fakeCliDeps({ client }), { dryRun: true, validate: false }, {}),
    asks: false,
  },
])(
  "$entry asks about a moved app directory and the workspace, and does not resolve it as a migration test",
  async ({ interactive, run, asks }) => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log", "newline");
    mocks.canPrompt.mockReturnValue(interactive);

    await run();

    const confirmAppIdMove = asks === true ? promptAppIdMove : asks || undefined;
    expect(mocks.loadDeployConfigs).toHaveBeenCalledWith(
      expect.objectContaining({ confirmAppIdMove }),
    );
    expect(mocks.resolveDeployWorkspace).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        keepSavedSelection: false,
        prompts: asks === true ? deployWorkspacePrompts : undefined,
      }),
    );
  },
);

describe("deploy() for API callers", () => {
  const ORDER_DELETION = { type: "delete", resourceType: "tailordb.type", name: "Order" };

  function deleteOrderTable() {
    mocks.results.tailorDB.changeSet.type.deletes.push({ name: "Order", request: {} });
  }

  test("stops a plan that needs a confirmation before applying it when neither confirm nor yes is given, without asking", async () => {
    using prompted = vi.spyOn(prompt, "confirm").mockResolvedValue(true);
    deleteOrderTable();

    await expect(deploy({ validate: false })).rejects.toMatchObject({
      code: "DEPLOY_CONFIRMATION_REQUIRED",
      suggestion:
        "Pass `confirm`, a callback that receives the plan and returns whether to apply it, such as `confirm: () => true`.",
      context: { confirmations: [ORDER_DELETION] },
    });
    expect(prompted).not.toHaveBeenCalled();
    expect(mocks.prerequisite).not.toHaveBeenCalled();
  });

  test.each([{}, { yes: false }])(
    "cancels without applying anything when confirm declines, given $0",
    async (options) => {
      deleteOrderTable();

      await expect(
        deploy({ validate: false, confirm: async () => false, ...options }),
      ).rejects.toMatchObject({
        code: "DEPLOY_CANCELLED",
        suggestion: "Approve the plan in `confirm` to apply it.",
      });
      expect(mocks.prerequisite).not.toHaveBeenCalled();
    },
  );

  test("passes the plan to confirm, asks again only about what the URL rebuild's plan adds, and applies it once confirm approves", async () => {
    const confirm = vi.fn((_plan: DeployPlan) => true);
    deleteOrderTable();
    referenceWebsiteUrlFromEnv(() => {
      mocks.results = {
        ...mocks.results,
        functionRegistry: {
          ...mocks.results.functionRegistry,
          unmanaged: [
            {
              resourceType: "function_registry",
              resourceLabel: "Function",
              resourceName: "legacy",
            },
          ],
        },
      };
    });

    await expect(deploy({ validate: false, confirm })).resolves.toMatchObject({
      status: "applied",
    });

    expect(confirm.mock.calls.map(([plan]) => plan.confirmations)).toEqual([
      [ORDER_DELETION],
      [{ type: "unmanaged", resourceType: "function_registry", name: "legacy" }],
    ]);
    expect(confirm).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ summary: expect.objectContaining({ delete: 1 }) }),
    );
    expect(mocks.apply).toHaveBeenCalledOnce();
  });

  function deleteWorkflow(countOpen: () => bigint) {
    mocks.results.workflow.changeSet.deletes.push({
      name: "approval",
      workspaceId: "ws",
      workflowId: "approval-id",
      usedJobNames: [],
    });
    const { listWorkflowExecutions } = client;
    listWorkflowExecutions.mockImplementation(async () => ({ totalCount: countOpen() }));
    onTestFinished(() => {
      listWorkflowExecutions.mockImplementation(async () => ({ executions: [] }));
    });
  }

  test.each([
    { executions: "2 open executions", countOpen: () => 2n, openExecutions: 2 },
    {
      executions: "executions it cannot count",
      countOpen: () => {
        throw new ConnectError("down", Code.Unavailable);
      },
      openExecutions: "unknown",
    },
  ])(
    "stops before deleting a workflow with $executions without confirm",
    async ({ countOpen, openExecutions }) => {
      deleteWorkflow(countOpen);

      await expect(deploy({ validate: false })).rejects.toMatchObject({
        code: "DEPLOY_CONFIRMATION_REQUIRED",
        context: {
          confirmations: [
            { type: "delete", resourceType: "workflow", name: "approval", openExecutions },
          ],
        },
      });
      expect(mocks.prerequisite).not.toHaveBeenCalled();
    },
  );

  test("does not ask again about a workflow whose open executions change before the URL rebuild plans its deletion", async () => {
    const confirm = vi.fn((_plan: DeployPlan) => true);
    let open = 2n;
    deleteWorkflow(() => open);
    referenceWebsiteUrlFromEnv(() => {
      open = 3n;
      mocks.results = { ...mocks.results, workflow: emptyPlanResults().workflow };
      deleteWorkflow(() => open);
    });

    await deploy({ validate: false, confirm });

    expect(confirm.mock.calls.map(([plan]) => plan.confirmations)).toEqual([
      [{ type: "delete", resourceType: "workflow", name: "approval", openExecutions: 2 }],
    ]);
  });

  test("does not call confirm for a dry run", async () => {
    const confirm = vi.fn(() => true);
    deleteOrderTable();

    await expect(deploy({ dryRun: true, validate: false, confirm })).resolves.toMatchObject({
      status: "dryRun",
      confirmations: [ORDER_DELETION],
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  test("approves every confirmation with the deprecated yes", async () => {
    deleteOrderTable();

    // oxlint-disable-next-line typescript/no-deprecated -- the deprecated option keeps working until v3
    await expect(deploy({ validate: false, yes: true })).resolves.toMatchObject({
      status: "applied",
    });
  });

  test("stops before loading anything when the deprecated yes: true comes with confirm", async () => {
    const confirm = vi.fn(() => false);
    deleteOrderTable();

    // oxlint-disable-next-line typescript/no-deprecated -- the deprecated option keeps working until v3
    await expect(deploy({ validate: false, yes: true, confirm })).rejects.toMatchObject({
      code: "DEPLOY_OPTIONS_CONFLICT",
      suggestion:
        "Pass `confirm` alone; `confirm: () => true` approves every confirmation as `yes: true` did.",
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(mocks.loadDeployConfigs).not.toHaveBeenCalled();
  });

  test("prints nothing while it plans, confirms, rebuilds, and applies", async () => {
    using stderr = captureStderr();
    using stdout = captureStdoutStream();
    deleteOrderTable();
    referenceWebsiteUrlFromEnv();
    register(() => {});

    await deploy({ validate: false, confirm: () => true });
    await deploy({ dryRun: true, validate: false });

    expect(stdout.output).toBe("");
    expect(stderr.output).toBe("");
  });

  test("reports a migration run's warning notice in the result's warnings as well as onProgress", async () => {
    const notice = {
      type: "migrationNotice",
      namespace: "main-db",
      migrationNumber: 2,
      level: "warn",
      message: "migration 0002 runs again",
      suggestion: "Make its steps safe to rerun.",
    } as const;
    mocks.apply.mockImplementationOnce(async () => {
      reportDeployProgress({ ...notice, level: "info", message: "resuming" });
      reportDeployProgress(notice);
      return { maintenance: [], labelRejections: [] };
    });
    const events: DeployProgressEvent[] = [];

    const result = await deploy({ validate: false, onProgress: (event) => events.push(event) });

    expect(events).toContainEqual(notice);
    expect(result.status === "applied" && result.warnings).toEqual([
      {
        type: "migrationNotice",
        message: "migration 0002 runs again",
        suggestion: "Make its steps safe to rerun.",
        context: { namespace: "main-db", migrationNumber: 2 },
      },
    ]);
  });

  test("rejects with the signal's reason before loading anything when the signal already aborted", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    controller.abort(reason);

    await expect(deploy({ validate: false, signal: controller.signal })).rejects.toBe(reason);
    expect(mocks.loadDeployConfigs).not.toHaveBeenCalled();
    expect(errorToJson(reason).error.context).toBeUndefined();
  });

  test.each([
    {
      step: "confirms",
      abortDuring: (abort: () => void) => {
        deleteOrderTable();
        return {
          confirm: () => {
            abort();
            return true;
          },
        };
      },
    },
    {
      step: "checks the TailorDB migration state",
      abortDuring: (abort: () => void) => {
        mocks.preflight.mockImplementationOnce(async () => abort());
        return {};
      },
    },
  ])("applies nothing when the signal aborts while it $step", async ({ abortDuring }) => {
    const controller = new AbortController();
    const reason = new Error("stop");
    const options = abortDuring(() => controller.abort(reason));

    await expect(deploy({ validate: false, signal: controller.signal, ...options })).rejects.toBe(
      reason,
    );
    expect(mocks.prerequisite).not.toHaveBeenCalled();
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  test.each([
    {
      step: "the prerequisite resources",
      arrange: (send: (client: OperatorClient) => Promise<void>) =>
        mocks.prerequisite.mockImplementationOnce(async (bound) => await send(bound)),
    },
    {
      step: "the remaining resources",
      arrange: (send: (client: OperatorClient) => Promise<void>) =>
        mocks.apply.mockImplementationOnce(async (bound) => {
          await send(bound);
          return { maintenance: [], labelRejections: [] };
        }),
    },
    {
      step: "the remaining resources after the URL rebuild",
      arrange: (send: (client: OperatorClient) => Promise<void>) => {
        referenceWebsiteUrlFromEnv(async (bound) => {
          await bound.createWorkspace({});
        });
        mocks.apply.mockImplementationOnce(async (bound) => {
          await send(bound);
          return { maintenance: [], labelRejections: [] };
        });
      },
    },
  ])(
    "sends no change of $step when the signal aborts while it waits to be sent, though the deploy sent one before",
    async ({ arrange }) => {
      const controller = new AbortController();
      const reason = new Error("stop");
      const changes = withOperatorClientMocks(client, { createWorkspace: {}, deleteWorkspace: {} });
      const sending = withSendGate(changes, (method) => {
        if (method === "deleteWorkspace") controller.abort(reason);
      });
      mocks.resolveDeployWorkspace.mockImplementationOnce(async () => {
        const bound = deployCall()?.bind(sending) ?? sending;
        await bound.createWorkspace({});
        return { workspaceId: "ws", client: bound };
      });
      arrange(async (bound) => {
        await bound.deleteWorkspace({});
      });

      await expect(
        deploy({ confirm: () => true, validate: false, signal: controller.signal }),
      ).rejects.toBe(reason);
      expect(changes.createWorkspace).toHaveBeenCalledWith({}, expect.anything());
      expect(changes.deleteWorkspace).not.toHaveBeenCalled();
    },
  );

  test.each([
    { when: "aborts during its last hook", aborts: true, reclaims: 0, received: 1 },
    { when: "does not abort", aborts: false, reclaims: 1, received: 0 },
  ])(
    "returns the result of a deploy whose signal $when, reclaiming finished workflow runs only without an abort and reporting an abort it receives while it runs, and none after it settles",
    async ({ aborts, reclaims, received }) => {
      const listWorkflowJobFunctions = vi.fn(async () => ({ jobFunctions: [], nextPageToken: "" }));
      Object.assign(client, { listWorkflowJobFunctions });
      onTestFinished(() => {
        Reflect.deleteProperty(client, "listWorkflowJobFunctions");
      });
      const controller = new AbortController();
      const hookRuns = Promise.withResolvers<void>();
      const hookEnds = Promise.withResolvers<void>();
      register(async () => {
        hookRuns.resolve();
        await hookEnds.promise;
        return { outputs: { done: true } };
      });
      const events: DeployProgressEvent[] = [];
      const abortsReceived = () => events.filter((event) => event.type === "abortReceived");

      const deploying = deploy({
        validate: false,
        signal: controller.signal,
        onProgress: (event) => events.push(event),
      });
      await hookRuns.promise;
      if (aborts) controller.abort(new Error("stop"));
      expect(abortsReceived()).toHaveLength(received);
      hookEnds.resolve();

      await expect(deploying).resolves.toMatchObject({ status: "applied" });
      expect(listWorkflowJobFunctions).toHaveBeenCalledTimes(reclaims);
      controller.abort(new Error("after the deploy"));
      expect(abortsReceived()).toHaveLength(received);
    },
  );

  test("rejects with the signal's reason when it stops a step, returning what the step left as deployAborted", async () => {
    using _logger = silenceLogger("warn", "log");
    const controller = new AbortController();
    const reason = new Error("stop");
    mocks.apply.mockImplementationOnce(async () => {
      controller.abort(reason);
      throw CLIError({
        code: "MIGRATION_OUTCOME_UNKNOWN",
        message: "Lost track of migration main-db/0002 while it ran: stop",
        suggestion: "Run `tailor workflow executions` until its execution has finished.",
        context: { namespace: "main-db", migrationNumber: 2, workflowName: "wf" },
      });
    });

    const rejection = await deploy({ validate: false, signal: controller.signal }).catch(
      (error: unknown) => error,
    );

    expect(rejection).toBe(reason);
    expect(errorToJson(rejection).error.context).toEqual({
      warnings: [
        {
          type: "deployAborted",
          message: "Lost track of migration main-db/0002 while it ran: stop",
          suggestion: "Run `tailor workflow executions` until its execution has finished.",
          context: {
            error: expect.objectContaining({
              code: "MIGRATION_OUTCOME_UNKNOWN",
              context: { namespace: "main-db", migrationNumber: 2, workflowName: "wf" },
            }),
          },
        },
      ],
    });
  });

  const IDP_WARNING = {
    type: "idpPermissionMissing",
    message: 'IdP service "idp" has no permission configured.',
    context: { namespace: "idp" },
  } as const;

  test("adds the warnings it reported before failing to the error, migration notices included", async () => {
    using _logger = silenceLogger("warn");
    const failure = new Error("apply failed");
    mocks.apply.mockImplementationOnce(async () => {
      reportWarning(IDP_WARNING);
      reportDeployProgress({
        type: "migrationNotice",
        namespace: "main-db",
        migrationNumber: 2,
        level: "warn",
        message: "rolled back",
      });
      throw failure;
    });

    const rejection = await deploy({ validate: false }).catch((error: unknown) => error);

    expect(rejection).toBe(failure);
    expect(errorToJson(rejection).error.context).toEqual({
      warnings: [
        IDP_WARNING,
        {
          type: "migrationNotice",
          message: "rolled back",
          context: { namespace: "main-db", migrationNumber: 2 },
        },
      ],
    });
  });

  test.each([
    { status: "applied", options: {}, plans: true },
    { status: "dryRun", options: { dryRun: true }, plans: true },
    { status: "buildOnly", options: { buildOnly: true }, plans: false },
  ] as const)(
    "returns a warning it printed and the type definitions it could not generate after the plan's warnings in the $status result's warnings",
    async ({ status, options, plans }) => {
      using _logger = silenceLogger("warn");
      const error = { code: "UNEXPECTED_ERROR", message: "disk full" };
      mocks.results.secretManager.skippedSecrets.push("vault/api-key");
      mocks.buildDeploymentTargets.mockImplementationOnce(async () => {
        reportWarning(IDP_WARNING);
        reportDeployProgress({
          type: "typeDefinitionsGenerated",
          configPath: "/app/tailor.config.ts",
          result: { written: false, reason: "failed", error },
        });
        return [mocks.target];
      });

      const result = await deploy({ validate: false, ...options });

      expect(result).toMatchObject({
        status,
        warnings: [
          ...(plans
            ? [{ type: "skippedSecret", resourceType: "secret.secret", name: "vault/api-key" }]
            : []),
          IDP_WARNING,
          {
            type: "typeDefinitionsFailed",
            message: "Could not generate the type definitions of /app/tailor.config.ts: disk full",
            context: { configPath: "/app/tailor.config.ts", error },
          },
        ],
      });
    },
  );

  test.each([
    { created: true, workspaceCreated: true },
    { created: false, workspaceCreated: undefined },
  ])(
    "says whether it created the workspace when created is $created",
    async ({ created, workspaceCreated }) => {
      mocks.resolveDeployWorkspace.mockResolvedValueOnce({ workspaceId: "ws", client, created });

      const result = await deploy({ validate: false });

      expect(result.status === "applied" && result.workspaceCreated).toBe(workspaceCreated);
    },
  );

  test("returns the app ids it wrote to the lock and the configs", async () => {
    const changes = [
      { type: "appIdRecorded", key: "apps/b", id: "id-b", movedFrom: "apps/a" },
      { type: "appIdMovedToLock", key: "apps/b" },
      { type: "appIdInjected", configPath: "/c/tailor.config.ts", id: "id-c" },
    ] as const;
    mocks.loadDeployConfigs.mockImplementationOnce(async () => {
      for (const change of changes) reportDeployProgress(change);
      return loadedConfigs();
    });

    const result = await deploy({ validate: false });

    expect(result).toMatchObject({ status: "applied", appIdChanges: changes });
  });

  test("finishes the deploy when onProgress throws, and warns about it", async () => {
    using stderr = captureStderr();
    mocks.apply.mockImplementationOnce(async () => {
      reportDeployProgress({ type: "migrationStarted", namespace: "main-db", migrationNumber: 2 });
      reportDeployProgress({ type: "migrationRunEnded", namespace: "main-db", migrationNumber: 2 });
      return { maintenance: [], labelRejections: [] };
    });
    const onProgress = vi.fn((_event: DeployProgressEvent) => {
      throw new Error("listener failed");
    });

    await expect(deploy({ validate: false, onProgress })).resolves.toMatchObject({
      status: "applied",
    });

    expect(onProgress).toHaveBeenCalledTimes(2);
    expect(stderr.output).toContain("A progress listener failed: listener failed");
  });

  test("reports the URL rebuild through onProgress", async () => {
    const events: unknown[] = [];
    referenceWebsiteUrlFromEnv();

    await deploy({
      confirm: () => true,
      validate: false,
      onProgress: (event) => events.push(event),
    });

    expect(events).toContainEqual({ type: "rebuildingForStaticWebsiteUrls" });
  });

  function addInvalidRequest() {
    mocks.results.tailorDB.changeSet.service.creates.push({
      name: "main",
      request: { workspaceId: "not-a-uuid", namespaceName: "main" },
    } as never);
  }

  test.each([
    { options: {}, outcome: "DEPLOY_VALIDATION_FAILED" },
    { options: { validate: false }, outcome: "dryRun" },
    { options: { noValidate: true }, outcome: "dryRun" },
    { options: { noValidate: false }, outcome: "DEPLOY_VALIDATION_FAILED" },
    { options: { validate: true, noValidate: true }, outcome: "DEPLOY_VALIDATION_FAILED" },
    { options: { validate: false, noValidate: false }, outcome: "dryRun" },
  ])("validates the plan for $options: $outcome", async ({ options, outcome }) => {
    using _logger = silenceLogger("error", "log");
    addInvalidRequest();

    const settled = await deploy({ dryRun: true, ...options }).then(
      (result) => result.status,
      (error: unknown) => (error as { code?: string }).code,
    );

    expect(settled).toBe(outcome);
  });

  test.each([
    { options: {}, noCache: false },
    { options: { cache: false }, noCache: true },
    { options: { noCache: true }, noCache: true },
    { options: { cache: true, noCache: true }, noCache: false },
    { options: { cache: false, noCache: false }, noCache: true },
  ])(
    "builds with the bundle cache for $options unless noCache is $noCache",
    async ({ options, noCache }) => {
      await deploy({ dryRun: true, validate: false, ...options });

      expect(mocks.buildDeploymentTargets).toHaveBeenCalledWith(
        expect.objectContaining({ noCache }),
      );
    },
  );

  test.each([
    { options: {}, noSchemaCheck: false },
    { options: { schemaCheck: false }, noSchemaCheck: true },
    { options: { schemaCheck: true }, noSchemaCheck: false },
  ])(
    "plans TailorDB with the schema check for $options unless $noSchemaCheck",
    async ({ options, noSchemaCheck }) => {
      await deploy({ dryRun: true, validate: false, ...options });

      expect(mocks.planTailorDB).toHaveBeenCalledWith(expect.objectContaining({ noSchemaCheck }));
    },
  );
});

describe("the deploy lock", () => {
  const steps = () => {
    const order: string[] = [];
    const record = (name: string) => () => {
      order.push(name);
    };
    client.acquireDeployLock.mockImplementationOnce(async () => {
      record("acquire")();
      return await deployLockRpcs().acquireDeployLock();
    });
    client.releaseDeployLock.mockImplementationOnce(async () => {
      record("release")();
      return {};
    });
    mocks.resolveDeployWorkspace.mockImplementationOnce(async () => {
      record("workspace")();
      return { workspaceId: "ws", client };
    });
    mocks.buildDeploymentTargets.mockImplementationOnce(async () => {
      record("build")();
      return [mocks.target];
    });
    register(record("hook"));
    return order;
  };

  test("is held from the build to the last hook, taken with the login of the profile", async () => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log");
    const order = steps();

    await deploy({ confirm: () => true, validate: false, profile: "ci" });

    const tokens = vi.mocked(defaultCliDeps.initOperatorClient).mock.calls.map(([token]) => token);
    expect(tokens).toEqual([testProfileToken("ci")]);
    expect(order).toEqual(["workspace", "acquire", "build", "hook", "release"]);
    expect(client.acquireDeployLock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ workspaceId: "ws", operation: "deploy", waiting: false }),
      expect.anything(),
    );
  });

  test.each([
    { hook: "fails", ends: "exit 1", outcome: "PLUGIN_COMMAND_FAILED" },
    { hook: "returns", ends: "exit 0", outcome: "ended" },
  ])("is released after the other commands of a hook that $hook ended", async (scenario) => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log");
    const order: string[] = [];
    client.releaseDeployLock.mockImplementationOnce(async () => {
      order.push("release");
      return {};
    });
    register(async ({ exec }) => {
      const options = { workingDir: process.cwd() };
      const seconds = scenario.hook === "fails" ? 60 : 0.3;
      void exec(`exec sleep ${seconds}`, options).then(
        () => order.push("ended"),
        (error: { code: string }) => order.push(error.code),
      );
      await exec(scenario.ends, options);
    });

    await deploy({ validate: false }).catch(() => {});

    expect(order).toEqual([scenario.outcome, "release"]);
  });

  test("is released after a command that another command's end started", async () => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log");
    const order: string[] = [];
    client.releaseDeployLock.mockImplementationOnce(async () => {
      order.push("release");
      return {};
    });
    register(({ exec }) => {
      const run = async (command: string) => await exec(command, { workingDir: process.cwd() });
      const sh = async (command: string) => await run(command);
      const publish = async () => {
        await sh("exit 0");
        await sh("sleep 0.3");
        order.push("ended");
      };
      void publish();
    });

    await deploy({ validate: false });

    expect(order).toEqual(["ended", "release"]);
  });

  test.each([
    { when: "after the hook ended", rest: "exit 0" },
    { when: "while the hook ran", rest: "sleep 0.3" },
  ])("is released although a command that no hook awaited failed $when", async ({ rest }) => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log", "debug");
    register(async ({ exec }) => {
      const options = { workingDir: process.cwd() };
      void exec(rest === "exit 0" ? "sleep 0.3; exit 3" : "exit 3", options);
      await exec(rest, options);
    });

    await expect(deploy({ validate: false })).resolves.toMatchObject({ status: "applied" });

    expect(client.releaseDeployLock).toHaveBeenCalledOnce();
    expect(logger.debug).toHaveBeenCalledWith(
      expect.stringMatching(/^A command of a hook failed: Command failed: .*exit 3/),
    );
  });

  test("is released although a failing hook left commands that no one awaits", async () => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log");
    register(({ exec }) => {
      const options = { workingDir: process.cwd() };
      void exec("exec sleep 60", options);
      queueMicrotask(() => setImmediate(() => void exec("exit 0", options)));
      throw new Error("publish failed");
    });

    await expect(deploy({ validate: false })).rejects.toMatchObject({
      code: "DEPLOYED_HOOK_FAILED",
    });

    expect(client.releaseDeployLock).toHaveBeenCalledOnce();
  });

  test("is waited for as long as lockWaitTimeout says, reporting the holder", async () => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log");
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    client.acquireDeployLock.mockRejectedValueOnce(heldDeployLock());
    const onProgress = vi.fn();

    const deployed = deploy({ validate: false, lockWaitTimeout: 10_000, onProgress });
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(deployed).resolves.toMatchObject({ status: "applied" });
    expect(onProgress).toHaveBeenCalledWith({
      type: "waitingForDeployLock",
      workspaceId: "ws",
      holder: expect.objectContaining({ user: "alice@example.com" }),
    });
  });

  test("tells the plan which earlier runs the deploy waited for", async () => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log");
    const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
    Object.assign(mocks.target.config, { db: { "main-db": { files: [] } } });
    client.listWorkflows.mockResolvedValue({
      workflows: [{ name: "tailordb-migration--main-db--0002" }],
      nextPageToken: "",
    });
    client.listWorkflowExecutions.mockResolvedValueOnce({
      executions: [{ id, status: WorkflowExecution_Status.RUNNING }],
    });
    client.getWorkflowExecution.mockResolvedValueOnce({
      execution: { id, status: WorkflowExecution_Status.FAILED },
    });
    client.getMetadata.mockResolvedValueOnce({
      metadata: {
        labels: {
          "sdk-migration-in-progress": "m0002",
          "sdk-migration-execution": `e${id.replaceAll("-", "")}`,
        },
      },
    });

    await deploy({ confirm: () => true, validate: false });

    expect(mocks.planTailorDB).toHaveBeenCalledWith(
      expect.objectContaining({ awaitedMigrationRuns: new Set([id]) }),
    );
  });

  test("is not taken by a dry run, which warns about its holder", async () => {
    client.getDeployLock.mockResolvedValueOnce({ lock: deployLock() });

    await expect(deploy({ dryRun: true, validate: false })).resolves.toMatchObject({
      status: "dryRun",
      warnings: [
        {
          type: "deployLockHeld",
          message: expect.stringContaining("is locked by alice@example.com (tailor deploy, since"),
          context: { workspaceId: "ws", holder: { lockId: "lock-id" } },
        },
      ],
    });
    expect(client.acquireDeployLock).not.toHaveBeenCalled();
  });

  test("stops the deploy with DEPLOY_LOCK_LOST once lost, without reporting an abort", async () => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log");
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    client.renewDeployLock.mockRejectedValueOnce(new ConnectError("no match", Code.Aborted));
    mocks.prerequisite.mockImplementationOnce(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    const onProgress = vi.fn();
    const hook = vi.fn();
    register(hook);

    const error = await deploy({ validate: false, onProgress }).catch((thrown: unknown) => thrown);

    expect(error).toMatchObject({
      code: "DEPLOY_LOCK_LOST",
      details: expect.stringContaining("Lost the deploy lock"),
    });
    expect(errorToJson(error).error.context).not.toHaveProperty("warnings");
    expect(hook).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalledWith({ type: "abortReceived" });
  });

  test("is passed to the commands a hook runs, with exec or on its own", async () => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log");
    vi.stubEnv("TAILOR_DEPLOY_LOCK", "");
    const seen: Array<string | undefined> = [];
    register(async ({ exec }) => {
      const inherited = process.env.TAILOR_DEPLOY_LOCK;
      seen.push(inherited);
      vi.stubEnv("TAILOR_DEPLOY_LOCK", "another-workspace:OTHER:/other.json");
      const printed = await exec(`node -p process.env.TAILOR_DEPLOY_LOCK`, {
        workingDir: process.cwd(),
        output: "capture",
      });
      seen.push(printed.stdout.trim());
      vi.stubEnv("TAILOR_DEPLOY_LOCK", inherited);
    });

    await deploy({ validate: false });

    const lock = expect.stringMatching(`^ws:${DEPLOY_LOCK_TOKEN}:`);
    expect(seen).toEqual([lock, lock]);
    expect(process.env.TAILOR_DEPLOY_LOCK).toBeFalsy();
  });

  test.each([
    { caller: "`tailor deploy`", run: () => runDeployCommand({ validate: false }), own: true },
    { caller: "deploy()", run: () => deploy({ validate: false }), own: false },
  ])(
    "runs a hook's command in a process group of its own: $own, from $caller",
    async (scenario) => {
      using _logger = silenceLogger("info", "warn", "success", "out", "log");
      const ids: string[] = [];
      register(async ({ exec }) => {
        const { stdout } = await exec("echo $$; ps -o pgid= -p $$", {
          workingDir: process.cwd(),
          output: "capture",
        });
        ids.push(...stdout.trim().split(/\s+/));
      });

      await scenario.run();

      const [pid, group] = ids;
      expect(group === pid).toBe(scenario.own);
    },
  );

  test("ends the command a hook runs once lost", async () => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log");
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date", "performance"] });
    onTestFinished(() => void vi.useRealTimers());
    client.renewDeployLock.mockRejectedValueOnce(new ConnectError("no match", Code.Aborted));
    let command: Promise<unknown> | undefined;
    register(async ({ exec }) => {
      command = exec("exec sleep 60", { workingDir: process.cwd() });
      await vi.advanceTimersByTimeAsync(20_000);
      await command;
    });

    await expect(deploy({ validate: false })).rejects.toMatchObject({ code: "DEPLOY_LOCK_LOST" });
    await expect(command).rejects.toMatchObject({
      code: "PLUGIN_COMMAND_FAILED",
      message: expect.stringContaining("SIGTERM"),
    });
  });

  test("keeps two deploys of one process from interleaving", async () => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log");
    let held = false;
    const lockClient = mockOperatorClient({
      ...deployLockRpcs(),
      acquireDeployLock: async () => {
        if (held) throw heldDeployLock();
        held = true;
        return await deployLockRpcs().acquireDeployLock();
      },
      releaseDeployLock: async () => {
        held = false;
        return {};
      },
    });
    vi.mocked(defaultCliDeps.initOperatorClient).mockResolvedValue(lockClient);
    mocks.apply.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { maintenance: [], labelRejections: [] };
    });

    const runs = await Promise.allSettled([
      deploy({ validate: false }),
      deploy({ validate: false }),
    ]);

    expect(runs.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(runs.find(({ status }) => status === "rejected")).toMatchObject({
      reason: {
        code: "DEPLOY_LOCK_HELD",
        message: expect.stringContaining("alice@example.com"),
      },
    });
    expect(mocks.buildDeploymentTargets).toHaveBeenCalledOnce();
    expect(mocks.apply).toHaveBeenCalledOnce();
  });
});
test("does not execute hooks after resource application fails", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  const hook = vi.fn();
  register(hook);
  mocks.apply.mockRejectedValueOnce(new Error("apply failed"));
  await expect(deploy({ confirm: () => true, validate: false })).rejects.toThrow("apply failed");
  expect(hook).not.toHaveBeenCalled();
});

function rejectApplicationLabels() {
  mocks.apply.mockResolvedValueOnce({
    maintenance: [],
    labelRejections: [applicationLabelRejection("app")],
  });
}

test("runs hooks before failing on application labels the platform rejected", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  const hook = vi.fn();
  register(hook);
  rejectApplicationLabels();
  await expect(deploy({ confirm: () => true, validate: false })).rejects.toMatchObject({
    code: "DEPLOY_LABEL_LIMIT_EXCEEDED",
  });
  expect(hook).toHaveBeenCalledOnce();
  expect(logger.success).not.toHaveBeenCalled();
  expect(workspaceLabelWrites()).toEqual([{ "sdk-version": "v1-2-3" }]);
});

test("fails a JSON deploy on rejected application labels without loading the result", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  using _json = jsonMode();
  rejectApplicationLabels();
  await expect(
    deployFromCLI(fakeCliDeps({ client }), { yes: true, validate: false }, {}),
  ).rejects.toMatchObject({
    code: "DEPLOY_LABEL_LIMIT_EXCEEDED",
  });
  expect(client.getApplication).not.toHaveBeenCalled();
});

test("fails a migration target deploy on rejected application labels", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  rejectApplicationLabels();
  await expect(
    deployMigrationTestTarget(
      fakeCliDeps({ client }),
      { yes: true, validate: false },
      new Map(),
      "Test again.",
    ),
  ).rejects.toMatchObject({ code: "DEPLOY_LABEL_LIMIT_EXCEEDED" });
});

test("reports a failing hook over application labels the platform rejected", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  register(() => {
    throw new Error("publish failed");
  });
  rejectApplicationLabels();
  await expect(deploy({ confirm: () => true, validate: false })).rejects.toMatchObject({
    code: "DEPLOYED_HOOK_FAILED",
  });
});

test("includes how long TailorDB migrations kept tables in maintenance mode in JSON", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  using _json = jsonMode();
  const maintenance = {
    application: "app",
    namespaces: ["tailordb"],
    maintenanceMs: 1_010_000,
    phases: {
      restrict: 0,
      preMigration: 0,
      jobSetup: 0,
      waitingToStart: 902_000,
      running: 101_000,
      waitingOrRunning: 0,
      jobCleanup: 0,
      postMigration: 0,
      remainingDeploy: 7_000,
      restore: 0,
    },
    migrations: [],
  };
  mocks.apply.mockResolvedValueOnce({
    maintenance: [maintenance],
    labelRejections: [],
  });

  await expect(
    deployFromCLI(fakeCliDeps({ client }), { yes: true, validate: false }, {}),
  ).resolves.toMatchObject({
    status: "applied",
    tailordbMaintenance: [maintenance],
  });
});

test("includes a static website in JSON when the config has no application", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  using _json = jsonMode();
  client.getApplication.mockRejectedValueOnce(
    new ConnectError("application not found", Code.NotFound),
  );

  await expect(
    deployFromCLI(fakeCliDeps({ client }), { yes: true, validate: false }, {}),
  ).resolves.toEqual({
    summary: expect.any(Object),
    status: "applied",
    workspaceId: "ws",
    changes: [],
    applications: [
      {
        name: "app",
        configPath: "/repo/tailor.config.ts",
        aiGateways: [],
        staticWebsites: { web: { name: "web", url: "https://web" } },
      },
    ],
  });
});

test("includes AI Gateway URLs and public OAuth clients in JSON", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  using _json = jsonMode();
  mocks.target.application = {
    ...mocks.target.application,
    aiGatewayServices: [{ name: "ai" }],
    authServices: [
      {
        config: { name: "auth" },
        connections: {},
      } as BuiltDeploymentTarget["application"]["authServices"][number],
    ],
  };
  mocks.target.applications = [{ name: "app", subgraphs: [], authNamespace: "auth", settings: {} }];
  await expect(
    deployFromCLI(fakeCliDeps({ client }), { yes: true, validate: false }, {}),
  ).resolves.toMatchObject({
    applications: [
      expect.objectContaining({
        aiGateways: [{ name: "ai", url: "https://ai" }],
        auth: { namespace: "auth", oauth2Clients: [{ name: "web", clientId: "public-id" }] },
      }),
    ],
  });
});

test.each([
  {
    entry: "tailor deploy --json",
    json: true,
    run: () => deployFromCLI(fakeCliDeps({ client }), { yes: true, validate: false }, {}),
  },
  {
    entry: "deploy() in human mode",
    json: false,
    run: () => deploy({ confirm: () => true, validate: false }),
  },
])(
  "reports that resources were applied when loading the result of $entry fails",
  async ({ json, run }) => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log");
    using _json = jsonMode(json);
    client.getApplication.mockRejectedValueOnce(new Error("application lookup failed"));
    await expect(run()).rejects.toMatchObject({
      code: "DEPLOY_RESULT_LOAD_FAILED",
      details: "application lookup failed",
      message: expect.stringContaining("resources were applied successfully"),
      suggestion: "Fix the error and deploy again. Unchanged resources are not re-applied.",
      context: { workspaceId: "ws" },
    });
    expect(mocks.apply).toHaveBeenCalledOnce();
  },
);

test.each(outputModes)(
  "names every hook not run when loading their context fails in $mode mode",
  async ({ json }) => {
    using _logger = silenceLogger("info", "warn", "success", "out", "log");
    using _json = jsonMode(json);
    const hook = vi.fn();
    mocks.target.plugins = ["a", "b"].map((id) => ({
      id,
      description: "deploy test",
      onDeployed: hook,
    }));
    client.getApplication.mockRejectedValueOnce(new Error("application lookup failed"));
    await expect(deploy({ confirm: () => true, validate: false })).rejects.toMatchObject({
      code: "DEPLOYED_HOOK_FAILED",
      message: expect.stringMatching(
        /loading the deployed information.*application lookup failed$/s,
      ),
      details: "Hooks not run: a (app: app), b (app: app)",
      suggestion: "Fix the error and deploy again. Unchanged resources are not re-applied.",
    });
    expect(hook).not.toHaveBeenCalled();
  },
);

function stdoutLines(output: string) {
  return (output.endsWith("\n") ? output.slice(0, -1) : output).split("\n");
}
function expectOneJsonObject(output: string) {
  const lines = stdoutLines(output);
  expect(lines).toHaveLength(1);
  const value: unknown = JSON.parse(lines[0] ?? "");
  expect(value).toEqual(expect.any(Object));
  expect(Array.isArray(value)).toBe(false);
  return value;
}
test("--json apply prints one JSON object on stdout and resolves to it", async () => {
  using _stderr = captureStderr();
  using _json = jsonMode();
  using stdout = captureStdoutStream();
  const result = await runDeployCommand({ yes: true, validate: false });
  expect(expectOneJsonObject(stdout.output)).toEqual(JSON.parse(JSON.stringify(result)));
  expect(result).toMatchObject({
    status: "applied",
    applications: [expect.objectContaining({ url: "https://app" })],
  });
});
test("--json apply with a hook that logs through the provided logger keeps stdout to one JSON object", async () => {
  using _stderr = captureStderr();
  using _json = jsonMode();
  using stdout = captureStdoutStream();
  register(({ logger: hookLogger }) => {
    hookLogger.info("publishing");
    return { outputs: { published: true } };
  });
  await runDeployCommand({ yes: true, validate: false });
  expect(expectOneJsonObject(stdout.output)).toMatchObject({
    deployedHooks: [{ pluginId: "hook", outputs: { published: true } }],
  });
});
test("--json dry-run prints one JSON object on stdout and no plan text, and resolves to it", async () => {
  using stderr = captureStderr();
  using _json = jsonMode();
  using stdout = captureStdoutStream();
  register(vi.fn());
  const result = await runDeployCommand({ dryRun: true, validate: false });
  expect(result).toMatchObject({ status: "dryRun", summary: expect.any(Object) });
  expect(expectOneJsonObject(stdout.output)).toEqual(JSON.parse(JSON.stringify(result)));
  expect(stderr.output).not.toContain("Plan:");
});
test("--json dry-run lists a table deletion in confirmations without asking to confirm it", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log", "newline");
  using _json = jsonMode();
  using confirm = vi.spyOn(prompt, "confirm").mockResolvedValue(false);
  mocks.results.tailorDB.changeSet.type.deletes.push({ name: "Order", request: {} });
  await runDeployCommand({ dryRun: true, validate: false });
  expect(confirm).not.toHaveBeenCalled();
  expect(logger.out).toHaveBeenCalledWith(
    expect.objectContaining({
      summary: expect.objectContaining({ delete: 1 }),
      confirmations: [{ type: "delete", resourceType: "tailordb.type", name: "Order" }],
    }),
  );
});
test("--json dry-run lists a missing dependent application in warnings and confirmations without asking", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log", "newline");
  using _json = jsonMode();
  using confirm = vi.spyOn(prompt, "confirm").mockResolvedValue(false);
  mocks.fetchMissingDependentApps.mockResolvedValue([MISSING_ORDER_APP]);
  await runDeployCommand({ dryRun: true, validate: false });
  expect(confirm).not.toHaveBeenCalled();
  const missing = {
    type: "missingDependentApp",
    resourceType: "tailordb.type",
    namespace: "db",
    name: "Order",
    appId: "0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b81",
    reason: "publish-events",
  };
  expect(logger.out).toHaveBeenCalledWith(
    expect.objectContaining({ warnings: [missing], confirmations: [missing] }),
  );
});

function useWorkspaceTarget() {
  const subgraphs = [{ Type: "tailordb", Name: "main" }];
  mocks.target = {
    ...mocks.target,
    source: { kind: "workspace", workspace: { path: "/repo/tailor.config.ts", apps: {}, db: {} } },
    owner: { kind: "workspace" },
    applications: [
      { name: "shop", subgraphs, authNamespace: undefined, settings: {} },
      { name: "admin", subgraphs, authNamespace: undefined, settings: {} },
    ],
  } as unknown as BuiltDeploymentTarget;
}

test("runs the onDeployed hooks of a workspace config and reports their outputs without an application", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  using _json = jsonMode();
  useWorkspaceTarget();
  register(() => ({ outputs: { published: true } }));
  await expect(
    deployFromCLI(fakeCliDeps({ client }), { yes: true, validate: false }, {}),
  ).resolves.toMatchObject({
    deployedHooks: [{ pluginId: "hook", outputs: { published: true } }],
  });
});

test("lists the pending hooks of a workspace config without an application", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  useWorkspaceTarget();
  using _json = jsonMode();
  register(vi.fn());
  await runDeployCommand({ dryRun: true, validate: false });
  expect(logger.out).toHaveBeenLastCalledWith(
    expect.objectContaining({ pendingDeployedHooks: [{ pluginId: "hook" }] }),
  );
});

test("deploys a workspace config without looking up applications it depends on", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  useWorkspaceTarget();
  await deploy({ confirm: () => true, validate: false });
  expect(mocks.apply).toHaveBeenCalledOnce();
  expect(mocks.fetchMissingDependentApps).not.toHaveBeenCalled();
});

test("reports every application of a workspace config in JSON", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  using _json = jsonMode();
  useWorkspaceTarget();
  const result = (await deployFromCLI(
    fakeCliDeps({ client }),
    { yes: true, validate: false },
    {},
  )) as {
    applications: object[];
  };
  expect(result.applications).toEqual([
    expect.objectContaining({
      name: "shop",
      url: "https://app",
      configPath: "/repo/tailor.config.ts",
    }),
    expect.objectContaining({ name: "admin", url: "https://app" }),
  ]);
  expect(result.applications).toEqual([
    expect.not.objectContaining({ id: expect.anything() }),
    expect.not.objectContaining({ id: expect.anything() }),
  ]);
});

test("stops a defineApp() config before checking resources in use when it would take over two configs' resources", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  useWorkspaceTarget();
  Object.assign(mocks.target.source, {
    workspace: { path: "/repo/tailor.config.ts", apps: {}, db: {}, definedBy: "defineApp" },
  });
  const takeover = (resourceName: string, currentOwner: string, currentAppId: string) => ({
    resourceType: "tailordb.service" as const,
    resourceName,
    resourceLabel: "TailorDB namespace",
    action: "delete" as const,
    currentOwner,
    currentAppId,
  });
  mocks.results.tailorDB.takeovers.push(
    takeover("shop-db", "shop", "8d6f1e2a-4b3c-4d5e-9f60-7a8b9c0d1e2f"),
    takeover("admin-db", "admin", "0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b81"),
  );
  await expect(deploy({ dryRun: true, validate: false })).rejects.toMatchObject({
    code: "DEPLOY_OTHER_CONFIG_RESOURCES",
  });
  expect(mocks.assertResourcesNotInUse).not.toHaveBeenCalled();
});

test("stops a defineApp() config that would delete an application another workspace config deployed", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  useWorkspaceTarget();
  Object.assign(mocks.target, {
    source: {
      kind: "workspace",
      workspace: { path: "/repo/tailor.config.ts", apps: {}, db: {}, definedBy: "defineApp" },
    },
    applications: [mocks.target.applications[0]],
  });
  mocks.results.app.deletes.push(
    ...["shop", "admin"].map((name) => ({
      name,
      request: { workspaceId: "ws", applicationName: name },
    })),
  );
  await expect(deploy({ dryRun: true, validate: false })).rejects.toMatchObject({
    code: "DEPLOY_OTHER_CONFIG_RESOURCES",
    context: expect.objectContaining({ deletedApplications: ["admin"] }),
  });
});

const workspaceTrn = "trn:v1:workspace:ws";
function storeWorkspaceLabels(labels: Record<string, string>) {
  client.getMetadata.mockImplementation(async ({ trn }) => ({
    metadata: { labels: trn === workspaceTrn ? labels : {} },
  }));
}
const WORKSPACE_LABEL_LIMIT_WARNING = {
  type: "workspaceSdkVersionNotRecorded",
  message:
    'Workspace "ws" has no room for more labels, so the SDK version that deployed it is not recorded on it.',
  suggestion: "Remove labels that tailor does not set from it to make room.",
  context: {
    workspaceId: "ws",
    error: expect.stringContaining("map must be at most 20 entries"),
  },
  details: expect.stringContaining("map must be at most 20 entries"),
};
function workspaceLabelWrites() {
  return client.setMetadata.mock.calls
    .filter(([request]) => request.trn === workspaceTrn)
    .map(([request]) => request.labels);
}

test("records the SDK version on the workspace of a static-website-only config, keeping its other labels", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  storeWorkspaceLabels({ "sdk-expires-at": "s-1795597510", "trm-google-token-v1": "token" });
  await deploy({ confirm: () => true, validate: false });
  expect(workspaceLabelWrites()).toEqual([
    { "sdk-expires-at": "s-1795597510", "trm-google-token-v1": "token", "sdk-version": "v1-2-3" },
  ]);
});

test("does not rewrite a workspace that already records this SDK version", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  storeWorkspaceLabels({ "sdk-version": "v1-2-3" });
  await deploy({ confirm: () => true, validate: false });
  expect(workspaceLabelWrites()).toEqual([]);
});

test("does not record the SDK version during a dry run", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  await deploy({ dryRun: true, validate: false });
  expect(workspaceLabelWrites()).toEqual([]);
});

test("does not record the SDK version when applying resources fails", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  mocks.apply.mockRejectedValueOnce(new Error("apply failed"));
  await expect(deploy({ confirm: () => true, validate: false })).rejects.toThrow("apply failed");
  expect(workspaceLabelWrites()).toEqual([]);
});

test("warns that a workspace with no room for more labels does not record the SDK version, and reports it in JSON after the plan's warnings and notes", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  using _json = jsonMode();
  client.setMetadata.mockRejectedValueOnce(labelCountRejection());
  mocks.results.secretManager.skippedSecrets.push("vault/api-key");
  mocks.fetchMissingDependentApps.mockResolvedValue([MISSING_ORDER_APP]);
  mocks.results.staticWebsite.customDomainNotes.push({
    kind: "transfer-completed",
    staticWebsiteName: "web",
    domain: "www.example.com",
    message: "transferred",
  });
  await expect(
    deployFromCLI(fakeCliDeps({ client }), { yes: true, validate: false }, {}),
  ).resolves.toMatchObject({
    status: "applied",
    warnings: [
      { type: "skippedSecret", resourceType: "secret.secret", name: "vault/api-key" },
      { type: "missingDependentApp", resourceType: "tailordb.type", name: "Order" },
      WORKSPACE_LABEL_LIMIT_WARNING,
    ],
    notes: [
      {
        type: "transfer-completed",
        resourceType: "staticwebsite.custom_domain_transfer",
        name: "www.example.com",
        message: "transferred",
      },
    ],
  });
  expect(logger.warn).toHaveBeenCalledWith(WORKSPACE_LABEL_LIMIT_WARNING.message);
});

test("lists the SDK version it could not record on the workspace in the error of an onDeployed hook that fails", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  client.setMetadata.mockRejectedValueOnce(labelCountRejection());
  register(() => {
    throw new Error("hook failed");
  });

  const rejection = await deploy({ confirm: () => true, validate: false }).catch(
    (error: unknown) => error,
  );

  expect(errorToJson(rejection).error).toMatchObject({
    code: "DEPLOYED_HOOK_FAILED",
    context: { warnings: [WORKSPACE_LABEL_LIMIT_WARNING] },
  });
});

test("still succeeds and warns when the Platform fails to record the SDK version on the workspace", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  client.setMetadata.mockRejectedValueOnce(new ConnectError("upstream down", Code.Unavailable));
  await runDeployCommand({ yes: true, validate: false });
  expect(logger.warn).toHaveBeenCalledWith(
    'Could not record the SDK version on workspace "ws", so the next deploy tries again: [unavailable] upstream down',
  );
  expect(logger.success).toHaveBeenCalledWith("Successfully applied changes.");
});

test("still succeeds and reports it when the connection drops while recording the SDK version on the workspace", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  client.setMetadata.mockRejectedValueOnce(
    Object.assign(new Error("connection reset"), { code: "ECONNRESET" }),
  );
  const message =
    'Could not record the SDK version on workspace "ws", so the next deploy tries again: connection reset';
  const result = await deploy({ confirm: () => true, validate: false });
  expect(result.warnings).toEqual([
    {
      type: "workspaceSdkVersionNotRecorded",
      message,
      context: { workspaceId: "ws", error: "connection reset" },
      details: "connection reset",
    },
  ]);
  expect(logger.warn).toHaveBeenCalledWith(message);
});

test("fails the deploy on an error recording the SDK version that did not come from the Platform", async () => {
  using _logger = silenceLogger("info", "warn", "success", "out", "log");
  client.setMetadata.mockRejectedValueOnce(new TypeError("broken"));
  await expect(deploy({ confirm: () => true, validate: false })).rejects.toThrow("broken");
});
