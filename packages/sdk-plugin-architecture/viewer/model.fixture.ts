import type { AppGraph, GraphEdge, GraphNode } from "@tailor-platform/sdk/cli";

const nodes: GraphNode[] = [
  { id: "application:shop", kind: "application", name: "shop" },
  { id: "auth:main-auth", kind: "auth", name: "main-auth" },
  {
    id: "machineUser:main-auth/admin",
    kind: "machineUser",
    name: "admin",
    parent: "auth:main-auth",
  },
  { id: "oauth2Client:main-auth/web", kind: "oauth2Client", name: "web", parent: "auth:main-auth" },
  { id: "resolverNamespace:orders", kind: "resolverNamespace", name: "orders" },
  {
    id: "resolver:orders/listOrders",
    kind: "resolver",
    name: "listOrders",
    parent: "resolverNamespace:orders",
    attrs: { operation: "query" },
    source: { file: "resolvers/list-orders.ts" },
  },
  {
    id: "resolver:orders/createOrder",
    kind: "resolver",
    name: "createOrder",
    parent: "resolverNamespace:orders",
    attrs: { operation: "mutation" },
    source: { file: "resolvers/create-order.ts" },
  },
  {
    id: "resolver:orders/getCustomer",
    kind: "resolver",
    name: "getCustomer",
    parent: "resolverNamespace:orders",
    attrs: { operation: "query" },
    source: { file: "resolvers/get-customer.ts" },
  },
  {
    id: "executor:order-audit",
    kind: "executor",
    name: "order-audit",
    attrs: {
      trigger: "record",
      triggerDetail: "tailordb.type_record.created",
      operation: "function",
    },
    source: { file: "executors/order-audit.ts" },
  },
  {
    id: "tailordb:main",
    kind: "tailordb",
    name: "main",
    attrs: { gqlOperations: "create,update,delete,read", order: 0 },
  },
  {
    id: "tailordbType:main/AuditLog",
    kind: "tailordbType",
    name: "AuditLog",
    parent: "tailordb:main",
    attrs: { gqlOperations: "create,update,delete,read" },
  },
  {
    id: "tailordbType:main/Customer",
    kind: "tailordbType",
    name: "Customer",
    parent: "tailordb:main",
    attrs: { gqlOperations: "create,update,delete,read" },
  },
  {
    id: "tailordbType:main/Order",
    kind: "tailordbType",
    name: "Order",
    parent: "tailordb:main",
    attrs: { gqlOperations: "create,update,delete,read" },
  },
  { id: "secretVault:payments", kind: "secretVault", name: "payments" },
  {
    id: "secret:payments/api-key",
    kind: "secret",
    name: "api-key",
    parent: "secretVault:payments",
    attrs: { declared: true },
  },
];

const config = (from: string, to: string, relation: GraphEdge["relation"]): GraphEdge => ({
  from,
  to,
  relation,
  origin: "config",
});
const code = (from: string, to: string, relation: GraphEdge["relation"]): GraphEdge => ({
  from,
  to,
  relation,
  origin: "code",
});

const edges: GraphEdge[] = [
  config("application:shop", "auth:main-auth", "auth"),
  config("application:shop", "auth:main-auth", "expose"),
  config("application:shop", "resolverNamespace:orders", "expose"),
  config("application:shop", "tailordb:main", "expose"),
  config("auth:main-auth", "tailordbType:main/Customer", "userProfile"),
  config("executor:order-audit", "tailordbType:main/Order", "trigger"),
  config("resolver:orders/createOrder", "machineUser:main-auth/admin", "auth"),
  code("executor:order-audit", "tailordbType:main/AuditLog", "write"),
  code("resolver:orders/createOrder", "secret:payments/api-key", "readSecret"),
  code("resolver:orders/createOrder", "tailordbType:main/Customer", "read"),
  code("resolver:orders/createOrder", "tailordbType:main/Order", "read"),
  code("resolver:orders/createOrder", "tailordbType:main/Order", "write"),
  code("resolver:orders/getCustomer", "tailordbType:main/Customer", "read"),
  code("resolver:orders/listOrders", "tailordbType:main/Order", "read"),
];

/**
 * Build a small application graph for view model tests.
 * @param patch - Changes applied on top of the base graph
 * @param patch.nodes - Extra nodes; a node with an existing id replaces it
 * @param patch.edges - Extra edges
 * @returns A fresh graph
 */
export function fixtureGraph(patch: { nodes?: GraphNode[]; edges?: GraphEdge[] } = {}): AppGraph {
  const replaced = new Map((patch.nodes ?? []).map((node) => [node.id, node]));
  return {
    version: 1,
    app: { name: "shop" },
    nodes: [
      ...nodes.map((node) => replaced.get(node.id) ?? node),
      ...(patch.nodes ?? []).filter((node) => !nodes.some((base) => base.id === node.id)),
    ],
    edges: [...edges, ...(patch.edges ?? [])],
  };
}
