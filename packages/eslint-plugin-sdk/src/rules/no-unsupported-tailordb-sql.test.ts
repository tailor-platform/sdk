import { describe } from "vitest";
import { runRuleTests } from "./test-helpers.js";

const RULE = "no-unsupported-tailordb-sql";

function unsupported(construct: string): string {
  return `TailorDB does not accept ${construct}, so this query fails at runtime.`;
}

const DISTINCT = unsupported("`SELECT DISTINCT`");
const CONFLICT = unsupported("`ON CONFLICT` on several columns");
const WITH = unsupported("`WITH`");
const UNION = unsupported("`UNION`");
const SUBQUERY = unsupported("a subquery");
const NULLS = unsupported("`NULLS FIRST` or `NULLS LAST`");
const CASE = unsupported("`CASE`");
const USING = unsupported("`USING`");
const UPDATE_FROM = unsupported("`FROM` in an `UPDATE`");
const VECTOR = unsupported(
  "`vector_similarity` other than `ORDER BY vector_similarity(column, value)`",
);
const UNTYPED_LEFT = unsupported(
  "a parameter on the left of `IS NULL`, `IN`, `BETWEEN`, `LIKE`, or `~`",
);
const CAST = unsupported("a `::` cast");
const IS_OTHER = unsupported("`IS` other than `IS NULL` or `IS NOT NULL`");
const CONFLICT_TARGET = unsupported("`ON CONFLICT` without a target column");
const ORDER_BY = unsupported(
  "an `ORDER BY` item other than a column, a select-list alias, or `vector_similarity(column, value)`",
);
const AGGREGATE_EXPRESSION = unsupported(
  "an aggregate as part of an expression in the select list",
);
const SCALAR_PARAMETER = unsupported(
  "a parameter in the select list, in `RETURNING`, or in an aggregate's argument",
);
const ROW_VALUE = unsupported("a row value such as `(a, b)`");
const fn = (name: string) => unsupported(`the \`${name}\` function`);

const query = (code: string) =>
  `import { sql } from "kysely";\nimport { getDB } from "./generated/db";\nconst db = getDB("main");\n${code}`;
const raw = (text: string) => `import { sql } from "kysely";\nsql\`${text}\`.execute(db);`;

const SELECT = 'db.selectFrom("User").select("id")';

describe("reports query builder calls that TailorDB rejects", () => {
  runRuleTests(RULE, {
    invalid: [
      { code: query(`await ${SELECT}.distinct().execute();`), errors: [DISTINCT] },
      { code: query(`await ${SELECT}.distinctOn("name").execute();`), errors: [DISTINCT] },
      {
        code: query(`let q = ${SELECT};\nif (flag) q = q.distinct();\nawait q.execute();`),
        errors: [DISTINCT],
      },
      {
        code: query(
          'await db.insertInto("User").values(v).onConflict((oc) => oc.columns(["a", "b"]).doNothing()).execute();',
        ),
        errors: [CONFLICT],
      },
      {
        code: query(`await db.with("x", (c) => c.selectFrom("User")).selectFrom("x").execute();`),
        errors: [WITH],
      },
      {
        code: query(
          `await db.withRecursive("x", (c) => c.selectFrom("User")).selectFrom("x").execute();`,
        ),
        errors: [WITH],
      },
      {
        code: query('await db.with("x", buildUsers).selectFrom("x").execute();'),
        errors: [WITH],
      },
      { code: query(`await ${SELECT}.union(${SELECT}).execute();`), errors: [UNION] },
      { code: query(`await ${SELECT}.unionAll(${SELECT}).execute();`), errors: [UNION] },
      {
        code: query(`await ${SELECT}.orderBy("name", (ob) => ob.desc().nullsLast()).execute();`),
        errors: [NULLS],
      },
      {
        code: query(`await ${SELECT}.orderBy("name", (ob) => ob.asc().nullsFirst()).execute();`),
        errors: [NULLS],
      },
    ],
  });
});

describe("reports subqueries", () => {
  runRuleTests(RULE, {
    invalid: [
      `${SELECT}.where("id", "in", ${SELECT})`,
      `${SELECT}.where("id", "in", (eb) => eb.selectFrom("Post").select("userId"))`,
      `${SELECT}.where((eb) => eb.exists(eb.selectFrom("Post").select("id")))`,
      `${SELECT}.where((eb) => { const s = eb.selectFrom("Post").select("id"); return eb.exists(s); })`,
      `db.selectFrom((eb) => eb.selectFrom("User").select("id").as("u")).select("id")`,
      `db.selectFrom(${SELECT}.as("u")).select("id")`,
      `${SELECT}.select((eb) => eb.selectFrom("Post").select("id").as("p"))`,
      `db.insertInto("User").columns(["id"]).expression(${SELECT})`,
      `db.deleteFrom("User").where("id", "in", ${SELECT})`,
      `db.updateTable("User").set(v).where("id", "in", ${SELECT})`,
    ]
      .map((code) => ({ code: query(`await ${code}.execute();`), errors: [SUBQUERY] }))
      .concat([
        {
          code: query(`const ids = ${SELECT};\nawait ${SELECT}.where("id", "in", ids).execute();`),
          errors: [SUBQUERY],
        },
      ]),
  });
});

describe("reports functions other than the aggregates", () => {
  runRuleTests(RULE, {
    invalid: [
      {
        code: query(`${SELECT}.where((eb) => eb(eb.fn("lower", ["name"]), "=", "a"));`),
        errors: [fn("lower")],
      },
      {
        code: query(`${SELECT}.select(({ fn }) => fn("upper", ["name"]).as("n"));`),
        errors: [fn("upper")],
      },
      {
        code: query(`${SELECT}.select((eb) => eb.fn.coalesce("name", "email").as("n"));`),
        errors: [fn("coalesce")],
      },
      {
        code: query(`${SELECT}.select(({ fn }) => fn.coalesce("name", "email").as("n"));`),
        errors: [fn("coalesce")],
      },
    ],
  });
});

describe("reports each construct once, on its method name", () => {
  runRuleTests(RULE, {
    invalid: [
      {
        code: query(`const other = ${SELECT};\nawait ${SELECT}.union(other).execute();`),
        errors: [UNION],
      },
      {
        code: query(
          'save(db.with("x", (c) => c.selectFrom("User")).selectFrom("x").compile().sql);',
        ),
        errors: [WITH],
      },
      {
        code: query('db\n  .selectFrom("User")\n  .select("id")\n  .distinct();'),
        errors: [{ message: DISTINCT, line: 7 }],
      },
    ],
  });
});

describe("accepts queries that TailorDB runs", () => {
  runRuleTests(RULE, {
    valid: [
      `${SELECT}.select((eb) => eb.fn.count("name").distinct().as("n"))`,
      `${SELECT}.select((eb) => [eb.fn.max("age").as("m"), eb.fn("sum", ["age"]).as("s")])`,
      `${SELECT}.orderBy((eb) => eb.fn("vector_similarity", ["body", eb.val(v)]), "desc")`,
      `${SELECT}.orderBy(({ fn, val }) => fn("vector_similarity", ["body", val(v)]), "desc")`,
      `${SELECT}.orderBy((eb) => eb.fn("vector_similarity", args), "desc")`,
      `${SELECT}.$if(c, (qb) => qb.orderBy((eb) => eb.fn("vector_similarity", ["body", eb.val(v)]), "desc"))`,
      `${SELECT}.orderBy(sql\`vector_similarity(body, \${v})\`, "desc")`,
      `${SELECT}.orderBy(sql\`vector_similarity("body", \${sql.lit(v)})\`, "desc")`,
      `${SELECT}.where((eb) => eb("grp", "=", eb.val(x)))`,
      `${SELECT}.where((eb) => eb.between("qty", eb.val(1), eb.val(2)))`,
      `${SELECT}.where((eb) => eb(eb.val(x), "=", eb.ref("grp")))`,
      `${SELECT}.where((eb) => eb(other.val(x), "is", null))`,
      `${SELECT}.where((eb) => eb(eb.ref("deletedAt"), "is", null))`,
      `${SELECT}.where((eb) => eb.parens(eb.val(x), "=", eb.ref("grp")))`,
      `${SELECT}.where((eb) => helper.compare(ctx.eb.val(x), "is", null))`,
      `${SELECT}.where((eb) => eb.between(other.val(x), "a", "b"))`,
      `${SELECT}.where(sql\`\${sql.lit(1)} in (qty)\`)`,
      `helper(sql\`vector_similarity(body, \${v})\`)`,
      `${SELECT}.orderBy(sql\`vector_similarity(body, \${terms.join(" ")})\`, "desc")`,
      `${SELECT}.where(({ ref }) => sql\`\${ref("deletedAt")} is null\`)`,
      ...["id", "raw", "table", "join"].map(
        (method) => `${SELECT}.where(sql\`\${sql.${method}(x)} is null\`)`,
      ),
      'fn("vector_similarity", ["body", "text"])',
      '(eb) => eb(eb.val(x), "is", null)',
      "resource.using(handle)",
      'db.updateTable("User").set({ ids: Array.from(set) })',
      'db.insertInto("User").values(v).onConflict((oc) => oc.columns(["email"]).doNothing())',
      'db.insertInto("User").values(v).onConflict((oc) => oc.column("email").doUpdateSet(v))',
      'db.insertInto("User").columns(["a", "b"]).values(v)',
      `${SELECT}.where("id", "in", (await ${SELECT}.execute()).map((row) => row.id))`,
      `${SELECT}.where((eb) => eb.or([eb("a", "=", 1), eb("b", "=", 2)]))`,
      `${SELECT}.orderBy("name", "desc")`,
      'db.insertInto("User").values(await Promise.all(ids.map(async (id) => { const q = db.selectFrom("User"); return q.execute(); })))',
      'db.transaction().execute(async (trx) => { const q = trx.selectFrom("User"); return q.execute(); })',
      `${SELECT}.select((eb) => [eb.fn.countAll().as("n"), helper.coalesce("a", "b")])`,
      'clients.with(tenant).selectFrom("User")',
      ...["intersect", "intersectAll", "except", "exceptAll"].map(
        (method) => `${SELECT}.${method}((eb) => eb.selectFrom("User").select("id"))`,
      ),
      `${SELECT}.execute().then(() => { const q = ${SELECT}; return q.execute(); })`,
      `db.insertInto("Log").values({ text: ${SELECT}.compile().sql })`,
      "values.distinct()",
      "values.union(other)",
      'logger.with("x", () => 1)',
      'fn("lower")',
    ]
      .map((code) => query(`async () => ${code};`))
      .concat([
        query(`const other = ${SELECT};\nawait ${SELECT}.intersect(other).execute();`),
        query(
          `const rows = await ${SELECT}.execute();\nawait ${SELECT}.where("id", "in", rows).execute();`,
        ),
      ]),
  });
});

describe("reports builder forms outside the TailorDB grammar", () => {
  runRuleTests(RULE, {
    invalid: [
      {
        code: `${SELECT}.orderBy((eb) => eb.fn("vector_similarity", ["body", "text"]), "desc")`,
        errors: [VECTOR],
      },
      {
        code: `${SELECT}.select((eb) => eb.fn("vector_similarity", ["body", eb.val(v)]).as("s"))`,
        errors: [VECTOR],
      },
      {
        code: `${SELECT}.orderBy((eb) => eb.fn("vector_similarity", ["body", eb.ref("grp")]), "desc")`,
        errors: [VECTOR],
      },
      {
        code: `${SELECT}.orderBy((eb) => eb.fn("vector_similarity", ["body"]), "desc")`,
        errors: [VECTOR],
      },
      {
        code: `${SELECT}.orderBy((eb) => eb.fn("VECTOR_SIMILARITY", ["body", eb.val(v)]), "desc")`,
        errors: [VECTOR],
      },
      {
        code: `${SELECT}.select(sql\`vector_similarity(body, \${v})\`.as("s"))`,
        errors: [VECTOR],
      },
      {
        code: `${SELECT}.$if(c, (qb) => qb.where(sql\`vector_similarity(body, \${v}) > 0.5\`))`,
        errors: [VECTOR],
      },
      {
        code: `${SELECT}.orderBy(({ fn, ref }) => fn("vector_similarity", ["body", ref("grp")]), "desc")`,
        errors: [VECTOR],
      },
      {
        code: `${SELECT}.orderBy(({ ref }) => sql\`vector_similarity(body, \${ref("grp")})\`, "desc")`,
        errors: [VECTOR],
      },
      { code: `${SELECT}.where((eb) => eb.parens(eb.val(x), "is", null))`, errors: [UNTYPED_LEFT] },
      { code: 'db.deleteFrom("User").using("Other").where("a", "=", 1)', errors: [USING] },
      {
        code: 'db.updateTable("Payment").from("Booking").set((eb) => ({ memberId: eb.ref("Booking.memberId") })).whereRef("Booking.id", "=", "Payment.bookingId")',
        errors: [UPDATE_FROM],
      },
      {
        code: `${SELECT}.select((eb) => eb.case().when("a", "=", 1).then(1).else(0).end().as("c"))`,
        errors: [CASE],
      },
      ...[
        "is",
        "is not",
        "in",
        "not in",
        "like",
        "not like",
        "ilike",
        "not ilike",
        "~",
        "~*",
        "!~",
        "!~*",
      ].map((operator) => ({
        code: `${SELECT}.where((e) => e(e.val(x), "${operator}", y))`,
        errors: [UNTYPED_LEFT],
      })),
      {
        code: `${SELECT}.where((eb) => eb.between(eb.val(x), "a", "b"))`,
        errors: [UNTYPED_LEFT],
      },
    ].map(({ code, errors }) => ({ code: query(`async () => ${code};`), errors })),
  });
});

describe("reports raw sql outside the TailorDB grammar", () => {
  runRuleTests(RULE, {
    invalid: [
      { code: raw("SELECT vector_similarity(body, ${1}) FROM t"), errors: [VECTOR] },
      { code: raw("SELECT id FROM t ORDER BY VECTOR_SIMILARITY(body, ${1})"), errors: [VECTOR] },
      {
        code: raw("SELECT id FROM t ORDER BY vector_similarity(body, ${1}, ${2})"),
        errors: [VECTOR],
      },
      {
        code: raw('SELECT id FROM t ORDER BY vector_similarity(body, ${sql.ref("v")})'),
        errors: [VECTOR],
      },
      { code: raw("(${a} is null or ${b} = ${false})"), errors: [UNTYPED_LEFT] },
      { code: raw("SELECT id FROM t WHERE ${a} not in (b, c)"), errors: [UNTYPED_LEFT] },
      { code: raw("SELECT id FROM t WHERE ${a} ilike b"), errors: [UNTYPED_LEFT] },
      { code: raw('SELECT id FROM t WHERE ${tags.join(",")} is null'), errors: [UNTYPED_LEFT] },
      {
        code: raw("SELECT id, CASE ${sql`WHEN (a = 1) THEN (b) ELSE (c)`} END AS k FROM t"),
        errors: [CASE],
      },
      { code: raw("SELECT id FROM t WHERE ${a} not\n  between b and c"), errors: [UNTYPED_LEFT] },
      { code: raw("SELECT id FROM t WHERE ${sql.val(a)} between b and c"), errors: [UNTYPED_LEFT] },
      { code: raw("SELECT id FROM t WHERE ${a} ~ b"), errors: [UNTYPED_LEFT] },
      { code: raw("SELECT id FROM t WHERE ${a}!~*b"), errors: [UNTYPED_LEFT] },
    ],
  });
});

describe("reports raw sql that TailorDB rejects", () => {
  runRuleTests(RULE, {
    invalid: [
      {
        code: raw(String.raw`SELECT id FROM t WHERE a = '\xZ' AND lower(b) = 'c'`),
        errors: [fn("lower")],
      },
      {
        code: raw('INSERT INTO "User" (a, b) VALUES (${1}, ${2}) ON CONFLICT (a, b) DO NOTHING'),
        errors: [CONFLICT],
      },
      {
        code: raw("SELECT id FROM \"User\" WHERE LOWER(COALESCE(name, '')) = ${name}"),
        errors: [fn("lower")],
      },
      { code: raw(String.raw`SELECT\nDISTINCT name FROM t`), errors: [DISTINCT] },
      {
        code: 'import { sql } from "@tailor-platform/sdk/kysely";\nsql<string>`lower(${name})`;',
        errors: [fn("lower")],
      },
      {
        code: 'import { sql as raw } from "kysely";\nraw`lower(name)`;',
        errors: [fn("lower")],
      },
    ],
  });
});

describe("does not take a keyword before a parenthesis for a function", () => {
  runRuleTests(RULE, {
    valid: [
      raw("SELECT id FROM t JOIN u ON (t.id = u.id) WHERE id IN (${1}) LIMIT ${2} OFFSET 2"),
      raw('INSERT INTO "User" (name) VALUES (${1}) RETURNING (id)'),
      raw("SELECT id FROM ${t} INNER JOIN u ON (u.id = t.id)"),
      raw('SELECT id FROM t WHERE "id"IN(${1})'),
    ],
  });
});

describe("accepts raw sql that TailorDB runs", () => {
  runRuleTests(RULE, {
    valid: [
      raw("INSERT INTO User (name, age) VALUES (${1}, ${2}) ON CONFLICT (name) DO NOTHING"),
      raw('INSERT INTO "User" (name) VALUES (${1})'),
      raw("SELECT id FROM t WHERE id IN (${1}, ${2}) AND (a = 1 OR (b = 2)) AND NOT (c = 3)"),
      raw('SELECT "lower(name)" FROM t ORDER BY vector_similarity(body, ${1}) DESC'),
      raw('("deletedAt" is null or "active" = ${false})'),
      raw('${sql.ref("deletedAt")} is null'),
      raw("SELECT id FROM t ORDER BY vector_similarity(body, ${q}) LIMIT 1"),
      raw('${sql`"deletedAt"`} is null'),
      raw("SELECT id FROM t WHERE grp = ${a} AND ${a} = grp"),
      'import { sql } from "kysely";\nconst column = sql.ref("deletedAt");\nsql`${column} is null`;',
      'import { sql } from "another-library";\nsql`SELECT DISTINCT name FROM t`;',
      "const sql = String.raw;\nsql`SELECT DISTINCT name FROM t`;",
    ],
  });
});

describe("reports parameters where TailorDB reads a scalar expression", () => {
  runRuleTests(RULE, {
    invalid: [
      `${SELECT}.select((eb) => eb("qty", "+", 1).as("v"))`,
      `${SELECT}.select((eb) => eb("qty", "*", rate).as("v"))`,
      `${SELECT}.select((eb) => eb("qty", "*", input.rate).as("v"))`,
      `${SELECT}.select((eb) => eb("qty", "*", Number(x)).as("v"))`,
      `${SELECT}.select((eb) => eb("qty", "*", Math.max(a, b)).as("v"))`,
      `${SELECT}.select((eb) => eb("qty", "*", flag ? 1 : eb.ref("b")).as("v"))`,
      `${SELECT}.select((eb) => eb("qty", "*", flag ? eb.ref("a") : 1).as("v"))`,
      `${SELECT}.select((eb) => eb("qty", "*", rate ?? eb.ref("ratio")).as("v"))`,
      `${SELECT}.select((eb) => eb("qty", "*", eb.ref(column) || 1).as("v"))`,
      `${SELECT}.select((eb) => eb("qty", "+", sql.val(1)).as("v"))`,
      `${SELECT}.select((eb) => eb.parens("qty", "+", 1).as("v"))`,
      `${SELECT}.select((eb) => eb.val(1).as("v"))`,
      `${SELECT}.select(({ val }) => [val(1).as("v")])`,
      `${SELECT}.select((eb) => eb("qty", "+", eb.val(1)).as("v"))`,
      `${SELECT}.select((eb) => eb.fn.sum(eb("qty", "*", 2)).as("v"))`,
      `${SELECT}.groupBy("grp").having((eb) => eb.fn.sum(eb("qty", "*", 2)), ">", 1)`,
      `${SELECT}.where((eb) => eb(eb.fn.max(eb("qty", "-", 1)), ">", 2))`,
      'db.updateTable("User").set(v).returning((eb) => eb("qty", "*", 2).as("d"))',
      'db.insertInto("User").values(v).returning((eb) => [eb("qty", "*", 2).as("d")])',
      `${SELECT}.$if(c, (qb) => qb.select((eb) => eb("qty", "+", 1).as("v")))`,
      `${SELECT}.select(sql\`qty + \${n}\`.as("v"))`,
      `${SELECT}.select(sql\`qty * \${flag ? sql.lit(2) : n}\`.as("v"))`,
      `${SELECT}.select((eb) => sql\`\${eb("qty", "+", n)}\`.as("v"))`,
    ].map((code) => ({ code: query(`async () => ${code};`), errors: [SCALAR_PARAMETER] })),
  });
});

describe("reports aggregates TailorDB does not accept where they are", () => {
  runRuleTests(RULE, {
    invalid: [
      {
        code: `${SELECT}.select((eb) => eb(eb.fn.sum("qty"), "/", eb.fn.count("qty")).as("v"))`,
        errors: [AGGREGATE_EXPRESSION],
      },
      {
        code: `${SELECT}.select((eb) => eb(eb.fn.sum("qty"), "+", 1).as("v"))`,
        errors: [AGGREGATE_EXPRESSION],
      },
      {
        code: `${SELECT}.select(({ fn, parens }) => parens(2, "*", fn.countAll()).as("v"))`,
        errors: [AGGREGATE_EXPRESSION],
      },
      { code: `${SELECT}.select(sql\`sum(qty) / 2\`.as("v"))`, errors: [AGGREGATE_EXPRESSION] },
      { code: `${SELECT}.orderBy((eb) => eb.fn.countAll(), "desc")`, errors: [ORDER_BY] },
      { code: `${SELECT}.orderBy(({ fn }) => fn.max("qty"), "desc")`, errors: [ORDER_BY] },
      ...["avg", "count", "min"].map((name) => ({
        code: `${SELECT}.orderBy((eb) => eb.fn.${name}("qty"))`,
        errors: [ORDER_BY],
      })),
      { code: `${SELECT}.orderBy((eb) => eb.fn("sum", ["qty"]))`, errors: [ORDER_BY] },
      { code: `${SELECT}.orderBy((eb) => eb.fn("SUM", ["qty"]))`, errors: [ORDER_BY] },
      { code: `${SELECT}.orderBy((eb) => eb("qty", "+", eb.lit(1)))`, errors: [ORDER_BY] },
      { code: `${SELECT}.orderBy(sql\`count(*)\`, "desc")`, errors: [ORDER_BY] },
      { code: `${SELECT}.select((eb) => eb.fn.countAll().over().as("t"))`, errors: [fn("over")] },
      {
        code: `${SELECT}.select((eb) => eb.fn.agg("row_number").over().as("r"))`,
        errors: [fn("over")],
      },
      {
        code: `${SELECT}.select(({ fn }) => fn.sum("qty").over((ob) => ob.partitionBy("grp")).as("t"))`,
        errors: [fn("over")],
      },
      {
        code: `${SELECT}.select((eb) => eb.fn.coalesce("note", eb.val("")).as("n"))`,
        errors: [fn("coalesce")],
      },
    ].map(({ code, errors }) => ({ code: query(`async () => ${code};`), errors })),
  });
});

describe("reports ON CONFLICT without a target column and IS other than IS NULL", () => {
  runRuleTests(RULE, {
    invalid: [
      {
        code: 'db.insertInto("User").values(v).onConflict((oc) => oc.doNothing())',
        errors: [CONFLICT_TARGET],
      },
      {
        code: 'db.insertInto("User").values(v).onConflict((oc) => oc.doUpdateSet(v))',
        errors: [CONFLICT_TARGET],
      },
      {
        code: 'db.insertInto("User").values(v).onConflict((oc) => oc.constraint("c").doNothing())',
        errors: [CONFLICT_TARGET],
      },
      { code: `${SELECT}.where("grp", "is distinct from", "a")`, errors: [IS_OTHER] },
      { code: `${SELECT}.where((eb) => eb("grp", "is not distinct from", x))`, errors: [IS_OTHER] },
      { code: `${SELECT}.where("active", "is", true)`, errors: [IS_OTHER] },
      { code: `${SELECT}.where("active", "is not", false)`, errors: [IS_OTHER] },
    ].map(({ code, errors }) => ({ code: query(`async () => ${code};`), errors })),
  });
});

describe("reports raw sql TailorDB rejects in clauses", () => {
  runRuleTests(RULE, {
    invalid: [
      { code: raw("SELECT qty::float8 FROM t"), errors: [CAST] },
      { code: raw("SELECT id FROM t WHERE grp IS DISTINCT FROM ${a}"), errors: [IS_OTHER] },
      { code: raw("SELECT id FROM t WHERE flag is\n true"), errors: [IS_OTHER] },
      {
        code: raw("INSERT INTO t (a) VALUES (${1}) ON CONFLICT DO NOTHING"),
        errors: [CONFLICT_TARGET],
      },
      {
        code: raw("SELECT grp FROM t GROUP BY grp /* top */ ORDER BY COUNT(*) DESC"),
        errors: [ORDER_BY],
      },
      { code: raw("SELECT sum(qty) / count(qty) AS v FROM t"), errors: [AGGREGATE_EXPRESSION] },
      { code: raw("SELECT qty + ${n} AS v FROM t"), errors: [SCALAR_PARAMETER] },
    ],
  });
});

describe("accepts scalar expressions, aggregates, ORDER BY, ON CONFLICT, and IS that TailorDB runs, and calls outside a query", () => {
  runRuleTests(RULE, {
    valid: [
      `${SELECT}.select((eb) => eb("qty", "+", eb.lit(1)).as("v"))`,
      `${SELECT}.select((eb) => eb("qty", "*", eb.ref("ratio")).as("v"))`,
      `${SELECT}.select((eb) => eb("qty", "*", flag ? eb.ref("a") : eb.ref("b")).as("v"))`,
      `${SELECT}.select((eb) => eb("qty", "*", eb.ref(a) || eb.ref("ratio")).as("v"))`,
      `${SELECT}.select((eb) => eb("qty", "*", (e) => e.ref("ratio")).as("v"))`,
      `${SELECT}.select((eb) => eb("qty", "*", function (e) { return e.ref("ratio"); }).as("v"))`,
      `${SELECT}.select((eb) => eb("qty", "*", sql\`2\`).as("v"))`,
      `${SELECT}.select((eb) => eb.fn.sum(eb("qty", "*", eb.lit(2))).as("v"))`,
      `${SELECT}.select((eb) => [eb.fn.sum("qty").as("s"), eb.fn.countAll().as("n")])`,
      `${SELECT}.where((eb) => eb(eb("qty", "+", 1), ">", eb.val(2)))`,
      `${SELECT}.groupBy("grp").having((eb) => eb.fn.count("id"), ">=", 1)`,
      `${SELECT}.groupBy("grp").having((eb) => eb(eb.fn.sum("qty"), "+", 1), ">", 2)`,
      `${SELECT}.select((eb) => eb.fn.countAll().as("n")).orderBy("n", "desc")`,
      `${SELECT}.orderBy((eb) => eb.ref("qty"), "desc")`,
      'db.updateTable("User").set((eb) => ({ qty: eb("qty", "+", 1) })).where("id", "=", id)',
      'db.insertInto("User").values(v).onConflict((oc) => oc.column("email").doNothing())',
      'db.insertInto("User").values(v).onConflict((oc) => oc.columns(["email"]).doUpdateSet(v))',
      `${SELECT}.where("deletedAt", "is", null)`,
      `${SELECT}.where("deletedAt", "is not", null)`,
      `${SELECT}.where("active", "=", true)`,
      `${SELECT}.orderBy(sql\`\${sql.ref(c)} \${sql.raw(d)}\`)`,
      `${SELECT}.where(sql\`"deletedAt" is \${sql.raw(n)}\`)`,
      `${SELECT}.select(sql\`qty + \${sql.lit(1)}\`.as("v"))`,
      `${SELECT}.select((eb) => sql\`\${eb.fn.sum("qty")}\`.as("s"))`,
      `${SELECT}.select((eb) => sql\`\${eb.fn.count("grp").distinct()}\`.as("n"))`,
      `${SELECT}.select((eb) => sql\`\${eb("qty", "+", eb.lit(1))} * 2\`.as("v"))`,
      `${SELECT}.orderBy(sql\`\${flag ? sql.ref("a") : sql.ref("b")} desc\`)`,
      `${SELECT}.where(sql\`qty + \${n} > 2\`)`,
      'calc("qty", "+", 1)',
      '(eb) => eb("qty", "+", 1)',
      '(eb) => eb.fn.sum(eb("qty", "*", 2))',
      "(eb) => eb.fn.countAll().over()",
      'items.select((eb) => eb("qty", "+", 1))',
      "items.orderBy((eb) => eb.fn.countAll())",
      `(sortKey) => ${SELECT}.orderBy((eb) => sortKey(eb, "desc"))`,
      "values.over()",
      'compare(a, "is distinct from", b)',
      "(oc) => oc.doNothing()",
    ]
      .map((code) => query(`async () => ${code};`))
      .concat([
        query(
          `import { helper } from "./helper";\nasync () => ${SELECT}.select((eb) => eb("qty", "*", helper(eb)).as("v"));`,
        ),
        query(
          `import { scaled } from "./helper";\nasync () => ${SELECT}.select((eb) => eb.fn.sum(scaled(eb, "*", 2)).as("v"));`,
        ),
        raw("SELECT qty + 1 AS v, count(*) AS n FROM t GROUP BY qty ORDER BY n DESC"),
        raw("UPDATE t SET qty = qty + ${n} WHERE id = ${id} RETURNING qty"),
        raw("SELECT id FROM t WHERE a IS NULL AND b IS NOT NULL"),
      ]),
  });
});

describe("reports row values", () => {
  runRuleTests(RULE, {
    invalid: [
      {
        code: query(
          `await ${SELECT}.where((eb) => eb(eb.refTuple("name", "id"), ">", eb.tuple(n, i))).execute();`,
        ),
        errors: [ROW_VALUE, ROW_VALUE],
      },
      {
        code: query(
          `await ${SELECT}.where(({ eb, refTuple, tuple }) => eb(refTuple("name", "id"), "in", [tuple("a", "b"), tuple("c", "d")])).execute();`,
        ),
        errors: [ROW_VALUE, ROW_VALUE, ROW_VALUE],
      },
      {
        code: raw('SELECT id FROM "User" WHERE ("name", "id") > (${n}, ${i})'),
        errors: [ROW_VALUE],
      },
    ],
    valid: [
      query(
        `const tuple = (a, b) => [a, b];\nawait ${SELECT}.where("id", "in", tuple(1, 2)).execute();`,
      ),
      query(`await ${SELECT}.where((eb) => eb("id", "in", other.tuple(1, 2))).execute();`),
      query("const keys = (eb) => eb.tuple(1, 2);"),
    ],
  });
});
