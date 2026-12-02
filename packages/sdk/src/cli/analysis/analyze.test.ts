import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "pathe";
import { beforeAll, describe, expect, test } from "vitest";
import { analyzeApplication } from "./analyze";
import type { AppGraph, Relation } from "./graph";

const exampleConfigPath = path.resolve(
  import.meta.dirname,
  "../../../../../example/tailor.config.ts",
);
const fixture = (name: string) =>
  path.join(import.meta.dirname, "__test_fixtures__", name, "tailor.config.ts");

describe("analyzeApplication on the example app", () => {
  let graph: AppGraph;

  beforeAll(async () => {
    graph = await analyzeApplication({ configPath: exampleConfigPath });
  }, 300_000);

  const code = (from: string, to: string, relation: Relation) =>
    graph.edges.some(
      (e) => e.from === from && e.to === to && e.relation === relation && e.origin === "code",
    );

  test("code edges from the example app", () => {
    expect(
      graph.edges.some(
        (e) =>
          e.relation === "readSecret" &&
          e.to === "secret:example-secrets/sample-token" &&
          e.from.endsWith("/secret"),
      ),
    ).toBe(true);
    expect(code("executor:user-created", "tailordbType:tailordb/UserLog", "write")).toBe(true);
    expect(
      graph.edges.some(
        (e) =>
          e.relation === "start" &&
          e.to === "workflow:order-processing" &&
          e.from.endsWith("/startOrderProcessing"),
      ),
    ).toBe(true);
    expect(
      graph.edges.filter((e) => e.relation === "start" && e.from === "workflowJob:process-order"),
    ).toHaveLength(2);
  });

  test("code edges carry a project-relative source location", () => {
    const e = graph.edges.find((x) => x.relation === "readSecret");
    expect(e?.source?.file).toBe("resolvers/secret.ts");
    expect(e?.source?.line).toBeGreaterThan(0);
  });

  test("SDK and dependency code never produces unresolved references", () => {
    const secretReader = graph.nodes.find((n) => n.kind === "resolver" && n.name === "secret");
    expect(secretReader?.unresolved ?? []).toEqual([]);
  });

  test("every edge endpoint exists as a node", () => {
    const ids = new Set(graph.nodes.map((n) => n.id));
    const dangling = graph.edges.filter((e) => !ids.has(e.from) || !ids.has(e.to));
    expect(dangling).toEqual([]);
  });

  test("jobs started from a workflow's main job belong to that workflow", () => {
    const started = graph.edges
      .filter((e) => e.relation === "start" && e.from === "workflowJob:process-order")
      .map((e) => e.to);
    expect(started).toHaveLength(2);
    for (const id of started) {
      expect(graph.nodes.find((n) => n.id === id)?.parent).toBe("workflow:order-processing");
    }
  });

  test("jobs no workflow reaches are marked not analyzed; bundled functions are not", () => {
    const notAnalyzed = graph.nodes.filter((n) => n.attrs?.analyzed === false).map((n) => n.id);
    expect(notAnalyzed).toEqual(["workflowJob:archive-data", "workflowJob:generate-report"]);
    for (const id of ["workflowJob:process-order", "workflowJob:fetch-customer"]) {
      expect(graph.nodes.find((n) => n.id === id)?.attrs?.analyzed).toBeUndefined();
    }
  });

  test("output is stable", async () => {
    expect(await analyzeApplication({ configPath: exampleConfigPath })).toEqual(graph);
  }, 300_000);
});

describe("analyzeApplication on fixtures", () => {
  test("the full graph of an app with one resource of each kind", async () => {
    expect(await analyzeApplication({ configPath: fixture("snapshot") })).toMatchSnapshot();
  }, 120_000);

  test("a CTE name that is not a type is dropped, not unresolved", async () => {
    const graph = await analyzeApplication({ configPath: fixture("code-refs") });
    const reads = graph.edges.filter(
      (e) => e.relation === "read" && e.from === "resolver:api/recentOrders",
    );
    expect(reads).toEqual([
      {
        from: "resolver:api/recentOrders",
        to: "tailordbType:main/Order",
        relation: "read",
        origin: "code",
        source: { file: "resolvers/recent-orders.ts", line: expect.any(Number) },
      },
    ]);
    const resolver = graph.nodes.find((n) => n.id === "resolver:api/recentOrders");
    expect(resolver?.unresolved).toBeUndefined();
  }, 120_000);

  test("data access in a workspace package outside the config directory is attributed", async () => {
    const graph = await analyzeApplication({ configPath: fixture("code-refs") });
    const read = graph.edges.find(
      (e) => e.relation === "read" && e.from === "resolver:api/sharedOrders",
    );
    expect(read).toEqual({
      from: "resolver:api/sharedOrders",
      to: "tailordbType:main/Order",
      relation: "read",
      origin: "code",
      source: { file: expect.stringMatching(/^\.\.\/shared-lib\/queries\.ts$/), line: 7 },
    });
  }, 120_000);

  test("reading a vault that the config does not define creates an undeclared node", async () => {
    const graph = await analyzeApplication({ configPath: fixture("code-refs") });
    expect(graph.nodes.find((n) => n.id === "secret:undeclared-vault/api-token")?.attrs).toEqual({
      declared: false,
    });
    expect(graph.nodes.find((n) => n.id === "secretVault:undeclared-vault")?.attrs).toEqual({
      declared: false,
    });
    expect(
      graph.edges.some(
        (e) =>
          e.from === "resolver:api/recentOrders" &&
          e.to === "secret:undeclared-vault/api-token" &&
          e.relation === "readSecret",
      ),
    ).toBe(true);
  }, 120_000);

  test("starts through the public runtime workflow API become start edges", async () => {
    const graph = await analyzeApplication({ configPath: fixture("runtime-starts") });
    const starts = graph.edges
      .filter((e) => e.relation === "start")
      .map(({ from, to, origin, source }) => ({ from, to, origin, file: source?.file }));
    expect(starts).toEqual(
      [
        ["aliased", "workflowJob:send-receipt"],
        ["constant", "workflow:approval"],
        ["destructured", "workflow:approval"],
        ["globalService", "workflow:approval"],
        ["grouped", "workflow:approval"],
        ["namespace", "workflow:approval"],
        ["subpath", "workflow:approval"],
      ].map(([name, to]) => ({
        from: `resolver:api/${name}`,
        to,
        origin: "code",
        file: `resolvers/${name}.ts`,
      })),
    );
    const unresolved = graph.nodes.filter((n) => n.unresolved).map((n) => [n.id, n.unresolved]);
    expect(unresolved).toEqual([
      ["resolver:api/dynamic", [{ file: "resolvers/dynamic.ts", line: 8 }]],
    ]);
  }, 120_000);

  test("secret reads through the public runtime secretmanager API become edges", async () => {
    const graph = await analyzeApplication({ configPath: fixture("runtime-secrets") });
    const reads = graph.edges
      .filter((e) => e.relation === "readSecret")
      .map(({ from, to, origin, source }) => ({ from, to, origin, file: source?.file }));
    expect(reads).toEqual(
      [
        ["aliased", "payments/aliased-key"],
        ["destructured", "payments/destructured-key"],
        ["globalService", "payments/global-key"],
        ["named", "payments/api-key"],
        ["namespace", "payments/namespace-key"],
        ["renamed", "mail/host"],
        ["renamed", "mail/token"],
        ["subpath", "payments/subpath-key"],
      ].map(([name, secret]) => ({
        from: `resolver:api/${name}`,
        to: `secret:${secret}`,
        origin: "code",
        file: `resolvers/${name}.ts`,
      })),
    );
    const unresolved = graph.nodes.filter((n) => n.unresolved).map((n) => [n.id, n.unresolved]);
    expect(unresolved).toEqual([
      ["resolver:api/dynamic", [{ file: "resolvers/dynamic.ts", line: 9 }]],
      ["resolver:api/nested", [{ file: "resolvers/nested.ts", line: 11 }]],
    ]);
  }, 120_000);

  test("external services stay in the graph with their expose edges", async () => {
    const graph = await analyzeApplication({ configPath: fixture("external-services") });
    const ids = new Set(graph.nodes.map((n) => n.id));
    const exposed = graph.edges.filter((e) => e.relation === "expose").map((e) => e.to);
    expect(exposed).toEqual(
      expect.arrayContaining([
        "auth:corp-auth",
        "idp:corp-idp",
        "resolverNamespace:shared-api",
        "tailordb:shared-db",
      ]),
    );
    expect(exposed.every((id) => ids.has(id))).toBe(true);
    expect(
      graph.edges.some(
        (e) =>
          e.from === "application:external-services" &&
          e.to === "auth:corp-auth" &&
          e.relation === "auth",
      ),
    ).toBe(true);
  }, 120_000);

  test("an app with no functions and no TailorDB returns just the application node", async () => {
    expect(await analyzeApplication({ configPath: fixture("empty") })).toEqual({
      version: 1,
      app: { name: "empty" },
      nodes: [{ id: "application:empty", kind: "application", name: "empty" }],
      edges: [],
    });
  }, 120_000);

  test("a config defined with defineWorkspace() is rejected with CONFIG_KIND_UNSUPPORTED", async () => {
    await expect(analyzeApplication({ configPath: fixture("workspace") })).rejects.toMatchObject({
      code: "CONFIG_KIND_UNSUPPORTED",
    });
  }, 120_000);

  test("a function that fails to bundle rejects with the bundler error", async () => {
    await expect(analyzeApplication({ configPath: fixture("bundle-failure") })).rejects.toThrow(
      /Could not resolve '\.\/missing-helper'/,
    );
  }, 120_000);
});

describe("analyzeApplication run repeatedly in one process", () => {
  test("a second analysis sees a definition edited after the first", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "architecture-reanalysis-"));
    try {
      fs.cpSync(path.dirname(fixture("code-refs")), dir, {
        recursive: true,
        filter: (source) =>
          !source.includes(`${path.sep}.tailor`) && !source.endsWith("shared-orders.ts"),
      });
      fs.writeFileSync(path.join(dir, "tsconfig.json"), "{}");
      fs.mkdirSync(path.join(dir, "node_modules", "@tailor-platform"), { recursive: true });
      fs.symlinkSync(
        path.resolve(import.meta.dirname, "../../.."),
        path.join(dir, "node_modules", "@tailor-platform", "sdk"),
        "dir",
      );
      const configPath = path.join(dir, "tailor.config.ts");
      const resolverIds = async () =>
        (await analyzeApplication({ configPath })).nodes
          .filter((n) => n.kind === "resolver")
          .map((n) => n.id);

      expect(await resolverIds()).toEqual(["resolver:api/recentOrders"]);
      const resolverFile = path.join(dir, "resolvers", "recent-orders.ts");
      fs.writeFileSync(
        resolverFile,
        fs.readFileSync(resolverFile, "utf8").replace('"recentOrders"', '"latestOrders"'),
      );
      expect(await resolverIds()).toEqual(["resolver:api/latestOrders"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
