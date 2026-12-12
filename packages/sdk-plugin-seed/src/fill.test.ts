import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createCommonArgs, runCommand } from "@tailor-platform/sdk/cli";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { seedFillCommand } from "./fill";
import { fillSeedData } from "./seed-data";

const sdk = vi.hoisted(() => ({ loadSeedContext: vi.fn(), printTypeDefinitions: vi.fn() }));

const logger = await vi.hoisted(async () => {
  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
  const actual = await vi.importActual<typeof import("@tailor-platform/sdk/cli")>(
    "@tailor-platform/sdk/cli",
  );
  return mockCliLogger(actual.logger);
});

vi.mock("@tailor-platform/sdk/cli", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tailor-platform/sdk/cli")>()),
  ...sdk,
  logger,
}));

const uuid = z.uuid();

// The generated data dir lives outside the workspace, so the schema files it
// holds import the SDK and lines-db by resolved URL instead of by package name.
const sdkUrls = {
  root: import.meta.resolve("@tailor-platform/sdk"),
  linesDb: import.meta.resolve("lines-db"),
  test: import.meta.resolve("@tailor-platform/sdk/test"),
};

/**
 * The shape `seedPlugin` generates for a TailorDB table: `id` and the
 * hook-computed timestamps are optional in the schema, and the hook fills them
 * in before validation.
 */
function schemaSource(typeName: string): string {
  return `
import { db, t } from "${sdkUrls.root}";
import { defineSchema } from "${sdkUrls.linesDb}";
import { createStandardSchema, createTailorDBHook } from "${sdkUrls.test}";

const type = db
  .table("${typeName}", "${typeName}", {
    name: db.string(),
    serialNumber: db.int().serial({ start: 1 }),
    profile: db.object({ nickname: db.string({ optional: true }) }, { optional: true }),
    ...db.fields.timestamps(),
  })
  .validate(({ newRecord }, issues) => {
    if (!newRecord.name) {
      issues("name", "Name is required");
    }
  });

const schemaType = t.object({
  ...type.pickFields(["id", "createdAt", "updatedAt"], { optional: true }),
  ...type.omitFields(["id", "createdAt", "updatedAt", "serialNumber"]),
});

export const hook = createTailorDBHook(type);
export const schema = defineSchema(createStandardSchema(schemaType, hook, type));
`;
}

let dataDir: string;

async function writeTable(typeName: string, rows: string[]): Promise<string> {
  const jsonlPath = path.join(dataDir, `${typeName}.jsonl`);
  await writeFile(path.join(dataDir, `${typeName}.schema.ts`), schemaSource(typeName));
  await writeFile(jsonlPath, rows.length > 0 ? `${rows.join("\n")}\n` : "");
  return jsonlPath;
}

async function readRows(jsonlPath: string): Promise<Record<string, unknown>[]> {
  const content = await readFile(jsonlPath, "utf-8");
  return content
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("fillSeedData", () => {
  beforeEach(() => {
    dataDir = tempDirForTest("fill-seed-data-");
  });

  test("defaults to id, writing it into every row that lacks one", async () => {
    const jsonlPath = await writeTable("Widget", [
      '{"name":"second"}',
      '{"name":"first","note":"kept"}',
    ]);

    const result = await fillSeedData({ path: dataDir });

    expect(result.filled).toEqual([{ table: "Widget", file: jsonlPath, fields: ["id"], count: 2 }]);

    const rows = await readRows(jsonlPath);
    expect(rows.map((row) => row.name)).toEqual(["second", "first"]);
    expect(rows[1]?.note).toBe("kept");
    // Keys follow the table's field order, with undeclared ones after them.
    expect(Object.keys(rows[0] ?? {})).toEqual(["id", "name"]);
    expect(Object.keys(rows[1] ?? {})).toEqual(["id", "name", "note"]);
    for (const row of rows) {
      expect(uuid.safeParse(row.id).success, `id: ${String(row.id)}`).toBe(true);
      // The hook computes these before validation; only the named fields are written back.
      expect(row).not.toHaveProperty("createdAt");
      expect(row).not.toHaveProperty("updatedAt");
    }
  });

  test("fills the named fields, leaving a value the row already has alone", async () => {
    const jsonlPath = await writeTable("Widget", [
      '{"name":"dated","createdAt":"2020-01-02T03:04:05.000Z"}',
      '{"name":"undated"}',
    ]);

    const result = await fillSeedData({ path: dataDir, fields: ["id", "createdAt"] });

    expect(result.filled).toEqual([
      { table: "Widget", file: jsonlPath, fields: ["id", "createdAt"], count: 2 },
    ]);

    const rows = await readRows(jsonlPath);
    expect(rows[0]?.createdAt).toBe("2020-01-02T03:04:05.000Z");
    expect(rows[1]?.createdAt).toEqual(expect.any(String));
    for (const row of rows) {
      expect(Object.keys(row)).toEqual(["id", "name", "createdAt"]);
      expect(uuid.safeParse(row.id).success, `id: ${String(row.id)}`).toBe(true);
      expect(row).not.toHaveProperty("updatedAt");
    }
  });

  test("leaves a file that is missing none of the fields untouched", async () => {
    const jsonlPath = await writeTable("Widget", [
      '{"id":"11111111-1111-1111-1111-111111111111","name":"first"}',
    ]);
    const before = await readFile(jsonlPath, "utf-8");

    const result = await fillSeedData({ path: dataDir });

    expect(result.filled).toEqual([]);
    expect(result.output).toContain("Nothing to fill");
    await expect(readFile(jsonlPath, "utf-8")).resolves.toBe(before);
  });

  test("warns about a field no seeded table produces", async () => {
    const jsonlPath = await writeTable("Widget", ['{"name":"first"}']);
    const before = await readFile(jsonlPath, "utf-8");

    const result = await fillSeedData({ path: dataDir, fields: ["nope"] });

    expect(result.filled).toEqual([]);
    expect(result.output).toContain("No seed data produces a value for: nope");
    await expect(readFile(jsonlPath, "utf-8")).resolves.toBe(before);
  });

  test("fills a row while the data around it is still invalid", async () => {
    // `name` is required and wrongly typed here: filling must not depend on the
    // data being ready, since the ids are what you need to make it ready.
    const jsonlPath = await writeTable("Widget", ['{"name":42}', '{"unrelated":"row"}']);

    const result = await fillSeedData({ path: dataDir });

    expect(result.filled).toEqual([{ table: "Widget", file: jsonlPath, fields: ["id"], count: 2 }]);
    const rows = await readRows(jsonlPath);
    expect(rows[0]?.name).toBe(42);
    expect(rows[1]?.unrelated).toBe("row");
    for (const row of rows) {
      expect(uuid.safeParse(row.id).success, `id: ${String(row.id)}`).toBe(true);
    }
  });

  test("leaves a line that gains nothing byte for byte", async () => {
    const jsonlPath = await writeTable("Widget", [
      '{ "id":"11111111-1111-1111-1111-111111111111",  "name":"spaced" }',
      '{"name":"gains an id"}',
    ]);

    const result = await fillSeedData({ path: dataDir });

    expect(result.filled).toEqual([{ table: "Widget", file: jsonlPath, fields: ["id"], count: 1 }]);
    const lines = (await readFile(jsonlPath, "utf-8")).split("\n");
    // Untouched: the odd spacing survives because the line was never re-serialized.
    expect(lines[0]).toBe('{ "id":"11111111-1111-1111-1111-111111111111",  "name":"spaced" }');
    expect(JSON.parse(lines[1] ?? "{}")).toEqual({ id: expect.any(String), name: "gains an id" });
  });

  test("names the lines it could not read as a JSON object", async () => {
    const jsonlPath = await writeTable("Widget", [
      '{"name":"first"',
      '{"name":"second"}',
      '["not an object"]',
    ]);

    const result = await fillSeedData({ path: dataDir });

    expect(result.output).toContain(
      `${jsonlPath}: line(s) 1, 3 are not JSON objects, so nothing was filled in there`,
    );
    expect(result.filled).toEqual([{ table: "Widget", file: jsonlPath, fields: ["id"], count: 1 }]);
    const lines = (await readFile(jsonlPath, "utf-8")).split("\n");
    expect(lines[0]).toBe('{"name":"first"');
    expect(lines[2]).toBe('["not an object"]');
  });

  test("keeps an undeclared key named after an Object member", async () => {
    const jsonlPath = await writeTable("Widget", [
      '{"name":"first","toString":"kept","__proto__":"kept"}',
    ]);

    const result = await fillSeedData({ path: dataDir });

    expect(result.filled).toEqual([{ table: "Widget", file: jsonlPath, fields: ["id"], count: 1 }]);
    const rows = await readRows(jsonlPath);
    expect(Object.keys(rows[0] ?? {})).toEqual(["id", "name", "toString", "__proto__"]);
  });

  test("does not fill a field the platform assigns, such as a serial", async () => {
    const jsonlPath = await writeTable("Widget", ['{"name":"first"}']);
    const before = await readFile(jsonlPath, "utf-8");

    const result = await fillSeedData({ path: dataDir, fields: ["serialNumber"] });

    expect(result.filled).toEqual([]);
    expect(result.output).toContain("No seed data produces a value for: serialNumber");
    await expect(readFile(jsonlPath, "utf-8")).resolves.toBe(before);
  });

  test("writes nothing when a schema file predates the current generator", async () => {
    const widgetPath = await writeTable("Widget", ['{"name":"widget"}']);
    const stalePath = await writeTable("Gadget", ['{"name":"gadget"}']);
    // A schema file generated before the hook was exported.
    await writeFile(
      path.join(dataDir, "Gadget.schema.ts"),
      (await readFile(path.join(dataDir, "Gadget.schema.ts"), "utf-8")).replace(
        "export const hook =",
        "const hook =",
      ),
    );
    const widgetBefore = await readFile(widgetPath, "utf-8");

    await expect(fillSeedData({ path: dataDir })).rejects.toThrow(
      /Gadget\.schema\.ts does not export `hook`\. Run `tailor generate`/,
    );
    // Widget sorts before Gadget in neither direction that matters: whichever is
    // reached first, nothing is written once any schema file is stale.
    await expect(readFile(widgetPath, "utf-8")).resolves.toBe(widgetBefore);
    expect((await readRows(stalePath))[0]).not.toHaveProperty("id");
  });

  test("fills a row the table's own validate would reject", async () => {
    // The type requires `name`; this row has none, which is exactly the state
    // the fill exists to get ids into.
    const jsonlPath = await writeTable("Widget", ['{"note":"no name yet"}']);

    const result = await fillSeedData({ path: dataDir });

    expect(result.filled).toEqual([{ table: "Widget", file: jsonlPath, fields: ["id"], count: 1 }]);
    expect(uuid.safeParse((await readRows(jsonlPath))[0]?.id).success).toBe(true);
  });

  test("does not write an empty object for a nested field the row never had", async () => {
    const jsonlPath = await writeTable("Widget", ['{"name":"first"}']);

    const result = await fillSeedData({ path: dataDir, fields: ["id", "profile"] });

    expect(result.filled).toEqual([{ table: "Widget", file: jsonlPath, fields: ["id"], count: 1 }]);
    expect(result.output).toContain("No seed data produces a value for: profile");
    expect(await readRows(jsonlPath)).toEqual([{ id: expect.any(String), name: "first" }]);
  });

  test("fills only the named file when given a .jsonl path", async () => {
    const widgetPath = await writeTable("Widget", ['{"name":"widget"}']);
    const gadgetPath = await writeTable("Gadget", ['{"name":"gadget"}']);

    const result = await fillSeedData({ path: widgetPath });

    expect(result.filled.map(({ table }) => table)).toEqual(["Widget"]);
    const widgetId = (await readRows(widgetPath))[0]?.id;
    expect(uuid.safeParse(widgetId).success, `id: ${String(widgetId)}`).toBe(true);
    expect((await readRows(gadgetPath))[0]).not.toHaveProperty("id");
  });

  // Rewrites the file the way another tool saving mid-fill would: after the fill
  // read it, before the fill writes.
  async function editFileWhenHookRuns(typeName: string, content: string): Promise<void> {
    const schemaPath = path.join(dataDir, `${typeName}.schema.ts`);
    const jsonlPath = path.join(dataDir, `${typeName}.jsonl`);
    const source = (await readFile(schemaPath, "utf-8"))
      .replace("import { db, t }", 'import { writeFileSync } from "node:fs";\nimport { db, t }')
      .replace(
        "export const hook = createTailorDBHook(type);",
        `const baseHook = createTailorDBHook(type);
export const hook = (row) => {
  writeFileSync(${JSON.stringify(jsonlPath)}, ${JSON.stringify(content)});
  return baseHook(row);
};`,
      );
    await writeFile(schemaPath, source);
  }

  test("writes nothing when another tool changed a file while the fill ran", async () => {
    const jsonlPath = await writeTable("Widget", ['{"name":"mine"}']);
    const other = '{"name":"edited elsewhere"}\n';
    await editFileWhenHookRuns("Widget", other);

    const error = await fillSeedData({ path: dataDir }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/Widget\.jsonl.*was changed after it was read/);
    await expect(readFile(jsonlPath, "utf-8")).resolves.toBe(other);
  });

  test("writes no table when a conflict is found in another one", async () => {
    const gadgetPath = await writeTable("Gadget", ['{"name":"g"}']);
    const widgetPath = await writeTable("Widget", ['{"name":"w"}']);
    await editFileWhenHookRuns("Widget", '{"name":"edited"}\n');
    const gadgetBefore = await readFile(gadgetPath, "utf-8");

    await expect(fillSeedData({ path: dataDir })).rejects.toThrow(/was changed after it was read/);

    await expect(readFile(gadgetPath, "utf-8")).resolves.toBe(gadgetBefore);
    await expect(readFile(widgetPath, "utf-8")).resolves.toBe('{"name":"edited"}\n');
  });

  test.skipIf(process.platform === "win32")("keeps the permissions of a filled file", async () => {
    const jsonlPath = await writeTable("Widget", ['{"name":"a"}']);
    await chmod(jsonlPath, 0o640);

    await fillSeedData({ path: dataDir });

    expect((await stat(jsonlPath)).mode & 0o777).toBe(0o640);
    expect((await readRows(jsonlPath))[0]).toHaveProperty("id");
  });

  test("fills the first row of a file that starts with a byte order mark and keeps the mark", async () => {
    const jsonlPath = await writeTable("Widget", []);
    await writeFile(jsonlPath, '\uFEFF{"name":"a"}\n{"name":"b"}\n');

    const result = await fillSeedData({ path: dataDir });

    const content = await readFile(jsonlPath, "utf-8");
    expect(content.startsWith("\uFEFF")).toBe(true);
    expect(result.filled[0]?.count).toBe(2);
    expect(JSON.parse(content.slice(1).split("\n")[0]!)).toHaveProperty("id");
  });
});

describe("seedFillCommand", () => {
  let distPath: string;
  let seedDataDir: string;

  beforeEach(async () => {
    distPath = tempDirForTest("fill-seed-command-");
    seedDataDir = path.join(distPath, "data");
    await mkdir(seedDataDir);
    sdk.loadSeedContext.mockResolvedValue({
      config: { path: path.join(distPath, "tailor.config.ts") },
      distPath,
      datasets: { preview: ["cogs", "shipments"] },
      idpUser: null,
      namespaces: [
        {
          namespace: "tailordb",
          types: ["Widget"],
          dependencies: { Widget: [] },
          selfRefTypes: [],
          requiredFields: { Widget: [] },
        },
      ],
    });
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  function runFill(args: string[]) {
    return runCommand(seedFillCommand, args, {
      // Parse global arguments like the plugin entrypoint.
      globalArgs: z.strictObject(createCommonArgs({ verboseAlias: "v" })),
    });
  }

  test("prints the type definitions loading the seed context generated", async () => {
    sdk.loadSeedContext.mockResolvedValue({
      ...(await sdk.loadSeedContext()),
      typeDefinitions: { written: true, path: path.resolve("tailor.d.ts") },
    });

    expect((await runFill([])).exitCode).toBe(0);

    expect(sdk.printTypeDefinitions).toHaveBeenCalledWith({
      written: true,
      path: path.resolve("tailor.d.ts"),
    });
  });

  test("loads a seed context that accepts tables several namespaces define", async () => {
    expect((await runFill([])).exitCode).toBe(0);

    expect(sdk.loadSeedContext).toHaveBeenCalledWith(
      expect.objectContaining({ allowSharedTableNames: true }),
    );
  });

  test.each([["--dataset", "preview"], ["--all-datasets"]])(
    "fills only dataset rows with %j, using the base schema files",
    async (...selection) => {
      await writeFile(path.join(seedDataDir, "Widget.schema.ts"), schemaSource("Widget"));
      const baseFile = path.join(seedDataDir, "Widget.jsonl");
      await writeFile(baseFile, '{"name":"base"}\n');
      const datasetFiles = [];
      for (const name of ["cogs", "shipments"]) {
        await mkdir(path.join(seedDataDir, name));
        const file = path.join(seedDataDir, name, "Widget.jsonl");
        await writeFile(file, `{"name":"${name}"}\n`);
        datasetFiles.push(file);
      }

      const result = await runFill([...selection, "--json"]);

      expect(result.exitCode).toBe(0);
      expect(logger.info.mock.calls.map(([message]) => message)).toEqual([
        "Filling dataset cogs",
        "Filling dataset shipments",
      ]);
      await expect(readFile(baseFile, "utf-8")).resolves.toBe('{"name":"base"}\n');
      for (const file of datasetFiles) {
        const [row] = await readRows(file);
        expect(uuid.safeParse(row?.id).success, `id: ${String(row?.id)}`).toBe(true);
      }
      expect(logger.out).toHaveBeenCalledWith({
        path: seedDataDir,
        datasets: ["cogs", "shipments"],
        filled: datasetFiles.map((file) => ({ table: "Widget", file, fields: ["id"], count: 1 })),
      });
    },
  );

  test("rejects a dataset together with a path", async () => {
    const result = await runFill(["--dataset", "cogs", seedDataDir]);

    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toContain(
      "--dataset and --all-datasets cannot be combined with a path",
    );
  });

  test("rejects all datasets together with a path", async () => {
    const result = await runFill(["--all-datasets", seedDataDir]);
    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toContain("cannot be combined with a path");
  });

  test("rejects all datasets combined with named datasets", async () => {
    const result = await runFill(["--all-datasets", "--dataset", "cogs"]);
    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toContain("cannot be combined with --dataset");
  });

  test("does not fill the base when all datasets selects nothing", async () => {
    const baseFile = path.join(seedDataDir, "Widget.jsonl");
    await writeFile(baseFile, '{"name":"base"}\n');
    const result = await runFill(["--all-datasets"]);
    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toContain("No dataset directories found");
    await expect(readFile(baseFile, "utf-8")).resolves.toBe('{"name":"base"}\n');
  });
});
