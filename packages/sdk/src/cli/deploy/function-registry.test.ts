import { timestampDate, timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { describe, test, expect, vi } from "vitest";
import { resolverBundleKey } from "#/cli/bundler/resolver-bundle-key";
import { isCLIError } from "#/cli/errors/errors";
import { createConcurrencyProbe } from "#/cli/test-helpers/concurrency-probe";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import {
  applyFunctionRegistry,
  authHookFunctionName,
  collectFunctionEntries,
  collectUnchangedWorkflowJobs,
  collectUnchangedWorkflowJobUpdatedAt,
  executorFunctionName,
  planFunctionRegistry,
  resolverFunctionName,
  splitFunctionRegistryChanges,
  workflowJobFunctionName,
} from "./function-registry";
import { resourceTrn, sdkNameLabelKey } from "./label";
import type { OperatorClient } from "#/cli/platform/client";
import type { Application } from "#/cli/services/application";
import type { CollectedJob } from "#/cli/services/workflow/service";
import type { BundledScripts, FunctionEntry } from "./function-registry";
import type { DeployOwner } from "./label";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { FunctionRegistrySchema } from "@tailor-platform/tailor-proto/function_registry_pb";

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

describe("naming functions", () => {
  test.each([
    [
      "resolverFunctionName",
      () => resolverFunctionName("my-resolver", "getUser"),
      "resolver--my-resolver--getUser",
    ],
    ["executorFunctionName", () => executorFunctionName("user-created"), "executor--user-created"],
    [
      "workflowJobFunctionName",
      () => workflowJobFunctionName("process-order"),
      "workflow--process-order",
    ],
  ] as const)("%s", (_name, fn, expected) => {
    expect(fn()).toBe(expected);
  });
});

describe("planFunctionRegistry", () => {
  const workspaceId = "test-workspace";
  const appName = "test-app";
  const appOwner: DeployOwner = { kind: "application", name: appName, id: undefined };

  function createEntry(name: string, content = "// script"): FunctionEntry {
    return {
      name,
      scriptContent: content,
      contentHash: `hash-${name}`,
      description: `Function: ${name}`,
    };
  }

  function createMockClient(
    existingFunctions: Array<{
      name: string;
      contentHash: string;
      updatedAt?: Date;
      label?: string;
      sdkVersion?: string;
      appId?: string;
    }>,
  ): OperatorClient {
    return mockOperatorClient({
      listFunctionRegistries: {
        functions: existingFunctions.map((f): MessageInitShape<typeof FunctionRegistrySchema> => ({
          name: f.name,
          contentHash: f.contentHash,
          ...(f.updatedAt && { updatedAt: timestampFromDate(f.updatedAt) }),
        })),
        nextPageToken: "",
      },
      getMetadata: (request) => {
        const trn = request.trn ?? "";
        // TRN format: trn:v1:workspace:{workspaceId}:function_registry:{name}
        // Name may contain colons (e.g., "resolver/ns/getUser"), so extract after the prefix
        const prefix = `trn:v1:workspace:${workspaceId}:function_registry:`;
        const name = trn.startsWith(prefix) ? trn.slice(prefix.length) : trn.split(":").pop();
        const func = existingFunctions.find((f) => f.name === name);
        const labels: Record<string, string> = func?.label
          ? {
              [sdkNameLabelKey]: func.label,
              "sdk-version": func.sdkVersion ?? "v1-0-0",
              ...(func.appId ? { "sdk-app-id": `app-${func.appId}` } : {}),
            }
          : {};
        return { metadata: { labels } };
      },
    });
  }

  describe("pagination", () => {
    test("passes maxPageSize from fetchAll as pageSize", async () => {
      const client = createMockClient([]);
      const entries = [createEntry("resolver/ns/getUser")];

      await planFunctionRegistry(client, workspaceId, appOwner, entries);

      expect(client.listFunctionRegistries).toHaveBeenCalledWith(
        expect.objectContaining({ pageSize: expect.any(Number) }),
      );
    });
  });

  describe("create scenarios", () => {
    test("new functions are created when no existing entries", async () => {
      const client = createMockClient([]);
      const entries = [
        createEntry("resolver/ns/getUser"),
        createEntry("executor/user-created"),
        createEntry("workflow-job/process-order"),
      ];

      const result = await planFunctionRegistry(client, workspaceId, appOwner, entries);

      expect(result.changeSet.creates.map((c) => c.name).toSorted()).toEqual([
        "executor/user-created",
        "resolver/ns/getUser",
        "workflow-job/process-order",
      ]);
      expect(result.changeSet.updates).toHaveLength(0);
      expect(result.changeSet.deletes).toHaveLength(0);
    });
  });

  describe("update scenarios", () => {
    test("existing function is updated when content hash differs", async () => {
      const client = createMockClient([
        { name: "resolver/ns/getUser", contentHash: "old-hash", label: appName },
      ]);
      const entries = [createEntry("resolver/ns/getUser", "// new script")];

      const result = await planFunctionRegistry(client, workspaceId, appOwner, entries);

      expect(result.changeSet.updates).toHaveLength(1);
      expect(result.changeSet.updates[0]!.name).toBe("resolver/ns/getUser");
      expect(result.changeSet.updates[0]).not.toHaveProperty("forcedBySdkVersion");
      expect(result.changeSet.creates).toHaveLength(0);
      expect(result.changeSet.deletes).toHaveLength(0);
    });

    test.each([
      ["ownership metadata is missing", {}, { unmanaged: 1, conflicts: 0 }],
      ["owned by another app", { label: "other-app" }, { unmanaged: 0, conflicts: 1 }],
    ] as const)(
      "matching function content is updated when %s",
      async (_desc, existingOverrides, expected) => {
        const entry = createEntry("resolver/ns/getUser");
        const client = createMockClient([
          { name: "resolver/ns/getUser", contentHash: entry.contentHash, ...existingOverrides },
        ]);

        const result = await planFunctionRegistry(client, workspaceId, appOwner, [entry]);

        expect(result.changeSet.updates).toHaveLength(1);
        expect(result.changeSet.updates[0]).not.toHaveProperty("forcedBySdkVersion");
        expect(result.changeSet.unchanged).toHaveLength(0);
        expect(result.unmanaged).toHaveLength(expected.unmanaged);
        expect(result.conflicts).toHaveLength(expected.conflicts);
      },
    );

    test("matching function content is not uploaded when only the sdk version differs", async () => {
      const entry = createEntry("resolver/ns/getUser");
      const client = createMockClient([
        {
          name: "resolver/ns/getUser",
          contentHash: entry.contentHash,
          label: appName,
          sdkVersion: "v0-9-0",
        },
      ]);

      const result = await planFunctionRegistry(client, workspaceId, appOwner, [entry]);

      expect(result.changeSet.updates).toHaveLength(0);
      expect(result.changeSet.unchanged.map((change) => change.name)).toEqual([
        "resolver/ns/getUser",
      ]);
    });

    test("labels are refreshed for a function whose only difference is the sdk version", async () => {
      const entry = createEntry("resolver/ns/getUser");
      const client = createMockClient([
        {
          name: "resolver/ns/getUser",
          contentHash: entry.contentHash,
          label: appName,
          sdkVersion: "v0-9-0",
        },
      ]);

      const result = await planFunctionRegistry(client, workspaceId, appOwner, [entry]);

      expect(result.changeSet.unchanged).toEqual([
        {
          name: "resolver/ns/getUser",
          labelRefresh: expect.objectContaining({
            labels: expect.objectContaining({ "sdk-version": "v1-0-0" }),
          }),
        },
      ]);
    });

    test("labels are refreshed for a function whose other SDK labels differ", async () => {
      const entry = createEntry("resolver/ns/getUser");
      const client = createMockClient([
        { name: "resolver/ns/getUser", contentHash: entry.contentHash, label: appName },
      ]);
      const desiredLabels = { "sdk-name": appName, "sdk-version": "v1-0-0", "sdk-app-id": "app-1" };

      const result = await planFunctionRegistry(
        client,
        workspaceId,
        { kind: "application", name: appName, id: "1" },
        [entry],
      );

      expect(result.changeSet.updates).toHaveLength(0);
      expect(result.changeSet.unchanged).toEqual([
        {
          name: "resolver/ns/getUser",
          labelRefresh: expect.objectContaining({ labels: desiredLabels }),
        },
      ]);
    });

    test("for a workspace config, moves the functions an application deployed without listing each one", async () => {
      const entry = createEntry("resolver/ns/getUser");
      const client = createMockClient([
        { name: "resolver/ns/getUser", contentHash: entry.contentHash, label: "shop", appId: "a" },
        { name: "resolver/ns/gone", contentHash: "old", label: "shop", appId: "a" },
      ]);

      const result = await planFunctionRegistry(client, workspaceId, { kind: "workspace" }, [
        entry,
      ]);

      expect(result.changeSet.updates).toEqual([]);
      expect(result.changeSet.unchanged).toEqual([
        {
          name: "resolver/ns/getUser",
          labelRefresh: expect.objectContaining({ trn: expect.any(String) }),
        },
      ]);
      expect(result.changeSet.deletes.map(({ name }) => name)).toEqual(["resolver/ns/gone"]);
      expect(result.takeovers).toEqual([]);
    });

    test("labels a resolver function of a workspace config with the applications that list its namespace", async () => {
      const entry = { ...createEntry("resolver--orders--list"), pipelineNamespace: "orders" };
      const listing = (name: string, namespace: string) => ({
        name,
        subgraphs: [{ Type: "pipeline" as const, Name: namespace }],
        authNamespace: undefined,
        settings: {},
      });

      const result = await planFunctionRegistry(
        createMockClient([]),
        workspaceId,
        { kind: "workspace" },
        [entry, createEntry("executor--sync")],
        undefined,
        [listing("shop", "orders"), listing("admin", "orders"), listing("landing", "pages")],
      );

      const [resolverCreate, executorCreate] = result.changeSet.creates;
      expect(resolverCreate!.metaRequest).toMatchObject({
        trn: resourceTrn(workspaceId, "function_registry", "resolver--orders--list"),
        labels: { "sdk-on-app-shop": "", "sdk-on-app-admin": "" },
      });
      expect(resolverCreate!.metaRequest.labels).not.toHaveProperty("sdk-on-app-landing");
      expect(executorCreate!.name).toBe("executor--sync");
      expect(
        Object.keys(executorCreate!.metaRequest.labels ?? {}).filter((key) =>
          key.startsWith("sdk-on-app-"),
        ),
      ).toEqual([]);
    });

    test("labels are left alone when content and sdk version both match", async () => {
      const entry = createEntry("resolver/ns/getUser");
      const client = createMockClient([
        { name: "resolver/ns/getUser", contentHash: entry.contentHash, label: appName },
      ]);

      const result = await planFunctionRegistry(client, workspaceId, appOwner, [entry]);

      expect(result.changeSet.unchanged).toEqual([{ name: "resolver/ns/getUser" }]);
    });

    test("existing function is updated even when content hash matches", async () => {
      const entry = createEntry("resolver/ns/getUser");
      const client = createMockClient([
        { name: "resolver/ns/getUser", contentHash: entry.contentHash, label: appName },
      ]);

      const result = await planFunctionRegistry(client, workspaceId, appOwner, [entry]);

      expect(result.changeSet.updates).toHaveLength(0);
      expect(result.changeSet.unchanged).toHaveLength(1);
      expect(result.changeSet.unchanged[0]!.name).toBe("resolver/ns/getUser");
      expect(result.changeSet.creates).toHaveLength(0);
      expect(result.changeSet.deletes).toHaveLength(0);
    });
  });

  describe("delete scenarios", () => {
    test("function is deleted when removed from entries", async () => {
      const existingEntry = createEntry("resolver/ns/getUser");
      const client = createMockClient([
        { name: "resolver/ns/getUser", contentHash: existingEntry.contentHash, label: appName },
        { name: "resolver/ns/listUsers", contentHash: "hash", label: appName },
      ]);

      // Only getUser in entries (listUsers removed)
      const entries = [existingEntry];

      const result = await planFunctionRegistry(client, workspaceId, appOwner, entries);

      expect(result.changeSet.updates).toHaveLength(0);
      expect(result.changeSet.unchanged).toHaveLength(1);
      expect(result.changeSet.unchanged[0]!.name).toBe("resolver/ns/getUser");
      expect(result.changeSet.deletes).toHaveLength(1);
      expect(result.changeSet.deletes[0]!.name).toBe("resolver/ns/listUsers");
    });
  });

  describe("label ownership scenarios", () => {
    test("mixed ownership - only delete own functions", async () => {
      const client = createMockClient([
        { name: "resolver/ns/mine", contentHash: "hash", label: appName },
        { name: "resolver/ns/other", contentHash: "hash", label: "other-app" },
        { name: "resolver/ns/unmanaged", contentHash: "hash" }, // No label
      ]);

      const result = await planFunctionRegistry(client, workspaceId, appOwner, []);

      expect(result.changeSet.deletes).toHaveLength(1);
      expect(result.changeSet.deletes[0]!.name).toBe("resolver/ns/mine");
      expect([...result.resourceOwners]).toEqual(["other-app"]);
    });
  });

  describe("conflict and unmanaged detection", () => {
    test("detects unmanaged resource when entry targets existing function without label", async () => {
      const client = createMockClient([
        { name: "resolver/ns/getUser", contentHash: "hash" }, // No label
      ]);
      const entries = [createEntry("resolver/ns/getUser")];

      const result = await planFunctionRegistry(client, workspaceId, appOwner, entries);

      expect(result.unmanaged).toEqual([
        {
          resourceType: "function_registry",
          resourceLabel: "Function",
          resourceName: "resolver/ns/getUser",
        },
      ]);
    });

    test("detects conflict when entry targets function owned by different app", async () => {
      const client = createMockClient([
        { name: "resolver/ns/getUser", contentHash: "hash", label: "other-app" },
      ]);
      const entries = [createEntry("resolver/ns/getUser")];

      const result = await planFunctionRegistry(client, workspaceId, appOwner, entries);

      expect(result.conflicts).toEqual([
        {
          resourceType: "function_registry",
          resourceLabel: "Function",
          resourceName: "resolver/ns/getUser",
          currentOwner: "other-app",
        },
      ]);
    });
  });

  describe("previousExisting reuse", () => {
    test("skips re-listing the registry when a prior fetch is provided, still diffing the new content", async () => {
      const entry = createEntry("resolver/ns/getUser");
      const client = createMockClient([
        { name: "resolver/ns/getUser", contentHash: entry.contentHash, label: appName },
      ]);
      const first = await planFunctionRegistry(client, workspaceId, appOwner, [entry]);
      expect(client.listFunctionRegistries).toHaveBeenCalledTimes(1);
      expect(first.changeSet.unchanged).toHaveLength(1);
      expect(first.changeSet.updates).toHaveLength(0);

      // A rebuild changed the bundle content, so the entry's hash now differs
      // from what's deployed -- but the platform-side listing is unchanged.
      const rebuiltEntry = { ...entry, contentHash: "new-hash" };
      const second = await planFunctionRegistry(
        client,
        workspaceId,
        appOwner,
        [rebuiltEntry],
        first.existingMap,
      );

      // Not called a second time: the platform list is reused as-is.
      expect(client.listFunctionRegistries).toHaveBeenCalledTimes(1);
      expect(second.changeSet.updates).toHaveLength(1);
      expect(second.changeSet.updates[0]!.entry.contentHash).toBe("new-hash");
    });
  });
});

describe("collectUnchangedWorkflowJobUpdatedAt", () => {
  test("reports when the registry last stored the script of each unchanged workflow job", async () => {
    const owner = { kind: "application", name: "my-app", id: undefined } as const;
    const unchangedAt = new Date("2026-12-20T10:00:00Z");
    const client = mockOperatorClient({
      listFunctionRegistries: {
        functions: [
          {
            name: "workflow--check-inventory",
            contentHash: "hash-check-inventory",
            updatedAt: timestampFromDate(unchangedAt),
          },
          {
            name: "workflow--send-mail",
            contentHash: "stale-hash",
            updatedAt: timestampFromDate(new Date("2026-12-20T11:00:00Z")),
          },
        ],
        nextPageToken: "",
      },
      getMetadata: { metadata: { labels: { [sdkNameLabelKey]: "my-app" } } },
    });
    const entry = (name: string, contentHash: string): FunctionEntry => ({
      name,
      scriptContent: "export default {}",
      contentHash,
      description: name,
    });

    const plan = await planFunctionRegistry(client, "ws-1", owner, [
      entry("workflow--check-inventory", "hash-check-inventory"),
      entry("workflow--send-mail", "new-hash"),
    ]);
    const updatedAt = collectUnchangedWorkflowJobUpdatedAt(plan);

    expect([...updatedAt.keys()]).toEqual(["check-inventory"]);
    expect(timestampDate(updatedAt.get("check-inventory")!)).toEqual(unchangedAt);
  });
});

describe("splitFunctionRegistryChanges", () => {
  test("collects unchanged workflow jobs from the plan", () => {
    const unchanged = collectUnchangedWorkflowJobs({
      unchanged: [{ name: "workflow--check-inventory" }, { name: "executor--user-created" }],
    });

    expect(unchanged).toEqual(new Set(["check-inventory"]));
  });

  test("separates workflow and resolver functions from other function registry entries", () => {
    const {
      workflowJobChanges,
      resolverFunctionChanges,
      executorFunctionChanges,
      authHookFunctionChanges,
      otherChanges,
    } = splitFunctionRegistryChanges({
      title: "Function registry",
      creates: [
        { name: "workflow--process-order" },
        { name: "resolver--my-resolver--add" },
        { name: "executor--new-function" },
        { name: "auth-hook--my-auth--before-login" },
      ],
      updates: [{ name: "workflow--send-notification" }],
      deletes: [],
      replaces: [],
      unchanged: [{ name: "workflow--check-inventory" }, { name: "executor--user-created" }],
      isEmpty: () => false,
      lines: () => [],
    });

    expect(workflowJobChanges.creates).toEqual([{ name: "workflow--process-order" }]);
    expect(workflowJobChanges.updates).toEqual([{ name: "workflow--send-notification" }]);
    expect(workflowJobChanges.unchanged).toEqual([{ name: "workflow--check-inventory" }]);
    expect(resolverFunctionChanges.creates).toEqual([{ name: "resolver--my-resolver--add" }]);
    expect(executorFunctionChanges.creates).toEqual([{ name: "executor--new-function" }]);
    expect(authHookFunctionChanges.creates).toEqual([{ name: "auth-hook--my-auth--before-login" }]);
    expect(otherChanges.creates).toEqual([]);
    expect(executorFunctionChanges.unchanged).toEqual([{ name: "executor--user-created" }]);
    expect(otherChanges.unchanged).toEqual([]);
  });
});

describe("applyFunctionRegistry phase separation", () => {
  function createMockClientWithSpies() {
    return mockOperatorClient({
      createFunctionRegistry: {},
      updateFunctionRegistry: {},
      deleteFunctionRegistry: {},
      setMetadata: {},
      getMetadata: { metadata: { labels: {} } },
    });
  }

  function createMockPlanResult() {
    const entry: FunctionEntry = {
      name: "resolver/ns/test",
      scriptContent: "// script",
      contentHash: "hash",
      description: "Test function",
    };
    return {
      changeSet: {
        creates: [
          {
            name: "resolver/ns/create-test",
            workspaceId: "test-workspace",
            entry,
            metaRequest: { trn: "trn:test", labels: { "sdk-name": "test-app" } },
          },
        ],
        updates: [
          {
            name: "resolver/ns/update-test",
            workspaceId: "test-workspace",
            entry,
            metaRequest: { trn: "trn:test", labels: { "sdk-name": "test-app" } },
          },
        ],
        deletes: [
          {
            name: "resolver/ns/delete-test",
            workspaceId: "test-workspace",
          },
        ],
        unchanged: [],
        title: "Function registry",
        isEmpty: () => false,
        lines: () => [],
      },
      conflicts: [],
      unmanaged: [],
      resourceOwners: new Set<string>(),
    } as unknown as Awaited<ReturnType<typeof planFunctionRegistry>>;
  }

  test("create-update phase uploads functions and sets metadata", async () => {
    const client = createMockClientWithSpies();
    const planResult = createMockPlanResult();

    await applyFunctionRegistry(client, planResult, "create-update");

    // Creates should call createFunctionRegistry + setMetadata
    expect(client.createFunctionRegistry).toHaveBeenCalledTimes(1);
    // Updates should call updateFunctionRegistry + setMetadata
    expect(client.updateFunctionRegistry).toHaveBeenCalledTimes(1);
    expect(client.setMetadata).toHaveBeenCalledTimes(2);
    // No deletes in create-update phase
    expect(client.deleteFunctionRegistry).not.toHaveBeenCalled();
  });

  test("delete phase does not write labels for a label refresh", async () => {
    const client = createMockClientWithSpies();
    const planResult = {
      ...createMockPlanResult(),
      changeSet: {
        ...createMockPlanResult().changeSet,
        unchanged: [
          {
            name: "resolver/ns/refresh-test",
            labelRefresh: { trn: "trn:refresh", labels: { "sdk-version": "v2-0-0" } },
          },
        ],
      },
    } as unknown as Awaited<ReturnType<typeof planFunctionRegistry>>;

    await applyFunctionRegistry(client, planResult, "delete");

    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("delete phase deletes functions only", async () => {
    const client = createMockClientWithSpies();
    const planResult = createMockPlanResult();

    await applyFunctionRegistry(client, planResult, "delete");

    expect(client.deleteFunctionRegistry).toHaveBeenCalledTimes(1);
    expect(client.deleteFunctionRegistry).toHaveBeenCalledWith({
      workspaceId: "test-workspace",
      name: "resolver/ns/delete-test",
    });
    // No creates or updates in delete phase
    expect(client.createFunctionRegistry).not.toHaveBeenCalled();
    expect(client.updateFunctionRegistry).not.toHaveBeenCalled();
    expect(client.setMetadata).not.toHaveBeenCalled();
  });

  test("delete phase treats a function that is already gone as deleted", async () => {
    const client = createMockClientWithSpies();
    client.deleteFunctionRegistry.mockRejectedValue(new ConnectError("not found", Code.NotFound));

    await expect(
      applyFunctionRegistry(client, createMockPlanResult(), "delete"),
    ).resolves.toBeUndefined();
  });

  test("delete phase still reports other delete failures", async () => {
    const client = createMockClientWithSpies();
    client.deleteFunctionRegistry.mockRejectedValue(
      new ConnectError("denied", Code.PermissionDenied),
    );

    await expect(applyFunctionRegistry(client, createMockPlanResult(), "delete")).rejects.toThrow(
      "denied",
    );
  });

  test("uploads functions concurrently in the create-update phase", async () => {
    const probe = createConcurrencyProbe();
    const client = mockOperatorClient({
      createFunctionRegistry: probe.run,
      updateFunctionRegistry: probe.run,
      deleteFunctionRegistry: {},
      setMetadata: {},
      getMetadata: { metadata: { labels: {} } },
    });

    const changeOf = (name: string) => ({
      name,
      workspaceId: "test-workspace",
      entry: {
        name,
        scriptContent: "// script",
        contentHash: `hash-${name}`,
        description: `Function: ${name}`,
      },
      metaRequest: { trn: `trn:${name}`, labels: { "sdk-name": "test-app" } },
    });
    const planResult = {
      changeSet: {
        creates: ["create-a", "create-b", "create-c"].map(changeOf),
        updates: ["update-a", "update-b", "update-c"].map(changeOf),
        deletes: [],
        unchanged: [],
        title: "Function registry",
        isEmpty: () => false,
        lines: () => [],
      },
      conflicts: [],
      unmanaged: [],
      resourceOwners: new Set<string>(),
    } as unknown as Awaited<ReturnType<typeof planFunctionRegistry>>;

    await applyFunctionRegistry(client, planResult, "create-update");

    expect(client.createFunctionRegistry).toHaveBeenCalledTimes(3);
    expect(client.updateFunctionRegistry).toHaveBeenCalledTimes(3);
    expect(probe.maxInFlight()).toBeGreaterThan(1);
  });

  test("starts updates while the tail of the creates wave is still running", async () => {
    vi.stubEnv("TAILOR_APPLY_CONCURRENCY", "2");
    let releaseFirstCreate!: () => void;
    let releaseSecondCreate!: () => void;
    const client = mockOperatorClient({
      createFunctionRegistry: {},
      updateFunctionRegistry: {},
      deleteFunctionRegistry: {},
      setMetadata: {},
      getMetadata: { metadata: { labels: {} } },
    });
    client.createFunctionRegistry
      .mockImplementationOnce(
        () => new Promise((resolve) => (releaseFirstCreate = () => resolve({}))),
      )
      .mockImplementationOnce(
        () => new Promise((resolve) => (releaseSecondCreate = () => resolve({}))),
      );
    const changeOf = (name: string) => ({
      name,
      workspaceId: "test-workspace",
      entry: {
        name,
        scriptContent: "// script",
        contentHash: `hash-${name}`,
        description: `Function: ${name}`,
      },
      metaRequest: { trn: `trn:${name}`, labels: { "sdk-name": "test-app" } },
    });
    const planResult = {
      changeSet: {
        creates: ["create-a", "create-b"].map(changeOf),
        updates: ["update-a"].map(changeOf),
        deletes: [],
        unchanged: [],
        title: "Function registry",
        isEmpty: () => false,
        lines: () => [],
      },
      conflicts: [],
      unmanaged: [],
      resourceOwners: new Set<string>(),
    } as unknown as Awaited<ReturnType<typeof planFunctionRegistry>>;

    const applyPromise = applyFunctionRegistry(client, planResult, "create-update");

    await vi.waitFor(() => expect(client.createFunctionRegistry).toHaveBeenCalledTimes(2));
    releaseFirstCreate();
    try {
      await vi.waitFor(() => expect(client.updateFunctionRegistry).toHaveBeenCalledTimes(1), {
        timeout: 100,
      });
    } finally {
      releaseSecondCreate();
      await applyPromise;
      vi.unstubAllEnvs();
    }
  });

  test("caps concurrent upload and metadata RPCs at TAILOR_APPLY_CONCURRENCY", async () => {
    vi.stubEnv("TAILOR_APPLY_CONCURRENCY", "2");
    try {
      const probe = createConcurrencyProbe();
      const client = mockOperatorClient({
        createFunctionRegistry: probe.run,
        updateFunctionRegistry: probe.run,
        deleteFunctionRegistry: {},
        setMetadata: probe.run,
        // The real client limits every RPC, reads included, so the label
        // re-read has to count towards the cap this asserts.
        getMetadata: async () => {
          await probe.run();
          return { metadata: { labels: {} } };
        },
      });

      const changeOf = (name: string) => ({
        name,
        workspaceId: "test-workspace",
        entry: {
          name,
          scriptContent: "// script",
          contentHash: `hash-${name}`,
          description: `Function: ${name}`,
        },
        metaRequest: { trn: `trn:${name}`, labels: { "sdk-name": "test-app" } },
      });
      const planResult = {
        changeSet: {
          creates: [],
          updates: ["update-a", "update-b", "update-c", "update-d"].map(changeOf),
          deletes: [],
          unchanged: [],
          title: "Function registry",
          isEmpty: () => false,
          lines: () => [],
        },
        conflicts: [],
        unmanaged: [],
        resourceOwners: new Set<string>(),
      } as unknown as Awaited<ReturnType<typeof planFunctionRegistry>>;

      await applyFunctionRegistry(client, planResult, "create-update");

      expect(client.updateFunctionRegistry).toHaveBeenCalledTimes(4);
      expect(probe.maxInFlight()).toBeLessThanOrEqual(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("collectFunctionEntries", () => {
  function createBundledScripts(overrides?: Partial<BundledScripts>): BundledScripts {
    return {
      resolvers: overrides?.resolvers ?? new Map(),
      executors: overrides?.executors ?? new Map(),
      workflowJobs: overrides?.workflowJobs ?? new Map(),
      authHooks: overrides?.authHooks ?? new Map(),
    };
  }

  interface CreateMockApplicationOverrides {
    resolverServices?: Array<{ namespace: string; resolvers: Record<string, { name: string }> }>;
    executorService?: {
      executors: Record<string, { name: string; operation: { kind: string } }>;
    };
    authServices?: Array<{ config: { name: string; hooks?: { beforeLogin?: unknown } } }>;
  }

  function createMockApplication(overrides?: CreateMockApplicationOverrides): Application {
    const app = {
      name: "test-app",
      config: {} as Application["config"],
      subgraphs: [],
      tailorDBServices: [],
      externalTailorDBNamespaces: [],
      resolverServices: overrides?.resolverServices ?? [],
      idpServices: [],
      authServices: overrides?.authServices ?? [],
      executorService: overrides?.executorService,
      workflowService: undefined,
      staticWebsiteServices: [],
      secrets: [],
      env: {},
    } as unknown as Application;
    return app;
  }

  test("collects resolver entries with correct names and hashes", () => {
    const scripts = createBundledScripts({
      resolvers: new Map([
        [resolverBundleKey("my-ns", "getUser"), "// getUser code"],
        [resolverBundleKey("my-ns", "listUsers"), "// listUsers code"],
      ]),
    });

    const app = createMockApplication({
      resolverServices: [
        {
          namespace: "my-ns",
          resolvers: {
            getUser: { name: "getUser" },
            listUsers: { name: "listUsers" },
          },
        },
      ],
    });

    const entries = collectFunctionEntries(app, [], scripts);

    expect(entries).toHaveLength(2);
    expect(entries[0]!.name).toBe(resolverFunctionName("my-ns", "getUser"));
    expect(entries[0]!.scriptContent).toBe("// getUser code");
    expect(entries[0]!.contentHash).toBeTruthy();
    expect(entries[0]!.description).toBe("Resolver: my-ns/getUser");
    expect(entries[1]!.name).toBe(resolverFunctionName("my-ns", "listUsers"));
  });

  test("keeps resolver entries separate when namespaces share resolver names", () => {
    const scripts = createBundledScripts({
      resolvers: new Map([
        [resolverBundleKey("first", "getUser"), "// first getUser code"],
        [resolverBundleKey("second", "getUser"), "// second getUser code"],
      ]),
    });

    const app = createMockApplication({
      resolverServices: [
        {
          namespace: "first",
          resolvers: {
            getUser: { name: "getUser" },
          },
        },
        {
          namespace: "second",
          resolvers: {
            getUser: { name: "getUser" },
          },
        },
      ],
    });

    const entries = collectFunctionEntries(app, [], scripts);

    expect(entries).toHaveLength(2);
    expect(entries[0]!.name).toBe(resolverFunctionName("first", "getUser"));
    expect(entries[0]!.scriptContent).toBe("// first getUser code");
    expect(entries[1]!.name).toBe(resolverFunctionName("second", "getUser"));
    expect(entries[1]!.scriptContent).toBe("// second getUser code");
  });

  test("collects executor entries only for function/jobFunction kinds", () => {
    const scripts = createBundledScripts({
      executors: new Map([
        ["on-created", "// executor code"],
        ["gql-exec", "// gql code"],
      ]),
    });

    const app = createMockApplication({
      executorService: {
        executors: {
          "on-created": { name: "on-created", operation: { kind: "function" } },
          "gql-exec": { name: "gql-exec", operation: { kind: "graphql" } },
        },
      },
    });

    const entries = collectFunctionEntries(app, [], scripts);

    expect(entries).toHaveLength(1);
    expect(entries[0]!.name).toBe(executorFunctionName("on-created"));
    expect(entries[0]!.scriptContent).toBe("// executor code");
  });

  test("collects workflow job entries", () => {
    const scripts = createBundledScripts({
      workflowJobs: new Map([["process-order", "// job code"]]),
    });

    const jobs: CollectedJob[] = [
      { name: "process-order", exportName: "processOrder", sourceFile: "workflows/order.ts" },
    ];

    const entries = collectFunctionEntries(createMockApplication(), jobs, scripts);

    expect(entries).toHaveLength(1);
    expect(entries[0]!.name).toBe(workflowJobFunctionName("process-order"));
    expect(entries[0]!.scriptContent).toBe("// job code");
  });

  test("collects auth hook entries", () => {
    const authName = "my-auth";
    const funcName = authHookFunctionName(authName, "before-login");
    const scripts = createBundledScripts({
      authHooks: new Map([[funcName, "// auth hook code"]]),
    });

    const app = createMockApplication({
      authServices: [{ config: { name: authName, hooks: { beforeLogin: {} } } }],
    });

    const entries = collectFunctionEntries(app, [], scripts);

    expect(entries).toHaveLength(1);
    expect(entries[0]!.name).toBe(funcName);
    expect(entries[0]!.description).toBe(`Auth hook: ${authName}/before-login`);
  });

  test("throws an internal error for a resolver without bundled code", () => {
    const app = createMockApplication({
      resolverServices: [{ namespace: "ns", resolvers: { missing: { name: "missing" } } }],
    });

    let thrown: unknown;
    try {
      collectFunctionEntries(app, [], createBundledScripts());
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toEqual(new Error("Bundled code not found for resolver: ns/missing"));
    expect(isCLIError(thrown)).toBe(false);
  });

  test("returns empty array when application has no services", () => {
    const scripts = createBundledScripts();
    const entries = collectFunctionEntries(createMockApplication(), [], scripts);
    expect(entries).toHaveLength(0);
  });
});
