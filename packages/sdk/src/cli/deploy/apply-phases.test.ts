import { afterEach, describe, expect, test, vi } from "vitest";
import { collectWarnings } from "#/cli/errors/warnings";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import {
  applyDeploymentPlans,
  applyPrerequisiteResources,
  applyRemainingResources,
  preflightAllTailorDB,
  type PlannedDeployment,
  type PlanResults,
} from "./apply-phases";
import { writeMetadataLabels } from "./label";
import { MaintenanceTimeline } from "./tailordb/migration-timing";
import {
  applicationLabelRejection,
  bulkLabelCountRejection,
  labelCountRejection,
} from "./test-helpers/label-count-rejection";
import type { OperatorClient } from "#/cli/platform/client";
import type { MaintenanceModeRelease } from "./tailordb";

const mocks = vi.hoisted(() => {
  const calls: string[] = [];
  const state: { onApplicationApply?: ((client: OperatorClient) => Promise<void>) | undefined } =
    {};
  const marker = (value: unknown) => (value as { marker: string }).marker;
  return {
    calls,
    state,
    applySecretManager: vi.fn(async (_client, result, phase) => {
      calls.push(`secret:${marker(result)}:${String(phase)}`);
    }),
    applyFunctionRegistry: vi.fn(async (_client, result, phase) => {
      calls.push(`function:${marker(result)}:${String(phase)}`);
    }),
    applyStaticWebsite: vi.fn(async (_client, result, phase) => {
      calls.push(`staticwebsite:${marker(result)}:${String(phase)}`);
    }),
    applyAIGateway: vi.fn(async (_client, result, phase) => {
      calls.push(`aigateway:${marker(result)}:${String(phase)}`);
    }),
    applyTailorDBReplication: vi.fn(async (_client, result, phase) => {
      calls.push(`tailordbReplication:${marker(result)}:${String(phase)}`);
    }),
    applyIdP: vi.fn(async (_client, result, phase) => {
      calls.push(`idp:${marker(result)}:${String(phase)}`);
    }),
    preflightTailorDB: vi.fn(async (_client, result) => {
      calls.push(`tailordb-preflight:${marker(result)}`);
    }),
    applyTailorDB: vi.fn(async (_client, result, phase) => {
      calls.push(`tailordb:${marker(result)}:${String(phase)}`);
    }),
    applyAuth: vi.fn(async (_client, result, phase) => {
      calls.push(`auth:${marker(result)}:${String(phase)}`);
    }),
    applyPipeline: vi.fn(async (_client, result, phase) => {
      calls.push(`pipeline:${marker(result)}:${String(phase)}`);
    }),
    applyApplication: vi.fn(async (client, result, phase): Promise<unknown[]> => {
      calls.push(`application:${marker(result)}:${String(phase)}`);
      if (phase === "create-update") await state.onApplicationApply?.(client);
      return [];
    }),
    recomposeApplication: vi.fn(async (_client, result) => {
      calls.push(`recompose:${marker(result)}`);
    }),
    applyExecutor: vi.fn(async (_client, result, phase) => {
      calls.push(`executor:${marker(result)}:${String(phase)}`);
    }),
    applyWorkflow: vi.fn(async (_client, result, phase) => {
      calls.push(`workflow:${marker(result)}:${String(phase)}`);
    }),
    applyWorkflowJobFunctionExecutionPolicy: vi.fn(async (_client, result, phase) => {
      calls.push(`workflowExecutionPolicy:${marker(result)}:${String(phase)}`);
    }),
  };
});

afterEach(() => {
  mocks.state.onApplicationApply = undefined;
});

vi.mock("./secret-manager", () => ({ applySecretManager: mocks.applySecretManager }));
vi.mock("./function-registry", () => ({ applyFunctionRegistry: mocks.applyFunctionRegistry }));
vi.mock("./staticwebsite", () => ({ applyStaticWebsite: mocks.applyStaticWebsite }));
vi.mock("./aigateway", () => ({ applyAIGateway: mocks.applyAIGateway }));
vi.mock("./idp", () => ({ applyIdP: mocks.applyIdP }));
vi.mock("./tailordb-replication", () => ({
  applyTailorDBReplication: mocks.applyTailorDBReplication,
}));
vi.mock("./tailordb", () => ({
  applyTailorDB: mocks.applyTailorDB,
  preflightTailorDB: mocks.preflightTailorDB,
}));
vi.mock("./auth", () => ({ applyAuth: mocks.applyAuth }));
vi.mock("./resolver", () => ({ applyPipeline: mocks.applyPipeline }));
vi.mock("./application", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  applyApplication: mocks.applyApplication,
  recomposeApplication: mocks.recomposeApplication,
}));
vi.mock("./executor", () => ({ applyExecutor: mocks.applyExecutor }));
vi.mock("./workflow", () => ({ applyWorkflow: mocks.applyWorkflow }));
vi.mock("./workflow-execution-policy", () => ({
  applyWorkflowJobFunctionExecutionPolicy: mocks.applyWorkflowJobFunctionExecutionPolicy,
}));

const PLAN_MARKERS = {
  functionRegistry: "function",
  tailorDB: "tailordb",
  staticWebsite: "staticwebsite",
  aiGateway: "aigateway",
  tailorDBReplication: "tailordbReplication",
  idp: "idp",
  auth: "auth",
  pipeline: "pipeline",
  app: "application",
  executor: "executor",
  workflow: "workflow",
  workflowExecutionPolicy: "workflowExecutionPolicy",
  secretManager: "secret",
} satisfies Record<keyof PlanResults, string>;

function deployment(name: string): PlannedDeployment {
  return {
    source: {
      kind: "config",
      config: { name, path: `/${name}/tailor.config.ts` },
      application: { name },
    },
    application: { name },
    kept: [],
    ...Object.fromEntries(
      Object.entries(PLAN_MARKERS).map(([kind, marker]) => [kind, { marker: `${name}-${marker}` }]),
    ),
    tailorDB: { marker: `${name}-tailordb`, context: { pendingMigrations: [] } },
  } as unknown as PlannedDeployment;
}

describe("applyDeploymentPlans", () => {
  // The documented span tree in docs/telemetry.md drifted from the emitted spans
  // once already, so the names and their nesting are pinned here.
  test("emits a span per apply phase and per service", async () => {
    const { context, trace } = await import("@opentelemetry/api");
    const { AsyncLocalStorageContextManager } = await import("@opentelemetry/context-async-hooks");
    const { TracerProvider, InMemorySpanExporter, SimpleSpanProcessor } =
      await import("@opentelemetry/sdk-trace");
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({
      spanProcessors: [new SimpleSpanProcessor({ exporter })],
    });
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    trace.setGlobalTracerProvider(provider);

    try {
      await applyDeploymentPlans(mockOperatorClient({}), [deployment("supplier")]);

      const byName = new Map(
        exporter.getFinishedSpans().map((span) => [span.name, span.parentSpanContext?.spanId]),
      );
      const idOf = (name: string) =>
        exporter
          .getFinishedSpans()
          .find((span) => span.name === name)
          ?.spanContext().spanId;

      expect([...byName.keys()].toSorted()).toEqual(
        [
          "apply.cleanup",
          "apply.createUpdateApplication",
          "apply.createUpdateDependentServices",
          "apply.createUpdatePrerequisiteServices",
          "apply.createUpdateServices",
          "apply.deleteApplication",
          "apply.deleteDependentServices",
          "apply.deleteSubgraphResources",
          "apply.deleteSubgraphServices",
          "apply.executor.createUpdate",
          "apply.preflight",
          "apply.aiGateway.createUpdate",
          "apply.auth.createUpdateDependents",
          "apply.auth.createUpdatePrerequisites",
          "apply.functionRegistry.createUpdate",
          "apply.idp.createUpdate",
          "apply.pipeline.createUpdate",
          "apply.secretManager.createUpdate",
          "apply.staticWebsite.createUpdate",
          "apply.tailorDB.createUpdate",
          "apply.tailorDBReplication.createUpdate",
          "apply.tailorDBReplication.prepare",
          "apply.workflow.createUpdate",
          "apply.workflowExecutionPolicy.createUpdate",
        ].toSorted(),
      );

      // Prerequisite services (no possible env/URL reference) get their own phase span.
      expect(byName.get("apply.secretManager.createUpdate")).toBe(
        idOf("apply.createUpdatePrerequisiteServices"),
      );

      // Per-service spans hang off their phase, so a slow service is attributable.
      expect(byName.get("apply.tailorDB.createUpdate")).toBe(idOf("apply.createUpdateServices"));
      expect(byName.get("apply.executor.createUpdate")).toBe(
        idOf("apply.createUpdateDependentServices"),
      );
    } finally {
      await provider.shutdown();
      const { trace } = await import("@opentelemetry/api");
      trace.disable();
    }
  });

  test("creates TailorDB and IdP for every app before applying Auth or Applications", async () => {
    mocks.calls.length = 0;

    await applyDeploymentPlans(mockOperatorClient({}), [
      deployment("supplier"),
      deployment("buyer"),
    ]);

    expect(mocks.calls).toEqual([
      "tailordb-preflight:supplier-tailordb",
      "tailordb-preflight:buyer-tailordb",
      "secret:supplier-secret:create-update",
      "secret:buyer-secret:create-update",
      "staticwebsite:supplier-staticwebsite:create-update",
      "staticwebsite:buyer-staticwebsite:create-update",
      "aigateway:supplier-aigateway:create-update",
      "aigateway:buyer-aigateway:create-update",
      "idp:supplier-idp:create-update",
      "idp:buyer-idp:create-update",
      "auth:supplier-auth:create-update-prerequisites",
      "auth:buyer-auth:create-update-prerequisites",
      "function:supplier-function:create-update",
      "function:buyer-function:create-update",
      "tailordbReplication:supplier-tailordbReplication:prepare",
      "tailordbReplication:buyer-tailordbReplication:prepare",
      "tailordb:supplier-tailordb:create-update",
      "tailordb:buyer-tailordb:create-update",
      "tailordbReplication:supplier-tailordbReplication:create-update",
      "tailordbReplication:buyer-tailordbReplication:create-update",
      "auth:supplier-auth:create-update-dependents",
      "auth:buyer-auth:create-update-dependents",
      "pipeline:supplier-pipeline:create-update",
      "pipeline:buyer-pipeline:create-update",
      "pipeline:supplier-pipeline:delete-resources",
      "pipeline:buyer-pipeline:delete-resources",
      "auth:supplier-auth:delete-resources",
      "auth:buyer-auth:delete-resources",
      "idp:supplier-idp:delete-resources",
      "idp:buyer-idp:delete-resources",
      "application:supplier-application:create-update",
      "application:buyer-application:create-update",
      "executor:supplier-executor:create-update",
      "executor:buyer-executor:create-update",
      "workflowExecutionPolicy:supplier-workflowExecutionPolicy:create-update",
      "workflowExecutionPolicy:buyer-workflowExecutionPolicy:create-update",
      "workflow:supplier-workflow:create-update",
      "workflow:buyer-workflow:create-update",
      "workflow:supplier-workflow:delete",
      "workflow:buyer-workflow:delete",
      "workflowExecutionPolicy:supplier-workflowExecutionPolicy:delete",
      "workflowExecutionPolicy:buyer-workflowExecutionPolicy:delete",
      "executor:supplier-executor:delete",
      "executor:buyer-executor:delete",
      "staticwebsite:supplier-staticwebsite:delete",
      "staticwebsite:buyer-staticwebsite:delete",
      "aigateway:supplier-aigateway:delete",
      "aigateway:buyer-aigateway:delete",
      "tailordbReplication:supplier-tailordbReplication:delete",
      "tailordbReplication:buyer-tailordbReplication:delete",
      "application:supplier-application:delete",
      "application:buyer-application:delete",
      "pipeline:supplier-pipeline:delete-services",
      "pipeline:buyer-pipeline:delete-services",
      "auth:supplier-auth:delete-services",
      "auth:buyer-auth:delete-services",
      "idp:supplier-idp:delete-services",
      "idp:buyer-idp:delete-services",
      "tailordb:supplier-tailordb:delete-services",
      "tailordb:buyer-tailordb:delete-services",
      "function:supplier-function:delete",
      "function:buyer-function:delete",
      "secret:supplier-secret:delete",
      "secret:buyer-secret:delete",
    ]);
  });

  test("applyPrerequisiteResources applies only secretManager, staticWebsite, aiGateway, idp, and auth prerequisites", async () => {
    mocks.calls.length = 0;

    await applyPrerequisiteResources(mockOperatorClient({}), [deployment("supplier")]);

    expect(mocks.preflightTailorDB).not.toHaveBeenCalled();
    expect(mocks.applyTailorDB).not.toHaveBeenCalled();
    expect(mocks.applyFunctionRegistry).not.toHaveBeenCalled();
    expect(mocks.applyPipeline).not.toHaveBeenCalled();
    expect(mocks.applyApplication).not.toHaveBeenCalled();
    expect(mocks.applyExecutor).not.toHaveBeenCalled();
    expect(mocks.applyWorkflow).not.toHaveBeenCalled();
    expect(mocks.applyWorkflowJobFunctionExecutionPolicy).not.toHaveBeenCalled();

    expect(mocks.calls).toEqual([
      "secret:supplier-secret:create-update",
      "staticwebsite:supplier-staticwebsite:create-update",
      "aigateway:supplier-aigateway:create-update",
      "idp:supplier-idp:create-update",
      "auth:supplier-auth:create-update-prerequisites",
    ]);
  });

  test("applyRemainingResources tells the TailorDB apply which tables the plan leaves in place", async () => {
    const external = { name: "External", namespace: "main" };

    await applyRemainingResources(mockOperatorClient({}), [
      {
        ...deployment("supplier"),
        kept: [
          { resourceType: "tailordb.type", ...external },
          { resourceType: "pipeline.resolver", name: "report", namespace: "main" },
          { resourceType: "tailordb.service", name: "legacy" },
        ],
      },
    ]);

    expect(mocks.applyTailorDB).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ marker: "supplier-tailordb" }),
      "create-update",
      expect.objectContaining({ keptTables: expect.objectContaining({ entries: [external] }) }),
    );
  });

  test("applyRemainingResources returns how long each application's migrations kept tables in maintenance mode", async () => {
    const report = {
      namespaces: ["tailordb"],
      maintenanceMs: 5,
      phases: {},
      migrations: [],
    };
    mocks.applyTailorDB
      .mockImplementationOnce(async () => undefined)
      .mockImplementationOnce(async () => report as never);

    const { maintenance } = await applyRemainingResources(mockOperatorClient({}), [
      deployment("supplier"),
      deployment("buyer"),
    ]);

    expect(maintenance).toEqual([{ application: "buyer", ...report }]);
  });

  test("applyRemainingResources reports a workspace config's maintenance without an application", async () => {
    const report = { namespaces: ["tailordb"], maintenanceMs: 5, phases: {}, migrations: [] };
    mocks.applyTailorDB.mockImplementationOnce(async () => report as never);

    const { maintenance } = await applyRemainingResources(mockOperatorClient({}), [
      { ...deployment("workspace"), source: { kind: "workspace", workspace: {} } } as never,
    ]);

    expect(maintenance).toEqual([report]);
  });

  test("applyRemainingResources applies every kind except secretManager, staticWebsite, aiGateway, idp create-update, and auth prerequisites", async () => {
    mocks.calls.length = 0;

    await applyRemainingResources(mockOperatorClient({}), [deployment("supplier")]);

    expect(mocks.preflightTailorDB).not.toHaveBeenCalled();
    expect(mocks.applySecretManager).toHaveBeenCalledTimes(1);
    expect(mocks.applySecretManager).toHaveBeenCalledWith(
      {},
      { marker: "supplier-secret" },
      "delete",
    );
    expect(mocks.applyStaticWebsite).toHaveBeenCalledTimes(1);
    expect(mocks.applyStaticWebsite).toHaveBeenCalledWith(
      {},
      { marker: "supplier-staticwebsite" },
      "delete",
    );
    expect(mocks.applyAIGateway).toHaveBeenCalledTimes(1);
    expect(mocks.applyAIGateway).toHaveBeenCalledWith(
      {},
      { marker: "supplier-aigateway" },
      "delete",
    );
    expect(mocks.applyAuth).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "create-update-prerequisites",
    );

    expect(mocks.calls).toEqual([
      "function:supplier-function:create-update",
      "tailordbReplication:supplier-tailordbReplication:prepare",
      "tailordb:supplier-tailordb:create-update",
      "tailordbReplication:supplier-tailordbReplication:create-update",
      "auth:supplier-auth:create-update-dependents",
      "pipeline:supplier-pipeline:create-update",
      "pipeline:supplier-pipeline:delete-resources",
      "auth:supplier-auth:delete-resources",
      "idp:supplier-idp:delete-resources",
      "application:supplier-application:create-update",
      "executor:supplier-executor:create-update",
      "workflowExecutionPolicy:supplier-workflowExecutionPolicy:create-update",
      "workflow:supplier-workflow:create-update",
      "workflow:supplier-workflow:delete",
      "workflowExecutionPolicy:supplier-workflowExecutionPolicy:delete",
      "executor:supplier-executor:delete",
      "staticwebsite:supplier-staticwebsite:delete",
      "aigateway:supplier-aigateway:delete",
      "tailordbReplication:supplier-tailordbReplication:delete",
      "application:supplier-application:delete",
      "pipeline:supplier-pipeline:delete-services",
      "auth:supplier-auth:delete-services",
      "idp:supplier-idp:delete-services",
      "tailordb:supplier-tailordb:delete-services",
      "function:supplier-function:delete",
      "secret:supplier-secret:delete",
    ]);
  });

  test("returns rejected application labels once every phase is applied", async () => {
    mocks.calls.length = 0;
    const rejection = applicationLabelRejection("supplier");
    mocks.applyApplication.mockResolvedValueOnce([rejection]);

    const { labelRejections } = await applyRemainingResources(mockOperatorClient({}), [
      deployment("supplier"),
    ]);

    expect(labelRejections).toEqual([rejection]);
    expect(mocks.calls.at(-1)).toBe("secret:supplier-secret:delete");
  });

  test.each([
    {
      phase: "applyPrerequisiteResources",
      apply: applyPrerequisiteResources,
      applyService: mocks.applyIdP,
      kind: "idp",
      resourceType: "idp.service",
      label: "IdP service",
    },
    {
      phase: "applyRemainingResources",
      apply: applyRemainingResources,
      applyService: mocks.applyTailorDB,
      kind: "tailordb",
      resourceType: "tailordb.service",
      label: "TailorDB namespace",
    },
  ])(
    "$phase reports the sdk-on-app labels the Platform had no room for",
    async ({ apply, applyService, kind, resourceType, label }) => {
      using _logger = silenceLogger("warn", "log");
      const trn = (name: string) => `trn:v1:workspace:ws:${kind}:${name}`;
      const onApp = (...apps: string[]) =>
        Object.fromEntries(apps.map((app) => [`sdk-on-app-${app}`, ""]));
      const client = mockOperatorClient({
        getMetadata: { metadata: { labels: {} } },
        setMetadata: async ({ labels }) => {
          if (Object.keys(labels ?? {}).length > 2) throw labelCountRejection();
          return {};
        },
        bulkSetMetadata: { results: [] },
      });
      client.bulkSetMetadata.mockRejectedValueOnce(bulkLabelCountRejection());
      applyService.mockImplementationOnce(async (applyClient: OperatorClient) => {
        await writeMetadataLabels(applyClient, {
          trn: trn("a"),
          labels: onApp("shop", "admin", "ops"),
        });
        await writeMetadataLabels(applyClient, { trn: trn("b"), labels: onApp("shop") });
        await writeMetadataLabels(applyClient, {
          trn: trn("c"),
          labels: onApp("w", "x", "y", "z"),
        });
      });

      const { warnings } = await collectWarnings(async () => {
        await apply(client, [deployment("supplier")]);
      });

      const suggestion = "Remove labels that tailor does not set from it to make room.";
      expect(warnings).toEqual([
        {
          type: "onAppLabelsDropped",
          message: `${label} "a" has no room for more labels, so it is not labelled for these applications: shop.`,
          suggestion,
          context: { resourceType, name: "a", applications: ["shop"] },
        },
        {
          type: "onAppLabelsDropped",
          message: `${label} "c" has no room for more labels, so it is not labelled for these applications: y, z.`,
          suggestion,
          context: { resourceType, name: "c", applications: ["y", "z"] },
        },
      ]);
    },
  );

  test("fails the one-shot apply on rejected application labels", async () => {
    mocks.applyApplication.mockResolvedValueOnce([applicationLabelRejection("supplier")]);

    await expect(
      applyDeploymentPlans(mockOperatorClient({}), [deployment("supplier")]),
    ).rejects.toMatchObject({ code: "DEPLOY_LABEL_LIMIT_EXCEEDED" });
  });

  test.each(Object.values(PLAN_MARKERS))(
    "applies the %s plan in a create-update phase and a delete phase",
    async (marker) => {
      mocks.calls.length = 0;

      await applyDeploymentPlans(mockOperatorClient({}), [deployment("supplier")]);

      const phases = mocks.calls
        .filter((call) => call.startsWith(`${marker}:supplier-${marker}:`))
        .map((call) => call.split(":")[2] ?? "");
      expect({
        createUpdate: phases.some((phase) => phase.startsWith("create-update")),
        delete: phases.some((phase) => phase.startsWith("delete")),
      }).toEqual({ createUpdate: true, delete: true });
    },
  );

  test("preflightAllTailorDB runs before any resource is applied", async () => {
    mocks.calls.length = 0;

    await preflightAllTailorDB(mockOperatorClient({}), [
      deployment("supplier"),
      deployment("buyer"),
    ]);

    expect(mocks.calls).toEqual([
      "tailordb-preflight:supplier-tailordb",
      "tailordb-preflight:buyer-tailordb",
    ]);
  });

  test("fails migration preflight before applying anything", async () => {
    mocks.calls.length = 0;
    mocks.preflightTailorDB.mockRejectedValueOnce(new Error("migration state changed"));

    await expect(
      applyDeploymentPlans(mockOperatorClient({}), [deployment("supplier")]),
    ).rejects.toThrow("migration state changed");

    // Preflight runs before anything else, so a failure leaves nothing applied --
    // not even the prerequisite resources (secretManager, staticWebsite, aiGateway,
    // idp, auth) that have no possible env/URL reference.
    expect(mocks.calls).toEqual([]);
    expect(mocks.applySecretManager).not.toHaveBeenCalled();
    expect(mocks.applyStaticWebsite).not.toHaveBeenCalled();
    expect(mocks.applyFunctionRegistry).not.toHaveBeenCalled();
    expect(mocks.applyTailorDB).not.toHaveBeenCalled();
  });

  test("flushes resource metadata once before dependent delete phases", async () => {
    mocks.calls.length = 0;
    const client = mockOperatorClient({
      getMetadata: { metadata: { labels: {} } },
      setMetadata: {},
      bulkSetMetadata: async () => {
        mocks.calls.push("metadata:bulk");
        return { results: [] };
      },
    });
    mocks.state.onApplicationApply = async (applyClient) => {
      await writeMetadataLabels(applyClient, {
        trn: "trn:v1:workspace:workspace-id:pipeline:supplier",
        labels: { "sdk-name": "supplier" },
      });
    };

    await applyDeploymentPlans(client, [deployment("supplier")]);

    expect(client.setMetadata).not.toHaveBeenCalled();
    expect(client.bulkSetMetadata).toHaveBeenCalledTimes(1);
    expect(mocks.calls.indexOf("metadata:bulk")).toBeGreaterThan(
      mocks.calls.indexOf("workflow:supplier-workflow:create-update"),
    );
    expect(mocks.calls.indexOf("metadata:bulk")).toBeLessThan(
      mocks.calls.indexOf("workflow:supplier-workflow:delete"),
    );
  });

  test("does not start dependent delete phases after a bulk metadata failure", async () => {
    mocks.calls.length = 0;
    const client = mockOperatorClient({
      getMetadata: { metadata: { labels: {} } },
      setMetadata: {},
      bulkSetMetadata: () => Promise.reject(new Error("bulk write failed")),
    });
    mocks.state.onApplicationApply = async (applyClient) => {
      await writeMetadataLabels(applyClient, {
        trn: "trn:v1:workspace:workspace-id:pipeline:supplier",
        labels: { "sdk-name": "supplier" },
      });
    };

    await expect(applyDeploymentPlans(client, [deployment("supplier")])).rejects.toThrow(
      "bulk write failed",
    );

    expect(mocks.calls).toContain("workflow:supplier-workflow:create-update");
    expect(mocks.calls).not.toContain("workflow:supplier-workflow:delete");
  });
});

describe("applyRemainingResources with a held maintenance mode", () => {
  type HoldOptions = {
    holdMaintenanceMode?: (release: MaintenanceModeRelease) => void;
  };

  test("returns held and immediate reports in deployment order", async () => {
    const timeline = new MaintenanceTimeline();
    timeline.enter("restrict", 0);
    timeline.finish(5);
    const report = timeline.report(["tailordb"]);
    const immediate = timeline.report(["buyer-db"]);
    mocks.applyTailorDB.mockImplementationOnce(
      async (_client, _result, _phase, options?: HoldOptions) => {
        options?.holdMaintenanceMode?.(async () => report);
      },
    );
    mocks.applyTailorDB.mockImplementationOnce(async () => immediate as never);

    const { maintenance } = await applyRemainingResources(mockOperatorClient({}), [
      deployment("supplier"),
      deployment("buyer"),
    ]);

    expect(maintenance).toEqual([
      { application: "supplier", ...report },
      { application: "buyer", ...immediate },
    ]);
  });

  function holdMaintenanceMode(
    onRelease: (name: string) => Promise<void> = async () => {},
    afterHold: () => void = () => {},
  ) {
    const release = vi.fn(async (_client: unknown) => {});
    mocks.applyTailorDB.mockImplementation(
      async (_client, result, phase, options?: HoldOptions) => {
        const name = (result as { marker: string }).marker;
        mocks.calls.push(`tailordb:${name}:${String(phase)}`);
        if (phase !== "create-update") return;
        options?.holdMaintenanceMode?.(async (client) => {
          mocks.calls.push(`release:${name}`);
          await release(client);
          await onRelease(name);
        });
        afterHold();
      },
    );
    return release;
  }

  afterEach(() => {
    mocks.applyTailorDB.mockReset();
    mocks.applyTailorDB.mockImplementation(async (_client, result, phase) => {
      mocks.calls.push(`tailordb:${(result as { marker: string }).marker}:${String(phase)}`);
    });
    mocks.applyExecutor.mockReset();
    mocks.recomposeApplication.mockClear();
  });

  test("asks TailorDB to hold its maintenance mode", async () => {
    mocks.calls.length = 0;

    await applyRemainingResources(mockOperatorClient({}), [deployment("supplier")]);

    expect(mocks.applyTailorDB).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ marker: "supplier-tailordb" }),
      "create-update",
      expect.objectContaining({ holdMaintenanceMode: expect.any(Function) }),
    );
  });

  test("lifts it when the TailorDB apply that held it fails afterwards", async () => {
    mocks.calls.length = 0;
    holdMaintenanceMode(undefined, () => {
      throw new Error("table deletion failed");
    });

    await expect(
      applyRemainingResources(mockOperatorClient({}), [deployment("supplier")]),
    ).rejects.toThrow("table deletion failed");

    expect(mocks.calls.at(-1)).toBe("release:supplier-tailordb");
  });

  test("lifts it once every other change of the deploy is applied", async () => {
    mocks.calls.length = 0;
    const release = holdMaintenanceMode();
    const client = mockOperatorClient({});

    await applyRemainingResources(client, [deployment("supplier"), deployment("buyer")]);

    expect(mocks.calls.slice(mocks.calls.indexOf("release:supplier-tailordb"))).toEqual([
      "release:supplier-tailordb",
      "release:buyer-tailordb",
      "recompose:supplier-application",
      "recompose:buyer-application",
    ]);
    expect(release).toHaveBeenCalledWith(client);
  });

  test("does not recompose an application whose deploy held nothing", async () => {
    mocks.calls.length = 0;

    await applyRemainingResources(mockOperatorClient({}), [deployment("supplier")]);

    expect(mocks.calls.filter((call) => call.startsWith("recompose:"))).toEqual([]);
  });

  test("lifts it before reporting a later failure", async () => {
    mocks.calls.length = 0;
    holdMaintenanceMode();
    mocks.applyExecutor.mockRejectedValueOnce(new Error("executor apply failed"));

    await expect(
      applyRemainingResources(mockOperatorClient({}), [deployment("supplier")]),
    ).rejects.toThrow("executor apply failed");

    expect(mocks.calls.at(-1)).toBe("release:supplier-tailordb");
    expect(mocks.recomposeApplication).not.toHaveBeenCalled();
  });

  test("lifts it and applies nothing after TailorDB when a later config's migration fails", async () => {
    mocks.calls.length = 0;
    mocks.applyTailorDB.mockImplementation(
      async (_client, result, phase, options?: HoldOptions) => {
        const name = (result as { marker: string }).marker;
        mocks.calls.push(`tailordb:${name}:${String(phase)}`);
        if (name === "buyer-tailordb") throw new Error("buyer migration failed");
        options?.holdMaintenanceMode?.(async () => {
          mocks.calls.push(`release:${name}`);
        });
      },
    );

    await expect(
      applyRemainingResources(mockOperatorClient({}), [
        deployment("supplier"),
        deployment("buyer"),
      ]),
    ).rejects.toThrow("buyer migration failed");

    expect(mocks.calls).toEqual([
      "function:supplier-function:create-update",
      "function:buyer-function:create-update",
      "tailordbReplication:supplier-tailordbReplication:prepare",
      "tailordbReplication:buyer-tailordbReplication:prepare",
      "tailordb:supplier-tailordb:create-update",
      "tailordb:buyer-tailordb:create-update",
      "release:supplier-tailordb",
    ]);
  });

  test("keeps the later failure when lifting it fails too", async () => {
    mocks.calls.length = 0;
    holdMaintenanceMode(async () => {
      throw new Error("release failed");
    });
    mocks.applyExecutor.mockRejectedValueOnce(new Error("executor apply failed"));
    using _logger = silenceLogger("warn");

    const { warnings } = await collectWarnings(() =>
      expect(
        applyRemainingResources(mockOperatorClient({}), [deployment("supplier")]),
      ).rejects.toThrow("executor apply failed"),
    );

    expect(warnings).toEqual([
      {
        type: "migrationRestorationFailed",
        message: "Could not lift the maintenance mode of TailorDB tables: release failed",
        context: {
          application: "supplier",
          configPath: "/supplier/tailor.config.ts",
          error: { code: "UNEXPECTED_ERROR", message: "release failed" },
        },
      },
    ]);
  });

  test("lifts every held maintenance mode when one release fails", async () => {
    mocks.calls.length = 0;
    holdMaintenanceMode(async (name) => {
      if (name === "supplier-tailordb") throw new Error("release failed");
    });

    await expect(
      applyRemainingResources(mockOperatorClient({}), [
        deployment("supplier"),
        deployment("buyer"),
      ]),
    ).rejects.toThrow("release failed");

    expect(mocks.calls.slice(-2)).toEqual(["release:supplier-tailordb", "release:buyer-tailordb"]);
  });
});
