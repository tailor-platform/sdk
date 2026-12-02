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
const fn = (name: string) => unsupported(`the \`${name}\` function`);

const query = (code: string) =>
  `import { getDB } from "./generated/db";\nconst db = getDB("main");\n${code}`;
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
        errors: [{ message: DISTINCT, line: 6 }],
      },
    ],
  });
});

describe("accepts queries that TailorDB runs", () => {
  runRuleTests(RULE, {
    valid: [
      `${SELECT}.select((eb) => eb.fn.count("name").distinct().as("n"))`,
      `${SELECT}.select((eb) => [eb.fn.max("age").as("m"), eb.fn("sum", ["age"]).as("s")])`,
      `${SELECT}.orderBy((eb) => eb.fn("vector_similarity", ["body", "text"]), "desc")`,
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

describe("reports raw sql that TailorDB rejects", () => {
  runRuleTests(RULE, {
    invalid: [
      { code: raw('SELECT DISTINCT name FROM "User"'), errors: [DISTINCT] },
      { code: raw('select\n  distinct name FROM "User"'), errors: [DISTINCT] },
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
      raw("SELECT id FROM t JOIN u USING (id) LIMIT (1) OFFSET (2)"),
      raw("UPDATE t SET a = CASE WHEN (b = 1) THEN (c) ELSE (d) END"),
      raw('SELECT id FROM "User" AS "u" (a)'),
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
      raw("(${a} is null or ${b} = ${false})"),
      'import { sql } from "another-library";\nsql`SELECT DISTINCT name FROM t`;',
      "const sql = String.raw;\nsql`SELECT DISTINCT name FROM t`;",
    ],
  });
});
