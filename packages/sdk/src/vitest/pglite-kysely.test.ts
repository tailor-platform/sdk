import { PGlite } from "@electric-sql/pglite";
import { Decimal } from "decimal.js";
import { sql } from "kysely";
import { describe, expect, test } from "vitest";
import { Temporal } from "#/runtime/temporal";
import {
  createKyselyPGlite,
  prepareFixtures,
  type PGliteClient,
  type PGliteQueryResult,
} from "./pglite-kysely";

interface Database {
  User: {
    id: string;
    email: string | null;
  };
}

interface RecordedQuery {
  sql: string;
  params: unknown[];
}

function createStubClient(
  rows: unknown[] = [],
  affectedRows?: number,
  fields?: PGliteQueryResult["fields"],
) {
  const queries: RecordedQuery[] = [];
  let closed = false;
  const client: PGliteClient = {
    query: (sql, params) => {
      queries.push({ sql, params: params ?? [] });
      return Promise.resolve({ rows, affectedRows, fields });
    },
    close: () => {
      closed = true;
      return Promise.resolve();
    },
  };
  return { client, queries, isClosed: () => closed };
}

describe("createKyselyPGlite", () => {
  test("compiles queries with Postgres placeholders and passes parameters", async () => {
    const { client, queries } = createStubClient([{ id: "1", email: null }]);
    const db = createKyselyPGlite<Database>(client);

    const rows = await db
      .selectFrom("User")
      .selectAll()
      .where("email", "=", "a@example.com")
      .execute();

    expect(rows).toEqual([{ id: "1", email: null }]);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toBe('select * from "User" where "email" = $1');
    expect(queries[0]?.params).toEqual(["a@example.com"]);
  });

  test("reports affected rows from updates", async () => {
    const { client } = createStubClient([], 3);
    const db = createKyselyPGlite<Database>(client);

    const result = await db
      .updateTable("User")
      .set({ email: "unknown@example.com" })
      .where("email", "is", null)
      .executeTakeFirst();

    expect(result.numUpdatedRows).toBe(3n);
  });

  test("wraps transactions in begin/commit", async () => {
    const { client, queries } = createStubClient();
    const db = createKyselyPGlite<Database>(client);

    await db.transaction().execute(async (trx) => {
      await trx.updateTable("User").set({ email: "x@example.com" }).execute();
    });

    expect(queries.map((q) => q.sql)).toEqual([
      "begin",
      'update "User" set "email" = $1',
      "commit",
    ]);
  });

  test("rolls back the transaction when the callback throws", async () => {
    const { client, queries } = createStubClient();
    const db = createKyselyPGlite<Database>(client);

    await expect(
      db.transaction().execute(async (trx) => {
        await trx.updateTable("User").set({ email: "x@example.com" }).execute();
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(queries.map((q) => q.sql)).toEqual([
      "begin",
      'update "User" set "email" = $1',
      "rollback",
    ]);
  });

  test("applies the configured isolation level", async () => {
    const { client, queries } = createStubClient();
    const db = createKyselyPGlite<Database>(client);

    await db
      .transaction()
      .setIsolationLevel("serializable")
      .execute(async (trx) => {
        await trx.selectFrom("User").selectAll().execute();
      });

    expect(queries[0]?.sql).toBe("start transaction isolation level serializable");
  });

  test("destroy closes the client", async () => {
    const { client, isClosed } = createStubClient();
    const db = createKyselyPGlite<Database>(client);
    await db.selectFrom("User").selectAll().execute();

    await db.destroy();

    expect(isClosed()).toBe(true);
  });

  test("rejects a query TailorDB does not accept without running it", async () => {
    const { client, queries } = createStubClient();
    const db = createKyselyPGlite<Database>(client);

    await expect(db.selectFrom("User").select("email").distinct().execute()).rejects.toThrow(
      "createKyselyPGlite: TailorDB does not accept `SELECT DISTINCT`, so this query fails at runtime.",
    );
    expect(queries).toEqual([]);
  });

  test("runs a query whose constructs and functions are allowed", async () => {
    const { client, queries } = createStubClient();
    const db = createKyselyPGlite<Database>(client, {
      allow: ["distinct"],
      allowFunctions: ["lower"],
    });

    await db
      .selectFrom("User")
      .select((eb) => eb.fn<string>("lower", ["email"]).as("e"))
      .distinct()
      .execute();

    expect(queries.map((query) => query.sql)).toEqual([
      'select distinct lower("email") as "e" from "User"',
    ]);
  });

  describe("on PGlite", { timeout: 30_000 }, () => {
    test("runs a query issued while a transaction is open after the transaction commits", async () => {
      const db = createKyselyPGlite<Database>(new PGlite());
      try {
        await sql`CREATE TABLE "User" (id text PRIMARY KEY, email text)`.execute(db);
        await db.insertInto("User").values({ id: "1", email: null }).execute();

        let outside: Promise<unknown> | undefined;
        await db.transaction().execute(async (trx) => {
          await trx.insertInto("User").values({ id: "2", email: null }).execute();
          outside = db
            .insertInto("User")
            .values({ id: "1", email: null })
            .execute()
            .catch((error: unknown) => error);
          await new Promise((resolve) => setTimeout(resolve, 10));
        });

        expect(await outside).toMatchObject({ message: expect.stringMatching(/duplicate key/) });
        const rows = await db.selectFrom("User").select("id").orderBy("id").execute();
        expect(rows).toEqual([{ id: "1" }, { id: "2" }]);
      } finally {
        await db.destroy();
      }
    });
  });
});

interface TemporalDatabase {
  Event: {
    day: string | Temporal.PlainDate;
    at: Date | Temporal.Instant;
    time: string | Temporal.PlainTime;
    days: (string | Temporal.PlainDate | null)[];
  };
}

const DATE_OID = 1082;
const TIME_OID = 1083;
const TIMESTAMPTZ_OID = 1184;
const DATE_ARRAY_OID = 1182;

const eventFields = [
  { name: "day", dataTypeID: DATE_OID },
  { name: "at", dataTypeID: TIMESTAMPTZ_OID },
  { name: "time", dataTypeID: TIME_OID },
  { name: "days", dataTypeID: DATE_ARRAY_OID },
];

const pgliteEventRow = () => ({
  day: new Date("2026-03-14T00:00:00.000Z"),
  at: new Date("2026-03-14T09:30:00.123Z"),
  time: "09:30:15.5",
  days: [new Date("2026-03-14T00:00:00.000Z")],
});

describe("createKyselyPGlite Temporal support", () => {
  test("passes Temporal parameters to PGlite as the strings Postgres accepts", async () => {
    const { client, queries } = createStubClient();
    const db = createKyselyPGlite<TemporalDatabase>(client);

    await db
      .insertInto("Event")
      .values({
        day: Temporal.PlainDate.from("2026-03-14"),
        at: Temporal.Instant.from("2026-03-14T09:30:00.123456789Z"),
        time: Temporal.PlainTime.from("09:30:15"),
        days: [Temporal.PlainDate.from("2026-03-14")],
      })
      .execute();

    expect(queries[0]?.params).toEqual([
      "2026-03-14",
      "2026-03-14T09:30:00.123Z",
      "09:30",
      ["2026-03-14"],
    ]);
  });

  test("reads date, timestamptz, and time columns back as Temporal values when temporal is enabled", async () => {
    const { client } = createStubClient([pgliteEventRow()], undefined, eventFields);
    const db = createKyselyPGlite<TemporalDatabase>(client, { temporal: true });

    const row = await db.selectFrom("Event").selectAll().executeTakeFirstOrThrow();

    expect(row.day).toBeInstanceOf(Temporal.PlainDate);
    expect(row.day.toString()).toBe("2026-03-14");
    expect(row.at).toBeInstanceOf(Temporal.Instant);
    expect(row.at.toString()).toBe("2026-03-14T09:30:00.123Z");
    expect(row.time).toBeInstanceOf(Temporal.PlainTime);
    expect(row.time.toString()).toBe("09:30:00");
    expect(row.days.map((day) => day?.toString())).toEqual(["2026-03-14"]);
  });

  test("keeps the values PGlite returns when temporal is not enabled", async () => {
    const { client } = createStubClient([pgliteEventRow()], undefined, eventFields);
    const db = createKyselyPGlite<TemporalDatabase>(client);

    const row = await db.selectFrom("Event").selectAll().executeTakeFirstOrThrow();

    expect(row).toEqual(pgliteEventRow());
  });

  test("reads Temporal values from the Postgres text that older PGlite versions return", async () => {
    const { client } = createStubClient(
      [
        {
          day: "2026-03-14",
          at: "2026-03-14 09:30:00.123456+00",
          time: "09:30:15.5",
          days: '{2026-03-14,NULL,"2026-03-15"}',
        },
      ],
      undefined,
      eventFields,
    );
    const db = createKyselyPGlite<TemporalDatabase>(client, { temporal: true });

    const row = await db.selectFrom("Event").selectAll().executeTakeFirstOrThrow();

    expect(row.day.toString()).toBe("2026-03-14");
    expect(row.at.toString()).toBe("2026-03-14T09:30:00.123Z");
    expect(row.time.toString()).toBe("09:30:00");
    expect(row.days.map((day) => day?.toString() ?? null)).toEqual([
      "2026-03-14",
      null,
      "2026-03-15",
    ]);
  });
});

describe("createKyselyPGlite with decimal", () => {
  interface PriceDatabase {
    Item: { id: string; price: string; history: string[] };
  }
  const numericFields = [
    { name: "price", dataTypeID: 1700 },
    { name: "history", dataTypeID: 1231 },
    { name: "id", dataTypeID: 25 },
  ];

  test("reads numeric columns back as Decimal, whatever the SQL called them", async () => {
    const { client } = createStubClient(
      [{ price: "9.990000", history: ["1.5", "2"], id: "a" }],
      undefined,
      numericFields,
    );
    const db = createKyselyPGlite<PriceDatabase>(client, { decimal: Decimal });

    const row = await db.selectFrom("Item").selectAll().executeTakeFirstOrThrow();

    expect(Decimal.isDecimal(row.price)).toBe(true);
    expect(String(row.price)).toBe("9.99");
    expect(row.history.map(String)).toEqual(["1.5", "2"]);
    expect(row.id).toBe("a");
  });

  test("sends a Decimal parameter as plain-notation text", async () => {
    const { client, queries } = createStubClient();
    const db = createKyselyPGlite<PriceDatabase>(client, { decimal: Decimal });

    await db
      .insertInto("Item")
      .values({ id: "a", price: new Decimal("1e-7") as never, history: [] })
      .execute();

    expect(queries[0]?.params).toContain("0.0000001");
  });

  test(
    "round-trips Decimal through a real numeric column, an aggregate and a numeric array",
    { timeout: 30_000 },
    async () => {
      const pglite = new PGlite();
      await pglite.exec(
        'create table "Item" (id text primary key, price numeric(20, 6) not null, history numeric[] not null)',
      );
      const db = createKyselyPGlite<PriceDatabase>(pglite, { decimal: Decimal });

      await db
        .insertInto("Item")
        .values([
          { id: "a", price: new Decimal("1.5") as never, history: [new Decimal("0.1")] as never },
          { id: "b", price: new Decimal("2.25") as never, history: [] },
        ])
        .execute();
      const rows = await db
        .selectFrom("Item")
        .select(["price as p", "history"])
        .orderBy("id")
        .execute();
      const total = await db
        .selectFrom("Item")
        .select(sql<string>`sum(price)`.as("total"))
        .executeTakeFirstOrThrow();

      expect(rows.map((r) => String((r as { p: unknown }).p))).toEqual(["1.5", "2.25"]);
      expect(Decimal.isDecimal(total.total)).toBe(true);
      expect(String(total.total)).toBe("3.75");
      expect(rows[0]?.history.map(String)).toEqual(["0.1"]);
      await db.destroy();
    },
  );

  test("keeps the strings PGlite returns when decimal is not enabled", async () => {
    const { client } = createStubClient([{ price: "9.990000" }], undefined, numericFields);
    const db = createKyselyPGlite<PriceDatabase>(client);

    expect(await db.selectFrom("Item").select("price").execute()).toEqual([{ price: "9.990000" }]);
  });
});

describe("prepareFixtures", () => {
  const ROLE = "session_replication_role";
  const setRole = (value: string) => ({
    sql: "SELECT set_config($1, $2, false)",
    params: [ROLE, value],
  });
  const callerRole = (value: string) => [{ [ROLE]: value }];

  test("runs the preparation with relations unchecked, restores the caller's setting, and returns its result", async () => {
    const { client, queries } = createStubClient(callerRole("origin"));

    const result = await prepareFixtures(client, async () => {
      await client.query("INSERT INTO prepared");
      return "done";
    });

    expect(result).toBe("done");
    expect(queries).toEqual([
      { sql: `SHOW ${ROLE}`, params: [] },
      setRole("replica"),
      { sql: "INSERT INTO prepared", params: [] },
      setRole("origin"),
    ]);
  });

  test("restores the caller's setting and rethrows when the preparation fails", async () => {
    const { client, queries } = createStubClient(callerRole("origin"));
    const failure = new Error("insert failed");

    await expect(prepareFixtures(client, () => Promise.reject(failure))).rejects.toBe(failure);

    expect(queries.map((q) => q.params)).toEqual([[], [ROLE, "replica"], [ROLE, "origin"]]);
  });

  test("hands back the setting it found, which is not always origin", async () => {
    const { client, queries } = createStubClient(callerRole("replica"));

    await prepareFixtures(client, () => Promise.resolve());

    expect(queries.at(-1)).toEqual(setRole("replica"));
  });

  test("changes the setting once for preparations that overlap, and restores it when the last one finishes", async () => {
    const { client, queries } = createStubClient(callerRole("origin"));
    let releaseFirst!: () => void;
    const first = prepareFixtures(
      client,
      () => new Promise<void>((resolve) => (releaseFirst = resolve)),
    );
    await Promise.resolve();
    const second = prepareFixtures(client, () => Promise.resolve());
    await second;
    expect(queries.map((q) => q.params)).toEqual([[], [ROLE, "replica"]]);

    releaseFirst();
    await first;

    expect(queries.map((q) => q.params)).toEqual([[], [ROLE, "replica"], [ROLE, "origin"]]);
  });

  test.each([0, 1, 2, 3, 4, 5, 6, 7, 8])(
    "leaves relations checked when another preparation starts %i ticks after the last one's callback settles",
    async (ticks) => {
      let role = "origin";
      const client: PGliteClient = {
        query: (sql, params) => {
          if (sql.startsWith("SHOW")) return Promise.resolve({ rows: [{ [ROLE]: role }] });
          if (sql.startsWith("SELECT set_config")) role = String(params?.[1]);
          return Promise.resolve({ rows: [] });
        },
        close: () => Promise.resolve(),
      };
      let second: Promise<void> | undefined;
      const startSecond = (remaining: number) => {
        if (remaining === 0) second = prepareFixtures(client, () => Promise.resolve());
        else void Promise.resolve().then(() => startSecond(remaining - 1));
      };

      await prepareFixtures(client, () => {
        startSecond(ticks);
        return Promise.resolve();
      });
      await second;

      expect(role).toBe("origin");
    },
  );

  describe("on PGlite", { timeout: 30_000 }, () => {
    async function setup() {
      const pglite = new PGlite();
      await pglite.exec(`
        CREATE TABLE "User" (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
        CREATE TABLE "Order" (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "ownerID" uuid REFERENCES "User" (id));
      `);
      return pglite;
    }
    const orphan = (pglite: PGlite) =>
      pglite.query(`INSERT INTO "Order" ("ownerID") VALUES (gen_random_uuid())`);

    test("prepares a row whose parent is missing, and checks the relation again afterwards", async () => {
      const pglite = await setup();
      try {
        await prepareFixtures(pglite, () => orphan(pglite));
        const prepared = await pglite.query(`SELECT 1 FROM "Order"`);
        expect(prepared.rows).toHaveLength(1);

        await expect(orphan(pglite)).rejects.toThrow(/foreign key/);
      } finally {
        await pglite.close();
      }
    });

    test("checks relations again after a failed preparation", async () => {
      const pglite = await setup();
      try {
        await expect(
          prepareFixtures(pglite, () => pglite.query(`INSERT INTO "Missing" DEFAULT VALUES`)),
        ).rejects.toThrow(/Missing/);

        await expect(orphan(pglite)).rejects.toThrow(/foreign key/);
      } finally {
        await pglite.close();
      }
    });

    test("keeps relations unchecked for the rest of an outer preparation after a nested one returns", async () => {
      const pglite = await setup();
      try {
        await prepareFixtures(pglite, async () => {
          await prepareFixtures(pglite, () => orphan(pglite));
          await orphan(pglite);
        });
        const prepared = await pglite.query(`SELECT 1 FROM "Order"`);
        expect(prepared.rows).toHaveLength(2);

        await expect(orphan(pglite)).rejects.toThrow(/foreign key/);
      } finally {
        await pglite.close();
      }
    });

    test("keeps relations unchecked while preparations overlap, and checks them again after the last one", async () => {
      const pglite = await setup();
      try {
        let releaseFirst!: () => void;
        let releaseSecond!: () => void;
        const first = prepareFixtures(
          pglite,
          () => new Promise<void>((resolve) => (releaseFirst = resolve)),
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
        const second = prepareFixtures(pglite, async () => {
          await new Promise<void>((resolve) => (releaseSecond = resolve));
          await orphan(pglite);
        });
        await new Promise((resolve) => setTimeout(resolve, 100));

        releaseFirst();
        await first;
        releaseSecond();
        await second;

        const prepared = await pglite.query(`SELECT 1 FROM "Order"`);
        expect(prepared.rows).toHaveLength(1);
        await expect(orphan(pglite)).rejects.toThrow(/foreign key/);
      } finally {
        await pglite.close();
      }
    });
  });
});
