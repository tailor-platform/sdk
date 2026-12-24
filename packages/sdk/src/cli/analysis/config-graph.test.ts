import * as path from "pathe";
import { beforeAll, describe, expect, test } from "vitest";
import { loadConfig } from "#/cli/config/config-loader";
import { loadApplication, type Application } from "#/cli/services/application";
import { buildConfigGraph } from "./config-graph";
import type { AppGraph, Relation } from "./graph";

const exampleDir = path.resolve(import.meta.dirname, "../../../../../example");

function applicationWith(fields: Partial<Record<keyof Application, unknown>>): Application {
  return {
    name: "app",
    config: {},
    staticWebsiteServices: [],
    subgraphs: [],
    aiGatewayServices: [],
    idpServices: [],
    tailorDBServices: [],
    externalTailorDBNamespaces: [],
    authServices: [],
    resolverServices: [],
    secrets: [],
    ...fields,
  } as unknown as Application;
}

describe("buildConfigGraph", () => {
  let application: Application;
  let graph: Pick<AppGraph, "nodes" | "edges">;

  beforeAll(async () => {
    const { config } = await loadConfig(path.join(exampleDir, "tailor.config.ts"));
    ({ application } = await loadApplication({ config }));
    graph = buildConfigGraph(application, exampleDir);
  }, 120_000);

  const has = (from: string, to: string, relation: Relation) =>
    graph.edges.some(
      (e) => e.from === from && e.to === to && e.relation === relation && e.origin === "config",
    );
  const node = (id: string) => graph.nodes.find((n) => n.id === id);

  test("links Auth to the user profile type and the IdP", () => {
    expect(has("auth:my-auth", "tailordbType:tailordb/User", "userProfile")).toBe(true);
    expect(has("auth:my-auth", "idp:my-idp", "idProvider")).toBe(true);
  });

  test("exposes each subgraph from the application", () => {
    expect(has("application:my-app", "tailordb:tailordb", "expose")).toBe(true);
    expect(has("application:my-app", "tailordb:analyticsdb", "expose")).toBe(true);
    expect(has("application:my-app", "resolverNamespace:my-resolver", "expose")).toBe(true);
    expect(has("application:my-app", "auth:my-auth", "expose")).toBe(true);
    expect(has("application:my-app", "idp:my-idp", "expose")).toBe(true);
  });

  test("links services to the Auth they authenticate against", () => {
    expect(has("application:my-app", "auth:my-auth", "auth")).toBe(true);
    expect(has("aiGateway:my-aigateway", "auth:my-auth", "auth")).toBe(true);
  });

  test("draws origin edges only to defined static websites", () => {
    expect(has("aiGateway:my-aigateway", "staticWebsite:my-frontend", "origin")).toBe(true);
    expect(has("idp:my-idp", "staticWebsite:my-frontend", "origin")).toBe(true);
    expect(has("application:my-app", "staticWebsite:my-frontend", "origin")).toBe(true);
    expect(has("oauth2Client:my-auth/sample", "staticWebsite:my-frontend", "origin")).toBe(true);
    expect(graph.edges.some((e) => e.to === "staticWebsite:my-erd-site")).toBe(false);

    const cors = ["my-frontend", "other-site:url", "my-frontend:url/callback"];
    const config = { ...application.config, cors };
    const { edges } = buildConfigGraph({ ...application, config }, exampleDir);
    const origins = edges.filter((e) => e.from === "application:my-app" && e.relation === "origin");
    expect(origins.map((e) => e.to)).toEqual(["staticWebsite:my-frontend"]);
  });

  test("links executors to what triggers them and what they invoke", () => {
    expect(has("executor:sales-order-created", "tailordbType:tailordb/SalesOrder", "trigger")).toBe(
      true,
    );
    expect(has("executor:step-chain-executed", "resolver:my-resolver/stepChain", "trigger")).toBe(
      true,
    );
    expect(has("executor:idp-user-created", "idp:my-idp", "trigger")).toBe(true);
    expect(has("executor:audit-workflow-completed", "workflow:audit-workflow", "trigger")).toBe(
      true,
    );
    expect(node("executor:daily-workflow")?.attrs).toMatchObject({
      trigger: "schedule",
      triggerDetail: "0 12 * * * Asia/Tokyo",
      operation: "workflow",
    });
    expect(has("executor:daily-workflow", "workflow:sample-workflow", "invoke")).toBe(true);
    expect(node("executor:daily-workflow")?.attrs).toMatchObject({ runsCode: false });
    expect(node("executor:sales-order-created")?.attrs).toMatchObject({ runsCode: false });
    expect(node("executor:user-created")?.attrs).toMatchObject({
      operation: "function",
      runsCode: true,
    });
    expect(node("executor:sales-order-created")?.attrs).toMatchObject({
      trigger: "record",
      triggerDetail: "tailordb.type_record.created",
      operation: "graphql",
    });
  });

  test("links an invoker to its machine user", () => {
    expect(
      has("resolver:my-resolver/showUserInfo", "machineUser:my-auth/manager-machine-user", "auth"),
    ).toBe(true);
    expect(
      has("authHook:my-auth/beforeLogin", "machineUser:my-auth/manager-machine-user", "auth"),
    ).toBe(true);
  });

  test("describes resources with parents, attrs and relative sources", () => {
    expect(node("authHook:my-auth/beforeLogin")?.parent).toBe("auth:my-auth");
    expect(node("resolver:my-resolver/add")).toMatchObject({
      parent: "resolverNamespace:my-resolver",
      attrs: { operation: "query" },
      source: { file: "resolvers/add.ts" },
    });
    expect(node("workflow:sample-workflow")?.source?.file).toBe("workflows/sample.ts");
    expect(node("workflowJob:validate-order")).toMatchObject({
      kind: "workflowJob",
      source: { file: "workflows/sample.ts" },
    });
    expect(node("tailordb:tailordb")?.attrs).toMatchObject({
      gqlOperations: "create,update,delete,read",
    });
    expect(node("tailordbType:tailordb/User")?.parent).toBe("tailordb:tailordb");
    expect(node("secret:example-secrets/sample-token")).toMatchObject({
      parent: "secretVault:example-secrets",
      attrs: { declared: true },
    });
  });
});

describe("buildConfigGraph descriptions", () => {
  const application = applicationWith({
    tailorDBServices: [
      {
        namespace: "main",
        config: {},
        types: {
          Order: { description: "Orders of customers", settings: {} },
          Invoice: { description: "", settings: {} },
        },
      },
    ],
    resolverServices: [
      {
        namespace: "api",
        resolvers: {
          "resolvers/bill.ts": {
            name: "billOrder",
            operation: "mutation",
            description: "Bill an order",
          },
        },
      },
    ],
    executorService: {
      executors: {
        "executors/notify.ts": {
          name: "notify",
          description: "Notify the customer",
          trigger: { kind: "schedule", cron: "0 0 * * *", timezone: "UTC" },
          operation: { kind: "function" },
        },
      },
    },
  });

  test.each([
    ["tailordbType:main/Order", "Orders of customers"],
    ["resolver:api/billOrder", "Bill an order"],
    ["executor:notify", "Notify the customer"],
    ["tailordbType:main/Invoice", undefined],
  ])("gives %s the description its definition has", (id, description) => {
    const { nodes } = buildConfigGraph(application, "/app");
    expect(nodes.find((node) => node.id === id)?.description).toBe(description);
  });
});

describe("buildConfigGraph with two Auth services", () => {
  type Invoker = string | { namespace: string; machineUserName: string };

  function twoAuthApplication(resolvers: Record<string, Invoker>): Application {
    const auth = (name: string, machineUsers: string[], hookInvoker?: string) => ({
      config: {
        name,
        machineUsers: Object.fromEntries(machineUsers.map((m) => [m, {}])),
        ...(hookInvoker !== undefined && {
          hooks: { beforeLogin: { handler: () => undefined, invoker: hookInvoker } },
        }),
      },
    });
    return applicationWith({
      authServices: [
        auth("customer-auth", ["shared", "customer-only"], "shared"),
        auth("staff-auth", ["shared", "staff-only"]),
      ],
      resolverServices: [
        {
          namespace: "api",
          resolvers: Object.fromEntries(
            Object.entries(resolvers).map(([name, invoker]) => [
              `resolvers/${name}.ts`,
              { name, operation: "query", invoker },
            ]),
          ),
        },
      ],
    });
  }

  const authEdgesFrom = (application: Application, from: string) =>
    buildConfigGraph(application, "/app")
      .edges.filter((e) => e.from === from && e.relation === "auth")
      .map((e) => e.to);

  test("a string invoker resolves to the one Auth service that defines it", () => {
    const application = twoAuthApplication({ staffReport: "staff-only" });
    expect(authEdgesFrom(application, "resolver:api/staffReport")).toEqual([
      "machineUser:staff-auth/staff-only",
    ]);
  });

  test("a string invoker that several or no Auth services define gets no edge", () => {
    const application = twoAuthApplication({ ambiguous: "shared", unknown: "missing" });
    expect(authEdgesFrom(application, "resolver:api/ambiguous")).toEqual([]);
    expect(authEdgesFrom(application, "resolver:api/unknown")).toEqual([]);
  });

  test("an invoker with an explicit namespace is used as given", () => {
    const application = twoAuthApplication({
      explicit: { namespace: "staff-auth", machineUserName: "shared" },
    });
    expect(authEdgesFrom(application, "resolver:api/explicit")).toEqual([
      "machineUser:staff-auth/shared",
    ]);
  });

  test("an auth hook's invoker resolves against its own Auth service", () => {
    expect(authEdgesFrom(twoAuthApplication({}), "authHook:customer-auth/beforeLogin")).toEqual([
      "machineUser:customer-auth/shared",
    ]);
  });
});

describe("buildConfigGraph with external services", () => {
  test("each declared subgraph not defined locally gets an external node and keeps its expose edge", async () => {
    const dir = path.join(import.meta.dirname, "__test_fixtures__", "external-services");
    const { config } = await loadConfig(path.join(dir, "tailor.config.ts"));
    const { application } = await loadApplication({ config });
    const graph = buildConfigGraph(application, dir);

    const exposed = graph.edges
      .filter((e) => e.relation === "expose")
      .map((e) => e.to)
      .toSorted();
    expect(exposed).toEqual([
      "auth:corp-auth",
      "idp:corp-idp",
      "resolverNamespace:api",
      "resolverNamespace:shared-api",
      "tailordb:shared-db",
    ]);
    const external = graph.nodes
      .filter((n) => n.attrs?.external === true)
      .map(({ id, kind, name }) => ({ id, kind, name }))
      .toSorted((a, b) => a.id.localeCompare(b.id));
    expect(external).toEqual([
      { id: "auth:corp-auth", kind: "auth", name: "corp-auth" },
      { id: "idp:corp-idp", kind: "idp", name: "corp-idp" },
      { id: "resolverNamespace:shared-api", kind: "resolverNamespace", name: "shared-api" },
      { id: "tailordb:shared-db", kind: "tailordb", name: "shared-db" },
    ]);
    expect(graph.nodes.filter((n) => n.id === "tailordb:shared-db")).toHaveLength(1);
    expect(graph.nodes.find((n) => n.id === "resolverNamespace:api")?.attrs).toBeUndefined();
    expect(
      graph.edges.filter(
        (e) => e.from === "application:external-services" && e.relation === "auth",
      ),
    ).toEqual([
      {
        from: "application:external-services",
        to: "auth:corp-auth",
        relation: "auth",
        origin: "config",
      },
    ]);
  }, 120_000);

  test("an AI gateway without an Auth namespace uses the external Auth", () => {
    const application = applicationWith({
      name: "gateway-app",
      config: { auth: { name: "corp-auth", external: true } },
      subgraphs: [{ Type: "auth", Name: "corp-auth" }],
      aiGatewayServices: [{ name: "assistant" }],
    });
    const authEdges = buildConfigGraph(application, "/app")
      .edges.filter((e) => e.relation === "auth")
      .map((e) => [e.from, e.to]);
    expect(authEdges).toEqual([
      ["application:gateway-app", "auth:corp-auth"],
      ["aiGateway:assistant", "auth:corp-auth"],
    ]);
  });
});

describe("buildConfigGraph direct GraphQL access", () => {
  type GqlOperations = { create?: boolean; update?: boolean; delete?: boolean; read?: boolean };
  const off = { create: false, update: false, delete: false, read: false };
  const readOnly = { create: false, update: false, delete: false, read: true };

  function tailordbApplication(
    namespaceDefault: GqlOperations | undefined,
    tables: Record<string, GqlOperations | undefined>,
  ): Application {
    return applicationWith({
      tailorDBServices: [
        {
          namespace: "main",
          config: { gqlOperations: namespaceDefault },
          types: Object.fromEntries(
            Object.entries(tables).map(([name, gqlOperations]) => [
              name,
              { name, settings: gqlOperations ? { gqlOperations } : {} },
            ]),
          ),
        },
      ],
    });
  }

  const gqlOperationsOf = (application: Application) =>
    Object.fromEntries(
      buildConfigGraph(application, "/app")
        .nodes.filter((n) => n.kind === "tailordb" || n.kind === "tailordbType")
        .map((n) => [n.id, n.attrs?.gqlOperations]),
    );

  test("a table enabling reads under a disabled default is the only one accessible", () => {
    expect(
      gqlOperationsOf(tailordbApplication(off, { Order: readOnly, Customer: undefined })),
    ).toEqual({
      "tailordb:main": "read",
      "tailordbType:main/Order": "read",
      "tailordbType:main/Customer": "",
    });
  });

  test("a table disabling all operations under the default is the only one not accessible", () => {
    expect(
      gqlOperationsOf(tailordbApplication(undefined, { Order: off, Customer: undefined })),
    ).toEqual({
      "tailordb:main": "create,update,delete,read",
      "tailordbType:main/Order": "",
      "tailordbType:main/Customer": "create,update,delete,read",
    });
  });
});
