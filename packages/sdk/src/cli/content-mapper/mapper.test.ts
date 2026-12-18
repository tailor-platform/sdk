import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { precompileTailorDBTypeScripts } from "#/cli/services/tailordb/hooks-validate-bundler";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import {
  brandedDefault,
  WORKSPACE_DB_SOURCE,
  writeWorkspaceTables,
} from "#/cli/test-helpers/workspace-config";
import { evaluateInFreshProcess } from "./evaluate-process";
import { createContentMapperHandlers, evaluateConfigInProcess, type Evaluation } from "./mapper";
import type * as HooksValidateBundler from "#/cli/services/tailordb/hooks-validate-bundler";

vi.mock("#/cli/services/tailordb/hooks-validate-bundler", async (importOriginal) => {
  const actual = await importOriginal<typeof HooksValidateBundler>();
  return {
    ...actual,
    precompileTailorDBTypeScripts: vi.fn(actual.precompileTailorDBTypeScripts),
  };
});

const NAMED_FILE = "/node_modules/@tailor-platform/sdk/dist/content-mapper/content-mapper.tailor";
const REGISTRY_FILE = "/node_modules/@tailor-platform/sdk/dist/configure/registry.tailor";

const CONFIG = `import { defineConfig } from "@tailor-platform/sdk";
export default defineConfig({ name: "app", env: { stage: "dev" } });
`;

// Inside the package, so the project's `@tailor-platform/sdk` imports resolve to its build.
function project(): Disposable & { dir: string; config: string; tsconfig: string } {
  const tmp = tempDir(".sdk-content-mapper-", { parent: import.meta.dirname });
  const config = path.join(tmp.dir, "tailor.config.ts");
  fs.writeFileSync(config, CONFIG);
  return { ...tmp, config, tsconfig: path.join(tmp.dir, "tsconfig.json") };
}

const DB_FILE = "/node_modules/@tailor-platform/sdk/dist/plugin/builtin/kysely-type/db.tailor";

const ORDER_TABLE_CONFIG = `import { defineConfig, definePlugins } from "@tailor-platform/sdk";
import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";
export default defineConfig({ name: "app", db: { main: { files: ["./tailordb/*.ts"] } } });
export const plugins = definePlugins(kyselyTypePlugin({ contentMapper: true, temporal: true }));
`;

const ORDER_TABLE = `import { db, unsafeAllowAllGqlPermission, unsafeAllowAllTypePermission } from "@tailor-platform/sdk";
export const order = db
  .table("Order", { status: db.enum(["PAID", "OPEN"]) })
  .permission(unsafeAllowAllTypePermission)
  .gqlPermission(unsafeAllowAllGqlPermission);
`;

function projectWithOrderTable(): ReturnType<typeof project> {
  const p = project();
  fs.writeFileSync(p.config, ORDER_TABLE_CONFIG);
  fs.mkdirSync(path.join(p.dir, "tailordb"));
  fs.writeFileSync(path.join(p.dir, "tailordb", "order.ts"), ORDER_TABLE);
  return p;
}

const HOOKED_ORDER_TABLE = `import { db, unsafeAllowAllGqlPermission, unsafeAllowAllTypePermission } from "@tailor-platform/sdk";
export const order = db
  .table("Order", { status: db.string().hooks({ create: ({ value }) => value ?? "OPEN" }) })
  .permission(unsafeAllowAllTypePermission)
  .gqlPermission(unsafeAllowAllGqlPermission);
`;

function projectWithHookedOrderTable(): ReturnType<typeof project> {
  const p = projectWithOrderTable();
  fs.writeFileSync(path.join(p.dir, "tailordb", "order.ts"), HOOKED_ORDER_TABLE);
  return p;
}

function projectWithoutTables(): ReturnType<typeof project> {
  const p = project();
  fs.writeFileSync(p.config, ORDER_TABLE_CONFIG);
  fs.mkdirSync(path.join(p.dir, "tailordb"));
  return p;
}

const WORKSPACE_CONFIG = `import { definePlugins } from "@tailor-platform/sdk";
import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";
${brandedDefault(
  "workspace-config",
  `{
  env: { stage: "dev" },
  db: ${WORKSPACE_DB_SOURCE},
  apps: { shop: { db: ["customer-db", "order-db"] } },
}`,
)}
export const plugins = definePlugins(kyselyTypePlugin({ contentMapper: true }));
`;

function workspaceProject(): ReturnType<typeof project> {
  const p = project();
  fs.writeFileSync(p.config, WORKSPACE_CONFIG);
  writeWorkspaceTables(p.dir, (name) => ORDER_TABLE.replace('"Order"', JSON.stringify(name)));
  return p;
}

function ancestors(dir: string): string[] {
  const parent = path.dirname(dir);
  return parent === dir ? [] : [parent, ...ancestors(parent)];
}

type Handlers = ReturnType<typeof createContentMapperHandlers>;

async function open(handlers: Handlers, configFileName: string, options?: unknown) {
  return (await handlers.openProject({
    configFileName,
    projectHandle: "p1",
    compilerOptions: {},
    ...(options === undefined ? {} : { options }),
  })) as { configIdentity: string; watchedFiles: string[]; optionDiagnostics: unknown[] };
}

async function transform(handlers: Handlers, content: string, fileName: string) {
  return (await handlers.transform({ fileName, content, projectHandle: "p1" })) as {
    text: string;
    extension: string;
    diagnostics: { messageText: string; start: number; length: number; code: number }[];
    mappings: number[][];
  };
}

describe("content mapper", () => {
  beforeEach(() => {
    vi.mocked(precompileTailorDBTypeScripts).mockClear();
  });

  test("types registry.tailor with the registries of the project's tailor.config.ts", async () => {
    using p = project();
    const handlers = createContentMapperHandlers(evaluateConfigInProcess);
    await handlers.initialize({ positionEncodings: ["utf-16"] });

    const opened = await open(handlers, p.tsconfig);
    const result = await transform(handlers, "// note\n", REGISTRY_FILE);

    expect(opened).toEqual({
      configIdentity: expect.any(String),
      watchedFiles: expect.arrayContaining([p.config]),
      optionDiagnostics: [],
    });
    expect(result).toEqual({
      extension: ".ts",
      text: expect.stringContaining('declare module "@tailor-platform/sdk"'),
      diagnostics: [],
      mappings: [[0, result.text.length, 0, "// note\n".length, 1, 24]],
    });
    expect(result.text).toContain("stage: string;");
    expect(result.text).toContain('app: "unset";');
  });

  test("types a .tailor file of any other name as an empty module", async () => {
    using p = project();
    const handlers = createContentMapperHandlers(evaluateConfigInProcess);
    await handlers.initialize({ positionEncodings: ["utf-16"] });
    await open(handlers, p.tsconfig);

    const result = await transform(handlers, "", "/other.tailor");

    expect(result.text).toBe("export {};\n");
    expect(result.diagnostics).toEqual([]);
  });

  test("types db.tailor with the Kysely types of the project's TailorDB definitions", async () => {
    using p = projectWithOrderTable();
    const handlers = createContentMapperHandlers(evaluateConfigInProcess);
    await handlers.initialize({ positionEncodings: ["utf-16"] });
    await open(handlers, p.tsconfig);

    const result = await transform(handlers, "// note\n", DB_FILE);

    expect(result).toEqual({
      extension: ".ts",
      text: expect.stringContaining("export interface Namespace"),
      diagnostics: [],
      mappings: [[0, result.text.length, 0, "// note\n".length, 1, 24]],
    });
    expect(result.text).toContain('status: "PAID" | "OPEN";');
    expect(result.text).toContain("createGetDB<Namespace>({ temporal: true })");
  });

  test("types db.tailor with Decimal columns when kyselyTypePlugin is configured with decimal", async () => {
    using p = projectWithOrderTable();
    fs.writeFileSync(p.config, ORDER_TABLE_CONFIG.replace("temporal: true", "decimal: true"));
    fs.writeFileSync(
      path.join(p.dir, "tailordb", "order.ts"),
      ORDER_TABLE.replace('status: db.enum(["PAID", "OPEN"])', "total: db.decimal()"),
    );
    const handlers = createContentMapperHandlers(evaluateConfigInProcess);
    await handlers.initialize({ positionEncodings: ["utf-16"] });
    await open(handlers, p.tsconfig);

    const result = await transform(handlers, "", DB_FILE);

    expect(result.diagnostics).toEqual([]);
    expect(result.text).toContain("total: DecimalValue;");
    expect(result.text).toContain("createGetDB<Namespace>({ decimal: Decimal })");
  });

  test("types db.tailor and registry.tailor from a workspace config, with every namespace it declares", async () => {
    using p = workspaceProject();
    const handlers = createContentMapperHandlers(evaluateConfigInProcess);
    await handlers.initialize({ positionEncodings: ["utf-16"] });
    await open(handlers, p.tsconfig);

    const db = await transform(handlers, "", DB_FILE);
    const registry = await transform(handlers, "", REGISTRY_FILE);

    expect(db.diagnostics).toEqual([]);
    expect(db.text).toContain('"customer-db": {');
    expect(db.text).toContain('"order-db": {');
    expect(db.text).toContain('"ledger-db": {');
    expect(registry.text).toContain("stage: string;");
    expect(registry.text).toContain('workspace: "unset";');
  });

  test("types db.tailor without bundling the hook and validator scripts of the tables it reads", async () => {
    using p = projectWithHookedOrderTable();
    const handlers = createContentMapperHandlers(evaluateConfigInProcess);
    await handlers.initialize({ positionEncodings: ["utf-16"] });
    await open(handlers, p.tsconfig);

    const result = await transform(handlers, "", DB_FILE);

    expect(result.text).toContain("status: Generated<string>;");
    expect(precompileTailorDBTypeScripts).not.toHaveBeenCalled();
  });

  test("types db.tailor as a module that exports getDB over no namespaces, without a diagnostic, when the project defines no tables yet", async () => {
    using p = projectWithoutTables();
    const handlers = createContentMapperHandlers(evaluateConfigInProcess);
    await handlers.initialize({ positionEncodings: ["utf-16"] });
    await open(handlers, p.tsconfig);

    const result = await transform(handlers, "", DB_FILE);

    expect(result.text).toContain("export interface Namespace {}");
    expect(result.text).toContain(
      "export const getDB = createGetDB<Namespace>({ temporal: true })",
    );
    expect(result.diagnostics).toEqual([]);
  });

  test("reports db.tailor when tailor.config.ts does not configure kyselyTypePlugin, and still types registry.tailor", async () => {
    using p = project();
    const handlers = createContentMapperHandlers(evaluateConfigInProcess);
    await handlers.initialize({ positionEncodings: ["utf-16"] });
    await open(handlers, p.tsconfig);

    const db = await transform(handlers, "", DB_FILE);
    const registry = await transform(handlers, "", REGISTRY_FILE);

    expect(db.diagnostics).toEqual([
      { messageText: expect.stringContaining("kyselyTypePlugin"), start: 0, length: 0, code: 2 },
    ]);
    expect(db.text).toBe("export {};\n");
    expect(registry.diagnostics).toEqual([]);
  });

  test("reports db.tailor when kyselyTypePlugin writes a generated file instead of setting contentMapper", async () => {
    using p = projectWithOrderTable();
    fs.writeFileSync(
      p.config,
      ORDER_TABLE_CONFIG.replace("contentMapper: true", 'distPath: "./generated/db.ts"'),
    );
    const handlers = createContentMapperHandlers(evaluateConfigInProcess);
    await handlers.initialize({ positionEncodings: ["utf-16"] });
    await open(handlers, p.tsconfig);

    const db = await transform(handlers, "", DB_FILE);

    expect(db.diagnostics).toEqual([
      {
        messageText: expect.stringContaining("contentMapper: true"),
        start: 0,
        length: 0,
        code: 2,
      },
    ]);
    expect(db.text).toBe("export {};\n");
  });

  test("reports db.tailor when a TailorDB definition fails to load, and still types registry.tailor", async () => {
    using p = projectWithOrderTable();
    const handlers = createContentMapperHandlers(evaluateConfigInProcess);
    await handlers.initialize({ positionEncodings: ["utf-16"] });
    await open(handlers, p.tsconfig);

    fs.writeFileSync(path.join(p.dir, "tailordb", "order.ts"), "export const order = ;\n");
    using _logger = silenceLogger("error");
    const opened = await open(handlers, p.tsconfig);

    const db = await transform(handlers, "", DB_FILE);
    const registry = await transform(handlers, "", REGISTRY_FILE);

    expect(opened.configIdentity).toEqual(expect.any(String));
    expect(db.diagnostics).toEqual([
      { messageText: expect.stringContaining("order.ts"), start: 0, length: 0, code: 2 },
    ]);
    expect(registry.diagnostics).toEqual([]);
  });

  test("keeps watching the files of the last good evaluation when a TailorDB definition fails to load", async () => {
    using p = project();
    const order = path.join(p.dir, "tailordb", "order.ts");
    const evaluations: Evaluation[] = [
      { registryTypes: "export {};\n", files: [order] },
      { registryTypes: "export {};\n", kyselyError: "order.ts: unexpected token", files: [] },
    ];
    const handlers = createContentMapperHandlers(() => Promise.resolve(evaluations.shift()!));
    await handlers.initialize({ positionEncodings: ["utf-16"] });
    await open(handlers, p.tsconfig);

    const opened = await open(handlers, p.tsconfig);

    expect(opened.watchedFiles).toEqual(expect.arrayContaining([p.config, order]));
  });

  test("changes its identity and db.tailor types when a TailorDB definition changes", async () => {
    using p = projectWithOrderTable();
    const handlers = createContentMapperHandlers(evaluateConfigInProcess);
    await handlers.initialize({ positionEncodings: ["utf-16"] });
    const before = await open(handlers, p.tsconfig);

    fs.writeFileSync(
      path.join(p.dir, "tailordb", "order.ts"),
      ORDER_TABLE.replace('["PAID", "OPEN"]', '["PAID", "OPEN", "VOID"]'),
    );
    const after = await open(handlers, p.tsconfig);

    expect(after.configIdentity).not.toBe(before.configIdentity);
    expect((await transform(handlers, "", DB_FILE)).text).toContain(
      'status: "PAID" | "OPEN" | "VOID";',
    );
  });

  test("changes its identity and types when the config changes", async () => {
    using p = project();
    const handlers = createContentMapperHandlers(evaluateConfigInProcess);
    await handlers.initialize({ positionEncodings: ["utf-16"] });
    const before = await open(handlers, p.tsconfig);

    fs.writeFileSync(p.config, CONFIG.replace('stage: "dev"', 'stage: "dev", region: "tokyo"'));
    const after = await open(handlers, p.tsconfig);

    expect(after.configIdentity).not.toBe(before.configIdentity);
    expect((await transform(handlers, "", REGISTRY_FILE)).text).toContain("region: string;");
  });

  test("reports a config that fails to load on the file and keeps watching it", async () => {
    using p = project();
    const handlers = createContentMapperHandlers(evaluateConfigInProcess);
    await handlers.initialize({ positionEncodings: ["utf-16"] });
    await open(handlers, p.tsconfig);

    fs.writeFileSync(p.config, "export default ;\n");
    using _logger = silenceLogger("error");
    const opened = await open(handlers, p.tsconfig);
    const result = await transform(handlers, "", REGISTRY_FILE);

    expect(opened.watchedFiles).toEqual(expect.arrayContaining([p.config]));
    expect(result.diagnostics).toEqual([
      { messageText: expect.stringContaining("tailor.config.ts"), start: 0, length: 0, code: 2 },
    ]);
  });

  test("names the file a failing config points at", async () => {
    using p = project();
    fs.writeFileSync(p.config, 'throw new Error("config is broken");\n');

    const evaluation = await evaluateConfigInProcess(p.config);

    expect(evaluation.error).toBe("tailor.config.ts: config is broken");
  });

  test("watches the tailor.config.ts a nearer directory could add above the one it uses", async () => {
    using p = project();
    const nested = path.join(p.dir, "packages", "app");
    fs.mkdirSync(nested, { recursive: true });
    const handlers = createContentMapperHandlers(evaluateConfigInProcess);
    await handlers.initialize({ positionEncodings: ["utf-16"] });

    const opened = await open(handlers, path.join(nested, "tsconfig.json"));

    expect(opened.watchedFiles).toEqual(
      expect.arrayContaining([
        p.config,
        path.join(nested, "tailor.config.ts"),
        path.join(p.dir, "packages", "tailor.config.ts"),
      ]),
    );
  });

  test("reports a project without tailor.config.ts and watches for one", async () => {
    using tmp = tempDir("sdk-content-mapper-no-config-");
    const dir = tmp.dir;
    const handlers = createContentMapperHandlers(evaluateConfigInProcess);
    await handlers.initialize({ positionEncodings: ["utf-16"] });
    const opened = await open(handlers, path.join(dir, "tsconfig.json"));
    const result = await transform(handlers, "", REGISTRY_FILE);

    expect(opened.watchedFiles).toEqual([
      path.join(dir, "tailor.config.ts"),
      ...ancestors(dir).map((ancestor) => path.join(ancestor, "tailor.config.ts")),
    ]);
    expect(result.diagnostics).toEqual([
      {
        messageText: `No tailor.config.ts found in ${dir} or its parent directories`,
        start: 0,
        length: 0,
        code: 2,
      },
    ]);
  });

  test("exports only types for the named project and leaves the local registry alone", async () => {
    using p = project();
    const handlers = createContentMapperHandlers(evaluateConfigInProcess);
    const opened = await open(handlers, p.tsconfig, { exportName: "Env" });
    expect(opened.optionDiagnostics).toEqual([]);
    const named = await transform(handlers, "", NAMED_FILE);
    expect(named.text).toContain('"Env": { Env:');
    expect(named.text).toContain("stage: string");
    expect(named.text).not.toContain("dev");
    expect(named.text).not.toContain("GetDB");
    expect((await transform(handlers, "", REGISTRY_FILE)).text).not.toContain('"Env": { Env:');
  });

  test.each(["", "  ", 42, null])(
    "rejects invalid exportName %j at the option",
    async (exportName) => {
      using p = project();
      const handlers = createContentMapperHandlers(evaluateConfigInProcess);
      const opened = await open(handlers, p.tsconfig, { exportName });
      expect(opened.optionDiagnostics).toMatchObject([{ path: ["exportName"], code: 3 }]);
      expect((await transform(handlers, "", NAMED_FILE)).text).toBe("export {};\n");
    },
  );

  test(
    "tracks named direct references and rejects collisions instead of merging projects",
    { timeout: 60_000 },
    async () => {
      using p = project();
      using orders = projectWithOrderTable();
      using other = project();
      const base = path.join(orders.dir, "base.json");
      const tsconfig = path.join(orders.dir, "tsconfig.build.json");
      const table = path.join(orders.dir, "tailordb/order.ts");
      fs.writeFileSync(
        base,
        JSON.stringify({
          contentMappers: [
            {
              package: "@tailor-platform/sdk",
              extensions: [".tailor"],
              options: { exportName: "Generated" },
            },
          ],
        }),
      );
      fs.writeFileSync(tsconfig, '{ "extends": "./base.json", }');
      fs.writeFileSync(other.tsconfig, "{}");
      fs.writeFileSync(
        p.tsconfig,
        JSON.stringify({
          references: [
            { path: path.relative(p.dir, tsconfig) },
            { path: path.relative(p.dir, other.dir) },
          ],
        }),
      );
      const entry = fileURLToPath(
        new URL("../../../dist/cli/content-mapper/mapper-main.mjs", import.meta.url),
      );
      const evaluate = vi.fn(evaluateInFreshProcess(entry));
      const handlers = createContentMapperHandlers(evaluate);
      const opened = await open(handlers, p.tsconfig);
      expect(opened.optionDiagnostics).toEqual([]);
      expect(opened.watchedFiles).toEqual(
        expect.arrayContaining([tsconfig, base, orders.config, table, other.tsconfig]),
      );
      expect(evaluate).not.toHaveBeenCalledWith(other.config);
      const named = await transform(handlers, "", NAMED_FILE);
      expect(named.text).toContain('"Generated": { Env:');
      expect(named.text).toContain('status: "PAID" | "OPEN"');
      expect(named.text).not.toContain("stage: string");

      fs.writeFileSync(table, ORDER_TABLE.replace("PAID", "CLOSED"));
      const changed = await open(handlers, p.tsconfig);
      expect(changed.configIdentity).not.toBe(opened.configIdentity);
      expect((await transform(handlers, "", NAMED_FILE)).text).toContain("CLOSED");
      expect((await transform(handlers, "", REGISTRY_FILE)).text).toContain("stage: string");

      const duplicate = await open(handlers, p.tsconfig, { exportName: "Generated" });
      expect(duplicate.optionDiagnostics).toMatchObject([
        { messageText: expect.stringContaining('Duplicate exportName "Generated"') },
      ]);
      expect((await transform(handlers, "", NAMED_FILE)).text).toBe("export {};\n");
    },
  );

  test("resolves referenced types for a consumer without a local Tailor config", async () => {
    using consumer = tempDir("mapper-consumer-");
    using orders = project();
    fs.writeFileSync(
      orders.tsconfig,
      JSON.stringify({
        contentMappers: [
          {
            package: "@tailor-platform/sdk",
            extensions: [".tailor"],
            options: { exportName: "Orders" },
          },
        ],
      }),
    );
    const tsconfig = path.join(consumer.dir, "tsconfig.json");
    fs.writeFileSync(tsconfig, JSON.stringify({ references: [{ path: orders.dir }] }));
    const handlers = createContentMapperHandlers(evaluateConfigInProcess);
    await open(handlers, tsconfig);
    const result = await transform(handlers, "", NAMED_FILE);
    expect(result.diagnostics).toEqual([]);
    expect(result.text).toContain("stage: string");
    expect(result.text).toContain('"Orders": { Env:');
  });

  test("reports options it does not take", async () => {
    using p = project();
    const handlers = createContentMapperHandlers(evaluateConfigInProcess);
    await handlers.initialize({ positionEncodings: ["utf-16"] });

    expect((await open(handlers, p.tsconfig, { temporal: true })).optionDiagnostics).toEqual([
      {
        path: ["temporal"],
        messageText: 'Unknown content mapper option "temporal". Expected exportName.',
        code: 3,
      },
    ]);
  });
});

describe("initialize", () => {
  test("negotiates UTF-16 positions when offered", async () => {
    expect(
      await createContentMapperHandlers(evaluateConfigInProcess).initialize({
        positionEncodings: ["utf-8", "utf-16"],
        protocolVersion: 1,
      }),
    ).toEqual({ protocolVersion: 1, positionEncoding: "utf-16", diagnosticSource: "tailor" });
  });

  test("negotiates UTF-8 positions when UTF-16 is not offered", async () => {
    using p = project();
    const handlers = createContentMapperHandlers(evaluateConfigInProcess);
    expect(await handlers.initialize({ positionEncodings: ["utf-8"] })).toMatchObject({
      positionEncoding: "utf-8",
    });
    await open(handlers, p.tsconfig);

    const result = await transform(handlers, "café ✓", REGISTRY_FILE);

    expect(result.mappings[0]![3]).toBe(Buffer.byteLength("café ✓"));
  });
});
