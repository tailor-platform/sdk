import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, aroundEach, beforeAll, describe, expect, test } from "vitest";
import { db } from "#/configure/services/tailordb/schema";
import { parseTypes } from "#/parser/service/tailordb/index";
import { generateSchemaDDL, type DDLTableConfig } from "#/utils/tailordb-ddl";
import { toSchemaOutputs } from "#/utils/test/internal";
import { createKyselyPGlite } from "#/vitest/pglite-kysely";
import { generatePGliteSchemaModule, toDDLTables } from "./pglite-schema";
import { kyselyTypePlugin } from "./index";
import type { TailorDBType } from "#/parser/service/tailordb/types";
import type { TailorDBReadyContext } from "#/plugin/types";

const everyType = db.table("EveryType", {
  uuidField: db.uuid(),
  stringField: db.string(),
  boolField: db.bool(),
  intField: db.int(),
  floatField: db.float(),
  decimalField: db.decimal({ scale: 2 }),
  dateField: db.date(),
  datetimeField: db.datetime(),
  timeField: db.time(),
  enumField: db.enum(["A", "B"]),
  nestedField: db.object({ name: db.string(), at: db.datetime({ optional: true }) }),
  nestedList: db.object({ n: db.int() }, { array: true }),
  tags: db.string({ array: true }),
  optionalInt: db.int({ optional: true }),
  withDefault: db.string().default("pending"),
  ...db.fields.timestamps(),
});

const invoice = db
  .table("Invoice", {
    invoiceNumber: db.string().serial({ start: 1000, format: "INV-%05d" }),
    sequentialId: db.int().serial({ start: 1, maxValue: 999999 }),
    email: db.string().unique(),
    region: db.string(),
  })
  .indexes({ fields: ["region", "email"], unique: true }, { fields: ["region", "invoiceNumber"] });

const ticket = db.table("Ticket", {
  code: db.string().serial({ start: 255, format: "T-%04X" }),
});

function parsed(
  tables: Record<string, unknown>,
  namespace = "tailordb",
): Record<string, TailorDBType> {
  return parseTypes(toSchemaOutputs(tables), namespace, {});
}

interface CtxPluginConfig {
  distPath: string;
  pgliteSchemaPath?: string;
}

function ctx(
  namespaces: { namespace: string; tables: Record<string, TailorDBType> }[],
  pluginConfig: CtxPluginConfig,
): TailorDBReadyContext<typeof pluginConfig> {
  return {
    tailordb: namespaces.map((ns) => ({
      namespace: ns.namespace,
      tables: ns.tables,
      sourceInfo: new Map(),
      pluginAttachments: new Map(),
    })),
    auths: {},
    baseDir: "/test",
    configPath: "tailor.config.ts",
    pluginConfig,
  };
}

describe("toDDLTables", () => {
  test("carries the parsed field configs and unique indexes through", () => {
    const [table] = toDDLTables(parsed({ Invoice: invoice }));
    expect(table!.name).toBe("Invoice");
    expect(table!.fields.id).toMatchObject({ type: "uuid" });
    expect(table!.fields.email).toMatchObject({ type: "string", required: true, unique: true });
    expect(table!.fields.invoiceNumber!.serial).toEqual({
      start: 1000,
      maxValue: undefined,
      format: "INV-%05d",
    });
    expect(table!.fields.sequentialId!.serial).toEqual({
      start: 1,
      maxValue: 999999,
      format: undefined,
    });
    expect(table!.indexes).toEqual({
      idx_region_email: { fields: ["region", "email"], unique: true },
      idx_region_invoiceNumber: { fields: ["region", "invoiceNumber"], unique: undefined },
    });
  });

  test("an integer serial made optional by clone or pickFields keeps its column nullable", () => {
    const source = db.table("Source", { seq: db.int().serial({ start: 1 }) });
    const ddl = generateSchemaDDL(
      toDDLTables(
        parsed({
          ViaClone: db.table("ViaClone", { seq: source.fields.seq.clone({ optional: true }) }),
          ViaPick: db.table("ViaPick", source.pickFields(["seq"], { optional: true })),
        }),
      ),
    );
    expect(ddl).toContain(`"seq" integer DEFAULT nextval('"ViaClone_seq_ee82dec4_seq"')`);
    expect(ddl).toContain(`"seq" integer DEFAULT nextval('"ViaPick_seq_529ef848_seq"')`);
  });
});

describe("generatePGliteSchemaModule", () => {
  test("exports one script per namespace and escapes template literal syntax", () => {
    const content = generatePGliteSchemaModule([
      { namespace: "tailordb", tables: parsed({ Invoice: invoice, EveryType: everyType }) },
      {
        namespace: "other",
        tables: parsed(
          {
            Tick: db.table("Tick", { v: db.string().default("`${x}") }),
            Cr: db.table("Cr", { v: db.string().default("a\r\nb") }),
          },
          "other",
        ),
      },
    ]);

    expect(content).toContain("DO NOT EDIT");
    expect(content).toContain("export const pgliteSchema = {");
    expect(content).toContain(
      '  "tailordb": `CREATE OR REPLACE FUNCTION tailor_int_avg(bigint[]) RETURNS double precision',
    );
    expect(content).toContain(
      'CREATE SEQUENCE IF NOT EXISTS "Invoice_invoiceNumber_3240f76b_seq" START WITH 1000 MINVALUE 1000;',
    );
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "Invoice" (');
    expect(content).toContain('CREATE TABLE IF NOT EXISTS "EveryType" (');
    expect(content).toContain('"createdAt" timestamptz NOT NULL DEFAULT now()');
    expect(content).toContain('"email" text NOT NULL UNIQUE');
    expect(content).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "Invoice_idx_region_email_7fe66af8_idx" ON "Invoice" ("region", "email");',
    );
    expect(content).not.toContain("Invoice_idx_region_invoiceNumber");
    expect(content).toContain('  "other": `CREATE TABLE IF NOT EXISTS "Tick" (');
    expect(content).toContain("\"v\" text NOT NULL DEFAULT '\\`\\${x}'");
    expect(content).toContain("\"v\" text NOT NULL DEFAULT 'a\\r\nb'");
    expect(content).toMatch(/\n} as const;\n$/);
  });
});

describe("kyselyTypePlugin pgliteSchemaPath", () => {
  const namespaces = [{ namespace: "tailordb", tables: parsed({ Invoice: invoice }) }];

  test("emits the schema module next to the types when configured", async () => {
    const config = { distPath: "/out/tailordb.ts", pgliteSchemaPath: "/out/tailordb.pglite.ts" };
    const result = await kyselyTypePlugin(config).onTailorDBReady!(ctx(namespaces, config));
    expect(result.files.map((f) => f.path)).toEqual([config.distPath, config.pgliteSchemaPath]);
    expect(result.files[1]!.content).toContain("export const pgliteSchema = {");
  });

  test.each([
    ["./generated/shared.ts", "./generated/shared.ts", "tailor.config.ts"],
    ["./generated/shared.ts", "./generated/nested/../shared.ts", "tailor.config.ts"],
    ["./generated/shared.ts", resolve("generated/shared.ts"), "tailor.config.ts"],
    ["./generated/shared.ts", "/proj/app/generated/shared.ts", "/proj/app/tailor.config.ts"],
  ])(
    "rejects overlapping output paths %s and %s for %s",
    async (distPath, pgliteSchemaPath, configPath) => {
      const config = { distPath, pgliteSchemaPath };
      await expect(
        kyselyTypePlugin(config).onTailorDBReady!({ ...ctx(namespaces, config), configPath }),
      ).rejects.toThrow(/distPath and pgliteSchemaPath must resolve to different files/);
    },
  );

  test("rejects overlapping output paths even without tables", async () => {
    const config = { distPath: "./shared.ts", pgliteSchemaPath: "./shared.ts" };
    await expect(kyselyTypePlugin(config).onTailorDBReady!(ctx([], config))).rejects.toThrow(
      /distPath and pgliteSchemaPath must resolve to different files/,
    );
  });

  test("allows the same basename in different output directories", async () => {
    const config = { distPath: "./types/shared.ts", pgliteSchemaPath: "./schema/shared.ts" };
    const result = await kyselyTypePlugin(config).onTailorDBReady!(ctx(namespaces, config));
    expect(result.files.map((file) => file.path)).toEqual([
      config.distPath,
      config.pgliteSchemaPath,
    ]);
  });

  test("emits only the types when not configured", async () => {
    const config = { distPath: "/out/tailordb.ts" };
    const result = await kyselyTypePlugin(config).onTailorDBReady!(ctx(namespaces, config));
    expect(result.files.map((f) => f.path)).toEqual([config.distPath]);
  });

  test("emits nothing for a project without tables", async () => {
    const config = { distPath: "/out/tailordb.ts", pgliteSchemaPath: "/out/tailordb.pglite.ts" };
    const result = await kyselyTypePlugin(config).onTailorDBReady!(
      ctx([{ namespace: "tailordb", tables: {} }], config),
    );
    expect(result.files).toEqual([]);
  });
});

describe("generated DDL on PGlite", () => {
  const pglite = new PGlite();
  // oxlint-disable-next-line typescript/no-explicit-any -- rows are asserted by shape below
  const kysely = createKyselyPGlite<any>(pglite);
  const ddl = generateSchemaDDL(
    toDDLTables(parsed({ EveryType: everyType, Invoice: invoice, Ticket: ticket })),
  );

  // Loading the Postgres WASM binary takes seconds when the whole suite runs.
  beforeAll(() => pglite.waitReady, 60_000);
  afterAll(() => kysely.destroy());

  test("applies, and applies again without error", async () => {
    await pglite.exec(ddl);
    await pglite.exec(ddl);
    const tables = await pglite.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1",
    );
    expect(tables.rows.map((r) => r.table_name)).toEqual(["EveryType", "Invoice", "Ticket"]);
  });

  test("round-trips every field type through getDB-shaped inserts", async () => {
    const at = new Date("2024-01-02T03:04:05.000Z");
    await kysely
      .insertInto("EveryType")
      .values({
        uuidField: "0f5b7d4e-0000-4000-8000-000000000000",
        stringField: "s",
        boolField: true,
        intField: 3,
        floatField: 1.5,
        decimalField: "12.345",
        dateField: "2024-01-02",
        datetimeField: at,
        timeField: "12:34",
        enumField: "A",
        nestedField: JSON.stringify({ name: "n" }),
        nestedList: JSON.stringify([{ n: 1 }, { n: 2 }]),
        tags: ["a", "b"],
      })
      .execute();

    const row = await kysely.selectFrom("EveryType").selectAll().executeTakeFirstOrThrow();
    expect(row.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(row.uuidField).toBe("0f5b7d4e-0000-4000-8000-000000000000");
    expect(row.boolField).toBe(true);
    expect(row.intField).toBe(3);
    expect(row.floatField).toBe(1.5);
    expect(row.decimalField).toBe("12.35");
    expect(row.dateField).toEqual(new Date("2024-01-02T00:00:00.000Z"));
    expect(row.datetimeField).toEqual(at);
    expect(row.timeField).toBe("12:34:00");
    expect(row.enumField).toBe("A");
    expect(row.nestedField).toEqual({ name: "n" });
    expect(row.nestedList).toEqual([{ n: 1 }, { n: 2 }]);
    expect(row.tags).toEqual(["a", "b"]);
    expect(row.optionalInt).toBeNull();
    expect(row.withDefault).toBe("pending");
    expect(row.createdAt).toBeInstanceOf(Date);
    expect(row.updatedAt).toBeInstanceOf(Date);
  });

  test("serial fields are assigned by the database and unique constraints hold", async () => {
    await kysely
      .insertInto("Invoice")
      .values([
        { email: "a@example.com", region: "jp" },
        { email: "b@example.com", region: "jp" },
      ])
      .execute();
    const rows = await kysely
      .selectFrom("Invoice")
      .select(["invoiceNumber", "sequentialId"])
      .orderBy("sequentialId")
      .execute();
    expect(rows).toEqual([
      { invoiceNumber: "INV-01000", sequentialId: 1 },
      { invoiceNumber: "INV-01001", sequentialId: 2 },
    ]);

    await expect(
      kysely.insertInto("Invoice").values({ email: "a@example.com", region: "us" }).execute(),
    ).rejects.toThrow(/unique/i);
    await expect(
      kysely.insertInto("Invoice").values({ email: "c@example.com", region: "jp" }).execute(),
    ).resolves.toBeDefined();
  });

  test("hexadecimal serial formats are rendered by the database", async () => {
    await kysely.insertInto("Ticket").defaultValues().execute();
    await kysely.insertInto("Ticket").defaultValues().execute();
    const rows = await kysely.selectFrom("Ticket").select("code").orderBy("code").execute();
    expect(rows).toEqual([{ code: "T-00FF" }, { code: "T-0100" }]);
  });
});

describe("derived DDL name collisions on PGlite", () => {
  const pglite = new PGlite();
  const tables: DDLTableConfig[] = [
    {
      name: "A_B",
      fields: { C: { type: "string", serial: { start: 10 } } },
      indexes: { C: { fields: ["C"], unique: true } },
    },
    {
      name: "A",
      fields: { B_C: { type: "string", serial: { start: 100 } } },
      indexes: { B_C: { fields: ["B_C"], unique: true } },
    },
  ];
  beforeAll(async () => {
    await pglite.exec(generateSchemaDDL(tables));
    await pglite.exec(generateSchemaDDL(tables));
  }, 60_000);
  afterAll(() => pglite.close());

  test("keeps underscore-separated serial sources independent", async () => {
    const first = await pglite.query('INSERT INTO "A_B" DEFAULT VALUES RETURNING "C"');
    const second = await pglite.query('INSERT INTO "A" DEFAULT VALUES RETURNING "B_C"');
    expect(first.rows).toEqual([{ C: "10" }]);
    expect(second.rows).toEqual([{ B_C: "100" }]);
  });

  test("enforces both underscore-separated unique indexes", async () => {
    await pglite.exec(`INSERT INTO "A_B" ("C") VALUES ('duplicate-first')`);
    await expect(pglite.exec(`INSERT INTO "A_B" ("C") VALUES ('duplicate-first')`)).rejects.toThrow(
      /unique/i,
    );
    await pglite.exec(`INSERT INTO "A" ("B_C") VALUES ('duplicate-second')`);
    await expect(
      pglite.exec(`INSERT INTO "A" ("B_C") VALUES ('duplicate-second')`),
    ).rejects.toThrow(/unique/i);
  });
});

describe("sequence ownership on PGlite", () => {
  const pglite = new PGlite();
  const ddl = generateSchemaDDL(toDDLTables(parsed({ Ticket: ticket })));

  beforeAll(() => pglite.waitReady, 60_000);
  afterAll(() => pglite.close());

  const nextCode = async () => {
    const { rows } = await pglite.query<{ code: string }>(
      'INSERT INTO "Ticket" DEFAULT VALUES RETURNING "code"',
    );
    return rows[0]!.code;
  };

  test("TRUNCATE ... RESTART IDENTITY resets a string serial to its start", async () => {
    await pglite.exec(ddl);
    expect(await nextCode()).toBe("T-00FF");
    expect(await nextCode()).toBe("T-0100");

    await pglite.exec('TRUNCATE "Ticket" RESTART IDENTITY');
    expect(await nextCode()).toBe("T-00FF");
  });

  test("dropping the table drops its sequence, so re-applying restarts from the start", async () => {
    await pglite.exec(ddl);
    await nextCode();

    await pglite.exec('DROP TABLE "Ticket"');
    const { rows } = await pglite.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM pg_class WHERE relkind = 'S'",
    );
    expect(rows[0]!.count).toBe(0);

    await pglite.exec(ddl);
    expect(await nextCode()).toBe("T-00FF");
  });
});

describe("relations written in the table definition", { timeout: 30_000 }, () => {
  const owner = db.table("Owner", { name: db.string() });
  const order = db.table("Order", {
    ownerID: db.uuid().relation({ type: "n-1", toward: { table: owner } }),
    ownerIDs: db.uuid({ array: true }).relation({ type: "keyOnly", toward: { table: owner } }),
    approverID: db
      .uuid({ optional: true })
      .unique()
      .relation({ type: "keyOnly", toward: { table: owner } }),
    info: db.object({
      reviewerID: db
        .uuid({ optional: true })
        .relation({ type: "keyOnly", toward: { table: owner } }),
    }),
    lines: db.object(
      { assigneeID: db.uuid().relation({ type: "keyOnly", toward: { table: owner } }) },
      { array: true },
    ),
  });

  const ddl = generateSchemaDDL(toDDLTables(parsed({ Owner: owner, Order: order })));
  let pglite: PGlite;

  aroundEach(async (runTest) => {
    pglite = new PGlite();
    try {
      await pglite.exec(ddl);
      await runTest();
    } finally {
      await pglite.close();
    }
  });

  test("declares UNIQUE on a keyOnly relation field with .unique()", () => {
    expect(ddl).toContain('"approverID" uuid UNIQUE');
  });

  test("rejects a row pointing at a missing parent, in every position a relation can be written", async () => {
    const { rows } = await pglite.query<{ id: string }>(
      `INSERT INTO "Owner" (name) VALUES ('a') RETURNING id`,
    );
    const id = rows[0]!.id;
    const missing = crypto.randomUUID();
    const insert = (ownerID: string, ownerIDs: string[], info: unknown, lines: unknown) =>
      pglite.query(
        `INSERT INTO "Order" ("ownerID", "ownerIDs", info, lines) VALUES ($1, $2, $3::jsonb, $4::jsonb)`,
        [ownerID, `{${ownerIDs.join(",")}}`, JSON.stringify(info), JSON.stringify(lines)],
      );

    await insert(id, [id], { reviewerID: id }, [{ assigneeID: id }]);
    await expect(insert(missing, [id], { reviewerID: id }, [])).rejects.toThrow(/foreign key/);
    await expect(insert(id, [missing], { reviewerID: id }, [])).rejects.toThrow(/not found/);
    await expect(insert(id, [id], { reviewerID: missing }, [])).rejects.toThrow(/not found/);
    await expect(insert(id, [id], {}, [{ assigneeID: missing }])).rejects.toThrow(/not found/);
  });

  test.each([
    ["an array field", { ownerIDs: true }],
    ["a field inside an object", { info: true }],
    ["a field inside an object array", { lines: true }],
  ] as const)("refuses to delete a parent that %s still points at", async (_, position) => {
    const { rows } = await pglite.query<{ id: string }>(
      `INSERT INTO "Owner" (name) VALUES ('a'), ('b') RETURNING id`,
    );
    const [held, spare] = [rows[0]!.id, rows[1]!.id];
    const pointing = (use: boolean, value: unknown, none: unknown) =>
      use ? JSON.stringify(value) : JSON.stringify(none);
    await pglite.query(
      `INSERT INTO "Order" ("ownerID", "ownerIDs", info, lines) VALUES ($1, $2, $3::jsonb, $4::jsonb)`,
      [
        spare,
        "ownerIDs" in position ? `{${held}}` : `{${spare}}`,
        pointing("info" in position, { reviewerID: held }, { reviewerID: spare }),
        pointing("lines" in position, [{ assigneeID: held }], [{ assigneeID: spare }]),
      ],
    );

    await expect(pglite.query(`DELETE FROM "Owner" WHERE id = $1`, [held])).rejects.toThrow(
      /still referenced from table `Order`/,
    );
  });
});

describe("unique written inside db.object() in the table definition", { timeout: 30_000 }, () => {
  const order = db.table("Order", {
    info: db.object({ code: db.string().unique(), tag: db.string({ optional: true }) }),
  });

  let pglite: PGlite;

  aroundEach(async (runTest) => {
    pglite = new PGlite();
    try {
      await pglite.exec(generateSchemaDDL(toDDLTables(parsed({ Order: order }))));
      await runTest();
    } finally {
      await pglite.close();
    }
  });

  test("rejects a second row with the same value of the unique member", async () => {
    const insert = (info: unknown) =>
      pglite.query(`INSERT INTO "Order" (info) VALUES ($1::jsonb)`, [JSON.stringify(info)]);

    await insert({ code: "a", tag: "x" });
    await insert({ code: "b", tag: "x" });
    await expect(insert({ code: "a", tag: "y" })).rejects.toThrow(
      /duplicate key value violates unique/,
    );
  });
});
