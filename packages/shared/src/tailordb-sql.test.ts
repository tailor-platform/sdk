import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  type ClausePlacement,
  type RejectedSql,
  rejectedSqlText,
  type SqlTextContext,
  type SqlValueKind,
  UNSUPPORTED_SQL,
  type UnsupportedSqlConstruct,
  unsupportedSqlConstruct,
  unsupportedStatementConstruct,
} from "./tailordb-sql";

const fn = (name: string) => `the \`${name}\` function`;

function statementConstruct(sql: string): string | null {
  const rejected = unsupportedStatementConstruct(sql, {});
  return rejected === null ? null : rejectedSqlText(rejected);
}

const parameters: SqlTextContext = {
  placeholderKind: () => "parameter",
  unclausedPlacement: () => "outsideQuery",
};

describe("unsupportedSqlConstruct", () => {
  test.each([
    ["SELECT id FROM t JOIN u USING (id)", UNSUPPORTED_SQL.using],
    ["DELETE FROM t USING u WHERE t.a = u.a", UNSUPPORTED_SQL.using],
    ["UPDATE t SET a = u.a\nFROM u WHERE u.id = t.id", UNSUPPORTED_SQL.updateFrom],
    ["SELECT id FROM t LIMIT (1)", UNSUPPORTED_SQL.parenthesizedLimit],
    ["SELECT id FROM t OFFSET (2)", UNSUPPORTED_SQL.parenthesizedLimit],
    ["UPDATE t SET a = CASE WHEN (b = 1) THEN (c) ELSE (d) END", UNSUPPORTED_SQL.case],
    ['SELECT id FROM "User" AS "u" (a)', UNSUPPORTED_SQL.asNameParenthesis],
    ['SELECT CAST(qty AS numeric (10)) FROM "Item"', UNSUPPORTED_SQL.asNameParenthesis],
    ["SELECT id FROM t ORDER BY vector_similarity(body, text)", UNSUPPORTED_SQL.vector],
    ["SELECT id FROM t ORDER BY vector_similarity(body)", UNSUPPORTED_SQL.vector],
    ['SELECT id FROM t ORDER BY vector_similarity(body, "grp")', UNSUPPORTED_SQL.vector],
    ['SELECT DISTINCT name FROM "User"', UNSUPPORTED_SQL.distinct],
    ['select\n  distinct name FROM "User"', UNSUPPORTED_SQL.distinct],
    ['SELECT DISTINCT"name" FROM t', UNSUPPORTED_SQL.distinct],
    ["SELECT/**/DISTINCT name FROM t", UNSUPPORTED_SQL.distinct],
    ['INSERT INTO "User" SELECT DISTINCT name FROM "User"', UNSUPPORTED_SQL.distinct],
    ['WITH x AS (SELECT id FROM "User") SELECT id FROM x', UNSUPPORTED_SQL.with],
    ['SELECT id FROM "User" UNION SELECT id FROM "User"', UNSUPPORTED_SQL.union],
    ['SELECT id FROM "User" WHERE id IN (SELECT id FROM "User")', UNSUPPORTED_SQL.subquery],
    ['SELECT id FROM "User" ORDER BY name DESC NULLS LAST', UNSUPPORTED_SQL.nulls],
    ["NOW()", fn("now")],
    ["SELECT id FROM t WHERE name LIKE '%/*%' OR lower(name) LIKE '%*/%'", fn("lower")],
    ['SELECT "lower"(name) FROM t', "a quoted name followed by `(`"],
    ["SELECT qty::float8 FROM t", UNSUPPORTED_SQL.cast],
    ["SELECT id FROM t WHERE grp IS DISTINCT FROM 'a'", UNSUPPORTED_SQL.isOther],
    ["SELECT id FROM t WHERE grp is not distinct from b", UNSUPPORTED_SQL.isOther],
    ["SELECT id FROM t WHERE flag IS\n  NOT TRUE", UNSUPPORTED_SQL.isOther],
    ["SELECT id FROM t WHERE flag IS /* x */ FALSE", UNSUPPORTED_SQL.isOther],
    ["INSERT INTO t (a) VALUES (1) ON CONFLICT DO NOTHING", UNSUPPORTED_SQL.conflictTarget],
    [
      "INSERT INTO t (a) VALUES (1) ON\nCONFLICT ON CONSTRAINT c DO NOTHING",
      UNSUPPORTED_SQL.conflictTarget,
    ],
    ["SELECT grp FROM t GROUP BY grp ORDER BY COUNT(*) DESC", UNSUPPORTED_SQL.orderBy],
    ["SELECT id FROM t ORDER BY 1", UNSUPPORTED_SQL.orderBy],
    ["SELECT grp FROM t GROUP BY grp ORDER BY count(*) DESC, grp", UNSUPPORTED_SQL.orderBy],
    ["SELECT sum(qty) / 2 AS v, id FROM t", UNSUPPORTED_SQL.aggregateExpression],
    ["SELECT id FROM t ORDER BY id, qty + 1 LIMIT 2", UNSUPPORTED_SQL.orderBy],
    ["SELECT id FROM t\norder\n  by $1", UNSUPPORTED_SQL.orderBy],
    ["SELECT SUM(qty) / COUNT(qty) AS v FROM t", UNSUPPORTED_SQL.aggregateExpression],
    ["SELECT id, 1 + count(*) FROM t GROUP BY id", UNSUPPORTED_SQL.aggregateExpression],
    ["SELECT qty + $1 AS v FROM t", UNSUPPORTED_SQL.scalarParameter],
    [
      "SELECT grp FROM t GROUP BY grp HAVING sum((qty + 1) * $1) > $2",
      UNSUPPORTED_SQL.scalarParameter,
    ],
    ["UPDATE t SET qty = $1 RETURNING qty * $2", UNSUPPORTED_SQL.scalarParameter],
    ["SELECT id FROM t WHERE (name, id) > ($1, $2) ORDER BY name, id", UNSUPPORTED_SQL.rowValue],
    ["SELECT id FROM t WHERE (a, b) IN (($1, $2), ($3, $4))", UNSUPPORTED_SQL.rowValue],
    ["SELECT id FROM t WHERE (a, b) NOT IN (($1, $2))", UNSUPPORTED_SQL.rowValue],
    ["SELECT id FROM t WHERE a = 1 AND $1 < (b, c)", UNSUPPORTED_SQL.rowValue],
  ])("reports %j", (sql, construct) => {
    expect(unsupportedSqlConstruct(sql, parameters)).toBe(construct);
  });

  test.each([
    'SELECT id FROM "User" AS "u"',
    'SELECT "l".id FROM "Line" AS "l" JOIN "Other" AS "o" ON ("o"."lineId" = "l".id)',
    'SELECT COUNT(DISTINCT name), MIN(age), max (age) FROM "User"',
    "SELECT id FROM t WHERE name = 'SELECT DISTINCT lower(x) UNION it''s'",
    "SELECT id FROM t -- lower(x)\nWHERE a /* now() */ = 1",
    "SELECT id FROM t\nWHERE name = 'a--b'\nAND note = 'lower(x)'",
    "SELECT COUNT(DISTINCT (name)) FROM t",
    '"revisionNumber" + 1',
    "SELECT id FROM t ORDER BY vector_similarity(body, 'Human') DESC",
    "SELECT qty + 1 AS v, -qty, count(*) AS n, SUM((qty + 1) * 2) AS total FROM t GROUP BY qty",
    'SELECT grp, count(*) AS "n" FROM t GROUP BY grp HAVING count(id) > $1 ORDER BY "n" DESC, t.grp',
    "SELECT id FROM t WHERE a IS NULL AND b IS NOT NULL AND c = $1",
    "SELECT id FROM t WHERE note = 'a::b is true' AND \"x::y\" = $1 -- order by count(*)",
    "SELECT id FROM t ORDER BY id FOR UPDATE",
    "UPDATE t SET qty = qty + $1 WHERE id = $2 RETURNING qty, qty * 2 AS d",
    "INSERT INTO t (a) VALUES ($1) ON CONFLICT (a) DO UPDATE SET a = $2",
    "SELECT updated_at, last_update FROM t",
    "UPDATE t SET valid_from = 1, fromage = 2",
  ])("accepts %j", (sql) => {
    expect(unsupportedSqlConstruct(sql, parameters)).toBeNull();
  });

  test.each<[ClausePlacement, string | null]>([
    ["orderBy", null],
    ["selectList", UNSUPPORTED_SQL.vector],
    ["elsewhere", UNSUPPORTED_SQL.vector],
    ["outsideQuery", null],
  ])(
    "reads a vector_similarity no clause keyword precedes as placed %s",
    (placement, construct) => {
      const context: SqlTextContext = { ...parameters, unclausedPlacement: () => placement };
      expect(unsupportedSqlConstruct("vector_similarity(body, $1)", context)).toBe(construct);
    },
  );

  test.each<[ClausePlacement, string, string | null]>([
    ["orderBy", "count(*)", UNSUPPORTED_SQL.orderBy],
    ["orderBy", "qty + 1", UNSUPPORTED_SQL.orderBy],
    ["orderBy", "$1", UNSUPPORTED_SQL.orderBy],
    ["orderBy", 'qty DESC, "t"."grp"', null],
    ["selectList", "sum(qty) / 2", UNSUPPORTED_SQL.aggregateExpression],
    ["selectList", "qty + $1", UNSUPPORTED_SQL.scalarParameter],
    ["selectList", "count(*), qty + 1", null],
    ["elsewhere", "count(*) > 1 AND qty + $1 > 2", null],
    ["outsideQuery", "qty + $1", null],
    ["outsideQuery", "count(*)", null],
    ["elsewhere", "sum(qty * $1) > 1", UNSUPPORTED_SQL.scalarParameter],
  ])("reads %s text %j", (placement, sql, construct) => {
    const context: SqlTextContext = { ...parameters, unclausedPlacement: () => placement };
    expect(unsupportedSqlConstruct(sql, context)).toBe(construct);
  });

  test.each<[ClausePlacement, string, SqlValueKind, string | null]>([
    ["selectList", "qty + $1", "literal", null],
    ["selectList", "qty + $1", "sql", null],
    ["elsewhere", "sum(qty * $1)", "literal", null],
    ["orderBy", "$1 DESC", "sql", null],
    ["orderBy", "$1 $2", "sql", null],
    ["orderBy", "$1", "literal", UNSUPPORTED_SQL.orderBy],
    ["elsewhere", "a IS $1", "sql", null],
    ["elsewhere", "a IS $1", "literal", null],
    ["elsewhere", "a IS $1", "parameter", UNSUPPORTED_SQL.isOther],
    ["elsewhere", "(a, b) > $1", "sql", UNSUPPORTED_SQL.rowValue],
  ])("reads %s text %j whose placeholders are %s values", (placement, sql, kind, construct) => {
    const context: SqlTextContext = {
      placeholderKind: () => kind,
      unclausedPlacement: () => placement,
    };
    expect(unsupportedSqlConstruct(sql, context)).toBe(construct);
  });
});

describe("unsupportedStatementConstruct", () => {
  test.each([
    ['select distinct "name" from "User"', UNSUPPORTED_SQL.distinct],
    ['SELECT DISTINCT "name" FROM "User"', UNSUPPORTED_SQL.distinct],
    ['/* list */ select distinct "name" from "User"', UNSUPPORTED_SQL.distinct],
    ['(select "id" from "A") union (select "id" from "B")', UNSUPPORTED_SQL.union],
    ['update "User" set "name" = case when "a" = $1 then $2 end', UNSUPPORTED_SQL.case],
    ['delete from "User" using "Other" where "Other"."id" = "User"."id"', UNSUPPORTED_SQL.using],
    ['with "x" as (select "id" from "User") select * from "x"', UNSUPPORTED_SQL.with],
    [
      'insert into "User" ("a", "b") values ($1, $2) on conflict ("a", "b") do nothing',
      UNSUPPORTED_SQL.conflict,
    ],
    ['select "id" from "User" where $1 is null', UNSUPPORTED_SQL.untypedLeft],
    ['select "id" from "User" where $1 like "email"', UNSUPPORTED_SQL.untypedLeft],
    ['select vector_similarity("body", $1) as "score" from "Item"', UNSUPPORTED_SQL.vector],
    ['select count(*)::int as "n" from "Line"', UNSUPPORTED_SQL.cast],
    ['select "qty" from "Line" where "flag" is true', UNSUPPORTED_SQL.isOther],
    ['select "qty" from "Line" where "grp" is distinct from $1', UNSUPPORTED_SQL.isOther],
    ['update "Line" set "qty" = 1 where "grp" is distinct from $1', UNSUPPORTED_SQL.isOther],
    ['update "Line" set "qty" = 1 where "grp" is not distinct from $1', UNSUPPORTED_SQL.isOther],
    ['update "Line" set "qty" = extract(year from "d")', fn("extract")],
    [
      'insert into "Line" ("id") values ($1) on conflict do nothing',
      UNSUPPORTED_SQL.conflictTarget,
    ],
    [
      'insert into "Line" ("id") values ($1) on conflict on constraint "c" do nothing',
      UNSUPPORTED_SQL.conflictTarget,
    ],
    ['select "grp" from "Line" group by "grp" order by count(*) desc', UNSUPPORTED_SQL.orderBy],
    ['select "qty" from "Line" order by "qty" + 1', UNSUPPORTED_SQL.orderBy],
    ['select sum("qty") / count("qty") as "v" from "Line"', UNSUPPORTED_SQL.aggregateExpression],
    ['select "qty" + $1 as "v" from "Line"', UNSUPPORTED_SQL.scalarParameter],
    ['select $1 as "v" from "Line"', UNSUPPORTED_SQL.scalarParameter],
    ['select sum("qty" * $1) as "v" from "Line"', UNSUPPORTED_SQL.scalarParameter],
    [
      'select "grp" from "Line" group by "grp" having sum("qty" * $1) > $2',
      UNSUPPORTED_SQL.scalarParameter,
    ],
    [
      'update "Line" set "qty" = "qty" + $1 where "id" = $2 returning "qty" * $3 as "d"',
      UNSUPPORTED_SQL.scalarParameter,
    ],
    ['select "id" from "User" where $1 is true', UNSUPPORTED_SQL.untypedLeft],
    [
      'select "id" from "Member" where ("name", "id") > ($1, $2) order by "name", "id"',
      UNSUPPORTED_SQL.rowValue,
    ],
    [
      'select "id" from "Member" where ("name", "id") in (($1, $2), ($3, $4))',
      UNSUPPORTED_SQL.rowValue,
    ],
  ])("reports %j", (sql, construct) => {
    expect(statementConstruct(sql)).toBe(construct);
  });

  test.each([
    'select "id" from "User" where "id" in ($1, $2) order by vector_similarity("body", $3) desc limit $4 offset $5',
    'insert into "User" ("id", "name") values ($1, $2) on conflict ("id") do update set "name" = $3 returning *',
    'select count(distinct "id") as "c" from "User" where "deletedAt" is null',
    'update "User" set "qty" = "qty" + $1 where "id" = $2',
    'select "qty" + 1 as "v" from "Line" order by "qty"',
    'select "grp" from "Line" group by "grp" having count("id") >= $1 order by "grp"',
    'select "grp", count(*) as "n" from "Line" group by "grp" order by "n" desc, "grp"',
    'select "qty" from "Line" order by "qty" for update',
    'update "Line" set "qty" = "qty" + $1 where "id" = $2 returning "qty"',
    'select "qty" from "Line" where "grp" is null or "grp" is not null',
    'select "id" from "Member" where ("name" > $1 or ("name" = $2 and "id" > $3)) order by "name", "id"',
    'insert into "User" ("id", "name") values ($1, $2), ($3, $4)',
  ])("accepts %j", (sql) => {
    expect(unsupportedStatementConstruct(sql, {})).toBeNull();
  });

  test.each([
    'create table "User" ("id" text primary key, "name" text)',
    'create index "i" on "User" using btree ("name")',
    'alter table "User" add column "n" numeric(10, 2)',
    'merge into "User" using "Other" on ("Other"."id" = "User"."id") when matched then do nothing',
  ])("does not check %j", (sql) => {
    expect(unsupportedStatementConstruct(sql, {})).toBeNull();
  });
});

describe("unsupportedStatementConstruct with allowed SQL", () => {
  const allowedConstructs: Record<
    UnsupportedSqlConstruct,
    [sql: string, whenAllowed: RejectedSql | null]
  > = {
    aggregateExpression: ['select sum("qty") / count("qty") as "v" from "Line"', null],
    asNameParenthesis: ['select "id" from "User" as "u" ("a")', null],
    case: ['update "User" set "name" = case when "a" = $1 then $2 end', null],
    cast: ['select "qty"::float8 as "v" from "Line"', null],
    conflict: [
      'insert into "User" ("a", "b") values ($1, $2) on conflict ("a", "b") do nothing',
      null,
    ],
    conflictTarget: ['insert into "Line" ("id") values ($1) on conflict do nothing', null],
    distinct: ['select distinct "name" from "User"', null],
    isOther: ['select "qty" from "Line" where "flag" is true', null],
    nulls: ['select "id" from "User" order by "name" desc nulls last', null],
    orderBy: ['select "grp" from "Line" group by "grp" order by count(*) desc', null],
    parenthesizedLimit: ['select "id" from "User" limit (1) offset (2)', null],
    rowValue: ['select "id" from "Member" where ("name", "id") > ($1, $2)', null],
    scalarParameter: ['select "qty" + $1 as "v" from "Line"', null],
    subquery: ['select "id" from "User" where "id" in (select "id" from "Admin")', null],
    union: ['select "id" from "A" union select "id" from "B"', null],
    untypedLeft: ['select "id" from "User" where $1 is null', null],
    updateFrom: [
      'update "Payment" set "memberId" = "Booking"."memberId" from "Booking" where "Booking"."id" = "Payment"."bookingId"',
      null,
    ],
    using: ['select "id" from "A" join "B" using ("id")', null],
    vector: ['select "id" from "Item" where vector_similarity("body", $1) > 0.5', null],
    with: ['with "x" as (select "id" from "User") select * from "x"', { construct: "subquery" }],
  };

  test.each(Object.entries(allowedConstructs))(
    "lets %j through when allowed",
    (construct, [sql, whenAllowed]) => {
      expect(unsupportedStatementConstruct(sql, {})).toEqual({ construct });
      expect(
        unsupportedStatementConstruct(sql, { allow: [construct as UnsupportedSqlConstruct] }),
      ).toEqual(whenAllowed);
    },
  );

  test.each([
    ['select coalesce("a", 0) as "v" from "t"', "coalesce"],
    ['select COALESCE("a", 0) as "v" from "t"', "coalesce"],
    ['select coalesce("a", 0) as "v" from "t"', "COALESCE"],
    ['select "id" from "t" where round("qty", 2) >= $1', "round"],
  ])("lets %j through when %j is allowed", (sql, name) => {
    expect(unsupportedStatementConstruct(sql, {})).toEqual({ function: expect.any(String) });
    expect(unsupportedStatementConstruct(sql, { allowFunctions: [name] })).toBeNull();
  });

  test.each([
    ['update "Line" set "qty" = (select "qty" from "Old")', ["subquery"], null],
    [
      'with "x" as (select "id" from "Old") update "Line" set "qty" = 1 from "x" where "x"."id" = "Line"."id"',
      ["with", "subquery"],
      { construct: "updateFrom" },
    ],
    [
      'with "x" as (update "Line" set "qty" = "o"."qty" from "Old" as "o" where "o"."id" = "Line"."id" returning "Line"."id") select "id" from "x"',
      ["with"],
      { construct: "updateFrom" },
    ],
    [
      'with "x" as (update "Line" set "qty" = 1 where "id" = $1 returning "id") select "id" from "x"',
      ["with"],
      null,
    ],
  ] as const)("checks %j with %j allowed: %j", (sql, allow, rejected) => {
    expect(unsupportedStatementConstruct(sql, { allow })).toEqual(rejected);
  });

  test.each([
    ['select "f"("a") as "v" from "t"', { function: "_" }],
    ['select "id" from "t" as u (a)', { function: "u" }],
  ])("reports %j with asNameParenthesis allowed", (sql, rejected) => {
    expect(unsupportedStatementConstruct(sql, { allow: ["asNameParenthesis"] })).toEqual(rejected);
  });

  test("reports a function that is not allowed", () => {
    expect(
      unsupportedStatementConstruct('select lower("a") as "v" from "t"', {
        allowFunctions: ["coalesce"],
      }),
    ).toEqual({ function: "lower" });
  });
});

test("the TailorDB SQL docs page names exactly the constructs UNSUPPORTED_SQL lists", () => {
  const page = readFileSync(
    join(import.meta.dirname, "..", "..", "sdk", "docs", "services", "tailordb", "sql.md"),
    "utf8",
  );
  const named = [...page.matchAll(/\*\* \(`(\w+)`\)/g)].map(([, construct]) => construct);
  expect(named.toSorted()).toEqual(Object.keys(UNSUPPORTED_SQL).toSorted());
});
