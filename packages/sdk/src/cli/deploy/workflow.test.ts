import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { describe, test, expect, vi } from "vitest";
import { collectWarnings } from "#/cli/errors/warnings";
import { MAX_PAGE_SIZE, type OperatorClient } from "#/cli/platform/client";
import { mockOperatorClient, withOperatorClientMocks } from "#/cli/test-helpers/operator-client";
import { logger, symbols } from "#/cli/ui/logger";
import { resourceTrn, sdkNameLabelKey } from "./label";
import { applyWorkflow, formatWorkflowChangeEntries, planWorkflow } from "./workflow";
import type { Workflow, WorkflowJob } from "#/types/workflow.generated";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { CreateWorkflowJobFunctionRequestSchema } from "@tailor-platform/tailor-proto/workflow_pb";
import type {
  WorkflowJobFunctionSummarySchema,
  WorkflowSchema,
} from "@tailor-platform/tailor-proto/workflow_resource_pb";

type JobFunctionRequest = MessageInitShape<typeof CreateWorkflowJobFunctionRequestSchema>;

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

describe("planWorkflow", () => {
  const workspaceId = "test-workspace";
  const appName = "test-app";

  function createMockJob(name: string): WorkflowJob {
    return {
      name,
      start: () => {},
      body: () => {},
    };
  }

  function createMockWorkflow(name: string, mainJobName: string): Workflow {
    return {
      name,
      mainJob: createMockJob(mainJobName),
    };
  }

  function publishFlags(items: ReadonlyArray<{ request: JobFunctionRequest }>) {
    return items.map(({ request }) => [request.jobFunctionName, request.publishExecutionEvents]);
  }

  type MockJobFunction = {
    label?: string | undefined;
    sdkVersion?: string | undefined;
    publishExecutionEvents?: boolean | undefined;
    /** Latest version; the version the existing workflows pin when left out. */
    version?: bigint | undefined;
  };

  function createMockClient(
    existingWorkflows: Array<{
      id: string;
      name: string;
      label?: string;
      resource?: MessageInitShape<typeof WorkflowSchema>;
      sdkVersion?: string | undefined;
      /** Extra labels the workflow's own TRN answers with. */
      extraLabels?: Record<string, string>;
    }>,
    jobFunctionLabels?: Record<string, MockJobFunction>,
  ): OperatorClient {
    const inferredJobFunctionLabels: Record<string, MockJobFunction> = {};
    const pinnedVersions: Record<string, bigint> = {};
    for (const workflow of existingWorkflows) {
      const resource = workflow.resource;
      if (!resource) {
        continue;
      }
      const jobFunctions = resource.jobFunctions;
      if (jobFunctions && typeof jobFunctions === "object" && !Array.isArray(jobFunctions)) {
        for (const [jobName, version] of Object.entries(jobFunctions)) {
          inferredJobFunctionLabels[jobName] = {
            label: workflow.label,
            sdkVersion: workflow.sdkVersion,
          };
          pinnedVersions[jobName] = version;
        }
      }
      if (typeof resource.mainJobFunctionName === "string") {
        inferredJobFunctionLabels[resource.mainJobFunctionName] = {
          label: workflow.label,
          sdkVersion: workflow.sdkVersion,
        };
      }
    }
    const labelsByJobFunction = { ...inferredJobFunctionLabels, ...jobFunctionLabels };

    return mockOperatorClient({
      listWorkflows: {
        workflows: existingWorkflows.map(
          (w): MessageInitShape<typeof WorkflowSchema> => w.resource ?? { id: w.id, name: w.name },
        ),
        nextPageToken: "",
      },
      getMetadata: (request) => {
        const trn = request.trn ?? "";
        const jobFunctionPrefix = `trn:v1:workspace:${workspaceId}:workflow_job_function:`;
        if (trn.startsWith(jobFunctionPrefix)) {
          const name = trn.slice(jobFunctionPrefix.length);
          const jobFunction = labelsByJobFunction[name]!;
          const labels: Record<string, string> = jobFunction.label
            ? {
                [sdkNameLabelKey]: jobFunction.label,
                "sdk-version": jobFunction.sdkVersion ?? "v1-0-0",
              }
            : {};
          return { metadata: { labels } };
        }

        const name = trn.split(":").pop();
        const workflow = existingWorkflows.find((w) => w.name === name);
        return {
          metadata: {
            labels: {
              ...(workflow?.label
                ? {
                    [sdkNameLabelKey]: workflow.label,
                    "sdk-version": workflow.sdkVersion ?? "v1-0-0",
                  }
                : {}),
              ...workflow?.extraLabels,
            },
          },
        };
      },
      listWorkflowJobFunctions: {
        jobFunctions: Object.entries(labelsByJobFunction).map(
          ([name, jobFunction]): MessageInitShape<typeof WorkflowJobFunctionSummarySchema> => ({
            name,
            version: jobFunction.version ?? pinnedVersions[name] ?? 0n,
            publishExecutionEvents: jobFunction.publishExecutionEvents ?? false,
          }),
        ),
        nextPageToken: "",
      },
    });
  }

  describe("workflow execution event publishing", () => {
    test("enables publishing for a workflow with a matching executor subscription", async () => {
      const workflow = createMockWorkflow("orders", "main-job");
      const result = await planWorkflow(
        createMockClient([]),
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        { orders: workflow },
        { "main-job": ["main-job"] },
        new Set(),
        {
          execution: { workflowNames: new Set(["orders"]) },
        },
      );

      expect(result.changeSet.creates[0]!.workflow.publishEvents).toBe(true);
    });

    test("rejects an explicit opt-out with a matching executor subscription", async () => {
      const workflow = { ...createMockWorkflow("orders", "main-job"), publishEvents: false };

      await expect(
        planWorkflow(
          createMockClient([]),
          workspaceId,
          { kind: "application", name: appName, id: undefined },
          { orders: workflow },
          { "main-job": ["main-job"] },
          new Set(),
          {
            execution: { workflowNames: new Set(["orders"]) },
          },
        ),
      ).rejects.toThrow('Workflow "orders" has "publishEvents: false"');
    });

    test("enables publishing for every job of a workflow with a job execution subscription", async () => {
      const workflow = createMockWorkflow("orders", "main-job");
      const result = await planWorkflow(
        createMockClient([]),
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        { orders: workflow },
        { "main-job": ["main-job", "child-job"] },
        new Set(),
        {
          jobExecution: { workflowNames: new Set(["orders"]) },
          jobPublishEvents: new Map(),
        },
      );

      expect(publishFlags(result.jobFunctionChanges.creates)).toEqual([
        ["main-job", true],
        ["child-job", true],
      ]);
    });

    test("leaves jobs opted out when no executor subscribes to job execution events", async () => {
      const workflow = createMockWorkflow("orders", "main-job");
      const result = await planWorkflow(
        createMockClient([]),
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        { orders: workflow },
        { "main-job": ["main-job", "child-job"] },
        new Set(),
        {
          execution: { workflowNames: new Set(["orders"]) },
          jobPublishEvents: new Map([["child-job", true]]),
        },
      );

      expect(publishFlags(result.jobFunctionChanges.creates)).toEqual([
        ["main-job", false],
        ["child-job", true],
      ]);
    });

    test.each([
      { publishEvents: true, subscribed: false, expected: true },
      { publishEvents: true, subscribed: true, expected: true },
      { publishEvents: false, subscribed: false, expected: false },
      { publishEvents: undefined, subscribed: false, expected: false },
      { publishEvents: undefined, subscribed: true, expected: true },
    ])(
      "resolves a workflow with publishEvents=$publishEvents subscribed=$subscribed to $expected",
      async ({ publishEvents, subscribed, expected }) => {
        const workflow = {
          ...createMockWorkflow("orders", "main-job"),
          ...(publishEvents === undefined ? {} : { publishEvents }),
        };

        const result = await planWorkflow(
          createMockClient([]),
          workspaceId,
          { kind: "application", name: appName, id: undefined },
          { orders: workflow },
          { "main-job": ["main-job"] },
          new Set(),
          subscribed ? { execution: { workflowNames: new Set(["orders"]) } } : {},
        );

        expect(result.changeSet.creates[0]!.workflow.publishEvents).toBe(expected);
      },
    );

    test("turns a remote workflow opt-in back off once nothing subscribes", async () => {
      const client = createMockClient([
        {
          id: "1",
          name: "orders",
          label: appName,
          sdkVersion: "v0-9-0",
          resource: {
            id: "1",
            name: "orders",
            mainJobFunctionName: "main-job",
            jobFunctions: { "main-job": 1n },
            publishExecutionEvents: true,
          },
        },
      ]);

      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        { orders: createMockWorkflow("orders", "main-job") },
        { "main-job": ["main-job"] },
        new Set(["main-job"]),
        {},
      );

      expect(result.changeSet.updates[0]!.workflow.publishEvents).toBe(false);
    });

    test("turns a remote job opt-in back off once nothing subscribes", async () => {
      const client = createMockClient(
        [
          {
            id: "1",
            name: "orders",
            label: appName,
            resource: {
              id: "1",
              name: "orders",
              mainJobFunctionName: "main-job",
              jobFunctions: { "main-job": 1n },
            },
          },
        ],
        { "main-job": { label: appName, publishExecutionEvents: true } },
      );

      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        { orders: createMockWorkflow("orders", "main-job") },
        { "main-job": ["main-job"] },
        new Set(["main-job"]),
        {},
      );

      expect(publishFlags(result.jobFunctionChanges.updates)).toEqual([["main-job", false]]);
    });

    test("honors an explicit opt-out over a remote opt-in", async () => {
      const client = createMockClient(
        [
          {
            id: "1",
            name: "orders",
            label: appName,
            sdkVersion: "v0-9-0",
            resource: {
              id: "1",
              name: "orders",
              mainJobFunctionName: "main-job",
              jobFunctions: { "main-job": 1n },
              publishExecutionEvents: true,
            },
          },
        ],
        { "main-job": { label: appName, publishExecutionEvents: true } },
      );

      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        { orders: { ...createMockWorkflow("orders", "main-job"), publishEvents: false } },
        { "main-job": ["main-job"] },
        new Set(["main-job"]),
        { jobPublishEvents: new Map([["main-job", false]]) },
      );

      expect(result.changeSet.updates[0]!.workflow.publishEvents).toBe(false);
      expect(publishFlags(result.jobFunctionChanges.updates)).toEqual([["main-job", false]]);
    });

    test("rejects an explicit job opt-out with a matching job execution subscription", async () => {
      const workflow = createMockWorkflow("orders", "main-job");

      await expect(
        planWorkflow(
          createMockClient([]),
          workspaceId,
          { kind: "application", name: appName, id: undefined },
          { orders: workflow },
          { "main-job": ["main-job"] },
          new Set(),
          {
            jobExecution: { workflowNames: new Set(["orders"]) },
            jobPublishEvents: new Map([["main-job", false]]),
          },
        ),
      ).rejects.toThrow('Job "main-job" has "publishEvents: false"');
    });

    test("updates an otherwise unchanged workflow when a job's publishing flag drifts", async () => {
      const client = createMockClient(
        [
          {
            id: "1",
            name: "orders",
            label: appName,
            resource: {
              id: "1",
              name: "orders",
              mainJobFunctionName: "main-job",
              jobFunctions: { "main-job": 1n },
            },
          },
        ],
        { "main-job": { label: appName, publishExecutionEvents: false } },
      );

      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        { orders: createMockWorkflow("orders", "main-job") },
        { "main-job": ["main-job"] },
        new Set(["main-job"]),
        {
          jobExecution: { workflowNames: new Set(["orders"]) },
          jobPublishEvents: new Map(),
        },
      );

      expect(result.changeSet.unchanged).toHaveLength(0);
      expect(result.changeSet.updates).toHaveLength(1);
      expect(publishFlags(result.jobFunctionChanges.updates)).toEqual([["main-job", true]]);
    });

    test("keeps a workflow unchanged when its jobs already publish the resolved events", async () => {
      const client = createMockClient(
        [
          {
            id: "1",
            name: "orders",
            label: appName,
            resource: {
              id: "1",
              name: "orders",
              mainJobFunctionName: "main-job",
              jobFunctions: { "main-job": 1n },
              publishExecutionEvents: true,
            },
          },
        ],
        { "main-job": { label: appName, publishExecutionEvents: true } },
      );

      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        { orders: createMockWorkflow("orders", "main-job") },
        { "main-job": ["main-job"] },
        new Set(["main-job"]),
        {
          execution: { workflowNames: new Set(["orders"]) },
          jobExecution: { workflowNames: new Set(["orders"]) },
          jobPublishEvents: new Map(),
        },
      );

      expect(result.changeSet.unchanged).toHaveLength(1);
      expect(result.changeSet.updates).toHaveLength(0);
    });
  });

  describe("rename scenarios", () => {
    test("old workflow is deleted when renamed", async () => {
      const client = createMockClient([{ id: "1", name: "old-workflow", label: appName }]);

      const workflows = {
        "new-workflow": createMockWorkflow("new-workflow", "main-job"),
      };

      const mainJobDeps = {
        "main-job": ["main-job"],
      };

      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        workflows,
        mainJobDeps,
      );

      expect(result.changeSet.creates).toHaveLength(1);
      expect(result.changeSet.creates[0]!.name).toBe("new-workflow");

      expect(result.changeSet.deletes).toHaveLength(1);
      expect(result.changeSet.deletes[0]!.name).toBe("old-workflow");
    });
  });

  describe("delete scenarios", () => {
    test("workflow is deleted when removed from config", async () => {
      const client = createMockClient([
        { id: "1", name: "workflow-a", label: appName },
        { id: "2", name: "workflow-b", label: appName },
      ]);

      const workflows = {
        "workflow-a": createMockWorkflow("workflow-a", "job-a"),
      };

      const mainJobDeps = {
        "job-a": ["job-a"],
      };

      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        workflows,
        mainJobDeps,
      );

      expect(result.changeSet.updates).toHaveLength(1);
      expect(result.changeSet.updates[0]!.name).toBe("workflow-a");

      expect(result.changeSet.deletes).toHaveLength(1);
      expect(result.changeSet.deletes[0]!.name).toBe("workflow-b");
    });

    test("all workflows are deleted when config is empty", async () => {
      const client = createMockClient([
        {
          id: "1",
          name: "workflow-1",
          label: appName,
          resource: {
            id: "1",
            name: "workflow-1",
            mainJobFunctionName: "main-job-1",
            jobFunctions: {
              "main-job-1": 1n,
              "child-job-1": 1n,
            },
          },
        },
        {
          id: "2",
          name: "workflow-2",
          label: appName,
          resource: {
            id: "2",
            name: "workflow-2",
            mainJobFunctionName: "main-job-2",
            jobFunctions: {
              "main-job-2": 1n,
            },
          },
        },
      ]);

      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        {},
        {},
      );

      expect(result.changeSet.deletes).toHaveLength(2);
      expect(result.changeSet.deletes.map((d) => d.name).toSorted()).toEqual([
        "workflow-1",
        "workflow-2",
      ]);
      expect(result.jobFunctionDeletes.map((del) => del.jobFunctionName).toSorted()).toEqual([
        "child-job-1",
        "main-job-1",
        "main-job-2",
      ]);
    });

    test("job functions still referenced by retained workflows are not deleted", async () => {
      const client = createMockClient([
        {
          id: "1",
          name: "removed-workflow",
          label: appName,
          resource: {
            id: "1",
            name: "removed-workflow",
            mainJobFunctionName: "removed-job",
            jobFunctions: {
              "removed-job": 1n,
              "shared-job": 1n,
            },
          },
        },
        {
          id: "2",
          name: "kept-workflow",
          label: appName,
          resource: {
            id: "2",
            name: "kept-workflow",
            mainJobFunctionName: "shared-job",
            jobFunctions: {
              "shared-job": 1n,
            },
          },
        },
        {
          id: "3",
          name: "other-workflow",
          label: "other-app",
          resource: {
            id: "3",
            name: "other-workflow",
            mainJobFunctionName: "other-shared-job",
            jobFunctions: {
              "other-shared-job": 1n,
              "other-only-job": 1n,
            },
          },
        },
      ]);

      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        {
          "kept-workflow": createMockWorkflow("kept-workflow", "shared-job"),
        },
        {
          "shared-job": ["shared-job"],
        },
      );

      expect(result.changeSet.deletes).toHaveLength(1);
      expect(result.changeSet.deletes[0]!.name).toBe("removed-workflow");
      expect(result.changeSet.deletes[0]!.usedJobNames).toEqual(["removed-job", "shared-job"]);
      expect(result.jobFunctionDeletes).toEqual([{ workspaceId, jobFunctionName: "removed-job" }]);
      expect(result.resourceOwners.has("other-app")).toBe(true);
    });

    test("job functions referenced by other owners are not deleted", async () => {
      const client = createMockClient(
        [
          {
            id: "1",
            name: "removed-workflow",
            label: appName,
            resource: {
              id: "1",
              name: "removed-workflow",
              mainJobFunctionName: "shared-job",
              jobFunctions: {
                "shared-job": 1n,
              },
            },
          },
          {
            id: "2",
            name: "other-workflow",
            label: "other-app",
            resource: {
              id: "2",
              name: "other-workflow",
              mainJobFunctionName: "shared-job",
              jobFunctions: {
                "shared-job": 1n,
              },
            },
          },
        ],
        {
          "shared-job": { label: appName },
        },
      );

      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        {},
        {},
      );

      expect(result.changeSet.deletes).toHaveLength(1);
      expect(result.changeSet.deletes[0]!.name).toBe("removed-workflow");
      expect(result.jobFunctionDeletes).toEqual([]);
      expect(result.resourceOwners.has("other-app")).toBe(true);
    });

    test("job functions owned by another app are not deleted", async () => {
      const client = createMockClient(
        [
          {
            id: "1",
            name: "removed-workflow",
            label: appName,
            resource: {
              id: "1",
              name: "removed-workflow",
              mainJobFunctionName: "foreign-job",
              jobFunctions: {
                "foreign-job": 1n,
              },
            },
          },
        ],
        {
          "foreign-job": { label: "other-app" },
        },
      );

      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        {},
        {},
      );

      expect(result.changeSet.deletes).toHaveLength(1);
      expect(result.changeSet.deletes[0]!.name).toBe("removed-workflow");
      expect(result.jobFunctionDeletes).toEqual([]);
    });
  });

  describe("label ownership scenarios", () => {
    test("mixed ownership - only delete own workflows", async () => {
      const client = createMockClient([
        { id: "1", name: "my-workflow", label: appName },
        { id: "2", name: "other-workflow", label: "other-app" },
        { id: "3", name: "unmanaged-workflow" }, // No label
      ]);

      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        {},
        {},
      );

      expect(result.changeSet.deletes).toHaveLength(1);
      expect(result.changeSet.deletes[0]!.name).toBe("my-workflow");
      expect([...result.resourceOwners]).toEqual(["other-app"]);
    });

    test("reports an unmanaged workflow with its resource type and label", async () => {
      const client = createMockClient([{ id: "1", name: "my-workflow" }]);

      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        { "my-workflow": createMockWorkflow("my-workflow", "main-job") },
        { "main-job": ["main-job"] },
      );

      expect(result.unmanaged).toEqual([
        { resourceType: "workflow", resourceLabel: "Workflow", resourceName: "my-workflow" },
      ]);
    });
  });

  describe("no-op detection", () => {
    test("workflow is unchanged when definition and job functions match unchanged registry entries", async () => {
      const client = createMockClient([
        {
          id: "1",
          name: "sample-workflow",
          label: appName,
          resource: {
            id: "1",
            name: "sample-workflow",
            mainJobFunctionName: "validate-order",
            jobFunctions: {
              "check-inventory": 5n,
              "process-payment": 5n,
              "validate-order": 5n,
            },
          },
        },
      ]);

      const workflows = {
        "sample-workflow": createMockWorkflow("sample-workflow", "validate-order"),
      };
      const mainJobDeps = {
        "validate-order": ["validate-order", "check-inventory", "process-payment"],
      };

      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        workflows,
        mainJobDeps,
        new Set(["validate-order", "check-inventory", "process-payment"]),
      );

      expect(result.changeSet.unchanged).toHaveLength(1);
      expect(result.changeSet.unchanged[0]!.name).toBe("sample-workflow");
      expect(result.changeSet.updates).toHaveLength(0);
    });

    test("updates a workflow that pins an older version of a job function than its latest", async () => {
      const client = createMockClient(
        [
          {
            id: "1",
            name: "sample-workflow",
            label: appName,
            resource: {
              id: "1",
              name: "sample-workflow",
              mainJobFunctionName: "validate-order",
              jobFunctions: { "check-inventory": 5n, "validate-order": 5n },
            },
          },
        ],
        { "check-inventory": { label: appName, version: 6n } },
      );

      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        { "sample-workflow": createMockWorkflow("sample-workflow", "validate-order") },
        { "validate-order": ["validate-order", "check-inventory"] },
        new Set(["validate-order", "check-inventory"]),
      );

      expect(result.changeSet.unchanged).toHaveLength(0);
      expect(result.changeSet.updates.map((update) => update.name)).toEqual(["sample-workflow"]);
      expect(result.changeSet.updates[0]).not.toHaveProperty("forcedBySdkVersion");
      expect(result.jobFunctionChanges.updates.map((item) => item.name).toSorted()).toEqual([
        "check-inventory",
        "validate-order",
      ]);
    });

    test("updates a workflow that pins a job function the platform no longer lists", async () => {
      const client = mockOperatorClient({
        listWorkflows: {
          workflows: [
            {
              id: "1",
              name: "sample-workflow",
              mainJobFunctionName: "validate-order",
              jobFunctions: { "validate-order": 5n },
            },
          ],
          nextPageToken: "",
        },
        listWorkflowJobFunctions: { jobFunctions: [], nextPageToken: "" },
        getMetadata: {
          metadata: { labels: { [sdkNameLabelKey]: appName, "sdk-version": "v1-0-0" } },
        },
      });

      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        { "sample-workflow": createMockWorkflow("sample-workflow", "validate-order") },
        { "validate-order": ["validate-order"] },
        new Set(["validate-order"]),
      );

      expect(result.changeSet.unchanged).toHaveLength(0);
      expect(result.changeSet.updates.map((update) => update.name)).toEqual(["sample-workflow"]);
      expect(result.jobFunctionChanges.creates.map((item) => item.name)).toEqual([
        "validate-order",
      ]);
    });

    test("workflow whose other SDK labels differ is unchanged with a label refresh", async () => {
      const client = createMockClient([
        {
          id: "1",
          name: "sample-workflow",
          label: appName,
          resource: {
            id: "1",
            name: "sample-workflow",
            mainJobFunctionName: "validate-order",
            jobFunctions: {
              "check-inventory": 5n,
              "process-payment": 5n,
              "validate-order": 5n,
            },
          },
        },
      ]);
      const desiredLabels = { "sdk-name": appName, "sdk-version": "v1-0-0", "sdk-app-id": "app-1" };

      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: "1" },
        { "sample-workflow": createMockWorkflow("sample-workflow", "validate-order") },
        { "validate-order": ["validate-order", "check-inventory", "process-payment"] },
        new Set(["validate-order", "check-inventory", "process-payment"]),
      );

      expect(result.changeSet.updates).toHaveLength(0);
      expect(result.changeSet.unchanged).toEqual([
        expect.objectContaining({
          name: "sample-workflow",
          labelRefresh: expect.objectContaining({ labels: expect.objectContaining(desiredLabels) }),
        }),
      ]);
    });

    describe("SDK-version-forced updates", () => {
      const jobNames = ["validate-order", "check-inventory", "process-payment"];
      const mainJobDeps = { "validate-order": jobNames };

      type PlanSampleWorkflowOptions = {
        sdkVersion?: string;
        mainJobFunctionName?: string;
        unchangedJobFunctions?: ReadonlySet<string>;
        publishExecutionEvents?: boolean;
      };

      function planSampleWorkflow(options: PlanSampleWorkflowOptions) {
        const jobFunctionLabels = Object.fromEntries(
          jobNames.map((jobName) => [
            jobName,
            {
              label: appName,
              sdkVersion: options.sdkVersion,
              publishExecutionEvents: options.publishExecutionEvents,
            },
          ]),
        );
        const client = createMockClient(
          [
            {
              id: "1",
              name: "sample-workflow",
              label: appName,
              sdkVersion: options.sdkVersion,
              resource: {
                id: "1",
                name: "sample-workflow",
                mainJobFunctionName: options.mainJobFunctionName ?? "validate-order",
                jobFunctions: Object.fromEntries(jobNames.map((jobName) => [jobName, 5n])),
              },
            },
          ],
          jobFunctionLabels,
        );
        return planWorkflow(
          client,
          workspaceId,
          { kind: "application", name: appName, id: undefined },
          { "sample-workflow": createMockWorkflow("sample-workflow", "validate-order") },
          mainJobDeps,
          options.unchangedJobFunctions ?? new Set(),
          options.publishExecutionEvents === undefined
            ? {}
            : {
                jobExecution: { workflowNames: new Set(["sample-workflow"]) },
                jobPublishEvents: new Map(),
              },
          undefined,
        );
      }

      test.each([
        {
          name: "its sdk-version differs and its job functions are unchanged",
          options: { sdkVersion: "v0-9-0", unchangedJobFunctions: new Set(jobNames) },
        },
      ])("marks a workflow whose definition matches when $name", async ({ options }) => {
        const result = await planSampleWorkflow(options);

        expect(result.changeSet.updates).toHaveLength(1);
        expect(result.changeSet.updates[0]?.forcedBySdkVersion).toBe(true);
      });

      test.each([
        {
          name: "its definition differs",
          options: { sdkVersion: "v0-9-0", mainJobFunctionName: "check-inventory" },
        },
        {
          name: "a job's publishing flag drifts",
          options: { sdkVersion: "v0-9-0", publishExecutionEvents: false },
        },
        {
          name: "only its job functions changed while its sdk-version matches",
          options: {},
        },
        {
          name: "its job functions are being registered",
          options: { sdkVersion: "v0-9-0" },
        },
        {
          name: "one of its job functions changed",
          options: { sdkVersion: "v0-9-0", unchangedJobFunctions: new Set(jobNames.slice(1)) },
        },
      ])("does not mark a workflow update when $name", async ({ options }) => {
        const result = await planSampleWorkflow(options);

        expect(result.changeSet.updates).toHaveLength(1);
        expect(result.changeSet.updates[0]).not.toHaveProperty("forcedBySdkVersion");
      });
    });

    test("workflow with retryPolicy is unchanged when remote bigint durations match local parsed durations", async () => {
      const client = createMockClient([
        {
          id: "1",
          name: "order-processing",
          label: appName,
          resource: {
            id: "1",
            name: "order-processing",
            mainJobFunctionName: "process-order",
            jobFunctions: {
              "fetch-customer": 5n,
              "send-notification": 5n,
              "process-order": 5n,
            },
            retryPolicy: {
              maxRetries: 3,
              backoffMultiplier: 2,
              initialBackoff: {
                seconds: 1n,
                nanos: 0,
              },
              maxBackoff: {
                seconds: 30n,
                nanos: 0,
              },
            },
          },
        },
      ]);

      const workflow = createMockWorkflow("order-processing", "process-order");
      workflow.retryPolicy = {
        maxRetries: 3,
        initialBackoff: "1s",
        maxBackoff: "30s",
        backoffMultiplier: 2,
      };

      const workflows = {
        "order-processing": workflow,
      };
      const mainJobDeps = {
        "process-order": ["process-order", "fetch-customer", "send-notification"],
      };

      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        workflows,
        mainJobDeps,
        new Set(["process-order", "fetch-customer", "send-notification"]),
      );

      expect(result.changeSet.unchanged).toHaveLength(1);
      expect(result.changeSet.unchanged[0]!.name).toBe("order-processing");
      expect(result.changeSet.updates).toHaveLength(0);
    });

    test.each([
      ["matches local value", "is unchanged", 5, ["batch-processing"], []],
      ["differs", "is updated", 10, [], ["batch-processing"]],
    ])(
      "workflow with concurrencyPolicy %s when remote maxConcurrentExecutions %s",
      async (
        _label,
        _outcome,
        localMaxConcurrentExecutions,
        expectedUnchanged,
        expectedUpdates,
      ) => {
        const client = createMockClient([
          {
            id: "1",
            name: "batch-processing",
            label: appName,
            resource: {
              id: "1",
              name: "batch-processing",
              mainJobFunctionName: "run-batch",
              jobFunctions: {
                "run-batch": 5n,
              },
              concurrencyPolicy: {
                maxConcurrentExecutions: 5,
              },
            },
          },
        ]);

        const workflow = createMockWorkflow("batch-processing", "run-batch");
        workflow.concurrencyPolicy = {
          maxConcurrentExecutions: localMaxConcurrentExecutions,
        };

        const workflows = {
          "batch-processing": workflow,
        };
        const mainJobDeps = {
          "run-batch": ["run-batch"],
        };

        const result = await planWorkflow(
          client,
          workspaceId,
          { kind: "application", name: appName, id: undefined },
          workflows,
          mainJobDeps,
          new Set(["run-batch"]),
        );

        expect(result.changeSet.unchanged.map((u) => u.name)).toEqual(expectedUnchanged);
        expect(result.changeSet.updates.map((u) => u.name)).toEqual(expectedUpdates);
      },
    );

    test("plans owned orphaned job functions for deletion even when remaining workflows are unchanged", async () => {
      const client = mockOperatorClient({
        listWorkflows: {
          workflows: [
            {
              id: "workflow-1",
              name: "kept-workflow",
              mainJobFunctionName: "keep-job",
              jobFunctions: {
                "keep-job": 1n,
              },
            },
          ],
          nextPageToken: "",
        },
        listWorkflowJobFunctions: {
          jobFunctions: [
            { name: "keep-job", publishExecutionEvents: false },
            { name: "orphaned-job", publishExecutionEvents: false },
          ],
          nextPageToken: "",
        },
        getMetadata: (request) => {
          const jobName = request.trn?.split(":").pop();
          return {
            metadata: {
              labels:
                jobName === "orphaned-job"
                  ? { [sdkNameLabelKey]: appName, "sdk-version": "v1-0-0" }
                  : { [sdkNameLabelKey]: "other-app", "sdk-version": "v1-0-0" },
            },
          };
        },
      });

      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        {
          "kept-workflow": createMockWorkflow("kept-workflow", "keep-job"),
        },
        {
          "keep-job": ["keep-job"],
        },
        new Set(["keep-job"]),
      );

      expect(client.listWorkflowJobFunctions).toHaveBeenCalledWith({
        workspaceId,
        pageToken: "",
        pageSize: MAX_PAGE_SIZE,
      });
      expect(result.jobFunctionDeletes).toEqual([{ workspaceId, jobFunctionName: "orphaned-job" }]);
    });

    test("records the owner of an orphaned job function it cannot claim", async () => {
      // Skipping it silently lets remove report that it deleted everything the
      // application manages while this one is still there.
      const client = mockOperatorClient({
        listWorkflows: { workflows: [], nextPageToken: "" },
        listWorkflowJobFunctions: {
          jobFunctions: [{ name: "orphaned-job", publishExecutionEvents: false }],
          nextPageToken: "",
        },
        getMetadata: {
          metadata: {
            labels: { [sdkNameLabelKey]: appName, "sdk-app-id": "app-id-1" },
          },
        },
      });

      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: "id-2" },
        {},
        {},
        new Set(),
      );

      expect(result.jobFunctionDeletes).toEqual([]);
      expect(result.resourceOwners.has(appName)).toBe(true);
    });
  });

  describe("job function registration", () => {
    const owner = { kind: "application", name: appName, id: undefined } as const;

    function jobFunctionRequest(name: string, publishExecutionEvents: boolean) {
      return {
        workspaceId,
        jobFunctionName: name,
        scriptRef: `workflow--${name}`,
        publishExecutionEvents,
      };
    }

    /**
     * Plan an unchanged workflow `kept` beside a new workflow `added` that shares `shared-job`
     * with it, or `kept` alone.
     * @param withAdded - Whether `added` is in the config
     * @returns The client and the plan result
     */
    async function planSharedJob(withAdded: boolean) {
      const client = createMockClient(
        [
          {
            id: "1",
            name: "kept",
            label: appName,
            resource: {
              id: "1",
              name: "kept",
              mainJobFunctionName: "kept-job",
              jobFunctions: { "kept-job": 1n, "shared-job": 1n },
            },
          },
        ],
        { "shared-job": { label: appName, publishExecutionEvents: withAdded } },
      );
      const result = await planWorkflow(
        client,
        workspaceId,
        owner,
        {
          kept: createMockWorkflow("kept", "kept-job"),
          ...(withAdded && { added: createMockWorkflow("added", "new-job") }),
        },
        {
          "kept-job": ["kept-job", "shared-job"],
          "new-job": ["new-job", "shared-job"],
        },
        new Set(["kept-job", "shared-job", "new-job"]),
        {
          jobExecution: { workflowNames: new Set(["added"]) },
          jobPublishEvents: new Map(),
        },
      );
      return { client, result };
    }

    test("plans no job function request while no workflow is written", async () => {
      const { result } = await planSharedJob(false);

      expect(result.changeSet.unchanged.map((entry) => entry.name)).toEqual(["kept"]);
      expect(result.jobFunctionChanges).toEqual({
        creates: [],
        updates: [],
        unchanged: [{ name: "kept-job" }, { name: "shared-job" }],
      });
    });

    test("applies the planned job function requests and passes their versions to the workflows using them", async () => {
      const { client, result } = await planSharedJob(true);
      expect(result.changeSet.unchanged.map((entry) => entry.name)).toEqual(["kept"]);
      expect(result.jobFunctionChanges.unchanged).toEqual([]);
      const versions: Record<string, bigint> = {
        "kept-job": 3n,
        "shared-job": 4n,
        "new-job": 7n,
      };
      const registered = async (request: Pick<JobFunctionRequest, "jobFunctionName">) => ({
        jobFunction: { version: versions[request.jobFunctionName ?? ""] },
      });
      const applyClient = withOperatorClientMocks(client, {
        getMetadata: { metadata: { labels: {} } },
        setMetadata: {},
        createWorkflowJobFunction: registered,
        updateWorkflowJobFunction: registered,
        createWorkflow: {},
        updateWorkflow: {},
      });

      await applyWorkflow(applyClient, result);

      expect(applyClient.createWorkflowJobFunction.mock.calls.map(([request]) => request)).toEqual([
        jobFunctionRequest("new-job", true),
      ]);
      expect(applyClient.updateWorkflowJobFunction.mock.calls.map(([request]) => request)).toEqual([
        jobFunctionRequest("kept-job", false),
        jobFunctionRequest("shared-job", true),
      ]);
      expect(
        applyClient.setMetadata.mock.calls
          .map(([request]) => request.trn)
          .filter((trn) => trn?.includes(":workflow_job_function:"))
          .toSorted(),
      ).toEqual(
        ["kept-job", "new-job", "shared-job"].map((jobName) =>
          resourceTrn(workspaceId, "workflow_job_function", jobName),
        ),
      );
      expect(applyClient.createWorkflow).toHaveBeenCalledTimes(1);
      expect(applyClient.createWorkflow.mock.calls[0]![0].jobFunctions).toEqual({
        "new-job": 7n,
        "shared-job": 4n,
      });
      expect(applyClient.updateWorkflow.mock.calls.map(([request]) => request)).toEqual([
        expect.objectContaining({
          workflowName: "kept",
          jobFunctions: { "kept-job": 3n, "shared-job": 4n },
        }),
      ]);
      expect(client.listWorkflowJobFunctions).toHaveBeenCalledTimes(1);
    });
  });

  describe("rerun after a deploy that registered a job function and failed to update a workflow", () => {
    const owner = { kind: "application", name: appName, id: undefined } as const;
    const jobName = "send-mail";

    /**
     * A workspace whose workflows all run `send-mail`, deployed from the script `old`. Registering
     * the job function creates a version when the uploaded script differs from its latest one.
     * @param workflowNames - Workflows of the workspace
     * @returns The client and the script each workflow runs
     */
    function createWorkspace(workflowNames: string[]) {
      let uploadedScript = "old";
      let clock = 0;
      const versions = ["old"];
      const versionCreatedAt = [new Date(clock)];
      let registryUpdatedAt = new Date(clock);
      const pinned = new Map(workflowNames.map((name) => [name, 1n]));
      const register = async () => {
        if (versions.at(-1) !== uploadedScript) {
          versions.push(uploadedScript);
          clock += 1000;
          versionCreatedAt.push(new Date(clock));
        }
        return { jobFunction: { name: jobName, version: BigInt(versions.length) } };
      };
      const client = mockOperatorClient({
        listWorkflows: async () => ({
          workflows: [...pinned].map(([name, version]) => ({
            id: name,
            name,
            mainJobFunctionName: jobName,
            jobFunctions: { [jobName]: version },
          })),
          nextPageToken: "",
        }),
        listWorkflowJobFunctions: async () => ({
          jobFunctions: [
            {
              name: jobName,
              version: BigInt(versions.length),
              createdAt: timestampFromDate(versionCreatedAt.at(-1)!),
              publishExecutionEvents: false,
            },
          ],
          nextPageToken: "",
        }),
        getMetadata: {
          metadata: { labels: { [sdkNameLabelKey]: appName, "sdk-version": "v1-0-0" } },
        },
        setMetadata: {},
        updateWorkflowJobFunction: register,
        createWorkflow: async (request) => {
          pinned.set(request.workflowName ?? "", request.jobFunctions?.[jobName] ?? 0n);
          return {};
        },
        updateWorkflow: async (request) => {
          pinned.set(request.workflowName ?? "", request.jobFunctions?.[jobName] ?? 0n);
          return {};
        },
      });
      return {
        client,
        upload: (script: string) => {
          uploadedScript = script;
          clock += 1000;
          registryUpdatedAt = new Date(clock);
        },
        registryUpdatedAt: () => registryUpdatedAt,
        scriptOf: (workflowName: string) => versions[Number(pinned.get(workflowName)) - 1],
      };
    }

    /**
     * Plan and apply the workflows of the config.
     * @param client - Operator client instance
     * @param workflowNames - Workflows of the config
     * @param scriptChanged - Whether this deploy uploads a script the function registry does not hold
     * @param registryUpdatedAt - When the function registry last stored the job's script
     * @returns The workflows the deploy planned to update
     */
    async function deployWorkflows(
      client: OperatorClient,
      workflowNames: string[],
      scriptChanged: boolean,
      registryUpdatedAt?: Date,
    ) {
      const result = await planWorkflow(
        client,
        workspaceId,
        owner,
        Object.fromEntries(workflowNames.map((name) => [name, createMockWorkflow(name, jobName)])),
        { [jobName]: [jobName] },
        new Set(scriptChanged ? [] : [jobName]),
        {},
        undefined,
        registryUpdatedAt && new Map([[jobName, timestampFromDate(registryUpdatedAt)]]),
      );
      const updated = result.changeSet.updates.map((update) => update.name);
      await applyWorkflow(client, result);
      return updated;
    }

    test("updates the workflow to the job function version registered for it", async () => {
      const { client, upload, scriptOf } = createWorkspace(["orders"]);
      upload("new");
      client.updateWorkflow.mockRejectedValueOnce(
        new ConnectError("unavailable", Code.Unavailable),
      );
      await expect(deployWorkflows(client, ["orders"], true)).rejects.toThrow("unavailable");
      expect(scriptOf("orders")).toBe("old");

      await expect(deployWorkflows(client, ["orders"], false)).resolves.toEqual(["orders"]);

      expect(scriptOf("orders")).toBe("new");
      await expect(deployWorkflows(client, ["orders"], false)).resolves.toEqual([]);
    });

    test("updates only the workflow whose update failed when two share the job", async () => {
      const workflowNames = ["orders", "returns"];
      const { client, upload, scriptOf } = createWorkspace(workflowNames);
      upload("new");
      client.updateWorkflow.mockRejectedValueOnce(
        new ConnectError("unavailable", Code.Unavailable),
      );
      await expect(deployWorkflows(client, workflowNames, true)).rejects.toThrow("unavailable");
      expect(workflowNames.map(scriptOf)).toEqual(["old", "new"]);

      await expect(deployWorkflows(client, workflowNames, false)).resolves.toEqual(["orders"]);

      expect(workflowNames.map(scriptOf)).toEqual(["new", "new"]);
      await expect(deployWorkflows(client, workflowNames, false)).resolves.toEqual([]);
    });

    test("moves an unchanged workflow to the version registered while another workflow is written", async () => {
      const { client, upload, scriptOf } = createWorkspace(["orders"]);
      const workflowNames = ["orders", "returns"];
      upload("new");

      await expect(deployWorkflows(client, workflowNames, false)).resolves.toEqual([]);

      expect(workflowNames.map(scriptOf)).toEqual(["new", "new"]);
      await expect(deployWorkflows(client, workflowNames, false)).resolves.toEqual([]);
      expect(client.updateWorkflow).toHaveBeenCalledTimes(1);
    });

    test("registers the job function when the function registry was updated after the latest version was registered", async () => {
      const { client, upload, scriptOf, registryUpdatedAt } = createWorkspace(["orders"]);
      upload("new");

      await expect(
        deployWorkflows(client, ["orders"], false, registryUpdatedAt()),
      ).resolves.toEqual(["orders"]);

      expect(scriptOf("orders")).toBe("new");
      await expect(
        deployWorkflows(client, ["orders"], false, registryUpdatedAt()),
      ).resolves.toEqual([]);
    });

    test("leaves an unchanged workflow alone when its job functions are registered at the versions it runs", async () => {
      const { client, scriptOf } = createWorkspace(["orders"]);
      const workflowNames = ["orders", "returns"];

      await expect(deployWorkflows(client, workflowNames, false)).resolves.toEqual([]);

      expect(workflowNames.map(scriptOf)).toEqual(["old", "old"]);
      expect(client.updateWorkflow).not.toHaveBeenCalled();
    });
  });

  describe("apply phase separation", () => {
    test("delete phase deletes job functions after their workflows", async () => {
      const client = mockOperatorClient({ deleteWorkflow: {}, deleteWorkflowJobFunction: {} });

      await applyWorkflow(
        client,
        {
          changeSet: {
            title: "Workflows",
            creates: [],
            updates: [],
            deletes: [
              {
                name: "removed-workflow",
                workspaceId,
                workflowId: "workflow-1",
                usedJobNames: ["removed-job", "shared-job"],
              },
            ],
            replaces: [],
            unchanged: [],
            isEmpty: () => false,
            lines: () => [],
          },
          jobFunctionDeletes: [{ workspaceId, jobFunctionName: "removed-job" }],
          conflicts: [],
          unmanaged: [],
          resourceOwners: new Set<string>(),
          appName,
          appId: undefined,
        } as unknown as Awaited<ReturnType<typeof planWorkflow>>,
        "delete",
      );

      expect(client.deleteWorkflow).toHaveBeenCalledWith({
        workspaceId,
        workflowId: "workflow-1",
      });
      expect(client.deleteWorkflowJobFunction).toHaveBeenCalledTimes(1);
      expect(client.deleteWorkflowJobFunction).toHaveBeenCalledWith({
        workspaceId,
        jobFunctionName: "removed-job",
      });
      expect(client.deleteWorkflow.mock.invocationCallOrder[0]!).toBeLessThan(
        client.deleteWorkflowJobFunction.mock.invocationCallOrder[0]!,
      );
    });

    test("delete phase continues deletions and tolerates terminal platform states", async () => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      const client = mockOperatorClient({ deleteWorkflow: {}, deleteWorkflowJobFunction: {} });
      client.deleteWorkflow
        .mockRejectedValueOnce(new ConnectError("gone", Code.NotFound))
        .mockResolvedValueOnce({});
      client.deleteWorkflowJobFunction
        .mockRejectedValueOnce(new ConnectError("still referenced", Code.FailedPrecondition))
        .mockRejectedValueOnce(new ConnectError("gone", Code.NotFound))
        .mockResolvedValueOnce({});

      const { warnings } = await collectWarnings(() =>
        applyWorkflow(
          client,
          {
            changeSet: {
              title: "Workflows",
              creates: [],
              updates: [],
              deletes: [
                {
                  name: "removed-a",
                  workspaceId,
                  workflowId: "workflow-a",
                  usedJobNames: ["job-a"],
                },
                {
                  name: "removed-b",
                  workspaceId,
                  workflowId: "workflow-b",
                  usedJobNames: ["job-b"],
                },
              ],
              replaces: [],
              unchanged: [],
              isEmpty: () => false,
              lines: () => [],
            },
            jobFunctionDeletes: [
              { workspaceId, jobFunctionName: "job-a" },
              { workspaceId, jobFunctionName: "job-b" },
              { workspaceId, jobFunctionName: "job-c" },
            ],
            conflicts: [],
            unmanaged: [],
            resourceOwners: new Set<string>(),
            appName,
            appId: undefined,
          } as unknown as Awaited<ReturnType<typeof planWorkflow>>,
          "delete",
        ),
      );

      expect(client.deleteWorkflow).toHaveBeenCalledTimes(2);
      expect(client.deleteWorkflowJobFunction).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalledWith(
        'Skipped deleting Workflow job "job-a" because it is still referenced.',
      );
      expect(warnings).toEqual([
        {
          type: "deleteSkippedStillReferenced",
          message: 'Skipped deleting Workflow job "job-a" because it is still referenced.',
          context: { resourceType: "workflow_job_function", name: "job-a" },
        },
      ]);
      warn.mockRestore();
    });
  });

  describe("dependency records and job-level publishing", () => {
    /**
     * Plan one workflow carrying a record, with the jobs it runs declaring
     * `publishEvents` or not.
     * @param jobPublishEvents - Explicit job values, keyed by job name
     * @returns The workflow's planned metadata write
     */
    async function planWith(jobPublishEvents: ReadonlyMap<string, boolean>) {
      const workflow = { ...createMockWorkflow("orders", "main-job"), publishEvents: true };
      const client = createMockClient([{ id: "wf-1", name: "orders" }]);
      const result = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        { orders: workflow },
        { "main-job": ["main-job", "child-job"] },
        new Set(),
        {
          jobPublishEvents,
          dependentApps: new Map(),
          runAppIds: new Set<string>(),
        },
      );
      const [entry] = [...result.changeSet.updates, ...result.changeSet.unchanged];
      // The reconciliation resolves against the labels read at write time, so the
      // planner's decision is the pinned flag it attaches for the jobs scope.
      return entry?.metaRequest?.dependencies?.find((pending) => pending.scope === "jobs");
    }

    test("leaves the job records alive while a job it runs declares nothing", async () => {
      // fetchMissingDependentApps reads this workflow precisely because a job of it
      // is still recomputed, so treating it as pinned would drop the record and the
      // confirmation would never fire for job-level changes.
      const jobs = await planWith(new Map([["main-job", true]]));

      expect(jobs?.pinned).toBe(false);
    });

    test("pins the job records once every job it runs declares the value", async () => {
      const jobs = await planWith(
        new Map([
          ["main-job", true],
          ["child-job", true],
        ]),
      );

      expect(jobs?.pinned).toBe(true);
    });
  });

  describe("previousExisting reuse", () => {
    test("skips re-listing workflows/job functions when a prior fetch is provided", async () => {
      const client = createMockClient([
        {
          id: "1",
          name: "sample-workflow",
          label: appName,
          resource: {
            id: "1",
            name: "sample-workflow",
            mainJobFunctionName: "validate-order",
            jobFunctions: {
              "check-inventory": 5n,
              "process-payment": 5n,
              "validate-order": 5n,
            },
          },
        },
      ]);
      const workflows = {
        "sample-workflow": createMockWorkflow("sample-workflow", "validate-order"),
      };
      const mainJobDeps = {
        "validate-order": ["validate-order", "check-inventory", "process-payment"],
      };
      const unchangedJobFunctions = new Set([
        "validate-order",
        "check-inventory",
        "process-payment",
      ]);

      const first = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        workflows,
        mainJobDeps,
        unchangedJobFunctions,
      );
      expect(client.listWorkflows).toHaveBeenCalledTimes(1);
      expect(client.listWorkflowJobFunctions).toHaveBeenCalledTimes(1);
      expect(first.changeSet.unchanged).toHaveLength(1);

      const second = await planWorkflow(
        client,
        workspaceId,
        { kind: "application", name: appName, id: undefined },
        workflows,
        mainJobDeps,
        unchangedJobFunctions,
        {},
        {
          existingJobFunctions: first.existingJobFunctions,
          existingWorkflows: first.existingWorkflows,
        },
      );

      // Neither list call ran a second time: the platform state is reused as-is.
      expect(client.listWorkflows).toHaveBeenCalledTimes(1);
      expect(client.listWorkflowJobFunctions).toHaveBeenCalledTimes(1);
      expect(second.changeSet.unchanged).toHaveLength(1);
      expect(second.changeSet.unchanged[0]!.name).toBe("sample-workflow");
    });
  });
});

describe("formatWorkflowChangeEntries", () => {
  test("groups workflow updates with related workflow job function updates", () => {
    const entries = formatWorkflowChangeEntries(
      {
        creates: [],
        updates: [
          {
            name: "order-processing",
            workspaceId: "ws",
            workflow: {
              name: "order-processing",
              mainJob: { name: "process-order", body: () => {}, start: () => {} },
            },
            usedJobNames: ["process-order"],
            metaRequest: { trn: "t", labels: {} },
          },
        ],
        deletes: [],
        replaces: [],
      },
      {
        creates: [],
        updates: [{ name: "workflow--process-order" }],
        deletes: [],
        replaces: [],
      },
      [],
    );

    expect(entries).toEqual([
      {
        action: "update",
        symbol: symbols.update,
        name: "order-processing",
        labels: ["workflow", "function"],
      },
    ]);
  });

  test.each([
    { name: "no update", functionChanges: {}, expected: true },
    { name: "an update", functionChanges: { updates: [{}] }, expected: false },
    { name: "a create on its own line", functionChanges: { creates: [{}] }, expected: true },
  ])(
    "keeps a forced workflow update's marker: $expected, when its job function has $name",
    ({ functionChanges, expected }) => {
      const functionItems = (items: ReadonlyArray<object> | undefined) =>
        (items ?? []).map(() => ({ name: "workflow--process-order" }));
      const entries = formatWorkflowChangeEntries(
        {
          creates: [],
          updates: [
            {
              name: "order-processing",
              workspaceId: "ws",
              workflow: {
                name: "order-processing",
                mainJob: { name: "process-order", body: () => {}, start: () => {} },
              },
              usedJobNames: ["process-order"],
              metaRequest: { trn: "t", labels: {} },
              forcedBySdkVersion: true,
            },
          ],
          deletes: [],
          replaces: [],
        },
        {
          creates: functionItems("creates" in functionChanges ? functionChanges.creates : []),
          updates: functionItems("updates" in functionChanges ? functionChanges.updates : []),
          deletes: [],
          replaces: [],
        },
        [],
      );

      const workflowEntry = entries.find((entry) => entry.labels.includes("workflow"));
      expect(workflowEntry?.forcedBySdkVersion).toBe(expected ? true : undefined);
    },
  );

  test("keeps unrelated workflow job function changes visible", () => {
    const entries = formatWorkflowChangeEntries(
      {
        creates: [],
        updates: [],
        deletes: [],
        replaces: [],
      },
      {
        creates: [],
        updates: [{ name: "workflow--process-order" }],
        deletes: [],
        replaces: [],
      },
      [],
    );

    expect(entries).toEqual([
      {
        action: "update",
        symbol: symbols.update,
        name: "process-order",
        labels: ["function"],
      },
    ]);
  });

  test("groups workflow deletes with related function registry deletes that no job function delete takes", () => {
    const entries = formatWorkflowChangeEntries(
      {
        creates: [],
        updates: [],
        deletes: [
          {
            name: "order-processing",
            workspaceId: "ws",
            workflowId: "workflow-1",
            usedJobNames: ["process-order", "send-notification"],
          },
        ],
        replaces: [],
      },
      {
        creates: [],
        updates: [],
        deletes: [{ name: "workflow--process-order" }, { name: "workflow--send-notification" }],
        replaces: [],
      },
      [],
    );

    expect(entries).toEqual([
      {
        action: "delete",
        symbol: symbols.delete,
        name: "order-processing",
        labels: ["workflow", "function"],
      },
    ]);
  });

  test("keeps unrelated workflow function deletes visible", () => {
    const entries = formatWorkflowChangeEntries(
      {
        creates: [],
        updates: [],
        deletes: [
          {
            name: "order-processing",
            workspaceId: "ws",
            workflowId: "workflow-1",
            usedJobNames: ["process-order"],
          },
        ],
        replaces: [],
      },
      {
        creates: [],
        updates: [],
        deletes: [{ name: "workflow--send-notification" }],
        replaces: [],
      },
      [],
    );

    expect(entries).toEqual([
      {
        action: "delete",
        symbol: symbols.delete,
        name: "order-processing",
        labels: ["workflow"],
      },
      {
        action: "delete",
        symbol: symbols.delete,
        name: "send-notification",
        labels: ["function"],
      },
    ]);
  });

  test("lists job function deletes with their function registry deletes", () => {
    const entries = formatWorkflowChangeEntries(
      {
        creates: [],
        updates: [],
        deletes: [
          {
            name: "order-processing",
            workspaceId: "ws",
            workflowId: "workflow-1",
            usedJobNames: ["process-order"],
          },
        ],
        replaces: [],
      },
      {
        creates: [],
        updates: [],
        deletes: [{ name: "workflow--process-order" }],
        replaces: [],
      },
      [{ workspaceId: "ws", jobFunctionName: "process-order" }],
    );

    expect(entries).toEqual([
      {
        action: "delete",
        symbol: symbols.delete,
        name: "order-processing",
        labels: ["workflow"],
      },
      {
        action: "delete",
        symbol: symbols.delete,
        name: "process-order",
        labels: ["jobFunction", "function"],
      },
    ]);
  });

  test("lists a job function delete that has no function registry delete", () => {
    const entries = formatWorkflowChangeEntries(
      { creates: [], updates: [], deletes: [], replaces: [] },
      { creates: [], updates: [], deletes: [], replaces: [] },
      [{ workspaceId: "ws", jobFunctionName: "orphaned-job" }],
    );

    expect(entries).toEqual([
      {
        action: "delete",
        symbol: symbols.delete,
        name: "orphaned-job",
        labels: ["jobFunction"],
      },
    ]);
  });
});
