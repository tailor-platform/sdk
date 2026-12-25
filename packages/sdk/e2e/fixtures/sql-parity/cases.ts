import { createGetDB, type Kysely, sql } from "@tailor-platform/sdk/kysely";
import { Decimal } from "@tailor-platform/sdk/runtime";

export interface ParityDB {
  Line: {
    id: string;
    qty: number;
    ratio: number;
    price: string;
    rate: string;
    discounts: string[] | null;
    grp: string;
    body: string;
  };
}

export interface ParityDatabases {
  plain: Kysely<ParityDB>;
  /** Reads decimal columns as `Decimal`. */
  decimal: Kysely<ParityDB>;
}

interface Cell {
  type: string;
  value: string;
}

export type Outcome =
  | { accepted: true; rows: Record<string, Cell>[] }
  | { accepted: false; error: string };

interface Case {
  platform: "accepts" | "rejects";
  decimal?: true;
  run(db: Kysely<ParityDB>): Promise<readonly object[]>;
}

const FIRST_ID = "60000000-0000-4000-8000-000000000001";
const SECOND_ID = "60000000-0000-4000-8000-000000000002";

const ROWS = [
  {
    id: FIRST_ID,
    qty: 1,
    ratio: 1.5,
    price: "1.10",
    rate: "0.1234567891",
    grp: "a",
    body: "apple",
  },
  {
    id: SECOND_ID,
    qty: 2,
    ratio: 2.25,
    price: "2.25",
    rate: "0.0000001",
    grp: "b",
    body: "banana",
  },
];

/**
 * The Kysely instances `getDB` returns for a namespace, as resolvers and migrations get them.
 * @param namespace - TailorDB namespace holding the `Line` table
 * @returns One instance reading decimals as strings and one reading them as `Decimal`
 */
export function namespaceDatabases(namespace: string): ParityDatabases {
  return {
    plain: createGetDB<Record<string, ParityDB>>()(namespace),
    decimal: createGetDB<Record<string, ParityDB>>({ decimal: Decimal })(namespace),
  };
}

async function raw(db: Kysely<ParityDB>, query: ReturnType<typeof sql>): Promise<object[]> {
  return (await query.execute(db)).rows as object[];
}

export const CASES = {
  rows: {
    platform: "accepts",
    run: (db) =>
      db.selectFrom("Line").select(["id", "qty", "ratio", "price", "grp"]).orderBy("qty").execute(),
  },
  rowsDecimal: {
    platform: "accepts",
    decimal: true,
    run: (db) => db.selectFrom("Line").select(["price", "rate"]).orderBy("qty").execute(),
  },
  rateRows: {
    platform: "accepts",
    run: (db) => db.selectFrom("Line").select("rate").orderBy("qty").execute(),
  },
  zeroPrice: {
    platform: "accepts",
    run: async (db) => {
      try {
        await db.updateTable("Line").set({ price: "0.00" }).where("id", "=", FIRST_ID).execute();
        return await db.selectFrom("Line").select("price").where("id", "=", FIRST_ID).execute();
      } finally {
        await db
          .updateTable("Line")
          .set({ price: ROWS[0]!.price })
          .where("id", "=", FIRST_ID)
          .execute();
      }
    },
  },
  decimalArrayWrite: {
    platform: "accepts",
    run: async (db) => {
      await db
        .updateTable("Line")
        .set({ discounts: ["1.005", "2.50"] })
        .where("id", "=", FIRST_ID)
        .execute();
      return await db.selectFrom("Line").select("discounts").where("id", "=", FIRST_ID).execute();
    },
  },
  avgQty: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => eb.fn.avg("qty").as("v"))
        .execute(),
  },
  sumQty: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => eb.fn.sum("qty").as("v"))
        .execute(),
  },
  countAll: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => eb.fn.countAll().as("v"))
        .execute(),
  },
  countQty: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => eb.fn.count("qty").as("v"))
        .execute(),
  },
  countDistinctGrp: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => eb.fn.count("grp").distinct().as("v"))
        .execute(),
  },
  minMaxQty: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => [eb.fn.min("qty").as("min"), eb.fn.max("qty").as("max")])
        .execute(),
  },
  avgRatio: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => eb.fn.avg("ratio").as("v"))
        .execute(),
  },
  sumRatio: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => eb.fn.sum("ratio").as("v"))
        .execute(),
  },
  minMaxRatio: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => [eb.fn.min("ratio").as("min"), eb.fn.max("ratio").as("max")])
        .execute(),
  },
  avgPrice: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => eb.fn.avg("price").as("v"))
        .execute(),
  },
  sumPrice: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => eb.fn.sum("price").as("v"))
        .execute(),
  },
  minMaxPrice: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => [eb.fn.min("price").as("min"), eb.fn.max("price").as("max")])
        .execute(),
  },
  minMaxRate: {
    platform: "accepts",
    decimal: true,
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => [eb.fn.min("rate").as("min"), eb.fn.max("rate").as("max")])
        .execute(),
  },
  avgPriceDecimal: {
    platform: "accepts",
    decimal: true,
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => eb.fn.avg("price").as("v"))
        .execute(),
  },
  sumPriceDecimal: {
    platform: "accepts",
    decimal: true,
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => eb.fn.sum("price").as("v"))
        .execute(),
  },
  avgEmpty: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => eb.fn.avg("qty").as("v"))
        .where("qty", "<", 0)
        .execute(),
  },
  avgByGrp: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => ["grp", eb.fn.avg("qty").as("v")])
        .groupBy("grp")
        .orderBy("grp")
        .execute(),
  },
  avgQtyPlusOne: {
    platform: "accepts",
    run: (db) => raw(db, sql`select avg(qty + 1) as v from "Line"`),
  },
  avgQtyTimesDecimalLiteral: {
    platform: "accepts",
    decimal: true,
    run: (db) => raw(db, sql`select avg(qty * 1.5) as v from "Line"`),
  },
  qtyTimesDecimalLiteral: {
    platform: "accepts",
    decimal: true,
    run: (db) => raw(db, sql`select qty * 1.5 as v from "Line" order by qty`),
  },
  priceTimesDecimalLiteral: {
    platform: "accepts",
    decimal: true,
    run: (db) => raw(db, sql`select price * 1.1 as v from "Line" order by qty`),
  },
  qtyDividedByTwo: {
    platform: "accepts",
    run: (db) => raw(db, sql`select qty / 2 as v from "Line" order by qty`),
  },
  priceTimesTwo: {
    platform: "accepts",
    run: (db) => raw(db, sql`select price * 2 as v from "Line" order by qty`),
  },
  priceDividedByThree: {
    platform: "accepts",
    decimal: true,
    run: (db) => raw(db, sql`select price / 3 as v from "Line" order by qty`),
  },
  whereIn: {
    platform: "accepts",
    run: (db) =>
      db.selectFrom("Line").select("qty").where("grp", "in", ["a", "b"]).orderBy("qty").execute(),
  },
  whereIsNull: {
    platform: "accepts",
    run: (db) => db.selectFrom("Line").select("qty").where("grp", "is", null).execute(),
  },
  whereIsNotNull: {
    platform: "accepts",
    run: (db) =>
      db.selectFrom("Line").select("qty").where("grp", "is not", null).orderBy("qty").execute(),
  },
  whereBetween: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select("qty")
        .where((eb) => eb.between("qty", 1, 1))
        .execute(),
  },
  whereParameterEqualsColumn: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select("qty")
        .where((eb) => eb(eb.val("a"), "=", eb.ref("grp")))
        .execute(),
  },
  whereIlike: {
    platform: "accepts",
    run: (db) => db.selectFrom("Line").select("qty").where("grp", "ilike", "A").execute(),
  },
  limitOffset: {
    platform: "accepts",
    run: (db) => db.selectFrom("Line").select("qty").orderBy("qty").limit(1).offset(1).execute(),
  },
  onConflictId: {
    platform: "accepts",
    run: (db) =>
      db
        .insertInto("Line")
        .values(ROWS[0]!)
        .onConflict((oc) => oc.column("id").doNothing())
        .returning("qty")
        .execute(),
  },
  updateReturning: {
    platform: "accepts",
    run: (db) =>
      db
        .updateTable("Line")
        .set({ grp: "a" })
        .where("id", "=", FIRST_ID)
        .returning("qty")
        .execute(),
  },
  vectorOrderBy: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select("qty")
        .where("grp", "=", "a")
        .orderBy(sql`vector_similarity(body, ${"apple"})`, "desc")
        .execute(),
  },
  selectDistinct: {
    platform: "rejects",
    run: (db) => db.selectFrom("Line").select("grp").distinct().orderBy("grp").execute(),
  },
  with: {
    platform: "rejects",
    run: (db) => raw(db, sql`with x as (select qty from "Line") select qty from x order by qty`),
  },
  union: {
    platform: "rejects",
    run: (db) => raw(db, sql`select qty from "Line" union select qty from "Line"`),
  },
  subquery: {
    platform: "rejects",
    run: (db) =>
      raw(db, sql`select qty from "Line" where id in (select id from "Line") order by qty`),
  },
  nullsLast: {
    platform: "rejects",
    run: (db) => raw(db, sql`select qty from "Line" order by qty desc nulls last`),
  },
  conflictColumns: {
    platform: "rejects",
    run: (db) =>
      db
        .insertInto("Line")
        .values(ROWS[0]!)
        .onConflict((oc) => oc.columns(["id", "grp"]).doNothing())
        .returning("qty")
        .execute(),
  },
  case: {
    platform: "rejects",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => eb.case().when("qty", ">", 1).then("big").else("small").end().as("size"))
        .orderBy("qty")
        .execute(),
  },
  using: {
    platform: "rejects",
    run: (db) => raw(db, sql`delete from "Line" using "Line" as o where o.qty = 999`),
  },
  updateFrom: {
    platform: "rejects",
    run: (db) =>
      raw(
        db,
        sql`update "Line" set qty = o.qty from "Line" as o where o.id = "Line".id and o.qty = 999`,
      ),
  },
  parenthesizedLimit: {
    platform: "rejects",
    run: (db) => raw(db, sql`select qty from "Line" order by qty limit (1)`),
  },
  aliasColumnList: {
    platform: "rejects",
    run: (db) => raw(db, sql`select qty from "Line" as "l" (a) order by qty`),
  },
  parameterLike: {
    platform: "rejects",
    run: (db) =>
      db
        .selectFrom("Line")
        .select("qty")
        .where((eb) => eb(eb.val("a"), "like", eb.ref("grp")))
        .orderBy("qty")
        .execute(),
  },
  parameterIsNull: {
    platform: "rejects",
    run: (db) =>
      db
        .selectFrom("Line")
        .select("qty")
        .where((eb) => eb(eb.val(null), "is", null))
        .orderBy("qty")
        .execute(),
  },
  lower: {
    platform: "rejects",
    run: (db) => raw(db, sql`select lower(grp) as g from "Line" order by qty`),
  },
  countOver: {
    platform: "rejects",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => ["qty", eb.fn.countAll().over().as("total")])
        .orderBy("qty")
        .execute(),
  },
  vectorInSelect: {
    platform: "rejects",
    run: (db) => raw(db, sql`select vector_similarity(body, 'apple') as s from "Line"`),
  },
  vectorColumnArgument: {
    platform: "rejects",
    run: (db) => raw(db, sql`select qty from "Line" order by vector_similarity(body, grp) desc`),
  },
  vectorNonVectorField: {
    platform: "rejects",
    run: (db) =>
      db
        .selectFrom("Line")
        .select("qty")
        .where("grp", "=", "a")
        .orderBy(sql`vector_similarity(grp, ${"apple"})`, "desc")
        .execute(),
  },
  vectorGrouped: {
    platform: "rejects",
    run: (db) =>
      db
        .selectFrom("Line")
        .select("body")
        .where("grp", "=", "a")
        .groupBy("body")
        .orderBy(sql`vector_similarity(body, ${"apple"})`, "desc")
        .execute(),
  },
  vectorParameterColumn: {
    platform: "rejects",
    run: (db) =>
      db
        .selectFrom("Line")
        .select("qty")
        .where("grp", "=", "a")
        .orderBy(sql`vector_similarity(${"body"}, ${"apple"})`, "desc")
        .execute(),
  },
  castOperator: {
    platform: "rejects",
    run: (db) => raw(db, sql`select count(*)::int as n from "Line"`),
  },
  selectListParameter: {
    platform: "rejects",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => eb("qty", "+", 1).as("v"))
        .orderBy("qty")
        .execute(),
  },
  orderByAggregate: {
    platform: "rejects",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => ["grp", eb.fn.countAll().as("n")])
        .groupBy("grp")
        .orderBy((eb) => eb.fn.countAll(), "desc")
        .orderBy("grp")
        .execute(),
  },
  doNothingWithoutTarget: {
    platform: "rejects",
    run: (db) =>
      db
        .insertInto("Line")
        .values(ROWS[0]!)
        .onConflict((oc) => oc.doNothing())
        .returning("qty")
        .execute(),
  },
  aggregateArithmetic: {
    platform: "rejects",
    run: (db) => raw(db, sql`select sum(qty) / count(qty) as v from "Line"`),
  },
  isDistinctFrom: {
    platform: "rejects",
    run: (db) => raw(db, sql`select qty from "Line" where grp is distinct from 'a' order by qty`),
  },
  castColumn: {
    platform: "rejects",
    run: (db) => raw(db, sql`select qty::float8 as v from "Line" order by qty`),
  },
  isTrue: {
    platform: "rejects",
    run: (db) => raw(db, sql`select qty from "Line" where (qty = 1) is true order by qty`),
  },
  isFalse: {
    platform: "rejects",
    run: (db) => raw(db, sql`select qty from "Line" where (qty = 1) is false order by qty`),
  },
  isNotTrue: {
    platform: "rejects",
    run: (db) => raw(db, sql`select qty from "Line" where (qty = 1) is not true order by qty`),
  },
  isNotDistinctFrom: {
    platform: "rejects",
    run: (db) =>
      raw(db, sql`select qty from "Line" where grp is not distinct from 'a' order by qty`),
  },
  conflictConstraint: {
    platform: "rejects",
    run: (db) =>
      db
        .insertInto("Line")
        .values(ROWS[0]!)
        .onConflict((oc) => oc.constraint("Line_pkey").doNothing())
        .returning("qty")
        .execute(),
  },
  orderByArithmetic: {
    platform: "rejects",
    run: (db) =>
      db
        .selectFrom("Line")
        .select("qty")
        .orderBy((eb) => eb("qty", "+", eb.lit(1)))
        .execute(),
  },
  selectListValue: {
    platform: "rejects",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => eb.val(1).as("v"))
        .orderBy("qty")
        .execute(),
  },
  selectListAggregateParameter: {
    platform: "rejects",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => eb.fn.sum(eb("qty", "*", 2)).as("v"))
        .execute(),
  },
  havingAggregateParameter: {
    platform: "rejects",
    run: (db) =>
      db
        .selectFrom("Line")
        .select("grp")
        .groupBy("grp")
        .having((eb) => eb.fn.sum(eb("qty", "*", 2)), ">", 1)
        .orderBy("grp")
        .execute(),
  },
  returningParameter: {
    platform: "rejects",
    run: (db) =>
      db
        .updateTable("Line")
        .set({ grp: "a" })
        .where("id", "=", FIRST_ID)
        .returning((eb) => eb("qty", "*", 2).as("d"))
        .execute(),
  },
  selectListLiteral: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => eb("qty", "+", eb.lit(1)).as("v"))
        .orderBy("qty")
        .execute(),
  },
  orderByAlias: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select((eb) => ["grp", eb.fn.countAll().as("n")])
        .groupBy("grp")
        .orderBy("n", "desc")
        .orderBy("grp")
        .execute(),
  },
  havingAggregate: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select("grp")
        .groupBy("grp")
        .having((eb) => eb.fn.count("id"), ">=", 1)
        .orderBy("grp")
        .execute(),
  },
  havingAggregateLiteral: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select("grp")
        .groupBy("grp")
        .having((eb) => eb.fn.sum(eb("qty", "*", eb.lit(2))), ">", 1)
        .orderBy("grp")
        .execute(),
  },
  updateSetArithmetic: {
    platform: "accepts",
    run: (db) =>
      db
        .updateTable("Line")
        .set((eb) => ({ qty: eb("qty", "+", 0) }))
        .where("id", "=", FIRST_ID)
        .returning("qty")
        .execute(),
  },
  returningLiteral: {
    platform: "accepts",
    run: (db) =>
      db
        .updateTable("Line")
        .set({ grp: "a" })
        .where("id", "=", FIRST_ID)
        .returning((eb) => eb("qty", "*", eb.lit(2)).as("d"))
        .execute(),
  },
  rowValueComparison: {
    platform: "rejects",
    run: (db) =>
      db
        .selectFrom("Line")
        .select("qty")
        .where((eb) => eb(eb.refTuple("grp", "id"), ">", eb.tuple("a", FIRST_ID)))
        .orderBy("grp")
        .orderBy("id")
        .execute(),
  },
  rowValueIn: {
    platform: "rejects",
    run: (db) => raw(db, sql`select qty from "Line" where (qty, grp) in ((1, 'a')) order by qty`),
  },
  keysetOr: {
    platform: "accepts",
    run: (db) =>
      db
        .selectFrom("Line")
        .select("qty")
        .where((eb) =>
          eb.or([eb("grp", ">", "a"), eb.and([eb("grp", "=", "a"), eb("id", ">", FIRST_ID)])]),
        )
        .orderBy("grp")
        .orderBy("id")
        .execute(),
  },
} satisfies Record<string, Case>;

export type CaseName = keyof typeof CASES;

function describeValue(value: unknown): Cell {
  if (value === null || value === undefined) return { type: String(value), value: "" };
  if (Decimal.isDecimal(value)) return { type: "Decimal", value: value.toString() };
  if (value instanceof Date) return { type: "Date", value: value.toISOString() };
  if (typeof value === "object") return { type: "object", value: JSON.stringify(value) };
  return { type: typeof value, value: String(value) };
}

/**
 * Insert the two `Line` rows, then run every case and record whether it ran and what it read.
 * @param dbs - Kysely instances on the namespace that holds the empty `Line` table
 * @returns Each case's outcome, JSON-serialisable
 */
export async function runCases(dbs: ParityDatabases): Promise<Record<string, Outcome>> {
  await dbs.plain.insertInto("Line").values(ROWS).execute();
  const outcomes: Record<string, Outcome> = {};
  for (const [name, testCase] of Object.entries(CASES) as [CaseName, Case][]) {
    try {
      const rows = await testCase.run(testCase.decimal ? dbs.decimal : dbs.plain);
      outcomes[name] = {
        accepted: true,
        rows: rows.map((row) =>
          Object.fromEntries(
            Object.entries(row).map(([key, value]) => [key, describeValue(value)]),
          ),
        ),
      };
    } catch (error) {
      outcomes[name] = {
        accepted: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return outcomes;
}
