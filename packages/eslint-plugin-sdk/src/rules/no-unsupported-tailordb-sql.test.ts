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
const PARENTHESIZED_LIMIT = unsupported("a parenthesized `LIMIT` or `OFFSET`");
const AS_NAME_PARENTHESIS = unsupported("`AS` and a name followed by `(`");
const VECTOR = unsupported(
  "`vector_similarity` other than `ORDER BY vector_similarity(column, value)`",
);
const UNTYPED_LEFT = unsupported(
  "a parameter on the left of `IS NULL`, `IN`, `BETWEEN`, `LIKE`, or `~`",
);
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
      { code: raw("SELECT id FROM t JOIN u USING (id)"), errors: [USING] },
      { code: raw("DELETE FROM t USING u WHERE t.a = u.a"), errors: [USING] },
      { code: raw("SELECT id FROM t LIMIT (1)"), errors: [PARENTHESIZED_LIMIT] },
      { code: raw("SELECT id FROM t OFFSET (2)"), errors: [PARENTHESIZED_LIMIT] },
      { code: raw("UPDATE t SET a = CASE WHEN (b = 1) THEN (c) ELSE (d) END"), errors: [CASE] },
      { code: raw('SELECT id FROM "User" AS "u" (a)'), errors: [AS_NAME_PARENTHESIS] },
      { code: raw('SELECT CAST(qty AS numeric (10)) FROM "Item"'), errors: [AS_NAME_PARENTHESIS] },
      { code: raw("SELECT vector_similarity(body, ${1}) FROM t"), errors: [VECTOR] },
      { code: raw("SELECT id FROM t ORDER BY vector_similarity(body, text)"), errors: [VECTOR] },
      { code: raw("SELECT id FROM t ORDER BY vector_similarity(body)"), errors: [VECTOR] },
      { code: raw('SELECT id FROM t ORDER BY vector_similarity(body, "grp")'), errors: [VECTOR] },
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
      { code: raw('SELECT DISTINCT name FROM "User"'), errors: [DISTINCT] },
      { code: raw('select\n  distinct name FROM "User"'), errors: [DISTINCT] },
      { code: raw('SELECT DISTINCT"name" FROM t'), errors: [DISTINCT] },
      {
        code: raw(String.raw`SELECT id FROM t WHERE a = '\xZ' AND lower(b) = 'c'`),
        errors: [fn("lower")],
      },
      { code: raw('WITH x AS (SELECT id FROM "User") SELECT id FROM x'), errors: [WITH] },
      { code: raw('SELECT id FROM "User" UNION SELECT id FROM "User"'), errors: [UNION] },
      {
        code: raw('SELECT id FROM "User" WHERE id IN (SELECT id FROM "User")'),
        errors: [SUBQUERY],
      },
      { code: raw('SELECT id FROM "User" ORDER BY name DESC NULLS LAST'), errors: [NULLS] },
      {
        code: raw('INSERT INTO "User" (a, b) VALUES (${1}, ${2}) ON CONFLICT (a, b) DO NOTHING'),
        errors: [CONFLICT],
      },
      {
        code: raw("SELECT id FROM \"User\" WHERE LOWER(COALESCE(name, '')) = ${name}"),
        errors: [fn("lower")],
      },
      { code: raw("NOW()"), errors: [fn("now")] },
      { code: raw("SELECT/**/DISTINCT name FROM t"), errors: [DISTINCT] },
      { code: raw('INSERT INTO "User" SELECT DISTINCT name FROM "User"'), errors: [DISTINCT] },
      {
        code: raw("SELECT id FROM t WHERE name LIKE '%/*%' OR lower(name) LIKE '%*/%'"),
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
      raw('SELECT id FROM "User" AS "u"'),
      raw("SELECT id FROM ${t} INNER JOIN u ON (u.id = t.id)"),
      raw('SELECT id FROM t WHERE "id"IN(${1})'),
      raw('SELECT "l".id FROM "Line" AS "l" JOIN "Other" AS "o" ON ("o"."lineId" = "l".id)'),
    ],
  });
});

describe("accepts raw sql that TailorDB runs", () => {
  runRuleTests(RULE, {
    valid: [
      raw('SELECT COUNT(DISTINCT name), MIN(age), max (age) FROM "User"'),
      raw("INSERT INTO User (name, age) VALUES (${1}, ${2}) ON CONFLICT (name) DO NOTHING"),
      raw('INSERT INTO "User" (name) VALUES (${1})'),
      raw("SELECT id FROM t WHERE id IN (${1}, ${2}) AND (a = 1 OR (b = 2)) AND NOT (c = 3)"),
      raw("SELECT id FROM t WHERE name = 'SELECT DISTINCT lower(x) UNION it''s'"),
      raw("SELECT id FROM t -- lower(x)\nWHERE a /* now() */ = 1"),
      raw('SELECT "lower(name)" FROM t ORDER BY vector_similarity(body, ${1}) DESC'),
      raw("SELECT id FROM t\nWHERE name = 'a--b'\nAND note = 'lower(x)'"),
      raw("SELECT COUNT(DISTINCT (name)) FROM t"),
      raw('"revisionNumber" + 1'),
      raw('("deletedAt" is null or "active" = ${false})'),
      raw('${sql.ref("deletedAt")} is null'),
      raw("SELECT id FROM t ORDER BY vector_similarity(body, 'Human') DESC"),
      raw("SELECT id FROM t ORDER BY vector_similarity(body, ${q}) LIMIT 1"),
      raw('${sql`"deletedAt"`} is null'),
      raw("SELECT id FROM t WHERE grp = ${a} AND ${a} = grp"),
      'import { sql } from "kysely";\nconst column = sql.ref("deletedAt");\nsql`${column} is null`;',
      'import { sql } from "another-library";\nsql`SELECT DISTINCT name FROM t`;',
      "const sql = String.raw;\nsql`SELECT DISTINCT name FROM t`;",
    ],
  });
});
