import { create, type DescFile, type DescMessage, type MessageInitShape } from "@bufbuild/protobuf";
import { nestedTypes } from "@bufbuild/protobuf/reflect";
import { Code, ConnectError } from "@connectrpc/connect";
import { AIGatewaySchema } from "@tailor-platform/tailor-proto/aigateway_resource_pb";
import { Subgraph_ServiceType } from "@tailor-platform/tailor-proto/application_resource_pb";
import {
  AuthIDPConfig_AuthType,
  AuthIDPConfigSchema,
  AuthSCIMConfig_AuthorizationType,
  AuthSCIMConfigSchema,
  AuthSCIMResourceSchema,
  UserProfileProviderConfigSchema,
} from "@tailor-platform/tailor-proto/auth_resource_pb";
import {
  ExecutorExecutorSchema,
  ExecutorExecutorSummarySchema,
} from "@tailor-platform/tailor-proto/executor_resource_pb";
import { PipelineResolverView } from "@tailor-platform/tailor-proto/pipeline_pb";
import { PipelineResolverSchema } from "@tailor-platform/tailor-proto/pipeline_resource_pb";
import { file_tailor_v1_service } from "@tailor-platform/tailor-proto/service_pb";
import {
  type OTLPExporter,
  type OTLPExporterAuthConfigSchema,
  OTLPExporterSchema,
} from "@tailor-platform/tailor-proto/telemetryrouter_resource_pb";
import { describe, expect, test } from "vitest";
import { mockOperatorClient, withOperatorClientMocks } from "#/cli/test-helpers/operator-client";
import { omitUndefined } from "#/utils/omit-undefined";
import { deployApplicationOf } from "./deploy-application";
import { applicationOwner } from "./label";
import { dropCrossDeploymentManagedDeletes } from "./managed-resources";
import { protectedResources } from "./protection-label";
import { assertResourcesNotInUse } from "./resources-in-use";
import { emptyPlanResults } from "./test-helpers/plan-results";
import type { OperatorClient } from "#/cli/platform/client";
import type { Application } from "#/cli/services/application";
import type { PlanResults, PlannedDeployment } from "./apply-phases";

type ApplicationShape = {
  name: string;
  subgraphs?: Application["subgraphs"];
  authServices?: Array<{ config: { name: string } }>;
  config?: { auth: { name: string; external: true } };
};

type WorkspaceApplication = {
  name: string;
  authNamespace?: string;
  authIdpConfigName?: string;
  subgraphs?: Array<{ serviceType: Subgraph_ServiceType; serviceNamespace: string }>;
};

function exporterClient(exporters: OTLPExporter[]) {
  return mockOperatorClient({
    listOTLPExporters: { otlpExporters: exporters, nextPageToken: "" },
  });
}

function check(
  deployments: PlannedDeployment[],
  command: "deploy" | "remove",
  client: OperatorClient = exporterClient([]),
  labelledPaths: string[] = [],
) {
  return assertResourcesNotInUse({
    deployments,
    command,
    protection: protectedResources(labelledPaths.map((path) => `trn:v1:workspace:ws:${path}`)),
    client,
    workspaceId: "ws",
  });
}

function deployment(
  application: ApplicationShape,
  results: PlanResults,
  kept: PlannedDeployment["kept"] = [],
) {
  const full = {
    subgraphs: [],
    authServices: [],
    config: {},
    ...application,
  } as unknown as Application;
  return {
    owner: applicationOwner(full),
    application: full,
    applications: [deployApplicationOf(full)],
    kept,
    ...results,
  } as unknown as PlannedDeployment;
}

function ownerDeleting(authNamespace: string, results = emptyPlanResults()) {
  results.auth.changeSet.service.deletes.push({ name: authNamespace, request: {} });
  return results;
}

function referencingExternally(authNamespace: string): ApplicationShape {
  return { name: "portal", config: { auth: { name: authNamespace, external: true } } };
}

function plannedApplication(
  name: string,
  request: Pick<WorkspaceApplication, "authNamespace" | "authIdpConfigName"> = {},
) {
  const results = emptyPlanResults();
  results.app.unchanged.push({ name, request } as never);
  return results;
}

function withWorkspaceApplications(results: PlanResults, applications: WorkspaceApplication[]) {
  results.app.existingApplications = applications.map((application) => ({
    authNamespace: "",
    subgraphs: [],
    ...application,
  })) as never;
  return results;
}

const SUBGRAPH_SERVICES = [
  {
    label: "TailorDB namespace",
    resourceType: "tailordb.service",
    configType: "tailordb" as const,
    serviceType: Subgraph_ServiceType.TAILORDB,
    deletesOf: (results: PlanResults) => results.tailorDB.changeSet.service.deletes,
  },
  {
    label: "Resolver namespace",
    resourceType: "pipeline.service",
    configType: "pipeline" as const,
    serviceType: Subgraph_ServiceType.PIPELINE,
    deletesOf: (results: PlanResults) => results.pipeline.changeSet.service.deletes,
  },
  {
    label: "IdP service",
    resourceType: "idp.service",
    configType: "idp" as const,
    serviceType: Subgraph_ServiceType.IDP,
    deletesOf: (results: PlanResults) => results.idp.changeSet.service.deletes,
  },
];

describe("assertResourcesNotInUse", () => {
  test("rejects a deleted Auth service that an application outside the run still uses", async () => {
    const owner = withWorkspaceApplications(ownerDeleting("shared-auth"), [
      { name: "portal", authNamespace: "shared-auth" },
    ]);

    await expect(check([deployment({ name: "core" }, owner)], "deploy")).rejects.toThrow(
      expect.objectContaining({
        code: "SERVICE_IN_USE",
        message:
          'Auth service "shared-auth" cannot be deleted: application "portal" still uses it.',
        suggestion: expect.stringContaining("first or in the same run"),
        context: {
          uses: [{ resourceType: "auth.service", name: "shared-auth", application: "portal" }],
        },
      }),
    );
  });

  test("reports each application that uses a deleted Auth service once", async () => {
    const workspaceApplications = [
      { name: "portal", authNamespace: "shared-auth" },
      { name: "admin", authNamespace: "shared-auth" },
    ];
    const owner = withWorkspaceApplications(ownerDeleting("shared-auth"), workspaceApplications);
    const peer = withWorkspaceApplications(emptyPlanResults(), workspaceApplications);

    await expect(
      check([deployment({ name: "core" }, owner), deployment({ name: "billing" }, peer)], "deploy"),
    ).rejects.toThrow(
      expect.objectContaining({
        message: [
          'Auth service "shared-auth" cannot be deleted: application "portal" still uses it.',
          'Auth service "shared-auth" cannot be deleted: application "admin" still uses it.',
        ].join("\n"),
      }),
    );
  });

  test("rejects a deleted Auth service that another config in the run still references", async () => {
    await expect(
      check(
        [
          deployment({ name: "core" }, ownerDeleting("shared-auth")),
          deployment(referencingExternally("shared-auth"), plannedApplication("portal")),
        ],
        "deploy",
      ),
    ).rejects.toThrow(
      expect.objectContaining({
        code: "SERVICE_IN_USE",
        message: expect.stringContaining('application "portal"'),
      }),
    );
  });

  test("names each application of a config that still uses a deleted Auth service", async () => {
    const results = plannedApplication("shop");
    results.app.unchanged.push({ name: "backoffice", request: {} } as never);
    const twoApplications = {
      ...deployment({ name: "shop" }, results),
      applications: [
        { name: "shop", subgraphs: [], authNamespace: undefined, settings: {} },
        { name: "backoffice", subgraphs: [], authNamespace: "shared-auth", settings: {} },
      ],
    };

    await expect(
      check(
        [deployment({ name: "core" }, ownerDeleting("shared-auth")), twoApplications],
        "deploy",
      ),
    ).rejects.toThrow(
      expect.objectContaining({
        code: "SERVICE_IN_USE",
        context: {
          uses: [{ resourceType: "auth.service", name: "shared-auth", application: "backoffice" }],
        },
      }),
    );
  });

  test("accepts an application of the run that no longer references the deleted Auth service", async () => {
    const owner = withWorkspaceApplications(ownerDeleting("shared-auth"), [
      { name: "core", authNamespace: "shared-auth" },
      { name: "portal", authNamespace: "shared-auth" },
    ]);
    owner.app.updates.push({ name: "core", request: {} } as never);

    await expect(
      check(
        [
          deployment({ name: "core" }, owner),
          deployment({ name: "portal" }, plannedApplication("portal")),
        ],
        "deploy",
      ),
    ).resolves.toBeUndefined();
  });

  test("rejects an application of the run whose gateway the plan does not rewrite", async () => {
    const owner = withWorkspaceApplications(ownerDeleting("shared-auth"), [
      { name: "portal", authNamespace: "shared-auth" },
    ]);

    await expect(
      check(
        [deployment({ name: "core" }, owner), deployment({ name: "portal" }, emptyPlanResults())],
        "deploy",
      ),
    ).rejects.toThrow(expect.objectContaining({ code: "SERVICE_IN_USE" }));
  });

  test("accepts an application that the run deletes", async () => {
    const owner = withWorkspaceApplications(ownerDeleting("shared-auth"), [
      { name: "legacy", authNamespace: "shared-auth" },
    ]);
    owner.app.deletes.push({ name: "legacy", request: {} });

    await expect(check([deployment({ name: "core" }, owner)], "deploy")).resolves.toBeUndefined();
  });

  test("accepts a deleted Auth service that no application uses", async () => {
    const owner = withWorkspaceApplications(ownerDeleting("shared-auth"), [
      { name: "portal", authNamespace: "other-auth" },
    ]);

    await expect(check([deployment({ name: "core" }, owner)], "deploy")).resolves.toBeUndefined();
  });

  test("accepts an application that another config in the run defines the Auth service for again", async () => {
    const previousOwner = ownerDeleting("shared-auth");
    const nextOwner = emptyPlanResults();
    nextOwner.auth.changeSet.service.updates.push({ name: "shared-auth" } as never);
    const deployments = [
      deployment({ name: "previous" }, previousOwner),
      deployment({ name: "next" }, nextOwner),
      deployment(referencingExternally("shared-auth"), plannedApplication("portal")),
    ];

    dropCrossDeploymentManagedDeletes(deployments);

    await expect(check(deployments, "deploy")).resolves.toBeUndefined();
  });

  test("ignores applications when the run deletes no service", async () => {
    const owner = withWorkspaceApplications(emptyPlanResults(), [
      {
        name: "portal",
        authNamespace: "shared-auth",
        subgraphs: [{ serviceType: Subgraph_ServiceType.TAILORDB, serviceNamespace: "main" }],
      },
    ]);

    await expect(check([deployment({ name: "core" }, owner)], "deploy")).resolves.toBeUndefined();
  });

  test.each(SUBGRAPH_SERVICES)(
    "rejects a deleted $label that an application outside the run lists as a subgraph",
    async ({ label, resourceType, serviceType, deletesOf }) => {
      const owner = withWorkspaceApplications(emptyPlanResults(), [
        { name: "viewer", subgraphs: [{ serviceType, serviceNamespace: "shared" }] },
      ]);
      deletesOf(owner).push({ name: "shared" } as never);

      await expect(check([deployment({ name: "owner" }, owner)], "remove")).rejects.toThrow(
        expect.objectContaining({
          code: "SERVICE_IN_USE",
          message: `${label} "shared" cannot be deleted: application "viewer" still uses it.`,
          context: { uses: [{ resourceType, name: "shared", application: "viewer" }] },
        }),
      );
    },
  );

  test.each(SUBGRAPH_SERVICES)(
    "rejects a deleted $label that another config in the run references",
    async ({ label, configType, deletesOf }) => {
      const owner = emptyPlanResults();
      deletesOf(owner).push({ name: "shared" } as never);

      await expect(
        check(
          [
            deployment({ name: "owner" }, owner),
            deployment(
              {
                name: "viewer",
                subgraphs: [
                  { Type: "auth", Name: "shared" },
                  { Type: configType, Name: "shared" },
                ],
              },
              plannedApplication("viewer"),
            ),
          ],
          "deploy",
        ),
      ).rejects.toThrow(
        expect.objectContaining({
          message: `${label} "shared" cannot be deleted: application "viewer" still uses it.`,
        }),
      );
    },
  );

  test.each(SUBGRAPH_SERVICES)(
    "accepts an application of the run whose config no longer lists the deleted $label",
    async ({ serviceType, deletesOf }) => {
      const owner = withWorkspaceApplications(emptyPlanResults(), [
        { name: "viewer", subgraphs: [{ serviceType, serviceNamespace: "shared" }] },
      ]);
      deletesOf(owner).push({ name: "shared" } as never);

      await expect(
        check(
          [
            deployment({ name: "owner" }, owner),
            deployment({ name: "viewer" }, plannedApplication("viewer")),
          ],
          "deploy",
        ),
      ).resolves.toBeUndefined();
    },
  );

  test.each(SUBGRAPH_SERVICES)(
    "rejects an application of the run whose gateway keeps listing the deleted $label",
    async ({ serviceType, deletesOf }) => {
      const owner = withWorkspaceApplications(emptyPlanResults(), [
        { name: "viewer", subgraphs: [{ serviceType, serviceNamespace: "shared" }] },
      ]);
      deletesOf(owner).push({ name: "shared" } as never);

      await expect(
        check(
          [
            deployment({ name: "owner" }, owner),
            deployment({ name: "viewer" }, emptyPlanResults()),
          ],
          "deploy",
        ),
      ).rejects.toThrow(expect.objectContaining({ code: "SERVICE_IN_USE" }));
    },
  );

  test.each(SUBGRAPH_SERVICES)(
    "accepts a deleted $label that only an application the run deletes lists",
    async ({ serviceType, deletesOf }) => {
      const owner = withWorkspaceApplications(emptyPlanResults(), [
        { name: "owner", subgraphs: [{ serviceType, serviceNamespace: "shared" }] },
      ]);
      owner.app.deletes.push({ name: "owner", request: {} });
      deletesOf(owner).push({ name: "shared" } as never);

      await expect(
        check([deployment({ name: "owner" }, owner)], "remove"),
      ).resolves.toBeUndefined();
    },
  );

  test("reports every deleted service an application uses in one error", async () => {
    const owner = withWorkspaceApplications(ownerDeleting("shared-auth"), [
      {
        name: "viewer",
        authNamespace: "shared-auth",
        subgraphs: [{ serviceType: Subgraph_ServiceType.TAILORDB, serviceNamespace: "main" }],
      },
    ]);
    owner.tailorDB.changeSet.service.deletes.push({ name: "main" } as never);

    await expect(check([deployment({ name: "owner" }, owner)], "remove")).rejects.toThrow(
      expect.objectContaining({
        message: [
          'Auth service "shared-auth" cannot be deleted: application "viewer" still uses it.',
          'TailorDB namespace "main" cannot be deleted: application "viewer" still uses it.',
        ].join("\n"),
        suggestion:
          "Remove the applications that use each listed resource, or deploy them so that they stop using it, then run remove again.",
      }),
    );
  });

  test("matches a use only against deleted services of the same kind", async () => {
    const owner = withWorkspaceApplications(ownerDeleting("shared-auth"), [
      {
        name: "viewer",
        authNamespace: "shared-auth",
        subgraphs: [
          { serviceType: Subgraph_ServiceType.AUTH, serviceNamespace: "shared-auth" },
          { serviceType: Subgraph_ServiceType.IDP, serviceNamespace: "main" },
          { serviceType: Subgraph_ServiceType.PIPELINE, serviceNamespace: "main" },
        ],
      },
    ]);
    owner.tailorDB.changeSet.service.deletes.push({ name: "main" } as never);

    await expect(check([deployment({ name: "owner" }, owner)], "remove")).rejects.toThrow(
      expect.objectContaining({
        message:
          'Auth service "shared-auth" cannot be deleted: application "viewer" still uses it.',
      }),
    );
  });
});

function deletingCoreConfig(results = emptyPlanResults()) {
  results.auth.changeSet.idpConfig.deletes.push({
    name: "core-config",
    request: { workspaceId: "ws", namespaceName: "core-auth", name: "core-config" },
  });
  return results;
}

const CORE_CONFIG = 'IdP config "core-config" of Auth service "core-auth"';

const DEPLOY_SUGGESTION =
  "Keep each listed resource in the config that defines it, or deploy the applications that use it so that they stop using it, first or in the same run.";

const IDP_CONFIG_SUGGESTION =
  "An application that references an Auth service as external authenticates with the IdP config that the Auth service's idProvider names, and switches to a renamed one only in a deploy that also includes the config defining that Auth service, so deploy them together or keep the idProvider name.";

const PORTAL_ON_CORE_CONFIG = {
  name: "portal",
  authNamespace: "core-auth",
  authIdpConfigName: "core-config",
};

const CORE_CONFIG_USE = {
  resourceType: "auth.idp_config",
  namespace: "core-auth",
  name: "core-config",
};

describe("assertResourcesNotInUse for the IdP configs that applications authenticate with", () => {
  test("rejects a deleted IdP config that an application outside the run authenticates with", async () => {
    const owner = withWorkspaceApplications(deletingCoreConfig(), [PORTAL_ON_CORE_CONFIG]);

    await expect(check([deployment({ name: "core" }, owner)], "deploy")).rejects.toThrow(
      expect.objectContaining({
        code: "SERVICE_IN_USE",
        message: `${CORE_CONFIG} cannot be deleted: application "portal" still uses it.`,
        suggestion: IDP_CONFIG_SUGGESTION,
        context: { uses: [{ ...CORE_CONFIG_USE, application: "portal" }] },
      }),
    );
  });

  test("adds the general suggestion when another deleted resource is also in use", async () => {
    const owner = withWorkspaceApplications(deletingCoreConfig(ownerDeleting("billing-auth")), [
      PORTAL_ON_CORE_CONFIG,
      { name: "billing", authNamespace: "billing-auth" },
    ]);

    await expect(check([deployment({ name: "core" }, owner)], "deploy")).rejects.toThrow(
      expect.objectContaining({
        suggestion: [DEPLOY_SUGGESTION, IDP_CONFIG_SUGGESTION].join(" "),
      }),
    );
  });

  test("gives only the remove suggestion when remove deletes the IdP config", async () => {
    const owner = withWorkspaceApplications(deletingCoreConfig(), [PORTAL_ON_CORE_CONFIG]);

    await expect(check([deployment({ name: "core" }, owner)], "remove")).rejects.toThrow(
      expect.objectContaining({
        suggestion:
          "Remove the applications that use each listed resource, or deploy them so that they stop using it, then run remove again.",
      }),
    );
  });

  test("rejects a deleted IdP config that an application of the run still names", async () => {
    await expect(
      check(
        [
          deployment({ name: "core" }, deletingCoreConfig(ownerDeleting("core-auth"))),
          deployment(
            referencingExternally("core-auth"),
            plannedApplication("portal", {
              authNamespace: "core-auth",
              authIdpConfigName: "core-config",
            }),
          ),
        ],
        "deploy",
      ),
    ).rejects.toThrow(
      expect.objectContaining({
        message: [
          'Auth service "core-auth" cannot be deleted: application "portal" still uses it.',
          `${CORE_CONFIG} cannot be deleted: application "portal" still uses it.`,
        ].join("\n"),
        suggestion: DEPLOY_SUGGESTION,
      }),
    );
  });

  test("accepts an application of the run that switches to the renamed IdP config", async () => {
    const owner = withWorkspaceApplications(deletingCoreConfig(), [PORTAL_ON_CORE_CONFIG]);

    await expect(
      check(
        [
          deployment({ name: "core" }, owner),
          deployment(
            referencingExternally("core-auth"),
            plannedApplication("portal", {
              authNamespace: "core-auth",
              authIdpConfigName: "core-config-v2",
            }),
          ),
        ],
        "deploy",
      ),
    ).resolves.toBeUndefined();
  });
});

type ExecutorInit = MessageInitShape<typeof ExecutorExecutorSchema>;

type EventConfig = Extract<
  NonNullable<NonNullable<ExecutorInit["triggerConfig"]>["config"]>,
  { case: "event" }
>["value"]["typedConfig"];

const INVOKER = { namespace: "core-auth", machineUserName: "admin" };

const FUNCTION_TARGET: ExecutorInit["targetConfig"] = {
  config: { case: "function", value: { invoker: INVOKER } },
};

const ADMIN = 'Machine user "admin" of Auth service "core-auth"';

const ADMIN_USE = { resourceType: "auth.machine_user", namespace: "core-auth", name: "admin" };

function eventTrigger(typedConfig: EventConfig): ExecutorInit["triggerConfig"] {
  return { config: { case: "event", value: omitUndefined({ typedConfig }) } };
}

type ListedExecutor = Pick<ExecutorInit, "name" | "disabled" | "triggerConfig">;

function withWorkspaceExecutor(
  results: PlanResults,
  executor: ListedExecutor,
  application?: string,
) {
  const { name, disabled, triggerConfig } = executor;
  results.executor.existingExecutors[name!] = {
    resource: create(
      ExecutorExecutorSummarySchema,
      omitUndefined({ name, disabled, triggerConfig }),
    ),
    allLabels: application ? { "sdk-name": application } : {},
  };
  return results;
}

function executorClient(...executors: ExecutorInit[]) {
  return mockOperatorClient({
    listOTLPExporters: { otlpExporters: [], nextPageToken: "" },
    getExecutorExecutor: async (request) => ({
      executor: foundOrThrow(executors.find(({ name }) => name === request.name)),
    }),
  });
}

function withWorkspaceGateway(results: PlanResults) {
  results.aiGateway.existingGateways = {
    chat: {
      resource: create(AIGatewaySchema, { name: "chat", authNamespace: "core-auth" }),
      allLabels: { "sdk-name": "viewer" },
    },
  };
  return results;
}

function deletingAdmin(results = emptyPlanResults()) {
  results.auth.changeSet.machineUser.deletes.push({
    name: "admin",
    request: { workspaceId: "ws", authNamespace: "core-auth", name: "admin" },
  });
  return results;
}

function deletingOrderFlow(results: PlanResults) {
  results.workflow.changeSet.deletes.push({
    name: "order-flow",
    workspaceId: "ws",
    workflowId: "id",
    usedJobNames: [],
  });
}

function deletingOrderTable(results: PlanResults) {
  results.tailorDB.changeSet.type.deletes.push({
    name: "Order",
    request: { workspaceId: "ws", namespaceName: "main", tailordbTypeName: "Order" },
  });
}

function deletingCoreApplication(results: PlanResults) {
  results.app.deletes.push({ name: "core", request: {} });
}

const API_KEY = { vaultName: "shared", secretKey: "api-key" };

const API_KEY_LABEL = 'Secret "api-key" in vault "shared"';

const API_KEY_USE = { resourceType: "secret.secret", namespace: "shared", name: "api-key" };

function deletingApiKey(results = emptyPlanResults()) {
  results.secretManager.secretChangeSet.deletes.push({
    name: "shared/api-key",
    secretName: "api-key",
    workspaceId: "ws",
    vaultName: "shared",
  });
  return results;
}

function resolverInvoking(name: string) {
  return create(PipelineResolverSchema, { name, pipelines: [{ name: "step", invoker: INVOKER }] });
}

const UNMANAGED_SUGGESTION =
  "An OTLP exporter, or an executor, resolver, AI gateway, or Auth service listed without an application, is not deployed by the SDK, so change or delete it outside the SDK.";

function inUse(message: unknown, uses?: unknown[]) {
  return expect.objectContaining({
    code: "SERVICE_IN_USE",
    message,
    ...(uses ? { context: { uses } } : {}),
  });
}

const EXECUTOR_USES: Array<{
  label: string;
  field?: string;
  deletes: (results: PlanResults) => void;
  executor: ExecutorInit;
  resource: string;
  use: { resourceType: string; namespace?: string; name: string };
}> = [
  {
    label: "machine user that a function target runs as",
    field: "tailor.v1.ExecutorTargetFunctionConfig.invoker",
    deletes: deletingAdmin,
    executor: { targetConfig: FUNCTION_TARGET },
    resource: ADMIN,
    use: ADMIN_USE,
  },
  {
    label: "machine user that a disabled graphql target runs as",
    field: "tailor.v1.ExecutorTargetTailorGraphqlConfig.invoker",
    deletes: deletingAdmin,
    executor: {
      disabled: true,
      targetConfig: { config: { case: "tailorGraphql", value: { invoker: INVOKER } } },
    },
    resource: ADMIN,
    use: ADMIN_USE,
  },
  {
    label: "machine user that a workflow target runs as",
    field: "tailor.v1.ExecutorTargetWorkflowConfig.invoker",
    deletes: deletingAdmin,
    executor: {
      targetConfig: {
        config: { case: "workflow", value: { workflowName: "sync", invoker: INVOKER } },
      },
    },
    resource: ADMIN,
    use: ADMIN_USE,
  },
  {
    label: "workflow that an execution trigger names",
    deletes: deletingOrderFlow,
    executor: omitUndefined({
      triggerConfig: eventTrigger({ case: "workflow", value: { workflowName: "order-flow" } }),
    }),
    resource: 'Workflow "order-flow"',
    use: { resourceType: "workflow", name: "order-flow" },
  },
  {
    label: "workflow that a workflow target starts",
    deletes: deletingOrderFlow,
    executor: {
      targetConfig: { config: { case: "workflow", value: { workflowName: "order-flow" } } },
    },
    resource: 'Workflow "order-flow"',
    use: { resourceType: "workflow", name: "order-flow" },
  },
  {
    label: "TailorDB table that a record trigger names",
    deletes: deletingOrderTable,
    executor: omitUndefined({
      triggerConfig: eventTrigger({
        case: "tailordb",
        value: { namespaceName: "main", typeName: "Order" },
      }),
    }),
    resource: 'TailorDB table "Order" in namespace "main"',
    use: { resourceType: "tailordb.type", namespace: "main", name: "Order" },
  },
  {
    label: "resolver that a resolver trigger names",
    deletes: (results) =>
      results.pipeline.changeSet.resolver.deletes.push({
        name: "createOrder",
        request: { workspaceId: "ws", namespaceName: "main", resolverName: "createOrder" },
      }),
    executor: omitUndefined({
      triggerConfig: eventTrigger({
        case: "pipeline",
        value: { namespaceName: "main", resolverName: "createOrder" },
      }),
    }),
    resource: 'Resolver "createOrder" in namespace "main"',
    use: { resourceType: "pipeline.resolver", namespace: "main", name: "createOrder" },
  },
  {
    label: "IdP that an IdP user trigger names",
    deletes: (results) =>
      results.idp.changeSet.service.deletes.push({ name: "main-idp", request: {} }),
    executor: omitUndefined({
      triggerConfig: eventTrigger({ case: "idp", value: { namespaceName: "main-idp" } }),
    }),
    resource: 'IdP service "main-idp"',
    use: { resourceType: "idp.service", name: "main-idp" },
  },
  {
    label: "Auth service that an access token trigger names",
    deletes: (results) => ownerDeleting("core-auth", results),
    executor: omitUndefined({
      triggerConfig: eventTrigger({ case: "auth", value: { namespaceName: "core-auth" } }),
    }),
    resource: 'Auth service "core-auth"',
    use: { resourceType: "auth.service", name: "core-auth" },
  },
  {
    label: "application that a graphql target queries",
    field: "tailor.v1.ExecutorTargetTailorGraphqlConfig.app_name",
    deletes: deletingCoreApplication,
    executor: {
      targetConfig: { config: { case: "tailorGraphql", value: { appName: "core" } } },
    },
    resource: 'Application "core"',
    use: { resourceType: "application", name: "core" },
  },
  {
    label: "secret that a webhook header sends",
    field: "tailor.v1.ExecutorTargetWebhookHeader.secret_value",
    deletes: deletingApiKey,
    executor: {
      targetConfig: {
        config: {
          case: "webhook",
          value: {
            headers: [
              { key: "X-Source", value: { case: "rawValue", value: "portal" } },
              { key: "Authorization", value: { case: "secretValue", value: API_KEY } },
            ],
          },
        },
      },
    },
    resource: API_KEY_LABEL,
    use: API_KEY_USE,
  },
  {
    label: "secret that a webhook target signs with",
    field: "tailor.v1.ExecutorWebhookConfig.secret",
    deletes: deletingApiKey,
    executor: {
      targetConfig: { config: { case: "webhook", value: { secret: API_KEY } } },
    },
    resource: API_KEY_LABEL,
    use: API_KEY_USE,
  },
];

describe("assertResourcesNotInUse for executors, resolvers, and AI gateways", () => {
  test.each(EXECUTOR_USES)(
    "rejects a deleted $label in an executor outside the run",
    async ({ deletes, executor, resource, use }) => {
      const notify = { name: "notify", ...executor };
      const owner = withWorkspaceExecutor(emptyPlanResults(), notify, "portal");
      deletes(owner);

      await expect(
        check([deployment({ name: "core" }, owner)], "deploy", executorClient(notify)),
      ).rejects.toThrow(
        inUse(
          `${resource} cannot be deleted: executor "notify" of application "portal" still uses it.`,
          [{ ...use, application: "portal", usedBy: { resourceType: "executor", name: "notify" } }],
        ),
      );
    },
  );

  test("rejects a deleted secret that an unchanged executor of the run and an executor outside it send", async () => {
    const targetConfig: ExecutorInit["targetConfig"] = {
      config: { case: "webhook", value: { secret: API_KEY } },
    };
    const ping = { name: "ping", targetConfig };
    const forward = { name: "forward", targetConfig };
    const owner = deletingApiKey();
    withWorkspaceExecutor(owner, ping, "core");
    withWorkspaceExecutor(owner, forward, "portal");
    owner.executor.existingExecutorDetails = new Map([
      ["ping", create(ExecutorExecutorSchema, ping)],
    ]);
    const client = executorClient(forward);

    await expect(check([deployment({ name: "core" }, owner)], "deploy", client)).rejects.toThrow(
      inUse(
        [
          `${API_KEY_LABEL} cannot be deleted: executor "ping" of application "core" still uses it.`,
          `${API_KEY_LABEL} cannot be deleted: executor "forward" of application "portal" still uses it.`,
        ].join("\n"),
      ),
    );
    expect(client.getExecutorExecutor).toHaveBeenCalledExactlyOnceWith({
      workspaceId: "ws",
      name: "forward",
    });
  });

  test("rejects a deleted table that an executor's trigger names, even when the executor is gone by the time its operation is read", async () => {
    const owner = deletingAdmin();
    deletingOrderTable(owner);
    withWorkspaceExecutor(
      owner,
      omitUndefined({
        name: "notify",
        triggerConfig: eventTrigger({
          case: "tailordb",
          value: { namespaceName: "main", typeName: "Order" },
        }),
      }),
      "portal",
    );

    await expect(
      check([deployment({ name: "core" }, owner)], "deploy", executorClient()),
    ).rejects.toThrow(
      inUse(
        'TailorDB table "Order" in namespace "main" cannot be deleted: executor "notify" of application "portal" still uses it.',
      ),
    );
  });

  test("names no application for an executor that no application manages", async () => {
    const notify = { name: "notify", targetConfig: FUNCTION_TARGET };
    const owner = withWorkspaceExecutor(deletingAdmin(), notify);

    await expect(
      check([deployment({ name: "core" }, owner)], "deploy", executorClient(notify)),
    ).rejects.toThrow(
      expect.objectContaining({
        message: `${ADMIN} cannot be deleted: executor "notify" still uses it.`,
        suggestion: expect.stringContaining("outside the SDK"),
        context: { uses: [{ ...ADMIN_USE, usedBy: { resourceType: "executor", name: "notify" } }] },
      }),
    );
  });

  test("names the workspace config as the owner of an executor that it deploys", async () => {
    const results = deletingAdmin();
    results.executor.existingExecutors.notify = {
      resource: create(ExecutorExecutorSummarySchema, { name: "notify" }),
      allLabels: { "sdk-managed": "workspace" },
    };
    const client = executorClient({ name: "notify", targetConfig: FUNCTION_TARGET });

    await expect(check([deployment({ name: "core" }, results)], "deploy", client)).rejects.toThrow(
      expect.objectContaining({
        message: `${ADMIN} cannot be deleted: executor "notify" of the workspace config still uses it.`,
        suggestion: expect.not.stringContaining("outside the SDK"),
        context: {
          uses: [
            { ...ADMIN_USE, workspace: true, usedBy: { resourceType: "executor", name: "notify" } },
          ],
        },
      }),
    );
    await expect(check([deployment({ name: "core" }, results)], "deploy", client)).rejects.toThrow(
      expect.objectContaining({
        suggestion: expect.stringContaining("remove its reference to the resource there"),
      }),
    );
  });

  test("names the workspace config as the owner of an executor it plans", async () => {
    const results = deletingAdmin();
    results.executor.changeSet.creates.push({
      name: "notify",
      request: { workspaceId: "ws", executor: { name: "notify", targetConfig: FUNCTION_TARGET } },
      metaRequest: { trn: "trn" },
    });

    await expect(
      check([{ ...deployment({ name: "core" }, results), owner: { kind: "workspace" } }], "deploy"),
    ).rejects.toThrow(
      expect.objectContaining({
        message: `${ADMIN} cannot be deleted: executor "notify" of the workspace config still uses it.`,
      }),
    );
  });

  test("rejects an executor and an AI gateway of the run whose planned versions use deleted resources", async () => {
    const portal = emptyPlanResults();
    portal.executor.changeSet.creates.push({
      name: "notify",
      request: {
        workspaceId: "ws",
        executor: omitUndefined({
          name: "notify",
          triggerConfig: eventTrigger({
            case: "tailordb",
            value: { namespaceName: "main", typeName: "Order" },
          }),
          targetConfig: FUNCTION_TARGET,
        }),
      },
      metaRequest: { trn: "trn" },
    });
    portal.aiGateway.changeSet.creates.push({
      name: "chat",
      request: { workspaceId: "ws", aigatewayName: "chat", authNamespace: "core-auth", cors: [] },
      metaRequest: { trn: "trn" },
    });

    const core = deletingAdmin(ownerDeleting("core-auth"));
    deletingOrderTable(core);

    await expect(
      check([deployment({ name: "core" }, core), deployment({ name: "portal" }, portal)], "deploy"),
    ).rejects.toThrow(
      inUse(
        [
          'TailorDB table "Order" in namespace "main" cannot be deleted: executor "notify" of application "portal" still uses it.',
          `${ADMIN} cannot be deleted: executor "notify" of application "portal" still uses it.`,
          'Auth service "core-auth" cannot be deleted: AI gateway "chat" of application "portal" still uses it.',
        ].join("\n"),
      ),
    );
  });

  describe("for an application that an executor of its own config targets", () => {
    const CORE_QUERY: ExecutorInit["targetConfig"] = {
      config: { case: "tailorGraphql", value: { appName: "core" } },
    };
    const OWN_APPLICATION_SUGGESTION =
      "An application that an executor in its own config still targets is deleted because that config no longer defines or references a TailorDB namespace, resolver namespace, IdP, or Auth service, so add one of them back to that config or remove that executor from it.";

    function coreQueriedBySelf() {
      const core = emptyPlanResults();
      deletingCoreApplication(core);
      core.executor.changeSet.creates.push({
        name: "self-query",
        request: {
          workspaceId: "ws",
          executor: omitUndefined({ name: "self-query", targetConfig: CORE_QUERY }),
        },
        metaRequest: { trn: "trn" },
      });
      return core;
    }

    test("suggests only restoring a service or removing the executor when that executor is the only user", async () => {
      await expect(
        check([deployment({ name: "core" }, coreQueriedBySelf())], "deploy"),
      ).rejects.toThrow(
        expect.objectContaining({
          message:
            'Application "core" cannot be deleted: executor "self-query" of application "core" still uses it.',
          suggestion: OWN_APPLICATION_SUGGESTION,
        }),
      );
    });

    test("adds the suggestions for other applications and unmanaged executors that also use it", async () => {
      const core = coreQueriedBySelf();
      const notify = { name: "notify", targetConfig: CORE_QUERY };
      const legacy = { name: "legacy", targetConfig: CORE_QUERY };
      withWorkspaceExecutor(core, notify, "portal");
      withWorkspaceExecutor(core, legacy);

      await expect(
        check([deployment({ name: "core" }, core)], "deploy", executorClient(notify, legacy)),
      ).rejects.toThrow(
        expect.objectContaining({
          suggestion: [DEPLOY_SUGGESTION, OWN_APPLICATION_SUGGESTION, UNMANAGED_SUGGESTION].join(
            " ",
          ),
        }),
      );
    });

    test("keeps the deploy suggestion when an application uses a deleted service of its own name", async () => {
      const owner = withWorkspaceApplications(ownerDeleting("portal"), [
        { name: "portal", authNamespace: "portal" },
      ]);

      await expect(check([deployment({ name: "core" }, owner)], "deploy")).rejects.toThrow(
        expect.objectContaining({ suggestion: DEPLOY_SUGGESTION }),
      );
    });

    test("keeps the remove suggestion when an executor labelled with the removed application remains beside an unmanaged one", async () => {
      const core = emptyPlanResults();
      deletingCoreApplication(core);
      const selfQuery = { name: "self-query", targetConfig: CORE_QUERY };
      const legacy = { name: "legacy", targetConfig: CORE_QUERY };
      withWorkspaceExecutor(core, selfQuery, "core");
      withWorkspaceExecutor(core, legacy);

      await expect(
        check([deployment({ name: "core" }, core)], "remove", executorClient(selfQuery, legacy)),
      ).rejects.toThrow(
        expect.objectContaining({
          suggestion: [
            "Remove the applications that use each listed resource, or deploy them so that they stop using it, then run remove again.",
            UNMANAGED_SUGGESTION,
          ].join(" "),
        }),
      );
    });
  });

  test("rejects a deleted Auth service that an AI gateway outside the run uses", async () => {
    const owner = withWorkspaceGateway(ownerDeleting("core-auth"));

    await expect(check([deployment({ name: "core" }, owner)], "remove")).rejects.toThrow(
      inUse(
        'Auth service "core-auth" cannot be deleted: AI gateway "chat" of application "viewer" still uses it.',
        [
          {
            resourceType: "auth.service",
            name: "core-auth",
            application: "viewer",
            usedBy: { resourceType: "aigateway", name: "chat" },
          },
        ],
      ),
    );
  });

  test("accepts a record trigger on a table the plan deletes and creates again", async () => {
    const owner = withWorkspaceExecutor(
      emptyPlanResults(),
      omitUndefined({
        name: "notify",
        triggerConfig: eventTrigger({
          case: "tailordb",
          value: { namespaceName: "main", typeName: "Order" },
        }),
      }),
      "portal",
    );
    deletingOrderTable(owner);
    owner.tailorDB.changeSet.type.creates.push({
      name: "Order",
      request: { workspaceId: "ws", namespaceName: "main", tailordbType: { name: "Order" } },
    } as never);

    await expect(check([deployment({ name: "core" }, owner)], "deploy")).resolves.toBeUndefined();
  });

  test("accepts uses that the run deletes or rewrites, an executor that is gone by the time its operation is read, and a table of another namespace", async () => {
    const owner = withWorkspaceGateway(deletingAdmin(ownerDeleting("core-auth")));
    deletingOrderTable(owner);
    deletingCoreApplication(owner);
    deletingApiKey(owner);
    const notify: ExecutorInit = {
      name: "notify",
      targetConfig: {
        config: { case: "tailorGraphql", value: { appName: "core", invoker: INVOKER } },
      },
    };
    const sync: ExecutorInit = { name: "sync", targetConfig: FUNCTION_TARGET };
    const forward: ExecutorInit = {
      name: "forward",
      targetConfig: {
        config: {
          case: "webhook",
          value: {
            secret: API_KEY,
            headers: [{ key: "Authorization", value: { case: "secretValue", value: API_KEY } }],
          },
        },
      },
    };
    withWorkspaceExecutor(owner, notify, "core");
    withWorkspaceExecutor(owner, sync, "portal");
    withWorkspaceExecutor(owner, forward, "portal");
    const audit = omitUndefined({
      name: "audit",
      triggerConfig: eventTrigger({
        case: "tailordb",
        value: { namespaceName: "other", typeName: "Order" },
      }),
    });
    withWorkspaceExecutor(owner, audit, "portal");
    withWorkspaceExecutor(owner, { name: "gone" }, "portal");
    const client = executorClient(notify, sync, forward, audit);
    owner.executor.changeSet.deletes.push({ name: "notify", request: {} });
    for (const name of ["sync", "forward"]) {
      owner.executor.changeSet.updates.push({
        name,
        request: { workspaceId: "ws", executor: { name } },
        metaRequest: { trn: "trn" },
      });
    }
    owner.aiGateway.changeSet.deletes.push({ name: "chat", request: {} });

    await expect(
      check([deployment({ name: "core" }, owner)], "deploy", client),
    ).resolves.toBeUndefined();
    expect(client.getExecutorExecutor.mock.calls.map(([{ name }]) => name)).toEqual([
      "audit",
      "gone",
    ]);
  });

  test("rejects a deleted machine user that resolvers of the run and of other namespaces use", async () => {
    const owner = deletingAdmin();
    owner.pipeline.existingResolvers = new Map([
      [
        "main",
        {
          existingResolvers: [],
          existingResolverDetails: new Map([["pay", resolverInvoking("pay")]]),
        },
      ],
    ]);
    owner.pipeline.existingServices = {
      main: { resource: {} as never, allLabels: { "sdk-name": "core" } },
      billing: { resource: {} as never, allLabels: { "sdk-name": "billing-app" } },
    };
    const client = mockOperatorClient({
      listPipelineResolvers: { pipelineResolvers: [resolverInvoking("charge")], nextPageToken: "" },
    });

    await expect(check([deployment({ name: "core" }, owner)], "deploy", client)).rejects.toThrow(
      inUse(
        [
          `${ADMIN} cannot be deleted: resolver "pay" in namespace "main" of application "core" still uses it.`,
          `${ADMIN} cannot be deleted: resolver "charge" in namespace "billing" of application "billing-app" still uses it.`,
        ].join("\n"),
        [
          {
            ...ADMIN_USE,
            application: "core",
            usedBy: { resourceType: "pipeline.resolver", namespace: "main", name: "pay" },
          },
          {
            ...ADMIN_USE,
            application: "billing-app",
            usedBy: { resourceType: "pipeline.resolver", namespace: "billing", name: "charge" },
          },
        ],
      ),
    );
    expect(client.listPipelineResolvers).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        workspaceId: "ws",
        namespaceName: "billing",
        pipelineResolverView: PipelineResolverView.FULL,
      }),
    );
  });

  test("rejects a deleted machine user that a protected resolver the run leaves in place uses", async () => {
    const owner = deletingAdmin();
    owner.pipeline.existingResolvers = new Map([
      ["main", { existingResolvers: [], existingResolverDetails: new Map() }],
    ]);
    owner.pipeline.existingServices = {
      main: { resource: {} as never, allLabels: { "sdk-name": "core" } },
    };
    const client = mockOperatorClient({
      listPipelineResolvers: {
        pipelineResolvers: [resolverInvoking("external")],
        nextPageToken: "",
      },
    });
    const kept = [
      { resourceType: "pipeline.resolver", namespace: "main", name: "external" },
    ] as const;

    await expect(
      check([deployment({ name: "core" }, owner, kept)], "deploy", client),
    ).rejects.toThrow('resolver "external" in namespace "main"');
  });

  test("reads no executor, resolver, Auth config, or OTLP exporter when the run deletes no machine user, workflow, application, secret, IdP client, or table", async () => {
    const owner = withWorkspaceAuth(ownerDeleting("core-auth"), "portal-auth", "portal");
    owner.pipeline.existingServices = {
      billing: { resource: {} as never, allLabels: { "sdk-name": "billing-app" } },
    };
    withWorkspaceExecutor(owner, { name: "notify" }, "portal");
    const client = mockOperatorClient({
      getExecutorExecutor: {},
      listPipelineResolvers: {},
      listAuthIDPConfigs: {},
      getAuthSCIMConfig: {},
      listOTLPExporters: {},
      getUserProfileConfig: {},
      getAuthSCIMResources: {},
    });

    await expect(
      check([deployment({ name: "core" }, owner)], "deploy", client),
    ).resolves.toBeUndefined();
    for (const method of Object.values(client)) {
      expect(method).not.toHaveBeenCalled();
    }
  });
});

const OTHER_KEY = { vaultName: "shared", secretKey: "other-key" };

function oidcConfig(clientSecretKey: typeof API_KEY, name = "oidc") {
  return create(AuthIDPConfigSchema, {
    name,
    authType: AuthIDPConfig_AuthType.OIDC,
    config: {
      config: {
        case: "oidc",
        value: { clientIdKey: "client", clientSecretKey, providerUrl: "https://idp.example.com" },
      },
    },
  });
}

function bearerSCIMConfig(bearerSecret: typeof API_KEY) {
  return create(AuthSCIMConfigSchema, {
    machineUserName: "admin",
    authorizationType: AuthSCIMConfig_AuthorizationType.BEARER,
    authorizationConfig: { case: "bearerSecret", value: bearerSecret },
  });
}

function withWorkspaceAuth(results: PlanResults, namespace: string, application?: string) {
  results.auth.existingServices[namespace] = {
    resource: {} as never,
    allLabels: application ? { "sdk-name": application } : {},
  };
  return results;
}

type WorkspaceAuthConfigs = {
  idpConfigs?: Record<string, ReturnType<typeof oidcConfig>[]>;
  scimConfigs?: Record<string, ReturnType<typeof bearerSCIMConfig>>;
  userProfileConfigs?: Record<string, ReturnType<typeof userProfileOn>>;
  scimResources?: Record<string, ReturnType<typeof scimResourceOn>[]>;
};

function foundOrThrow<T>(value: T | undefined): T {
  if (value === undefined) throw new ConnectError("not found", Code.NotFound);
  return value;
}

type NamespacedRequest = { namespaceName?: string };

function namespaceOf(request: NamespacedRequest): string {
  return request.namespaceName ?? "";
}

function authClient(configs: WorkspaceAuthConfigs) {
  return mockOperatorClient({
    getExecutorExecutor: {},
    listAuthIDPConfigs: async (request) => ({
      idpConfigs: configs.idpConfigs?.[namespaceOf(request)] ?? [],
      nextPageToken: "",
    }),
    getAuthSCIMConfig: async (request) => ({
      scimConfig: foundOrThrow(configs.scimConfigs?.[namespaceOf(request)]),
    }),
    getUserProfileConfig: async (request) => ({
      userProfileProviderConfig: foundOrThrow(configs.userProfileConfigs?.[namespaceOf(request)]),
    }),
    getAuthSCIMResources: async (request) => ({
      scimResources: configs.scimResources?.[namespaceOf(request)] ?? [],
    }),
    listOTLPExporters: { otlpExporters: [], nextPageToken: "" },
  });
}

const AUTH_CONFIG_USERS = [
  {
    label: "OIDC IdP config",
    field: "tailor.v1.AuthIDPConfig.OIDCConfig.client_secret_key",
    configs: { idpConfigs: { "portal-auth": [oidcConfig(API_KEY)] } },
    user: 'IdP config "oidc" of Auth service "portal-auth"',
    usedBy: { resourceType: "auth.idp_config", namespace: "portal-auth", name: "oidc" },
  },
  {
    label: "SCIM config",
    field: "tailor.v1.AuthSCIMConfig.bearer_secret",
    configs: { scimConfigs: { "portal-auth": bearerSCIMConfig(API_KEY) } },
    user: 'SCIM config of Auth service "portal-auth"',
    usedBy: {
      resourceType: "auth.scim",
      namespace: "portal-auth",
      name: "portal-auth-scim-config",
    },
  },
];

describe("assertResourcesNotInUse for Auth IdP and SCIM configs", () => {
  test.each(AUTH_CONFIG_USERS)(
    "rejects a deleted secret that the $label of an Auth service outside the run names",
    async ({ configs, user, usedBy }) => {
      const owner = withWorkspaceAuth(deletingApiKey(), "portal-auth", "portal");

      await expect(
        check([deployment({ name: "core" }, owner)], "remove", authClient(configs)),
      ).rejects.toThrow(
        inUse(
          `${API_KEY_LABEL} cannot be deleted: ${user} of application "portal" still uses it.`,
          [{ ...API_KEY_USE, application: "portal", usedBy }],
        ),
      );
    },
  );

  test("names no application for an Auth service that no application manages", async () => {
    const owner = withWorkspaceAuth(deletingApiKey(), "portal-auth");
    const client = authClient({ idpConfigs: { "portal-auth": [oidcConfig(API_KEY)] } });

    await expect(check([deployment({ name: "core" }, owner)], "deploy", client)).rejects.toThrow(
      expect.objectContaining({
        message: `${API_KEY_LABEL} cannot be deleted: IdP config "oidc" of Auth service "portal-auth" still uses it.`,
        suggestion: expect.stringContaining("outside the SDK"),
      }),
    );
  });

  test("rejects a deleted secret that Auth configs the run writes name", async () => {
    const portal = emptyPlanResults();
    portal.auth.changeSet.idpConfig.creates.push({
      name: "oidc",
      idpConfig: {} as never,
      request: { workspaceId: "ws", namespaceName: "portal-auth", idpConfig: oidcConfig(API_KEY) },
    });
    portal.auth.changeSet.scim.updates.push({
      name: "portal-auth-scim-config",
      request: {
        workspaceId: "ws",
        namespaceName: "portal-auth",
        scimConfig: bearerSCIMConfig(API_KEY),
      },
    });

    await expect(
      check(
        [deployment({ name: "core" }, deletingApiKey()), deployment({ name: "portal" }, portal)],
        "deploy",
      ),
    ).rejects.toThrow(
      inUse(
        [
          `${API_KEY_LABEL} cannot be deleted: IdP config "oidc" of Auth service "portal-auth" of application "portal" still uses it.`,
          `${API_KEY_LABEL} cannot be deleted: SCIM config of Auth service "portal-auth" of application "portal" still uses it.`,
        ].join("\n"),
      ),
    );
  });

  test("accepts Auth configs that the run rewrites or deletes, or that name no deleted secret", async () => {
    const owner = withWorkspaceAuth(
      withWorkspaceAuth(
        withWorkspaceAuth(ownerDeleting("legacy-auth", deletingApiKey()), "portal-auth", "portal"),
        "admin-auth",
        "admin",
      ),
      "legacy-auth",
      "core",
    );
    owner.auth.changeSet.idpConfig.updates.push({
      name: "oidc",
      idpConfig: {} as never,
      request: {
        workspaceId: "ws",
        namespaceName: "portal-auth",
        idpConfig: oidcConfig(OTHER_KEY),
      },
    });
    owner.auth.changeSet.idpConfig.creates.push({
      name: "builtin",
      idpConfig: {} as never,
      request: {
        workspaceId: "ws",
        namespaceName: "admin-auth",
        idpConfig: { name: "builtin", authType: AuthIDPConfig_AuthType.OIDC, config: {} },
      },
    });
    owner.auth.changeSet.scim.deletes.push({
      name: "portal-auth-scim-config",
      request: { workspaceId: "ws", namespaceName: "portal-auth" },
    });
    owner.auth.changeSet.scim.updates.push({
      name: "admin-auth-scim-config",
      request: {
        workspaceId: "ws",
        namespaceName: "admin-auth",
        scimConfig: {
          machineUserName: "admin",
          authorizationType: AuthSCIMConfig_AuthorizationType.OAUTH2,
        },
      },
    });
    const client = authClient({
      idpConfigs: {
        "portal-auth": [oidcConfig(API_KEY)],
        "admin-auth": [oidcConfig(OTHER_KEY)],
        "legacy-auth": [oidcConfig(API_KEY)],
      },
      scimConfigs: {
        "portal-auth": bearerSCIMConfig(API_KEY),
        "admin-auth": bearerSCIMConfig(API_KEY),
        "legacy-auth": bearerSCIMConfig(API_KEY),
      },
    });

    await expect(
      check([deployment({ name: "core" }, owner)], "deploy", client),
    ).resolves.toBeUndefined();
    expect(
      client.listAuthIDPConfigs.mock.calls.map(([{ namespaceName }]) => namespaceName),
    ).toEqual(["portal-auth", "admin-auth"]);
  });
});

describe("assertResourcesNotInUse for users that the sdk-keep label protects", () => {
  const DELETE_BOTH =
    "To delete it, delete what uses it too: with the tool that manages that or, when the SDK deployed it, by removing its label so that a deploy or remove of its config deletes it.";
  const LABEL_SUGGESTIONS = {
    deploy: `To keep a listed resource that something with the "sdk-keep" label uses, keep it in the config or label it too. When the deploy also deletes the service or vault that contains it, label that instead. ${DELETE_BOTH}`,
    remove: `To keep a listed resource that something with the "sdk-keep" label uses, label it too or, when a service or vault contains it, label that instead. ${DELETE_BOTH}`,
  };

  function orderTableWatchedBy(executors: string[], application?: string) {
    const results = emptyPlanResults();
    deletingOrderTable(results);
    for (const name of executors) {
      withWorkspaceExecutor(
        results,
        omitUndefined({
          name,
          triggerConfig: eventTrigger({
            case: "tailordb",
            value: { namespaceName: "main", typeName: "Order" },
          }),
        }),
        application,
      );
    }
    return results;
  }

  test.each([
    {
      label: "an executor",
      labelledPath: "executor:notify",
      results: () => orderTableWatchedBy(["notify"], "core"),
    },
    {
      label: "an executor that another tool created",
      labelledPath: "executor:notify",
      results: () => orderTableWatchedBy(["notify"]),
    },
    {
      label: "an IdP config of a labelled Auth service",
      labelledPath: "auth:portal-auth",
      results: () => withWorkspaceAuth(deletingApiKey(), "portal-auth", "core"),
      client: () => authClient({ idpConfigs: { "portal-auth": [oidcConfig(API_KEY)] } }),
    },
    {
      label: "an application",
      labelledPath: "application:core",
      results: () =>
        withWorkspaceApplications(ownerDeleting("core-auth"), [
          { name: "core", authNamespace: "core-auth" },
        ]),
    },
  ])(
    "suggests only the label when $label is the only user",
    async ({ labelledPath, results, client }) => {
      await expect(
        check([deployment({ name: "core" }, results())], "remove", client?.(), [labelledPath]),
      ).rejects.toThrow(expect.objectContaining({ suggestion: LABEL_SUGGESTIONS.remove }));
    },
  );

  test("adds the label suggestion when an executor without the label also uses the resource", async () => {
    await expect(
      check(
        [deployment({ name: "core" }, orderTableWatchedBy(["notify", "audit"], "core"))],
        "deploy",
        undefined,
        ["executor:notify"],
      ),
    ).rejects.toThrow(
      expect.objectContaining({
        suggestion: [DEPLOY_SUGGESTION, LABEL_SUGGESTIONS.deploy].join(" "),
      }),
    );
  });
});

type ExporterAuth = MessageInitShape<typeof OTLPExporterAuthConfigSchema>;

function otlpExporter(exporter: MessageInitShape<typeof OTLPExporterSchema>) {
  return create(OTLPExporterSchema, { endpoint: "https://otlp.example.com", ...exporter });
}

const OTLP_EXPORTER_AUTHS: Array<{
  label: string;
  field: string;
  auth: (secretValue: typeof API_KEY) => ExporterAuth;
}> = [
  {
    label: "API key",
    field: "tailor.v1.OTLPExporterApiKeyAuth.secret_value",
    auth: (secretValue) => ({
      method: { case: "apiKey", value: { headerName: "X-Api-Key", secretValue } },
    }),
  },
  {
    label: "bearer token",
    field: "tailor.v1.OTLPExporterBearerTokenAuth.secret_value",
    auth: (secretValue) => ({ method: { case: "bearerToken", value: { secretValue } } }),
  },
];

describe("assertResourcesNotInUse for OTLP exporters", () => {
  test.each(OTLP_EXPORTER_AUTHS)(
    "rejects a deleted secret for a disabled OTLP exporter that sends it as its $label, and for no other exporter",
    async ({ auth }) => {
      const client = exporterClient([
        otlpExporter({ name: "unauthenticated", enabled: true }),
        otlpExporter({ name: "other", enabled: true, auth: auth(OTHER_KEY) }),
        otlpExporter({ name: "vendor", enabled: false, auth: auth(API_KEY) }),
      ]);

      await expect(
        check([deployment({ name: "core" }, deletingApiKey())], "remove", client),
      ).rejects.toThrow(
        expect.objectContaining({
          code: "SERVICE_IN_USE",
          message: `${API_KEY_LABEL} cannot be deleted: OTLP exporter "vendor" still uses it.`,
          suggestion: UNMANAGED_SUGGESTION,
          context: {
            uses: [
              {
                ...API_KEY_USE,
                usedBy: { resourceType: "telemetryrouter.otlp_exporter", name: "vendor" },
              },
            ],
          },
        }),
      );
      expect(client.listOTLPExporters).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ workspaceId: "ws" }),
      );
    },
  );
});

const WEB_CLIENT_SECRET = {
  vaultName: "idp-core-idp-web",
  secretKey: "client-secret-core-idp-web",
};

const WEB_CLIENT = 'IdP client "web" of IdP service "core-idp"';

const WEB_CLIENT_USE = { resourceType: "idp.client", namespace: "core-idp", name: "web" };

function deletingWebClient(results = emptyPlanResults()) {
  results.idp.changeSet.client.deletes.push({
    name: "web",
    request: { workspaceId: "ws", namespaceName: "core-idp", name: "web" },
  });
  return results;
}

function builtInIdPConfig(namespaceName: string, name: string, clientName: string) {
  return {
    name,
    idpConfig: { name, kind: "BuiltInIdP" as const, namespace: "core-idp", clientName },
    request: {
      workspaceId: "ws",
      namespaceName,
      idpConfig: { name, authType: AuthIDPConfig_AuthType.OIDC, config: {} },
    },
  };
}

const WEB_CLIENT_WEBHOOK: ExecutorInit = {
  name: "notify",
  targetConfig: {
    config: {
      case: "webhook",
      value: {
        headers: [
          { key: "Authorization", value: { case: "secretValue", value: WEB_CLIENT_SECRET } },
        ],
      },
    },
  },
};

const WEB_CLIENT_USERS = [
  {
    label: "built-in IdP config of an Auth service",
    client: authClient({ idpConfigs: { "portal-auth": [oidcConfig(WEB_CLIENT_SECRET, "core")] } }),
    user: 'IdP config "core" of Auth service "portal-auth" of application "portal"',
    use: {
      application: "portal",
      usedBy: { resourceType: "auth.idp_config", namespace: "portal-auth", name: "core" },
    },
  },
  {
    label: "SCIM config of an Auth service",
    client: authClient({ scimConfigs: { "portal-auth": bearerSCIMConfig(WEB_CLIENT_SECRET) } }),
    user: 'SCIM config of Auth service "portal-auth" of application "portal"',
    use: {
      application: "portal",
      usedBy: {
        resourceType: "auth.scim",
        namespace: "portal-auth",
        name: "portal-auth-scim-config",
      },
    },
  },
  {
    label: "webhook header of an executor",
    client: withOperatorClientMocks(authClient({}), {
      getExecutorExecutor: {
        executor: WEB_CLIENT_WEBHOOK,
      },
    }),
    user: 'executor "notify" of application "portal"',
    use: { application: "portal", usedBy: { resourceType: "executor", name: "notify" } },
  },
  {
    label: "authentication of an OTLP exporter",
    client: withOperatorClientMocks(authClient({}), {
      listOTLPExporters: {
        otlpExporters: [
          otlpExporter({
            name: "vendor",
            auth: { method: { case: "bearerToken", value: { secretValue: WEB_CLIENT_SECRET } } },
          }),
        ],
        nextPageToken: "",
      },
    }),
    user: 'OTLP exporter "vendor"',
    use: { usedBy: { resourceType: "telemetryrouter.otlp_exporter", name: "vendor" } },
  },
];

describe("assertResourcesNotInUse for the IdP clients whose secret is in use", () => {
  test.each(WEB_CLIENT_USERS)(
    "rejects a deleted IdP client whose secret the $label outside the run names",
    async ({ client, user, use }) => {
      const owner = withWorkspaceAuth(deletingWebClient(), "portal-auth", "portal");
      withWorkspaceExecutor(owner, { name: "notify" }, "portal");

      await expect(check([deployment({ name: "core" }, owner)], "remove", client)).rejects.toThrow(
        inUse(`${WEB_CLIENT} cannot be deleted: ${user} still uses it.`, [
          { ...WEB_CLIENT_USE, ...use },
        ]),
      );
    },
  );

  test("rejects a deleted IdP client that a built-in IdP config the run writes names", async () => {
    const portal = emptyPlanResults();
    portal.auth.changeSet.idpConfig.creates.push(builtInIdPConfig("portal-auth", "core", "web"));

    await expect(
      check(
        [deployment({ name: "core" }, deletingWebClient()), deployment({ name: "portal" }, portal)],
        "deploy",
      ),
    ).rejects.toThrow(
      inUse(
        `${WEB_CLIENT} cannot be deleted: IdP config "core" of Auth service "portal-auth" of application "portal" still uses it.`,
      ),
    );
  });

  test("rejects a deleted IdP client and a deleted secret of its vault that a webhook header the run writes names", async () => {
    const owner = deletingWebClient();
    owner.secretManager.secretChangeSet.deletes.push({
      name: `${WEB_CLIENT_SECRET.vaultName}/${WEB_CLIENT_SECRET.secretKey}`,
      secretName: WEB_CLIENT_SECRET.secretKey,
      workspaceId: "ws",
      vaultName: WEB_CLIENT_SECRET.vaultName,
    });
    const portal = emptyPlanResults();
    portal.executor.changeSet.creates.push({
      name: "notify",
      request: { workspaceId: "ws", executor: WEB_CLIENT_WEBHOOK },
      metaRequest: { trn: "trn" },
    });

    await expect(
      check(
        [deployment({ name: "core" }, owner), deployment({ name: "portal" }, portal)],
        "deploy",
      ),
    ).rejects.toThrow(
      inUse(
        [
          `Secret "client-secret-core-idp-web" in vault "idp-core-idp-web" cannot be deleted: executor "notify" of application "portal" still uses it.`,
          `${WEB_CLIENT} cannot be deleted: executor "notify" of application "portal" still uses it.`,
        ].join("\n"),
      ),
    );
  });

  test("accepts built-in IdP configs that the run rewrites or deletes, or that use another client", async () => {
    const owner = withWorkspaceAuth(
      withWorkspaceAuth(
        withWorkspaceAuth(deletingWebClient(), "portal-auth", "portal"),
        "admin-auth",
        "admin",
      ),
      "billing-auth",
      "billing",
    );
    owner.auth.changeSet.idpConfig.updates.push(builtInIdPConfig("portal-auth", "core", "app"));
    owner.auth.changeSet.idpConfig.deletes.push({
      name: "core",
      request: { workspaceId: "ws", namespaceName: "admin-auth", name: "core" },
    });
    const client = authClient({
      idpConfigs: {
        "portal-auth": [oidcConfig(WEB_CLIENT_SECRET, "core")],
        "admin-auth": [oidcConfig(WEB_CLIENT_SECRET, "core")],
        "billing-auth": [
          oidcConfig({ vaultName: "idp-core-idp-app", secretKey: "client-secret-core-idp-app" }),
        ],
      },
    });

    await expect(
      check([deployment({ name: "core" }, owner)], "deploy", client),
    ).resolves.toBeUndefined();
  });

  test("accepts a trigger on a table whose namespace is named like a deleted client's vault, and a deleted machine user named like a client whose secret is in use", async () => {
    const owner = deletingWebClient();
    owner.auth.changeSet.machineUser.deletes.push({
      name: "app",
      request: { workspaceId: "ws", authNamespace: "core-idp", name: "app" },
    });
    withWorkspaceExecutor(
      owner,
      omitUndefined({
        name: "notify",
        triggerConfig: eventTrigger({
          case: "tailordb",
          value: { namespaceName: "idp-core-idp-web", typeName: "Order" },
        }),
      }),
      "portal",
    );
    const client = executorClient({
      name: "notify",
      targetConfig: {
        config: {
          case: "webhook",
          value: {
            secret: { vaultName: "idp-core-idp-app", secretKey: "client-secret-core-idp-app" },
          },
        },
      },
    });

    await expect(
      check([deployment({ name: "core" }, owner)], "deploy", client),
    ).resolves.toBeUndefined();
  });
});

const ORDER_TABLE = 'TailorDB table "Order" in namespace "main"';

const ORDER_USE = { resourceType: "tailordb.type", namespace: "main", name: "Order" };

function userProfileOn(type: string) {
  return create(UserProfileProviderConfigSchema, {
    config: {
      config: { case: "tailordb", value: { namespace: "main", type, usernameField: "email" } },
    },
  });
}

function scimResourceOn(type: string) {
  return create(AuthSCIMResourceSchema, {
    name: "User",
    tailorDbNamespace: "main",
    tailorDbType: type,
  });
}

function mapValues<T>(record: Record<string, string>, valueOf: (value: string) => T) {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, valueOf(value)]));
}

const AUTH_TABLE_USERS: Array<{
  label: string;
  user: string;
  usedBy: { resourceType: string; namespace: string; name: string };
  recorded: (tables: Record<string, string>) => WorkspaceAuthConfigs;
  writes: (results: PlanResults, namespaceName: string, type: string) => void;
  deletes: (results: PlanResults, namespaceName: string) => void;
}> = [
  {
    label: "user profile config",
    user: 'user profile config of Auth service "portal-auth"',
    usedBy: {
      resourceType: "auth.user_profile_config",
      namespace: "portal-auth",
      name: "portal-auth-user-profile-config",
    },
    recorded: (tables) => ({ userProfileConfigs: mapValues(tables, userProfileOn) }),
    writes: (results, namespaceName, type) =>
      results.auth.changeSet.userProfileConfig.updates.push({
        name: `${namespaceName}-user-profile-config`,
        request: {
          workspaceId: "ws",
          namespaceName,
          userProfileProviderConfig: userProfileOn(type),
        },
      }),
    deletes: (results, namespaceName) =>
      results.auth.changeSet.userProfileConfig.deletes.push({
        name: `${namespaceName}-user-profile-config`,
        request: { workspaceId: "ws", namespaceName },
      }),
  },
  {
    label: "SCIM resource",
    user: 'SCIM resource "User" of Auth service "portal-auth"',
    usedBy: { resourceType: "auth.scim_resource", namespace: "portal-auth", name: "User" },
    recorded: (tables) => ({ scimResources: mapValues(tables, (type) => [scimResourceOn(type)]) }),
    writes: (results, namespaceName, type) =>
      results.auth.changeSet.scimResource.updates.push({
        name: "User",
        request: { workspaceId: "ws", namespaceName, scimResource: scimResourceOn(type) },
      }),
    deletes: (results, namespaceName) =>
      results.auth.changeSet.scimResource.deletes.push({
        name: "User",
        request: { workspaceId: "ws", namespaceName, name: "User" },
      }),
  },
];

describe("assertResourcesNotInUse for the tables that Auth configs name", () => {
  test.each(AUTH_TABLE_USERS)(
    "rejects a deleted table that the $label of an Auth service outside the run names",
    async ({ user, usedBy, recorded }) => {
      const owner = withWorkspaceAuth(emptyPlanResults(), "portal-auth", "portal");
      deletingOrderTable(owner);
      const client = authClient(recorded({ "portal-auth": "Order" }));

      await expect(check([deployment({ name: "core" }, owner)], "deploy", client)).rejects.toThrow(
        inUse(`${ORDER_TABLE} cannot be deleted: ${user} of application "portal" still uses it.`, [
          { ...ORDER_USE, application: "portal", usedBy },
        ]),
      );
    },
  );

  test.each(AUTH_TABLE_USERS)(
    "rejects a deleted table that the $label the run writes names",
    async ({ user, writes }) => {
      const owner = emptyPlanResults();
      deletingOrderTable(owner);
      const portal = emptyPlanResults();
      writes(portal, "portal-auth", "Order");

      await expect(
        check(
          [deployment({ name: "core" }, owner), deployment({ name: "portal" }, portal)],
          "deploy",
        ),
      ).rejects.toThrow(
        inUse(`${ORDER_TABLE} cannot be deleted: ${user} of application "portal" still uses it.`),
      );
    },
  );

  test.each(AUTH_TABLE_USERS)(
    "accepts the $label that the run rewrites to another table or deletes",
    async ({ recorded, writes, deletes }) => {
      const owner = withWorkspaceAuth(
        withWorkspaceAuth(emptyPlanResults(), "portal-auth", "portal"),
        "admin-auth",
        "admin",
      );
      deletingOrderTable(owner);
      writes(owner, "portal-auth", "Customer");
      deletes(owner, "admin-auth");
      const client = authClient(recorded({ "portal-auth": "Order", "admin-auth": "Order" }));

      await expect(
        check([deployment({ name: "core" }, owner)], "deploy", client),
      ).resolves.toBeUndefined();
    },
  );
});

/**
 * Every field of a stored Platform resource that names an application, a Secret Manager secret,
 * or a machine user, as `<message>.<field>`.
 * @returns Reference fields of the messages the operator service's files define
 */
function referenceFields(): string[] {
  const files = new Map<string, DescFile>();
  const collect = (file: DescFile) => {
    if (files.has(file.name)) return;
    files.set(file.name, file);
    file.dependencies.forEach(collect);
  };
  collect(file_tailor_v1_service);
  const topLevel = (message: DescMessage): DescMessage =>
    message.parent ? topLevel(message.parent) : message;
  const referenceTypes = new Set(["tailor.v1.AuthInvoker", "tailor.v1.SecretValue"]);
  const referenceNames = new Set(["app_name", "application_name", "machine_user_name"]);
  return [...files.values()].flatMap((file) =>
    [...nestedTypes(file)]
      .filter((desc): desc is DescMessage => desc.kind === "message")
      .filter(
        (message) =>
          !/(Request|Response)$/.test(topLevel(message).name) &&
          !referenceTypes.has(message.typeName),
      )
      .flatMap((message) =>
        message.fields
          .filter(
            (field) =>
              referenceTypes.has(field.message?.typeName ?? "") || referenceNames.has(field.name),
          )
          .map((field) => `${message.typeName}.${field.name}`),
      ),
  );
}

describe("assertResourcesNotInUse coverage of Platform resource references", () => {
  test("every field that names an application, secret, or machine user is checked or explicitly not checked", () => {
    const CHECKED = new Set([
      ...EXECUTOR_USES.flatMap(({ field }) => (field ? [field] : [])),
      ...AUTH_CONFIG_USERS.map(({ field }) => field),
      ...OTLP_EXPORTER_AUTHS.map(({ field }) => field),
      // "rejects a deleted machine user that resolvers of the run and of other namespaces use"
      "tailor.v1.PipelineResolver.Pipeline.invoker",
    ]);
    const NOT_CHECKED = new Set([
      // machine users of the hook's or SCIM config's own Auth service, which deploy requires its defineAuth to declare
      "tailor.v1.AuthHook.invoker",
      "tailor.v1.AuthSCIMConfig.machine_user_name",
    ]);

    const fields = referenceFields();

    expect(fields).toContain("tailor.v1.ExecutorTargetTailorGraphqlConfig.app_name");
    expect(fields.filter((field) => !CHECKED.has(field) && !NOT_CHECKED.has(field))).toEqual([]);
    expect([...CHECKED, ...NOT_CHECKED].filter((field) => !fields.includes(field))).toEqual([]);
  });
});
