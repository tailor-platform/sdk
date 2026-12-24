import * as vm from "node:vm";
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { ExecutorExecutorSchema } from "@tailor-platform/tailor-proto/executor_resource_pb";
import * as path from "pathe";
import { describe, test, expect, vi } from "vitest";
import { getErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { collectWarnings, resetPrintedWarnings } from "#/cli/errors/warnings";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { logger, symbols } from "#/cli/ui/logger";
import { deployApplicationOf } from "./deploy-application";
import { formatExecutorChangeEntries, planExecutor } from "./executor";
import { applicationOwner, sdkNameLabelKey } from "./label";
import type { LoadedConfig } from "#/cli/config/config-loader";
import type { OperatorClient } from "#/cli/platform/client";
import type { Application } from "#/cli/services/application";
import type { ExecutorService } from "#/cli/services/executor/service";
import type { Executor } from "#/types/executor.generated";
import type { PlanContext } from "./types";
import type { MachineUserSummarySchema } from "@tailor-platform/tailor-proto/auth_resource_pb";

// Mock node:fs to avoid file system access
vi.mock("node:fs", () => ({
  readFileSync: vi.fn().mockReturnValue("// mock script"),
  existsSync: vi.fn().mockReturnValue(true),
}));

// Mock dist-dir to avoid getDistDir issues
vi.mock("#/cli/bundler/dist-dir", () => ({
  getDistDir: vi.fn().mockReturnValue(".tailor"),
}));

// Mock config values for tests
const mockConfig = { path: "/test/tailor.config.ts" } as LoadedConfig;

vi.mock(import("#/cli/process/package-json"), () => ({
  readPackageJson: async () => ({ version: "1.0.0" }),
}));

// Mock createChangeSet to suppress output in tests
vi.mock(import("./change-set"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    createChangeSet: (title: string) => ({
      ...original.createChangeSet(title),
      lines: () => [],
    }),
  };
});

type EventConfig = {
  case: string;
  value: Record<string, unknown> & { condition?: { expr: string } | undefined };
};
type SuccessArgs = { success: boolean };
type NewRecordArgs = { newRecord: { active: boolean } };
type TypeNameArgs = { typeName: string };

describe("planExecutor", () => {
  const workspaceId = "test-workspace";
  const appName = "test-app";

  // Helper to create mock executor
  function createMockExecutor(name: string): Executor {
    return {
      name,
      description: `Executor ${name}`,
      disabled: false,
      trigger: {
        kind: "schedule",
        timezone: "UTC",
        cron: "0 * * * *",
      },
      operation: {
        kind: "function",
        body: () => {},
      },
    };
  }

  // Helper to create mock executor with resolverExecuted trigger
  function createMockResolverExecutedExecutor(name: string): Executor {
    return {
      name,
      description: `Executor ${name}`,
      disabled: false,
      trigger: {
        kind: "resolverExecuted",
        resolverName: "testResolver",
        condition: ({ success }: SuccessArgs) => success,
      },
      operation: {
        kind: "function",
        body: () => {},
      },
    };
  }

  // Helper to create mock client
  function createMockClient(
    existingExecutors: Array<{
      name: string;
      label?: string;
      resource?: MessageInitShape<typeof ExecutorExecutorSchema> | undefined;
      sdkVersion?: string;
    }>,
    workspaceMachineUsers: string[] = [],
  ): OperatorClient {
    return mockOperatorClient({
      listAuthMachineUsers: {
        machineUsers: workspaceMachineUsers.map(
          (name): MessageInitShape<typeof MachineUserSummarySchema> => ({ name }),
        ),
        nextPageToken: "",
      },
      listExecutorExecutors: {
        executors: existingExecutors.map((e): MessageInitShape<typeof ExecutorExecutorSchema> => ({
          name: e.name,
        })),
        nextPageToken: "",
      },
      getExecutorExecutor: (request) => {
        const executor = existingExecutors.find((e) => e.name === request.name);
        return { executor: executor?.resource ?? { name: request.name } };
      },
      getMetadata: (request) => {
        const name = request.trn?.split(":").pop();
        const executor = existingExecutors.find((e) => e.name === name);
        const labels: Record<string, string> = executor?.label
          ? {
              [sdkNameLabelKey]: executor.label,
              "sdk-version": executor.sdkVersion ?? "v1-0-0",
            }
          : {};
        return { metadata: { labels } };
      },
    });
  }

  function executorFile(name: string): string {
    return `/test/executors/${name}.ts`;
  }

  async function planError(context: PlanContext): Promise<Error> {
    return (await planExecutor(context).catch((error: unknown) => error)) as Error;
  }

  // Helper to create mock executor service
  function createMockExecutorService(executors: Executor[]): ExecutorService {
    const executorMap = Object.fromEntries(executors.map((e) => [executorFile(e.name), e]));
    return {
      config: {},
      executors: executorMap,
      loadExecutors: vi.fn().mockResolvedValue(executorMap),
    } as unknown as ExecutorService;
  }

  type CreateMockApplicationOptions = {
    tailorDBTypes?: Record<string, string>;
    /** Table names per namespace, for a table name several namespaces define. */
    tailorDBNamespaces?: Record<string, readonly string[]>;
    resolverNames?: Record<string, string>;
    /** Resolver names per namespace, for a resolver name several namespaces define. */
    resolverNamespaces?: Record<string, readonly string[]>;
    idpNames?: ReadonlyArray<string>;
    authName?: string;
    authMachineUsers?: ReadonlyArray<string>;
    externalAuthName?: string;
  };

  // Helper to create mock application
  function createMockApplication(
    executors: Executor[],
    options?: CreateMockApplicationOptions,
  ): Application {
    const tailorDBServices = [
      ...Object.entries(
        Object.groupBy(Object.entries(options?.tailorDBTypes ?? {}), ([, ns]) => ns),
      ).map(([namespace, entries]) => ({
        namespace,
        types: Object.fromEntries((entries ?? []).map(([typeName]) => [typeName, {}])),
      })),
      ...Object.entries(options?.tailorDBNamespaces ?? {}).map(([namespace, typeNames]) => ({
        namespace,
        types: Object.fromEntries(typeNames.map((typeName) => [typeName, {}])),
      })),
    ];

    const resolverServices = [
      ...Object.entries(
        Object.groupBy(Object.entries(options?.resolverNames ?? {}), ([, ns]) => ns),
      ).map(([namespace, entries]) => ({
        namespace,
        resolvers: Object.fromEntries((entries ?? []).map(([name]) => [name, { name }])),
      })),
      ...Object.entries(options?.resolverNamespaces ?? {}).map(([namespace, names]) => ({
        namespace,
        resolvers: Object.fromEntries(names.map((name) => [`${namespace}/${name}`, { name }])),
      })),
    ];

    const idpServices = (options?.idpNames ?? []).map((name) => ({ name }));

    return {
      name: appName,
      subgraphs: idpServices.map((idp) => ({ Type: "idp", Name: idp.name })),
      env: {},
      executorService: createMockExecutorService(executors),
      tailorDBServices,
      resolverServices,
      idpServices,
      authServices: options?.authName
        ? [
            {
              config: {
                name: options.authName,
                machineUsers: Object.fromEntries(
                  (options.authMachineUsers ?? []).map((name) => [name, {}]),
                ),
              },
            },
          ]
        : [],
      config: options?.externalAuthName
        ? { auth: { name: options.externalAuthName, external: true } }
        : {},
    } as unknown as Application;
  }

  function buildPlanContext(
    application: Application,
    overrides?: Partial<Omit<PlanContext, "application">>,
  ): PlanContext {
    return {
      client: createMockClient([]),
      workspaceId,
      application,
      applications: [deployApplicationOf(application)],
      owner: applicationOwner(application),
      forRemoval: false,
      config: mockConfig,
      ...overrides,
    };
  }

  describe("rename scenarios", () => {
    test("multiple executors - one renamed, one unchanged", async () => {
      // Existing: executor-a (to be renamed), executor-b (unchanged)
      const client = createMockClient([
        { name: "executor-a", label: appName },
        { name: "executor-b", label: appName },
      ]);

      // New config: executor-a-renamed (renamed from executor-a), executor-b (unchanged)
      const application = createMockApplication([
        createMockExecutor("executor-a-renamed"),
        createMockExecutor("executor-b"),
      ]);

      const result = await planExecutor(buildPlanContext(application, { client }));

      // "executor-a-renamed" should be created
      expect(result.changeSet.creates).toHaveLength(1);
      expect(result.changeSet.creates[0]!.name).toBe("executor-a-renamed");

      // "executor-b" should be updated (exists)
      expect(result.changeSet.updates).toHaveLength(1);
      expect(result.changeSet.updates[0]!.name).toBe("executor-b");

      // "executor-a" should be deleted
      expect(result.changeSet.deletes).toHaveLength(1);
      expect(result.changeSet.deletes[0]!.name).toBe("executor-a");
    });
  });

  describe("delete scenarios", () => {
    test("deletes owned executors when the executor service is stripped for a migration-test baseline", async () => {
      const client = createMockClient([{ name: "active-executor", label: appName }]);
      const application: Application = {
        ...createMockApplication([createMockExecutor("active-executor")]),
        executorService: undefined,
      };

      const result = await planExecutor(buildPlanContext(application, { client }));

      expect(result.changeSet.creates).toHaveLength(0);
      expect(result.changeSet.updates).toHaveLength(0);
      expect(result.changeSet.deletes.map((entry) => entry.name)).toEqual(["active-executor"]);
    });
  });

  describe("label ownership scenarios", () => {
    test("mixed ownership - only delete own executors", async () => {
      const client = createMockClient([
        { name: "my-executor", label: appName },
        { name: "other-executor", label: "other-app" },
        { name: "unmanaged-executor" }, // No label
      ]);

      // New config is empty
      const application = createMockApplication([]);

      const result = await planExecutor(buildPlanContext(application, { client }));

      // Only own executor should be deleted
      expect(result.changeSet.deletes).toHaveLength(1);
      expect(result.changeSet.deletes[0]!.name).toBe("my-executor");

      // Other app's executor should be in resourceOwners
      expect(result.resourceOwners.has("other-app")).toBe(true);
    });
  });

  describe("create scenarios", () => {
    test("new executor is created", async () => {
      // No existing executors
      const client = createMockClient([]);

      // New executor in config
      const application = createMockApplication([createMockExecutor("new-executor")]);

      const result = await planExecutor(buildPlanContext(application, { client }));

      // Should be created
      expect(result.changeSet.creates).toHaveLength(1);
      expect(result.changeSet.creates[0]!.name).toBe("new-executor");

      // No updates or deletes
      expect(result.changeSet.updates).toHaveLength(0);
      expect(result.changeSet.deletes).toHaveLength(0);
    });

    test.each([
      ["false", false],
      ["zero", 0],
      ["empty string", ""],
      ["object", { reportType: "summary" }],
    ])("preserves %s workflow args", async (_description, args) => {
      const executor = createMockExecutor("workflow-executor");
      executor.operation = {
        kind: "workflow",
        workflowName: "test-workflow",
        args,
      };

      const result = await planExecutor(
        buildPlanContext(createMockApplication([executor]), { client: createMockClient([]) }),
      );
      const targetConfig = result.changeSet.creates[0]?.request.executor?.targetConfig?.config;
      if (targetConfig?.case !== "workflow") {
        throw new Error("Expected workflow target config");
      }

      expect(vm.runInNewContext(targetConfig.value.variables?.expr ?? "")).toEqual(args);
    });

    test.each([
      ["the executor's own application without appName", undefined, appName],
      ["the application that appName names", "core", "core"],
    ])("graphql operation targets %s", async (_description, targetAppName, expectedAppName) => {
      const executor = createMockExecutor("graphql-executor");
      executor.operation = { kind: "graphql", appName: targetAppName, query: "query { ok }" };

      const result = await planExecutor(
        buildPlanContext(createMockApplication([executor]), { client: createMockClient([]) }),
      );
      const targetConfig = result.changeSet.creates[0]?.request.executor?.targetConfig?.config;
      if (targetConfig?.case !== "tailorGraphql") {
        throw new Error("Expected GraphQL target config");
      }

      expect(targetConfig.value.appName).toBe(expectedAppName);
    });
  });

  describe("update scenarios", () => {
    test("existing executor is updated", async () => {
      // Existing executor with app label
      const client = createMockClient([{ name: "existing-executor", label: appName }]);

      // Same executor in config (will be updated)
      const application = createMockApplication([createMockExecutor("existing-executor")]);

      const result = await planExecutor(buildPlanContext(application, { client }));

      // Should be updated
      expect(result.changeSet.updates).toHaveLength(1);
      expect(result.changeSet.updates[0]!.name).toBe("existing-executor");
      expect(result.changeSet.updates[0]).not.toHaveProperty("forcedBySdkVersion");

      // No creates or deletes
      expect(result.changeSet.creates).toHaveLength(0);
      expect(result.changeSet.deletes).toHaveLength(0);
    });

    test("existing executor is unchanged when remote definition matches desired definition", async () => {
      const executor = createMockExecutor("existing-executor");
      const createResult = await planExecutor(buildPlanContext(createMockApplication([executor])));
      const desiredExecutor = createResult.changeSet.creates[0]!.request.executor;

      const client = createMockClient([
        {
          name: "existing-executor",
          label: appName,
          resource: desiredExecutor,
        },
      ]);

      const result = await planExecutor(
        buildPlanContext(createMockApplication([executor]), { client }),
      );

      expect(result.changeSet.unchanged).toHaveLength(1);
      expect(result.changeSet.unchanged[0]!.name).toBe("existing-executor");
      expect(result.changeSet.updates).toHaveLength(0);
    });

    test("existing executor whose other SDK labels differ stays unchanged with a label refresh", async () => {
      const executor = createMockExecutor("existing-executor");
      const createResult = await planExecutor(buildPlanContext(createMockApplication([executor])));
      const desiredExecutor = createResult.changeSet.creates[0]!.request.executor;
      const desiredLabels = { "sdk-name": appName, "sdk-version": "v1-0-0", "sdk-app-id": "app-1" };
      const client = createMockClient([
        { name: "existing-executor", label: appName, resource: desiredExecutor },
      ]);

      const result = await planExecutor(
        buildPlanContext(createMockApplication([executor]), {
          client,
          owner: applicationOwner({ name: appName, id: "1" }),
        }),
      );

      expect(result.changeSet.updates).toHaveLength(0);
      expect(result.changeSet.unchanged).toEqual([
        {
          name: "existing-executor",
          labelRefresh: expect.objectContaining({ labels: desiredLabels }),
        },
      ]);
    });

    test("existing executor is compared against its fetched detail, not its list row", async () => {
      const executor = createMockExecutor("existing-executor");
      const createResult = await planExecutor(buildPlanContext(createMockApplication([executor])));
      const desiredExecutor = createResult.changeSet.creates[0]!.request.executor;

      const client = createMockClient([
        {
          name: "existing-executor",
          label: appName,
          resource: desiredExecutor,
        },
      ]);

      const result = await planExecutor(
        buildPlanContext(createMockApplication([executor]), { client }),
      );

      expect(client.getExecutorExecutor).toHaveBeenCalledWith({
        workspaceId: expect.any(String),
        name: "existing-executor",
      });
      expect(result.changeSet.unchanged).toHaveLength(1);
      expect(result.changeSet.updates).toHaveLength(0);
    });

    test("existing executor update is forced by the SDK version when only its sdk-version differs", async () => {
      const executor = createMockExecutor("existing-executor");
      const createResult = await planExecutor(buildPlanContext(createMockApplication([executor])));
      const desiredExecutor = createResult.changeSet.creates[0]!.request.executor;

      const client = createMockClient([
        {
          name: "existing-executor",
          label: appName,
          sdkVersion: "v0-9-0",
          resource: desiredExecutor,
        },
      ]);

      const result = await planExecutor(
        buildPlanContext(createMockApplication([executor]), { client }),
      );

      expect(result.changeSet.updates).toHaveLength(1);
      expect(result.changeSet.updates[0]?.forcedBySdkVersion).toBe(true);
    });

    test("existing executor is unchanged when a remote nested proto has an implicit default", async () => {
      const executor = createMockExecutor("existing-executor");
      const application = createMockApplication([executor]);
      const createResult = await planExecutor(buildPlanContext(application));
      const desiredExecutor = createResult.changeSet.creates[0]!.request.executor;
      const remoteExecutor = create(ExecutorExecutorSchema, desiredExecutor);
      const targetConfig = remoteExecutor.targetConfig?.config;
      if (targetConfig?.case !== "function") {
        throw new Error("Expected function target config");
      }
      const remoteFunction = targetConfig.value as typeof targetConfig.value & {
        futureImplicitDefault?: boolean;
      };
      remoteFunction.futureImplicitDefault = false;

      const client = createMockClient([
        {
          name: "existing-executor",
          label: appName,
          resource: remoteExecutor,
        },
      ]);

      const result = await planExecutor(buildPlanContext(application, { client }));

      expect(result.changeSet.unchanged).toHaveLength(1);
      expect(result.changeSet.updates).toHaveLength(0);
    });

    test("event executor is unchanged when remote response includes empty eventType", async () => {
      const executor: Executor = {
        name: "existing-executor",
        description: "Executor existing-executor",
        disabled: false,
        trigger: {
          kind: "tailordb",
          tableName: "User",
          events: ["tailordb.type_record.created"],
        },
        operation: {
          kind: "function",
          body: () => {},
        },
      };
      const application = createMockApplication([executor], {
        tailorDBTypes: { User: "tailordb" },
      });
      const createResult = await planExecutor(buildPlanContext(application));
      const desiredExecutor = structuredClone(createResult.changeSet.creates[0]!.request.executor);
      const eventConfig = desiredExecutor?.triggerConfig?.config;
      if (eventConfig?.case !== "event") {
        throw new Error("expected event trigger config");
      }
      // oxlint-disable-next-line typescript/no-deprecated -- Verify planning against a legacy remote response.
      eventConfig.value.eventType = "";

      const client = createMockClient([
        {
          name: "existing-executor",
          label: appName,
          resource: desiredExecutor,
        },
      ]);

      const result = await planExecutor(buildPlanContext(application, { client }));

      expect(result.changeSet.unchanged).toHaveLength(1);
      expect(result.changeSet.unchanged[0]!.name).toBe("existing-executor");
      expect(result.changeSet.updates).toHaveLength(0);
    });
  });

  describe("unmanaged and conflict detection", () => {
    test("detects unmanaged resource when same name exists without label", async () => {
      const client = createMockClient([
        { name: "my-executor" }, // No label (unmanaged)
      ]);

      // Config has same name
      const application = createMockApplication([createMockExecutor("my-executor")]);

      const result = await planExecutor(buildPlanContext(application, { client }));

      // Should detect unmanaged resource
      expect(result.unmanaged).toEqual([
        { resourceType: "executor", resourceLabel: "Executor", resourceName: "my-executor" },
      ]);
    });

    test("detects conflict when same name owned by different app", async () => {
      const client = createMockClient([{ name: "my-executor", label: "other-app" }]);

      // Config has same name
      const application = createMockApplication([createMockExecutor("my-executor")]);

      const result = await planExecutor(buildPlanContext(application, { client }));

      // Should detect conflict
      expect(result.conflicts).toEqual([
        {
          resourceType: "executor",
          resourceLabel: "Executor",
          resourceName: "my-executor",
          currentOwner: "other-app",
        },
      ]);
    });
  });

  describe("callbacks that use names they cannot use on the Platform", () => {
    const outside = { limit: 1 };

    type Parts = Partial<Pick<Executor, "trigger" | "operation">>;
    type Callback = (...args: never[]) => unknown;
    type OrderEvent = { env: { min: number }; newRecord: { total: number } };

    async function warningsOf(parts: Parts) {
      const application = createMockApplication(
        [{ ...createMockExecutor("order-created"), ...parts }],
        { tailorDBTypes: { Order: "tailordb" }, resolverNames: { placeOrder: "resolvers" } },
      );
      return (await collectWarnings(() => planExecutor(buildPlanContext(application)))).warnings;
    }

    function recordCondition(condition: Callback): Parts {
      return {
        trigger: {
          kind: "tailordb",
          events: ["tailordb.type_record.created"],
          tableName: "Order",
          condition,
        },
      };
    }

    async function unavailableNames(condition: Callback): Promise<string[]> {
      return (await warningsOf(recordCondition(condition))).flatMap((warning) =>
        warning.type === "executorCallbackNamesUnavailable" ? warning.context.names : [],
      );
    }

    const noJob = "the event creates no job, and nothing reports it";
    const jobFails = "the job fails";
    const inline =
      "Replace them with code written inside the callback or values passed through `env`.";
    const inlineOrBody =
      "Replace them with code written inside the callback or values passed through `env`, or check an outside value in the operation's `body` instead.";

    test.each<{
      callback: string;
      site: string;
      outcome: string;
      suggestion: string;
      parts: Parts;
    }>([
      {
        callback: "condition",
        site: "a record trigger",
        outcome: noJob,
        suggestion: inlineOrBody,
        parts: recordCondition(() => outside.limit > 0),
      },
      {
        callback: "condition",
        site: "a resolver trigger with a jobFunction operation",
        outcome: noJob,
        suggestion: inlineOrBody,
        parts: {
          trigger: {
            kind: "resolverExecuted",
            resolverName: "placeOrder",
            condition: () => outside.limit > 0,
          },
          operation: { kind: "jobFunction", body: () => {} },
        },
      },
      {
        callback: "condition",
        site: "a workflow trigger with an operation without a body",
        outcome: noJob,
        suggestion: inline,
        parts: {
          trigger: {
            kind: "workflowExecution",
            events: ["workflow.workflow_execution.completed"],
            workflowName: "ship",
            condition: () => outside.limit > 0,
          },
          operation: { kind: "workflow", workflowName: "ship" },
        },
      },
      {
        callback: "response.body",
        site: "an incoming webhook trigger",
        outcome: "the webhook request fails",
        suggestion: inline,
        parts: { trigger: { kind: "incomingWebhook", response: { body: () => outside.limit } } },
      },
      {
        callback: "url",
        site: "a webhook operation",
        outcome: jobFails,
        suggestion: inline,
        parts: {
          operation: { kind: "webhook", url: () => `https://example.com/${outside.limit}` },
        },
      },
      {
        callback: "requestBody",
        site: "a webhook operation",
        outcome: jobFails,
        suggestion: inline,
        parts: {
          operation: {
            kind: "webhook",
            url: () => "https://example.com",
            requestBody: () => ({ limit: outside.limit }),
          },
        },
      },
      {
        callback: "variables",
        site: "a graphql operation",
        outcome: jobFails,
        suggestion: inline,
        parts: {
          operation: {
            kind: "graphql",
            query: "query { orders { id } }",
            variables: () => ({ limit: outside.limit }),
          },
        },
      },
      {
        callback: "args",
        site: "a workflow operation",
        outcome: jobFails,
        suggestion: inline,
        parts: {
          operation: {
            kind: "workflow",
            workflowName: "ship",
            args: () => ({ limit: outside.limit }),
          },
        },
      },
    ])("warns about the $callback of $site", async ({ callback, outcome, suggestion, parts }) => {
      const file = executorFile("order-created");

      expect(await warningsOf(parts)).toEqual([
        {
          type: "executorCallbackNamesUnavailable",
          message: `The \`${callback}\` of executor "order-created" (${path.relative(process.cwd(), file)}) cannot use these names when it runs: outside. It runs apart from its file, with only its args and JavaScript built-ins such as \`Date\`. If reading a listed name throws, ${outcome}.`,
          suggestion,
          context: { executor: "order-created", file, callback, names: ["outside"] },
        },
      ]);
    });

    test("lists a name behind a typeof check, which never holds on the Platform", async () => {
      expect(
        await unavailableNames(() => typeof outside !== "undefined" && outside.limit > 0),
      ).toEqual(["outside"]);
    });

    test("lists a factory's parameters, also ones named like the Platform's own variables", async () => {
      const createCondition = (args: string, user: string) => () => args === user || args === "";

      expect(await warningsOf(recordCondition(createCondition("a", "b")))).toMatchObject([
        {
          message: expect.stringContaining("when it runs: args, user. "),
          context: { names: ["args", "user"] },
        },
      ]);
    });

    test("lists the standard globals that the Platform's runtime lacks, and its empty `Deno`", async () => {
      expect(
        await unavailableNames(() => [
          BroadcastChannel,
          CloseEvent,
          CustomEvent,
          // @ts-expect-error -- Node.js has no `Deno`.
          Deno,
          ErrorEvent,
          localStorage,
          MessageEvent,
          Navigator,
          performance,
          PerformanceObserver,
          PerformanceObserverEntryList,
          PerformanceResourceTiming,
          QuotaExceededError,
          sessionStorage,
          Storage,
          WebAssembly,
          WebSocket,
        ]),
      ).toHaveLength(17);
    });

    test.each<[string, Callback]>([
      ["its args and `env`", ({ env, newRecord }: OrderEvent) => newRecord.total > env.min],
      ["built-ins", () => [Date, Math, JSON, Intl, crypto, fetch, URL, structuredClone, Temporal]],
      [
        "globals of the Platform's runtime that Node.js lacks",
        () => [EventSource, FileReader, ImageData, self],
      ],
      ["a bound function", ((limit: number) => limit > 0).bind(null, 1)],
    ])("does not warn about %s", async (_, condition) => {
      expect(await warningsOf(recordCondition(condition))).toEqual([]);
    });

    test("prints the warning once when the same executor is planned again", async () => {
      resetPrintedWarnings();
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      const parts = recordCondition(() => outside.limit > 0);

      await warningsOf(parts);
      await warningsOf(parts);
      expect(warn).toHaveBeenCalledTimes(1);

      await warningsOf(recordCondition(() => outside.limit > 0 && noJob));
      expect(warn).toHaveBeenCalledTimes(2);
    });
  });

  describe("forRemoval mode", () => {
    test("skips loading executors when forRemoval is true", async () => {
      const client = createMockClient([
        { name: "executor-1", label: appName },
        { name: "executor-2", label: appName },
      ]);

      const loadExecutors = vi.fn();
      const application = {
        name: appName,
        config: {},
        subgraphs: [],
        authServices: [],
        env: {},
        executorService: { loadExecutors },
      } as unknown as Application;

      const result = await planExecutor(
        buildPlanContext(application, { client, forRemoval: true }),
      );

      // loadExecutors should NOT be called
      expect(loadExecutors).not.toHaveBeenCalled();

      // All existing executors with matching label should be deleted
      expect(result.changeSet.deletes).toHaveLength(2);
    });
  });

  describe("application env passthrough", () => {
    type VariablesExprOfCreate = { request: { executor?: unknown } };

    function variablesExprOf(create: VariablesExprOfCreate): string {
      return (
        (create.request.executor as { targetConfig?: { config?: unknown } }).targetConfig
          ?.config as {
          case: "function";
          value: { variables: { expr: string } };
        }
      ).value.variables.expr;
    }

    test("embeds application.env into the args expression verbatim", async () => {
      const application: Application = {
        ...createMockApplication([createMockExecutor("executor-a")]),
        env: { SITE_URL: "my-site:url", RETRIES: 3 },
      };

      const result = await planExecutor(buildPlanContext(application));

      const variablesExpr = variablesExprOf(result.changeSet.creates[0]!);
      expect(variablesExpr).toContain('"SITE_URL":"my-site:url"');
      expect(variablesExpr).toContain('"RETRIES":3');
    });

    test("embeds the root env with the executor override of a workspace config", async () => {
      const application: Application = {
        ...createMockApplication([createMockExecutor("executor-a")]),
        env: { region: "jp", tier: "root" },
      };

      const result = await planExecutor(
        buildPlanContext(application, {
          envOverrides: {
            resolver: { api: { tier: "api" } },
            executor: { tier: "jobs" },
            auth: {},
          },
        }),
      );

      const variablesExpr = variablesExprOf(result.changeSet.creates[0]!);
      expect(variablesExpr).toContain('"region":"jp"');
      expect(variablesExpr).toContain('"tier":"jobs"');
      expect(variablesExpr).not.toContain('"tier":"root"');
      expect(variablesExpr).not.toContain('"tier":"api"');
    });
  });

  describe("resolverExecutedTrigger success field", () => {
    test("includes success field in trigger condition expression", async () => {
      const application = createMockApplication(
        [createMockResolverExecutedExecutor("test-executor")],
        { resolverNames: { testResolver: "test-resolver-ns" } },
      );

      const result = await planExecutor(buildPlanContext(application));

      expect(result.changeSet.creates).toHaveLength(1);
      const create = result.changeSet.creates[0]!;

      const eventConfig = (
        create.request.executor?.triggerConfig?.config as {
          case: "event";
          value: {
            typedConfig: {
              case: "pipeline";
              value: { condition: { expr: string } };
            };
          };
        }
      ).value.typedConfig.value;
      const conditionExpr = eventConfig.condition.expr;
      expect(conditionExpr).toContain("success: !!args.succeeded");
      expect(conditionExpr).toContain("result: args.succeeded?.result.resolver");
      expect(conditionExpr).toContain("error: args.failed?.error");
    });

    test("includes success field in function operation variables expression", async () => {
      const application = createMockApplication(
        [createMockResolverExecutedExecutor("test-executor")],
        { resolverNames: { testResolver: "test-resolver-ns" } },
      );

      const result = await planExecutor(buildPlanContext(application));

      expect(result.changeSet.creates).toHaveLength(1);
      const create = result.changeSet.creates[0]!;

      const variablesExpr = (
        create.request.executor?.targetConfig?.config as {
          case: "function";
          value: { variables: { expr: string } };
        }
      ).value.variables.expr;
      expect(variablesExpr).toContain("success: !!args.succeeded");
      expect(variablesExpr).toContain("result: args.succeeded?.result.resolver");
      expect(variablesExpr).toContain("error: args.failed?.error");
    });

    describe("invoker", () => {
      function createInvokerExecutor(
        invoker: string | { namespace: string; machineUserName: string },
      ): Executor {
        return {
          name: "test-executor",
          description: "Executor test-executor",
          disabled: false,
          trigger: { kind: "schedule", timezone: "UTC", cron: "0 * * * *" },
          operation: { kind: "function", body: () => {}, invoker },
        };
      }

      type FunctionTarget = {
        case: "function";
        value: { invoker: { namespace: string; machineUserName: string } };
      };

      test("uses external auth config name when the machine user exists in the workspace", async () => {
        const application = createMockApplication([createInvokerExecutor("batch-user")], {
          externalAuthName: "external-auth",
        });

        const result = await planExecutor(
          buildPlanContext(application, {
            client: createMockClient([], ["batch-user"]),
          }),
        );

        const targetConfig = result.changeSet.creates[0]!.request.executor?.targetConfig
          ?.config as FunctionTarget;
        expect(targetConfig.value.invoker).toEqual({
          namespace: "external-auth",
          machineUserName: "batch-user",
        });
      });

      test("rejects a machine user that exists nowhere in the external auth namespace", async () => {
        const application = createMockApplication([createInvokerExecutor("batch-usr")], {
          externalAuthName: "external-auth",
        });

        const error = await planError(
          buildPlanContext(application, {
            client: createMockClient([], ["batch-user"]),
          }),
        );

        expect(error).toMatchObject({
          code: "INVOKER_MACHINE_USER_NOT_FOUND",
          message: expect.stringContaining('Executor "test-executor"'),
          context: { executor: "test-executor", file: executorFile("test-executor") },
        });
        expect(getErrorDiagnostics(error).location).toEqual({
          file: executorFile("test-executor"),
        });
      });

      test("points a string invoker without Auth at the executor", async () => {
        const application = createMockApplication([createInvokerExecutor("batch-user")]);

        const error = await planError(buildPlanContext(application));

        expect(error).toMatchObject({
          code: "INVOKER_AUTH_REQUIRED",
          context: {
            invoker: "batch-user",
            executor: "test-executor",
            file: executorFile("test-executor"),
          },
        });
        expect(getErrorDiagnostics(error).location).toEqual({
          file: executorFile("test-executor"),
        });
      });

      test.for([
        {
          label: "a string invoker whose external Auth is missing at the config",
          invoker: "batch-user",
          file: mockConfig.path,
        },
        {
          label: "an object invoker whose Auth is missing at the executor",
          invoker: { namespace: "external-auth", machineUserName: "batch-user" },
          file: executorFile("test-executor"),
        },
      ])("points $label", async ({ invoker, file }) => {
        const application = createMockApplication([createInvokerExecutor(invoker)], {
          externalAuthName: "external-auth",
        });
        const client = mockOperatorClient({
          listAuthMachineUsers: () => {
            throw new ConnectError("auth namespace not found", Code.NotFound);
          },
          listExecutorExecutors: { executors: [], nextPageToken: "" },
        });

        const error = await planError(buildPlanContext(application, { client }));

        expect(error).toMatchObject({
          code: "INVOKER_AUTH_NOT_FOUND",
          context: { invoker: "batch-user", executor: "test-executor", file },
        });
        expect(getErrorDiagnostics(error).location).toEqual({ file });
      });

      test("accepts a machine user that another config in the same deploy creates", async () => {
        const application = createMockApplication([createInvokerExecutor("batch-user")], {
          externalAuthName: "external-auth",
        });

        const result = await planExecutor(
          buildPlanContext(application, {
            plannedMachineUsers: new Map([["external-auth", new Set(["batch-user"])]]),
          }),
        );

        expect(result.changeSet.creates).toHaveLength(1);
      });

      test("accepts a machine user declared in the own auth config before it exists in the workspace", async () => {
        const application = createMockApplication([createInvokerExecutor("batch-user")], {
          authName: "my-auth",
        });

        const result = await planExecutor(
          buildPlanContext(application, {
            plannedMachineUsers: new Map([["my-auth", new Set(["batch-user"])]]),
          }),
        );

        expect(result.changeSet.creates).toHaveLength(1);
      });

      test("rejects a machine user that the run removes from the auth config but the workspace still has", async () => {
        const application = createMockApplication([createInvokerExecutor("legacy")], {
          authName: "my-auth",
        });

        await expect(
          planExecutor(
            buildPlanContext(application, {
              client: createMockClient([], ["legacy", "admin"]),
              plannedMachineUsers: new Map([["my-auth", new Set(["admin"])]]),
            }),
          ),
        ).rejects.toMatchObject({ code: "INVOKER_MACHINE_USER_NOT_FOUND" });
      });

      test("rejects an object invoker whose Auth namespace lacks the machine user", async () => {
        const application = createMockApplication([
          createInvokerExecutor({ namespace: "other-auth", machineUserName: "batch-usr" }),
        ]);

        await expect(
          planExecutor(
            buildPlanContext(application, {
              client: createMockClient([], ["batch-user"]),
            }),
          ),
        ).rejects.toMatchObject({
          code: "INVOKER_MACHINE_USER_NOT_FOUND",
          context: {
            invoker: "batch-usr",
            authNamespace: "other-auth",
            machineUsers: ["batch-user"],
            executor: "test-executor",
            file: executorFile("test-executor"),
          },
        });
      });
    });
  });

  describe("a workspace config with two applications and two Auth services", () => {
    function workspaceContext(executor: Executor) {
      const application = {
        ...createMockApplication([executor]),
        authServices: [
          { config: { name: "shop-auth" } },
          { config: { name: "admin-auth" } },
        ] as unknown as Application["authServices"],
      };
      return {
        client: createMockClient([]),
        workspaceId,
        application,
        forRemoval: false,
        config: mockConfig,
        owner: { kind: "workspace" },
        applications: [
          { name: "shop", subgraphs: [], authNamespace: "shop-auth", settings: {} },
          { name: "admin", subgraphs: [], authNamespace: "admin-auth", settings: {} },
        ],
        plannedMachineUsers: new Map([
          ["shop-auth", new Set(["kiosk"])],
          ["admin-auth", new Set(["batch"])],
        ]),
      } satisfies PlanContext;
    }

    function executorWith(
      trigger: Executor["trigger"],
      operation: Executor["operation"] = { kind: "function", body: () => {} },
    ): Executor {
      return { name: "on-event", description: "test", disabled: false, trigger, operation };
    }

    test("asks for the Auth service of an authAccessToken trigger that names none", async () => {
      const executor = executorWith({
        kind: "authAccessToken",
        events: ["auth.access_token.issued"],
      });

      const error = await planError(workspaceContext(executor));

      expect(error).toMatchObject({
        code: "EXECUTOR_AUTH_AMBIGUOUS",
        context: {
          executor: "on-event",
          available: ["shop-auth", "admin-auth"],
          file: executorFile("on-event"),
        },
      });
      expect(getErrorDiagnostics(error).location).toEqual({ file: executorFile("on-event") });
    });

    test("subscribes an authAccessToken trigger to the Auth service it names", async () => {
      const executor = executorWith({
        kind: "authAccessToken",
        events: ["auth.access_token.issued"],
        auth: "admin-auth",
      });

      const result = await planExecutor(workspaceContext(executor));

      const triggerConfig = result.changeSet.creates[0]!.request.executor?.triggerConfig
        ?.config as {
        value: { typedConfig: { value: { namespaceName: string } } };
      };
      expect(triggerConfig.value.typedConfig.value.namespaceName).toBe("admin-auth");
    });

    test("runs as the machine user of the Auth service that defines a string invoker", async () => {
      const executor = executorWith(
        { kind: "schedule", timezone: "UTC", cron: "0 * * * *" },
        { kind: "function", body: () => {}, invoker: "batch" },
      );

      const result = await planExecutor(workspaceContext(executor));

      const targetConfig = result.changeSet.creates[0]!.request.executor?.targetConfig?.config as {
        value: { invoker: unknown };
      };
      expect(targetConfig.value.invoker).toEqual({
        namespace: "admin-auth",
        machineUserName: "batch",
      });
    });

    test("needs an application for a GraphQL operation of a workspace config that deploys none", async () => {
      const executor = executorWith(
        { kind: "schedule", timezone: "UTC", cron: "0 * * * *" },
        { kind: "graphql", query: "query { ok }" },
      );

      const error = await planError({ ...workspaceContext(executor), applications: [] });

      expect(error).toMatchObject({
        code: "EXECUTOR_APP_NAME_REQUIRED",
        context: { executor: "on-event", available: [], file: executorFile("on-event") },
      });
      expect(getErrorDiagnostics(error).location).toEqual({ file: executorFile("on-event") });
    });

    test("asks for the application of a GraphQL operation that names none", async () => {
      const executor = executorWith(
        { kind: "schedule", timezone: "UTC", cron: "0 * * * *" },
        { kind: "graphql", query: "query { ok }" },
      );

      const error = await planError(workspaceContext(executor));

      expect(error).toMatchObject({
        code: "EXECUTOR_APP_NAME_AMBIGUOUS",
        context: {
          executor: "on-event",
          available: ["shop", "admin"],
          file: executorFile("on-event"),
        },
      });
      expect(getErrorDiagnostics(error).location).toEqual({ file: executorFile("on-event") });
    });
  });

  describe("typed event config", () => {
    function getEventConfig(result: Awaited<ReturnType<typeof planExecutor>>): EventConfig {
      const create = result.changeSet.creates[0]!;
      return (
        create.request.executor?.triggerConfig?.config as {
          case: "event";
          value: { typedConfig: EventConfig };
        }
      ).value.typedConfig;
    }

    test.each([
      {
        name: "recordCreated emits tailordb typed config",
        executor: {
          name: "on-record-created",
          description: "test",
          disabled: false,
          trigger: {
            kind: "tailordb",
            events: ["tailordb.type_record.created"],
            tableName: "User",
          },
          operation: { kind: "function", body: () => {} },
        } satisfies Executor,
        appOptions: { tailorDBTypes: { User: "my-tailordb" } },
        expected: {
          case: "tailordb",
          eventTypes: ["tailordb.type_record.created"],
          namespaceName: "my-tailordb",
          typeName: "User",
          resolverName: undefined,
        },
      },
      {
        name: "resolverExecuted emits pipeline typed config",
        executor: {
          name: "on-resolver-exec",
          description: "test",
          disabled: false,
          trigger: { kind: "resolverExecuted", resolverName: "myResolver" },
          operation: { kind: "function", body: () => {} },
        } satisfies Executor,
        appOptions: { resolverNames: { myResolver: "my-pipeline" } },
        expected: {
          case: "pipeline",
          eventTypes: ["pipeline.resolver.executed"],
          namespaceName: "my-pipeline",
          typeName: undefined,
          resolverName: "myResolver",
        },
      },
      {
        name: "idpUserCreated emits idp typed config",
        executor: {
          name: "on-idp-user-created",
          description: "test",
          disabled: false,
          trigger: { kind: "idpUser", events: ["idp.user.created"] },
          operation: { kind: "function", body: () => {} },
        } satisfies Executor,
        appOptions: { idpNames: ["my-idp"] },
        expected: {
          case: "idp",
          eventTypes: ["idp.user.created"],
          namespaceName: "my-idp",
          typeName: undefined,
          resolverName: undefined,
        },
      },
      {
        name: "authAccessTokenIssued emits auth typed config",
        executor: {
          name: "on-auth-token-issued",
          description: "test",
          disabled: false,
          trigger: { kind: "authAccessToken", events: ["auth.access_token.issued"] },
          operation: { kind: "function", body: () => {} },
        } satisfies Executor,
        appOptions: { authName: "my-auth" },
        expected: {
          case: "auth",
          eventTypes: ["auth.access_token.issued"],
          namespaceName: "my-auth",
          typeName: undefined,
          resolverName: undefined,
        },
      },
      {
        name: "multi-event record trigger emits multiple eventTypes",
        executor: {
          name: "on-record-change",
          description: "test",
          disabled: false,
          trigger: {
            kind: "tailordb",
            events: ["tailordb.type_record.created", "tailordb.type_record.updated"],
            tableName: "User",
          },
          operation: { kind: "function", body: () => {} },
        } satisfies Executor,
        appOptions: { tailorDBTypes: { User: "my-tailordb" } },
        expected: {
          case: "tailordb",
          eventTypes: ["tailordb.type_record.created", "tailordb.type_record.updated"],
          namespaceName: "my-tailordb",
          typeName: "User",
          resolverName: undefined,
        },
      },
      {
        name: "multi-event idpUser trigger emits multiple eventTypes",
        executor: {
          name: "on-idp-user-change",
          description: "test",
          disabled: false,
          trigger: { kind: "idpUser", events: ["idp.user.created", "idp.user.deleted"] },
          operation: { kind: "function", body: () => {} },
        } satisfies Executor,
        appOptions: { idpNames: ["my-idp"] },
        expected: {
          case: "idp",
          eventTypes: ["idp.user.created", "idp.user.deleted"],
          namespaceName: "my-idp",
          typeName: undefined,
          resolverName: undefined,
        },
      },
      {
        name: "multi-event authAccessToken trigger emits multiple eventTypes",
        executor: {
          name: "on-auth-token-change",
          description: "test",
          disabled: false,
          trigger: {
            kind: "authAccessToken",
            events: ["auth.access_token.issued", "auth.access_token.revoked"],
          },
          operation: { kind: "function", body: () => {} },
        } satisfies Executor,
        appOptions: { authName: "my-auth" },
        expected: {
          case: "auth",
          eventTypes: ["auth.access_token.issued", "auth.access_token.revoked"],
          namespaceName: "my-auth",
          typeName: undefined,
          resolverName: undefined,
        },
      },
    ])("$name", async ({ executor, appOptions, expected }) => {
      const application = createMockApplication([executor], appOptions);

      const result = await planExecutor(buildPlanContext(application));

      expect(result.changeSet.creates).toHaveLength(1);
      const typedConfig = getEventConfig(result);
      expect(typedConfig.case).toBe(expected.case);
      expect(typedConfig.value.eventTypes).toEqual(expected.eventTypes);
      expect(typedConfig.value.namespaceName).toBe(expected.namespaceName);
      expect(typedConfig.value.typeName).toBe(expected.typeName);
      expect(typedConfig.value.resolverName).toBe(expected.resolverName);
      expect(typedConfig.value.condition).toBeUndefined();
    });

    test("idpUserCreated picks the matching IdP when multiple are configured and idp is specified", async () => {
      const executor: Executor = {
        name: "on-idp-user-created",
        description: "test",
        disabled: false,
        trigger: { kind: "idpUser", events: ["idp.user.created"], idp: "idp-b" },
        operation: { kind: "function", body: () => {} },
      };
      const application = createMockApplication([executor], {
        idpNames: ["idp-a", "idp-b"],
      });

      const result = await planExecutor(buildPlanContext(application));

      const typedConfig = getEventConfig(result);
      expect(typedConfig.case).toBe("idp");
      expect(typedConfig.value.namespaceName).toBe("idp-b");
    });

    test("recordCreated with condition emits condition in typed config", async () => {
      const executor: Executor = {
        name: "on-record-created-cond",
        description: "test",
        disabled: false,
        trigger: {
          kind: "tailordb",
          events: ["tailordb.type_record.created"],
          tableName: "User",
          condition: ({ newRecord }: NewRecordArgs) => newRecord.active,
        },
        operation: { kind: "function", body: () => {} },
      };
      const application = createMockApplication([executor], {
        tailorDBTypes: { User: "my-tailordb" },
      });

      const result = await planExecutor(buildPlanContext(application));

      const typedConfig = getEventConfig(result);
      expect(typedConfig.case).toBe("tailordb");
      expect(typedConfig.value.condition).toBeDefined();
      expect((typedConfig.value.condition as { expr: string }).expr).not.toContain("args.typeName");
    });

    test("workflow execution emits workflow typed config and normalizes result args", async () => {
      const executor: Executor = {
        name: "on-workflow-completed",
        description: "test",
        disabled: false,
        trigger: {
          kind: "workflowExecution",
          events: ["workflow.workflow_execution.completed"],
          workflowName: "orders",
          condition: ({ success }: SuccessArgs) => success,
        },
        operation: { kind: "function", body: () => {} },
      };
      const result = await planExecutor(buildPlanContext(createMockApplication([executor])));

      const typedConfig = getEventConfig(result);
      expect(typedConfig.case).toBe("workflow");
      expect(typedConfig.value.eventTypes).toEqual(["workflow.workflow_execution.completed"]);
      expect(typedConfig.value.workflowName).toBe("orders");
      expect((typedConfig.value.condition as { expr: string }).expr).toContain("success: true");
      expect((typedConfig.value.condition as { expr: string }).expr).toContain(
        'error: args.failed.error ?? ""',
      );
      expect((typedConfig.value.condition as { expr: string }).expr).not.toContain("appNamespace:");
    });

    test("recordCreated resolves same-run peer TailorDB namespaces", async () => {
      const client = createMockClient([]);
      const executor: Executor = {
        name: "on-peer-record-created",
        description: "test",
        disabled: false,
        trigger: {
          kind: "tailordb",
          events: ["tailordb.type_record.created"],
          tableName: "User",
        },
        operation: { kind: "function", body: () => {} },
      };
      const application = createMockApplication([executor]);

      const result = await planExecutor({
        client,
        workspaceId,
        application,
        applications: [deployApplicationOf(application)],
        owner: applicationOwner(application),
        forRemoval: false,
        config: mockConfig,
        tailorDBTypeNamespaces: new Map([["User", new Set(["shared-db"])]]),
      });

      const typedConfig = getEventConfig(result);
      expect(typedConfig.case).toBe("tailordb");
      expect(typedConfig.value.namespaceName).toBe("shared-db");
      expect(typedConfig.value.typeName).toBe("User");
    });

    test("resolverExecuted emits pipeline typed config", async () => {
      const client = createMockClient([]);
      const executor: Executor = {
        name: "on-resolver-exec",
        description: "test",
        disabled: false,
        trigger: {
          kind: "resolverExecuted",
          resolverName: "myResolver",
        },
        operation: { kind: "function", body: () => {} },
      };
      const application = createMockApplication([executor], {
        resolverNames: { myResolver: "my-pipeline" },
      });

      const { value: result, warnings } = await collectWarnings(() =>
        planExecutor({
          client,
          workspaceId,
          application,
          applications: [deployApplicationOf(application)],
          owner: applicationOwner(application),
          forRemoval: false,
          config: mockConfig,
        }),
      );

      const typedConfig = getEventConfig(result);
      expect(typedConfig.case).toBe("pipeline");
      expect(typedConfig.value.eventTypes).toEqual(["pipeline.resolver.executed"]);
      expect(typedConfig.value.namespaceName).toBe("my-pipeline");
      expect(typedConfig.value.resolverName).toBe("myResolver");
      expect(typedConfig.value.condition).toBeUndefined();
      expect(warnings).toEqual([]);
    });

    test("resolverExecuted resolves same-run peer resolver namespaces", async () => {
      const client = createMockClient([]);
      const executor: Executor = {
        name: "on-peer-resolver-exec",
        description: "test",
        disabled: false,
        trigger: {
          kind: "resolverExecuted",
          resolverName: "myResolver",
        },
        operation: { kind: "function", body: () => {} },
      };
      const application = createMockApplication([executor]);

      const result = await planExecutor({
        client,
        workspaceId,
        application,
        applications: [deployApplicationOf(application)],
        owner: applicationOwner(application),
        forRemoval: false,
        config: mockConfig,
        resolverNamespaces: new Map([["myResolver", new Set(["shared-pipeline"])]]),
      });

      const typedConfig = getEventConfig(result);
      expect(typedConfig.case).toBe("pipeline");
      expect(typedConfig.value.namespaceName).toBe("shared-pipeline");
      expect(typedConfig.value.resolverName).toBe("myResolver");
    });

    test("idpUserCreated emits idp typed config", async () => {
      const client = createMockClient([]);
      const executor: Executor = {
        name: "on-idp-user-created",
        description: "test",
        disabled: false,
        trigger: { kind: "idpUser", events: ["idp.user.created"] },
        operation: { kind: "function", body: () => {} },
      };
      const application = createMockApplication([executor], {
        idpNames: ["my-idp"],
      });

      const result = await planExecutor({
        client,
        workspaceId,
        application,
        applications: [deployApplicationOf(application)],
        owner: applicationOwner(application),
        forRemoval: false,
        config: mockConfig,
      });

      const typedConfig = getEventConfig(result);
      expect(typedConfig.case).toBe("idp");
      expect(typedConfig.value.eventTypes).toEqual(["idp.user.created"]);
      expect(typedConfig.value.namespaceName).toBe("my-idp");
    });

    test("idpUserCreated resolves specified same-run peer IdPs", async () => {
      const client = createMockClient([]);
      const executor: Executor = {
        name: "on-peer-idp-user-created",
        description: "test",
        disabled: false,
        trigger: { kind: "idpUser", events: ["idp.user.created"], idp: "peer-idp" },
        operation: { kind: "function", body: () => {} },
      };
      const application = createMockApplication([executor]);

      const result = await planExecutor({
        client,
        workspaceId,
        application,
        applications: [deployApplicationOf(application)],
        owner: applicationOwner(application),
        forRemoval: false,
        config: mockConfig,
        idpNames: new Set(["peer-idp"]),
      });

      const typedConfig = getEventConfig(result);
      expect(typedConfig.case).toBe("idp");
      expect(typedConfig.value.namespaceName).toBe("peer-idp");
    });

    test("authAccessTokenIssued emits auth typed config", async () => {
      const client = createMockClient([]);
      const executor: Executor = {
        name: "on-auth-token-issued",
        description: "test",
        disabled: false,
        trigger: { kind: "authAccessToken", events: ["auth.access_token.issued"] },
        operation: { kind: "function", body: () => {} },
      };
      const application = createMockApplication([executor], {
        authName: "my-auth",
      });

      const result = await planExecutor({
        client,
        workspaceId,
        application,
        applications: [deployApplicationOf(application)],
        owner: applicationOwner(application),
        forRemoval: false,
        config: mockConfig,
      });

      const typedConfig = getEventConfig(result);
      expect(typedConfig.case).toBe("auth");
      expect(typedConfig.value.eventTypes).toEqual(["auth.access_token.issued"]);
      expect(typedConfig.value.namespaceName).toBe("my-auth");
    });

    test("recordCreated throws when typeName not found in any TailorDB service", async () => {
      const client = createMockClient([]);
      const executor: Executor = {
        name: "on-record-created",
        description: "test",
        disabled: false,
        trigger: {
          kind: "tailordb",
          events: ["tailordb.type_record.created"],
          tableName: "Unknown",
        },
        operation: { kind: "function", body: () => {} },
      };
      const application = createMockApplication([executor], {
        tailorDBTypes: { User: "my-tailordb" },
      });

      const error = await planError(buildPlanContext(application, { client }));

      expect(error).toMatchObject({
        code: "DEPLOY_RESOURCE_NOT_FOUND",
        message:
          'Executor "on-record-created" triggers on TailorDB table "Unknown", which is not found in any namespace. Available namespaces: my-tailordb',
        context: {
          executor: "on-record-created",
          resource: "Unknown",
          available: ["my-tailordb"],
          file: executorFile("on-record-created"),
        },
      });
      expect(getErrorDiagnostics(error).location).toEqual({
        file: executorFile("on-record-created"),
      });
    });

    test("recordCreated throws when several namespaces of the deploy run define the table", async () => {
      const executor: Executor = {
        name: "on-record-created",
        description: "test",
        disabled: false,
        trigger: {
          kind: "tailordb",
          events: ["tailordb.type_record.created"],
          tableName: "Order",
        },
        operation: { kind: "function", body: () => {} },
      };
      const application = createMockApplication([executor]);

      const error = await planError(
        buildPlanContext(application, {
          tailorDBTypeNamespaces: new Map([["Order", new Set(["shop-db", "crm-db"])]]),
        }),
      );

      expect(error).toMatchObject({
        code: "DEPLOY_RESOURCE_NAMESPACE_AMBIGUOUS",
        message:
          'Executor "on-record-created" triggers on TailorDB table "Order", which several namespaces define: shop-db, crm-db.',
        suggestion: expect.stringContaining("`namespace`"),
        context: {
          executor: "on-record-created",
          resource: "Order",
          namespaces: ["shop-db", "crm-db"],
          file: executorFile("on-record-created"),
        },
      });
      expect(getErrorDiagnostics(error).location).toEqual({
        file: executorFile("on-record-created"),
      });
    });

    describe("a table or resolver that several namespaces of the config define", () => {
      const sharedTables = { "shop-db": ["Customer", "Order"], "crm-db": ["Customer"] };
      const sharedResolvers = { "shop-api": ["createLead"], "crm-api": ["createLead"] };

      function recordTriggerExecutor(trigger: Partial<Executor["trigger"]>): Executor {
        return {
          name: "on-record-created",
          description: "test",
          disabled: false,
          trigger: {
            kind: "tailordb",
            events: ["tailordb.type_record.created"],
            tableName: "Customer",
            ...trigger,
          } as Executor["trigger"],
          operation: { kind: "function", body: () => {} },
        };
      }

      function resolverTriggerExecutor(namespace?: string): Executor {
        return {
          name: "on-lead-created",
          description: "test",
          disabled: false,
          trigger: {
            kind: "resolverExecuted",
            resolverName: "createLead",
            ...(namespace ? { namespace } : {}),
          },
          operation: { kind: "function", body: () => {} },
        };
      }

      test("recordCreated subscribes in the namespace the trigger names", async () => {
        const application = createMockApplication(
          [recordTriggerExecutor({ namespace: "crm-db" })],
          { tailorDBNamespaces: sharedTables },
        );

        const result = await planExecutor(buildPlanContext(application));

        const typedConfig = getEventConfig(result);
        expect(typedConfig.value.namespaceName).toBe("crm-db");
        expect(typedConfig.value.typeName).toBe("Customer");
      });

      test("recordCreated without a namespace asks the trigger to name one", async () => {
        const application = createMockApplication([recordTriggerExecutor({})], {
          tailorDBNamespaces: sharedTables,
        });

        const error = await planError(buildPlanContext(application));

        expect(error).toMatchObject({
          code: "DEPLOY_RESOURCE_NAMESPACE_AMBIGUOUS",
          message:
            'Executor "on-record-created" triggers on TailorDB table "Customer", which several namespaces define: shop-db, crm-db.',
          context: {
            executor: "on-record-created",
            resource: "Customer",
            namespaces: ["shop-db", "crm-db"],
            file: executorFile("on-record-created"),
          },
        });
        expect(error).toMatchObject({ suggestion: expect.stringContaining("`namespace`") });
      });

      test("recordCreated fails when the namespace it names lacks the table", async () => {
        const application = createMockApplication(
          [recordTriggerExecutor({ tableName: "Order", namespace: "crm-db" })],
          { tailorDBNamespaces: sharedTables },
        );

        const error = await planError(buildPlanContext(application));

        expect(error).toMatchObject({
          code: "DEPLOY_RESOURCE_NOT_FOUND",
          context: { executor: "on-record-created", resource: "Order", namespace: "crm-db" },
        });
      });

      function invoiceTriggerContext(named: string): PlanContext {
        const application = createMockApplication(
          [recordTriggerExecutor({ tableName: "Invoice", namespace: named })],
          { tailorDBNamespaces: sharedTables },
        );
        return buildPlanContext(application, {
          tailorDBTypeNamespaces: new Map([["Invoice", new Set(["shared-db"])]]),
        });
      }

      test("recordCreated subscribes to another config's table in the namespace it names", async () => {
        const result = await planExecutor(invoiceTriggerContext("shared-db"));

        expect(getEventConfig(result).value.namespaceName).toBe("shared-db");
      });

      test("recordCreated fails when another config defines the table in another namespace", async () => {
        expect(await planError(invoiceTriggerContext("other-db"))).toMatchObject({
          code: "DEPLOY_RESOURCE_NOT_FOUND",
          context: { resource: "Invoice", namespace: "other-db" },
        });
      });

      function peerResolverContext(localResolvers: Record<string, readonly string[]>): PlanContext {
        const application = createMockApplication([resolverTriggerExecutor("crm-api")], {
          resolverNamespaces: localResolvers,
        });
        return buildPlanContext(application, {
          resolverNamespaces: new Map([
            ["createLead", new Set([...Object.keys(localResolvers), "shop-api", "crm-api"])],
          ]),
        });
      }

      test("resolverExecuted subscribes in the namespace it names among other configs' namespaces", async () => {
        const result = await planExecutor(peerResolverContext({}));

        expect(getEventConfig(result).value.namespaceName).toBe("crm-api");
      });

      test("resolverExecuted subscribes to another config's resolver it names over its own", async () => {
        const result = await planExecutor(peerResolverContext({ "buyer-api": ["createLead"] }));

        expect(getEventConfig(result).value.namespaceName).toBe("crm-api");
      });

      test("recordCreated subscribes in the namespace it names among other configs' namespaces", async () => {
        const application = createMockApplication([
          recordTriggerExecutor({ tableName: "Order", namespace: "crm-db" }),
        ]);

        const result = await planExecutor(
          buildPlanContext(application, {
            tailorDBTypeNamespaces: new Map([["Order", new Set(["shop-db", "crm-db"])]]),
          }),
        );

        expect(getEventConfig(result).value.namespaceName).toBe("crm-db");
      });

      test("resolverExecuted subscribes in the namespace the trigger names", async () => {
        const application = createMockApplication([resolverTriggerExecutor("crm-api")], {
          resolverNamespaces: sharedResolvers,
        });

        const result = await planExecutor(buildPlanContext(application));

        const typedConfig = getEventConfig(result);
        expect(typedConfig.value.namespaceName).toBe("crm-api");
      });

      test("resolverExecuted without a namespace keeps subscribing to the first and warns", async () => {
        const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
        const application = createMockApplication([resolverTriggerExecutor()], {
          resolverNamespaces: sharedResolvers,
        });

        const { value: result, warnings } = await collectWarnings(() =>
          planExecutor(buildPlanContext(application)),
        );

        expect(getEventConfig(result).value.namespaceName).toBe("shop-api");
        expect(warn).toHaveBeenCalledWith(
          'Executor "on-lead-created" triggers on Resolver "createLead", which several namespaces define: shop-api, crm-api. It subscribes to the one in "shop-api"; name another with the trigger\'s `namespace` option.',
        );
        expect(warnings).toEqual([
          {
            type: "executorTriggerNamespaceAmbiguous",
            message:
              'Executor "on-lead-created" triggers on Resolver "createLead", which several namespaces define: shop-api, crm-api. It subscribes to the one in "shop-api"; name another with the trigger\'s `namespace` option.',
            context: {
              executor: "on-lead-created",
              resourceType: "pipeline.resolver",
              resource: "createLead",
              namespaces: ["shop-api", "crm-api"],
              namespace: "shop-api",
            },
          },
        ]);
      });
    });

    test("resolverExecuted throws when resolver not found in any namespace", async () => {
      const client = createMockClient([]);
      const executor: Executor = {
        name: "on-resolver-exec",
        description: "test",
        disabled: false,
        trigger: { kind: "resolverExecuted", resolverName: "unknown" },
        operation: { kind: "function", body: () => {} },
      };
      const application = createMockApplication([executor], {
        resolverNames: { myResolver: "my-pipeline" },
      });

      const error = await planError(buildPlanContext(application, { client }));

      expect(error).toMatchObject({
        code: "DEPLOY_RESOURCE_NOT_FOUND",
        message:
          'Executor "on-resolver-exec" triggers on Resolver "unknown", which is not found in any namespace. Available namespaces: my-pipeline',
        context: {
          executor: "on-resolver-exec",
          resource: "unknown",
          available: ["my-pipeline"],
          file: executorFile("on-resolver-exec"),
        },
      });
      expect(getErrorDiagnostics(error).location).toEqual({
        file: executorFile("on-resolver-exec"),
      });
    });

    test("resolverExecuted lists the deploy run's namespaces among the available ones", async () => {
      const executor: Executor = {
        name: "on-resolver-exec",
        description: "test",
        disabled: false,
        trigger: { kind: "resolverExecuted", resolverName: "unknown" },
        operation: { kind: "function", body: () => {} },
      };
      const application = createMockApplication([executor], {
        resolverNames: { myResolver: "my-pipeline" },
      });

      const error = await planError(
        buildPlanContext(application, {
          resolverNamespaces: new Map([["createLead", new Set(["shop-api", "crm-api"])]]),
        }),
      );

      expect(error).toMatchObject({
        code: "DEPLOY_RESOURCE_NOT_FOUND",
        context: { available: ["my-pipeline", "shop-api", "crm-api"] },
      });
    });

    test("idpUserCreated throws when no IdP service configured", async () => {
      const client = createMockClient([]);
      const executor: Executor = {
        name: "on-idp-user-created",
        description: "test",
        disabled: false,
        trigger: { kind: "idpUser", events: ["idp.user.created"] },
        operation: { kind: "function", body: () => {} },
      };
      const application = createMockApplication([executor]);

      const error = await planError(buildPlanContext(application, { client }));

      expect(error).toMatchObject({
        code: "EXECUTOR_IDP_REQUIRED",
        message: expect.stringMatching(/no IdP is configured/),
        context: { executor: "on-idp-user-created", file: mockConfig.path },
      });
      expect(getErrorDiagnostics(error).location).toEqual({ file: mockConfig.path });
    });

    test("idpUserCreated throws when multiple IdPs are configured and idp is omitted", async () => {
      const client = createMockClient([]);
      const executor: Executor = {
        name: "on-idp-user-created",
        description: "test",
        disabled: false,
        trigger: { kind: "idpUser", events: ["idp.user.created"] },
        operation: { kind: "function", body: () => {} },
      };
      const application = createMockApplication([executor], {
        idpNames: ["idp-a", "idp-b"],
      });

      const error = await planError(buildPlanContext(application, { client }));

      expect(error).toMatchObject({
        code: "EXECUTOR_IDP_AMBIGUOUS",
        message: expect.stringMatching(/multiple IdPs/),
        context: {
          executor: "on-idp-user-created",
          available: ["idp-a", "idp-b"],
          file: executorFile("on-idp-user-created"),
        },
      });
      expect(getErrorDiagnostics(error).location).toEqual({
        file: executorFile("on-idp-user-created"),
      });
    });

    test("idpUserCreated throws when specified idp does not exist", async () => {
      const client = createMockClient([]);
      const executor: Executor = {
        name: "on-idp-user-created",
        description: "test",
        disabled: false,
        trigger: { kind: "idpUser", events: ["idp.user.created"], idp: "missing" },
        operation: { kind: "function", body: () => {} },
      };
      const application = createMockApplication([executor], {
        idpNames: ["idp-a", "idp-b"],
      });

      const error = await planError(buildPlanContext(application, { client }));

      expect(error).toMatchObject({
        code: "EXECUTOR_IDP_NOT_FOUND",
        message: expect.stringMatching(/no IdP with that name is configured/),
        context: {
          executor: "on-idp-user-created",
          idp: "missing",
          available: ["idp-a", "idp-b"],
          file: executorFile("on-idp-user-created"),
        },
      });
      expect(getErrorDiagnostics(error).location).toEqual({
        file: executorFile("on-idp-user-created"),
      });
    });

    test.for([undefined, "my-auth"])(
      "authAccessTokenIssued with auth %s names the executor and its config when no Auth service configured",
      async (auth) => {
        const executor: Executor = {
          name: "on-auth-token-issued",
          description: "test",
          disabled: false,
          trigger: { kind: "authAccessToken", events: ["auth.access_token.issued"], auth },
          operation: { kind: "function", body: () => {} },
        };
        const application = createMockApplication([executor]);

        const error = await planError(buildPlanContext(application));

        expect(error).toMatchObject({
          code: "AUTH_CONFIG_REQUIRED",
          message:
            'Executor "on-auth-token-issued" uses an authAccessToken trigger, but its config uses no Auth service.',
          suggestion: expect.stringContaining('auth: { name: "<auth-name>", external: true }'),
          context: { executor: "on-auth-token-issued", file: mockConfig.path },
        });
        expect(getErrorDiagnostics(error).location).toEqual({ file: mockConfig.path });
      },
    );

    test.for([
      { label: "its own Auth", appOptions: { authName: "my-auth" } },
      { label: "the external Auth it references", appOptions: { externalAuthName: "my-auth" } },
    ])("authAccessToken trigger plans auth naming $label", async ({ appOptions }) => {
      const executor: Executor = {
        name: "on-auth-token-issued",
        description: "test",
        disabled: false,
        trigger: { kind: "authAccessToken", events: ["auth.access_token.issued"], auth: "my-auth" },
        operation: { kind: "function", body: () => {} },
      };
      const application = createMockApplication([executor], appOptions);

      const result = await planExecutor(buildPlanContext(application));

      expect(getEventConfig(result).value.namespaceName).toBe("my-auth");
    });

    test.for([
      { label: "its own Auth", appOptions: { authName: "my-auth" } },
      { label: "the external Auth it references", appOptions: { externalAuthName: "my-auth" } },
    ])(
      "authAccessToken trigger rejects auth naming an Auth other than $label",
      async ({ appOptions }) => {
        const executor: Executor = {
          name: "on-auth-token-issued",
          description: "test",
          disabled: false,
          trigger: {
            kind: "authAccessToken",
            events: ["auth.access_token.issued"],
            auth: "other-auth",
          },
          operation: { kind: "function", body: () => {} },
        };
        const application = createMockApplication([executor], appOptions);

        const error = await planError(buildPlanContext(application));

        expect(error).toMatchObject({
          code: "EXECUTOR_AUTH_NOT_FOUND",
          context: {
            executor: "on-auth-token-issued",
            auth: "other-auth",
            available: ["my-auth"],
            file: executorFile("on-auth-token-issued"),
          },
        });
        expect(getErrorDiagnostics(error).location).toEqual({
          file: executorFile("on-auth-token-issued"),
        });
      },
    );

    test("multi-event record trigger emits multiple eventTypes", async () => {
      const client = createMockClient([]);
      const executor: Executor = {
        name: "on-record-change",
        description: "test",
        disabled: false,
        trigger: {
          kind: "tailordb",
          events: ["tailordb.type_record.created", "tailordb.type_record.updated"],
          tableName: "User",
        },
        operation: { kind: "function", body: () => {} },
      };
      const application = createMockApplication([executor], {
        tailorDBTypes: { User: "my-tailordb" },
      });

      const result = await planExecutor({
        client,
        workspaceId,
        application,
        applications: [deployApplicationOf(application)],
        owner: applicationOwner(application),
        forRemoval: false,
        config: mockConfig,
      });

      expect(result.changeSet.creates).toHaveLength(1);
      const typedConfig = getEventConfig(result);
      expect(typedConfig.case).toBe("tailordb");
      expect(typedConfig.value.eventTypes).toEqual([
        "tailordb.type_record.created",
        "tailordb.type_record.updated",
      ]);
      expect(typedConfig.value.namespaceName).toBe("my-tailordb");
      expect(typedConfig.value.typeName).toBe("User");
    });

    test("multi-event idpUser trigger emits multiple eventTypes", async () => {
      const client = createMockClient([]);
      const executor: Executor = {
        name: "on-idp-user-change",
        description: "test",
        disabled: false,
        trigger: {
          kind: "idpUser",
          events: ["idp.user.created", "idp.user.deleted"],
        },
        operation: { kind: "function", body: () => {} },
      };
      const application = createMockApplication([executor], {
        idpNames: ["my-idp"],
      });

      const result = await planExecutor({
        client,
        workspaceId,
        application,
        applications: [deployApplicationOf(application)],
        owner: applicationOwner(application),
        forRemoval: false,
        config: mockConfig,
      });

      const typedConfig = getEventConfig(result);
      expect(typedConfig.case).toBe("idp");
      expect(typedConfig.value.eventTypes).toEqual(["idp.user.created", "idp.user.deleted"]);
      expect(typedConfig.value.namespaceName).toBe("my-idp");
    });

    test("multi-event authAccessToken trigger emits multiple eventTypes", async () => {
      const client = createMockClient([]);
      const executor: Executor = {
        name: "on-auth-token-change",
        description: "test",
        disabled: false,
        trigger: {
          kind: "authAccessToken",
          events: ["auth.access_token.issued", "auth.access_token.revoked"],
        },
        operation: { kind: "function", body: () => {} },
      };
      const application = createMockApplication([executor], {
        authName: "my-auth",
      });

      const result = await planExecutor({
        client,
        workspaceId,
        application,
        applications: [deployApplicationOf(application)],
        owner: applicationOwner(application),
        forRemoval: false,
        config: mockConfig,
      });

      const typedConfig = getEventConfig(result);
      expect(typedConfig.case).toBe("auth");
      expect(typedConfig.value.eventTypes).toEqual([
        "auth.access_token.issued",
        "auth.access_token.revoked",
      ]);
      expect(typedConfig.value.namespaceName).toBe("my-auth");
    });

    test("multi-event record trigger with condition emits condition", async () => {
      const executor: Executor = {
        name: "on-record-change-cond",
        description: "test",
        disabled: false,
        trigger: {
          kind: "tailordb",
          events: [
            "tailordb.type_record.created",
            "tailordb.type_record.updated",
            "tailordb.type_record.deleted",
          ],
          tableName: "User",
          condition: ({ typeName }: TypeNameArgs) => typeName === "User",
        },
        operation: { kind: "function", body: () => {} },
      };
      const application = createMockApplication([executor], {
        tailorDBTypes: { User: "my-tailordb" },
      });

      const result = await planExecutor(buildPlanContext(application));

      const typedConfig = getEventConfig(result);
      expect(typedConfig.case).toBe("tailordb");
      expect(typedConfig.value.eventTypes).toEqual([
        "tailordb.type_record.created",
        "tailordb.type_record.updated",
        "tailordb.type_record.deleted",
      ]);
      expect(typedConfig.value.condition).toBeDefined();
    });
  });

  describe("previousExisting reuse", () => {
    test("skips re-listing executors when a prior fetch is provided", async () => {
      const client = mockOperatorClient({
        listExecutorExecutors: {
          executors: [{ name: "existing-executor" }],
          nextPageToken: "",
        },
        getExecutorExecutor: { executor: { name: "existing-executor" } },
        getMetadata: { metadata: { labels: {} } },
      });

      const application = createMockApplication([createMockExecutor("existing-executor")]);
      const first = await planExecutor(buildPlanContext(application, { client }));
      expect(client.listExecutorExecutors).toHaveBeenCalledTimes(1);
      expect(client.getExecutorExecutor).toHaveBeenCalledTimes(1);
      expect(first.changeSet.creates).toHaveLength(0);
      expect(first.changeSet.updates).toHaveLength(1);

      const second = await planExecutor(buildPlanContext(application, { client }), first);

      // Not called a second time: the platform list and details are reused as-is.
      expect(client.listExecutorExecutors).toHaveBeenCalledTimes(1);
      expect(client.getExecutorExecutor).toHaveBeenCalledTimes(1);
      expect(second.changeSet.creates).toHaveLength(0);
      expect(second.changeSet.updates).toHaveLength(1);
    });
  });
});

describe("formatExecutorChangeEntries", () => {
  test("groups function executor updates with related function registry updates", () => {
    const entries = formatExecutorChangeEntries(
      {
        creates: [],
        updates: [
          {
            name: "user-created",
            request: {
              workspaceId: "ws",
              executor: {
                name: "user-created",
                targetType: 3,
              },
            },
            metaRequest: { trn: "t", labels: {} },
          },
        ],
        deletes: [],
        replaces: [],
      },
      {
        "user-created": {
          name: "user-created",
          targetType: 3,
        },
      },
      {
        creates: [],
        updates: [{ name: "executor--user-created" }],
        deletes: [],
        replaces: [],
      },
    );

    expect(entries).toEqual([
      {
        action: "update",
        symbol: symbols.update,
        name: "user-created",
        labels: ["executor", "function"],
      },
    ]);
  });

  test.each([
    { name: "keeps", functionUpdated: false, expected: true, labels: ["executor"] },
    { name: "drops", functionUpdated: true, expected: false, labels: ["executor", "function"] },
  ])(
    "$name the forced marker when the grouped function is updated: $functionUpdated",
    ({ functionUpdated, expected, labels }) => {
      const entries = formatExecutorChangeEntries(
        {
          creates: [],
          updates: [
            {
              name: "user-created",
              request: { workspaceId: "ws", executor: { name: "user-created", targetType: 3 } },
              metaRequest: { trn: "t", labels: {} },
              forcedBySdkVersion: true,
            },
          ],
          deletes: [],
          replaces: [],
        },
        { "user-created": { name: "user-created", targetType: 3 } },
        {
          creates: [],
          updates: functionUpdated ? [{ name: "executor--user-created" }] : [],
          deletes: [],
          replaces: [],
        },
      );

      expect(entries).toHaveLength(1);
      expect(entries[0]?.labels).toEqual(labels);
      expect(entries[0]?.forcedBySdkVersion).toBe(expected ? true : undefined);
    },
  );

  test("groups function executor deletes with related function registry deletes", () => {
    const entries = formatExecutorChangeEntries(
      {
        creates: [],
        updates: [],
        deletes: [
          {
            name: "user-created",
            request: {
              workspaceId: "ws",
              name: "user-created",
            },
          },
        ],
        replaces: [],
      },
      {},
      {
        creates: [],
        updates: [],
        deletes: [{ name: "executor--user-created" }],
        replaces: [],
      },
    );

    expect(entries).toEqual([
      {
        action: "delete",
        symbol: symbols.delete,
        name: "user-created",
        labels: ["executor", "function"],
      },
    ]);
  });
});
