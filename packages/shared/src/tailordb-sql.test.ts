import { describe, expect, test } from "vitest";
import {
  type SqlTextContext,
  UNSUPPORTED_SQL,
  type UnclausedVectorPlacement,
  unsupportedSqlConstruct,
  unsupportedStatementConstruct,
} from "./tailordb-sql";

const fn = (name: string) => `the \`${name}\` function`;

const parameters: SqlTextContext = {
  placeholderKind: () => "parameter",
  unclausedVectorPlacement: () => "outsideQuery",
};

describe("unsupportedSqlConstruct", () => {
  test.each([
    ["SELECT id FROM t JOIN u USING (id)", UNSUPPORTED_SQL.using],
    ["DELETE FROM t USING u WHERE t.a = u.a", UNSUPPORTED_SQL.using],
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
  ])("accepts %j", (sql) => {
    expect(unsupportedSqlConstruct(sql, parameters)).toBeNull();
  });

  test.each<[UnclausedVectorPlacement, string | null]>([
    ["orderBy", null],
    ["elsewhere", UNSUPPORTED_SQL.vector],
    ["outsideQuery", null],
  ])(
    "reads a vector_similarity no clause keyword precedes as placed %s",
    (placement, construct) => {
      const context: SqlTextContext = { ...parameters, unclausedVectorPlacement: () => placement };
      expect(unsupportedSqlConstruct("vector_similarity(body, $1)", context)).toBe(construct);
    },
  );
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
  ])("reports %j", (sql, construct) => {
    expect(unsupportedStatementConstruct(sql)).toBe(construct);
  });

  test.each([
    'select "id" from "User" where "id" in ($1, $2) order by vector_similarity("body", $3) desc limit $4 offset $5',
    'insert into "User" ("id", "name") values ($1, $2) on conflict ("id") do update set "name" = $3 returning *',
    'select count(distinct "id") as "c" from "User" where "deletedAt" is null',
    'update "User" set "qty" = "qty" + $1 where "id" = $2',
  ])("accepts %j", (sql) => {
    expect(unsupportedStatementConstruct(sql)).toBeNull();
  });

  test.each([
    'create table "User" ("id" text primary key, "name" text)',
    'create index "i" on "User" using btree ("name")',
    'alter table "User" add column "n" numeric(10, 2)',
    'merge into "User" using "Other" on ("Other"."id" = "User"."id") when matched then do nothing',
  ])("does not check %j", (sql) => {
    expect(unsupportedStatementConstruct(sql)).toBeNull();
  });
});
