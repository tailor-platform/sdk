import * as path from "pathe";
import { authNamespacesDefining } from "#/cli/platform/machine-user";
import { parseStaticWebsiteUrlPlaceholder } from "#/cli/services/static-website-urls";
import { nodeId, type GraphEdge, type GraphNode, type NodeKind, type Relation } from "./graph";
import type { Application, ApplicationSubgraph } from "#/cli/services/application";
import type { Executor } from "#/types/executor.generated";

type Attrs = NonNullable<GraphNode["attrs"]>;

type NodeOptions = {
  parent?: string;
  attrs?: Attrs;
  description?: string | undefined;
  file?: string;
};

const SUBGRAPH_NODE_KINDS = {
  tailordb: "tailordb",
  pipeline: "resolverNamespace",
  idp: "idp",
  auth: "auth",
} as const satisfies Record<ApplicationSubgraph["Type"], NodeKind>;

const GQL_OPERATIONS = ["create", "update", "delete", "read"] as const;

const TRIGGER_KINDS = {
  tailordb: "record",
  resolverExecuted: "resolver",
  schedule: "schedule",
  incomingWebhook: "incomingWebhook",
  idpUser: "idp",
  authAccessToken: "auth",
  workflowExecution: "workflow",
  workflowJobExecution: "workflow",
} as const satisfies Record<Executor["trigger"]["kind"], string>;

function enabledGqlOperations(
  config:
    | "query"
    | Partial<Record<(typeof GQL_OPERATIONS)[number], boolean | undefined>>
    | undefined,
): string {
  if (config === "query") return "read";
  return GQL_OPERATIONS.filter((operation) => config?.[operation] !== false).join(",");
}

function triggerDetail(trigger: Executor["trigger"]): string | undefined {
  switch (trigger.kind) {
    case "schedule":
      return `${trigger.cron} ${trigger.timezone}`;
    case "tailordb":
    case "idpUser":
    case "authAccessToken":
    case "workflowExecution":
    case "workflowJobExecution":
      return trigger.events.join(",");
    case "resolverExecuted":
    case "incomingWebhook":
      return undefined;
  }
}

/**
 * Build the nodes and edges of an application that its configuration declares.
 * Edges always point from the user to the used resource.
 * @param application - Loaded application
 * @param baseDir - Directory of the config file, which node sources are relative to
 * @returns Nodes and edges, all edges with origin `config`
 */
export function buildConfigGraph(
  application: Application,
  baseDir: string,
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];

  const addNode = (kind: NodeKind, parts: string[], options: NodeOptions = {}): string => {
    const id = nodeId(kind, ...parts);
    const name = parts.at(-1) ?? "";
    nodes.push({
      id,
      kind,
      name,
      ...(options.parent !== undefined && { parent: options.parent }),
      ...(options.attrs !== undefined && { attrs: options.attrs }),
      ...(options.description && { description: options.description }),
      ...(options.file !== undefined && { source: { file: path.relative(baseDir, options.file) } }),
    });
    return id;
  };
  const addEdge = (from: string, to: string, relation: Relation) => {
    edges.push({ from, to, relation, origin: "config" });
  };

  const appId = addNode("application", [application.name]);

  const staticWebsiteNames = new Set(application.staticWebsiteServices.map((site) => site.name));
  for (const site of application.staticWebsiteServices) {
    addNode("staticWebsite", [site.name]);
  }
  const addOrigins = (from: string, values: readonly string[] | undefined) => {
    for (const value of values ?? []) {
      const name = parseStaticWebsiteUrlPlaceholder(value)?.siteName;
      if (name !== undefined && staticWebsiteNames.has(name)) {
        addEdge(from, nodeId("staticWebsite", name), "origin");
      }
    }
  };
  addOrigins(appId, application.config.cors);

  const auth = application.authServices.length === 1 ? application.authServices[0] : undefined;
  const authNamespace =
    auth?.config.name ??
    (application.authServices.length === 0 ? application.config.auth?.name : undefined);
  const authIdOf = (namespace: string | undefined) => {
    const name = namespace ?? authNamespace;
    return name !== undefined ? nodeId("auth", name) : undefined;
  };
  const machineUserAuths = application.authServices.map(({ config }) => ({
    name: config.name,
    machineUsers: Object.keys(config.machineUsers ?? {}),
  }));
  const machineUserIdOf = (
    invoker: string | { namespace: string; machineUserName: string } | undefined,
  ) => {
    if (invoker === undefined) return undefined;
    if (typeof invoker !== "string") {
      return nodeId("machineUser", invoker.namespace, invoker.machineUserName);
    }
    const [namespace, ...alsoDefining] = auth
      ? [auth.config.name]
      : authNamespacesDefining(invoker, machineUserAuths);
    return namespace !== undefined && alsoDefining.length === 0
      ? nodeId("machineUser", namespace, invoker)
      : undefined;
  };

  const localServiceIds = new Set([
    ...application.tailorDBServices.map((service) => nodeId("tailordb", service.namespace)),
    ...application.resolverServices.map((service) =>
      nodeId("resolverNamespace", service.namespace),
    ),
    ...application.authServices.map((service) => nodeId("auth", service.config.name)),
    ...application.idpServices.map((idp) => nodeId("idp", idp.name)),
  ]);
  for (const { Type, Name } of application.subgraphs) {
    const kind = SUBGRAPH_NODE_KINDS[Type];
    const id = nodeId(kind, Name);
    addEdge(appId, id, "expose");
    if (!localServiceIds.has(id)) {
      addNode(kind, [Name], { attrs: { external: true } });
      localServiceIds.add(id);
    }
  }
  const appAuthId = authIdOf(undefined);
  if (appAuthId !== undefined) addEdge(appId, appAuthId, "auth");

  for (const gateway of application.aiGatewayServices) {
    const id = addNode("aiGateway", [gateway.name]);
    const authId = authIdOf(gateway.authNamespace);
    if (authId !== undefined) addEdge(id, authId, "auth");
    addOrigins(id, gateway.cors);
  }

  for (const idp of application.idpServices) {
    const id = addNode("idp", [idp.name]);
    addOrigins(id, idp.userAuthPolicy?.allowedReturnOrigins);
  }

  const tailordbNamespacesOf = (typeName: string) =>
    application.tailorDBServices
      .filter((service) => typeName in service.types)
      .map((service) => service.namespace);
  for (const [order, service] of application.tailorDBServices.entries()) {
    const types = Object.entries(service.types).map(([typeName, type]) => ({
      typeName,
      gqlOperations: enabledGqlOperations(
        type.settings.gqlOperations ?? service.config.gqlOperations,
      ),
      description: type.description,
    }));
    const accessible = new Set(types.flatMap(({ gqlOperations }) => gqlOperations.split(",")));
    const id = addNode("tailordb", [service.namespace], {
      attrs: {
        gqlOperations: GQL_OPERATIONS.filter((operation) => accessible.has(operation)).join(","),
        order,
      },
    });
    for (const { typeName, gqlOperations, description } of types) {
      addNode("tailordbType", [service.namespace, typeName], {
        parent: id,
        attrs: { gqlOperations },
        description,
      });
    }
  }

  for (const service of application.authServices) {
    const { config } = service;
    const id = addNode("auth", [config.name]);
    for (const machineUser of Object.keys(config.machineUsers ?? {})) {
      addNode("machineUser", [config.name, machineUser], { parent: id });
    }
    for (const [clientName, client] of Object.entries(config.oauth2Clients ?? {})) {
      const clientId = addNode("oauth2Client", [config.name, clientName], { parent: id });
      addOrigins(clientId, client.redirectURIs);
    }
    for (const [hookName, hook] of Object.entries(config.hooks ?? {})) {
      const hookId = addNode("authHook", [config.name, hookName], { parent: id });
      addEdge(hookId, nodeId("machineUser", config.name, hook.invoker), "auth");
    }
    if (config.idProvider?.kind === "BuiltInIdP") {
      addEdge(id, nodeId("idp", config.idProvider.namespace), "idProvider");
    }
    const typeName = config.userProfile?.type.name;
    if (typeName !== undefined) {
      const namespace =
        service.userProfile?.namespace ??
        config.userProfile?.namespace ??
        tailordbNamespacesOf(typeName)[0];
      if (namespace !== undefined) {
        addEdge(id, nodeId("tailordbType", namespace, typeName), "userProfile");
      }
    }
  }

  const resolverIdOf = (resolverName: string, namespace: string | undefined) => {
    const service = application.resolverServices.find(
      (candidate) =>
        (namespace === undefined || candidate.namespace === namespace) &&
        Object.values(candidate.resolvers).some((resolver) => resolver.name === resolverName),
    );
    return service && nodeId("resolver", service.namespace, resolverName);
  };
  for (const service of application.resolverServices) {
    const namespaceId = addNode("resolverNamespace", [service.namespace]);
    for (const [file, resolver] of Object.entries(service.resolvers)) {
      const id = addNode("resolver", [service.namespace, resolver.name], {
        parent: namespaceId,
        attrs: { operation: resolver.operation },
        description: resolver.description,
        file,
      });
      const machineUserId = machineUserIdOf(resolver.invoker);
      if (machineUserId !== undefined) addEdge(id, machineUserId, "auth");
    }
  }

  const { workflowService } = application;
  const workflowSources = workflowService?.workflowSources ?? [];
  for (const { workflow, sourceFile } of workflowSources) {
    addNode("workflow", [workflow.name], {
      attrs: { mainJob: nodeId("workflowJob", workflow.mainJob.name) },
      file: sourceFile,
    });
  }
  const mainJobParents = new Map(
    workflowSources.map(({ workflow }) => [
      workflow.mainJob.name,
      nodeId("workflow", workflow.name),
    ]),
  );
  for (const job of workflowService?.jobs ?? []) {
    const parent = mainJobParents.get(job.name);
    addNode("workflowJob", [job.name], {
      ...(parent !== undefined && { parent }),
      file: job.sourceFile,
    });
  }

  const idpIdOf = (name: string | undefined) =>
    name !== undefined
      ? nodeId("idp", name)
      : application.idpServices.length === 1 && application.idpServices[0]
        ? nodeId("idp", application.idpServices[0].name)
        : undefined;
  for (const [file, executor] of Object.entries(application.executorService?.executors ?? {})) {
    const { trigger, operation } = executor;
    const detail = triggerDetail(trigger);
    const id = addNode("executor", [executor.name], {
      attrs: {
        trigger: TRIGGER_KINDS[trigger.kind],
        ...(detail !== undefined && { triggerDetail: detail }),
        operation: operation.kind,
        runsCode: operation.kind === "function" || operation.kind === "jobFunction",
      },
      description: executor.description,
      file,
    });

    let targetId: string | undefined;
    switch (trigger.kind) {
      case "tailordb": {
        const namespace = trigger.namespace ?? tailordbNamespacesOf(trigger.tableName)[0];
        targetId =
          namespace === undefined
            ? undefined
            : nodeId("tailordbType", namespace, trigger.tableName);
        break;
      }
      case "resolverExecuted":
        targetId = resolverIdOf(trigger.resolverName, trigger.namespace);
        break;
      case "authAccessToken":
        targetId = authIdOf(trigger.auth);
        break;
      case "idpUser":
        targetId = idpIdOf(trigger.idp);
        break;
      case "workflowExecution":
      case "workflowJobExecution":
        targetId = nodeId("workflow", trigger.workflowName);
        break;
      case "schedule":
      case "incomingWebhook":
        break;
    }
    if (targetId !== undefined) addEdge(id, targetId, "trigger");

    if (operation.kind === "workflow") {
      addEdge(id, nodeId("workflow", operation.workflowName), "invoke");
    }
    if (operation.kind !== "webhook") {
      const machineUserId = machineUserIdOf(operation.invoker);
      if (machineUserId !== undefined) addEdge(id, machineUserId, "auth");
    }
  }

  for (const vault of application.secrets) {
    const id = addNode("secretVault", [vault.vaultName]);
    for (const secret of vault.secrets) {
      addNode("secret", [vault.vaultName, secret.name], { parent: id, attrs: { declared: true } });
    }
  }

  return { nodes, edges };
}
