import { PGlite } from "@electric-sql/pglite";
import { sql } from "kysely";
import { describe, expect, test } from "vitest";
import { db } from "#/configure/services/tailordb/schema";
import { createGetDB } from "#/kysely/index";
import { parseTypes } from "#/parser/service/tailordb/index";
import { toDDLTables } from "#/plugin/builtin/kysely-type/pglite-schema";
import { generateSchemaDDL } from "#/utils/tailordb-ddl";
import { toSchemaOutputs } from "#/utils/test/internal";
import { mockTailordbWithPGlite } from "./mocks/tailordb-pglite";
import { stubVectorSimilarity } from "./pglite-vector-similarity";

interface Namespaces {
  main: {
    Item: { id: string; body: string };
  };
}

const getDB = createGetDB<Namespaces>();

const schema = generateSchemaDDL(
  toDDLTables(
    parseTypes(
      toSchemaOutputs({ item: db.table("Item", { body: db.string().vector() }) }),
      "main",
      {},
    ),
  ),
);

async function withItems(run: (pglite: PGlite) => Promise<void>): Promise<void> {
  const pglite = new PGlite();
  try {
    await pglite.exec(schema);
    await pglite.exec(`INSERT INTO "Item" (body) VALUES ('apple'), ('banana')`);
    await run(pglite);
  } finally {
    await pglite.close();
  }
}

describe("stubVectorSimilarity on PGlite", { timeout: 30_000 }, () => {
  test("lets a query ordered by vector_similarity, which fails on the generated schema alone, return every row", () =>
    withItems(async (pglite) => {
      using _mock = mockTailordbWithPGlite({ namespaces: { main: pglite } });
      const ordered = () =>
        getDB("main")
          .selectFrom("Item")
          .select("body")
          .orderBy(sql`vector_similarity(body, ${"apple"})`, "desc")
          .execute();

      await expect(ordered()).rejects.toThrow(
        "function vector_similarity(text, unknown) does not exist",
      );
      await stubVectorSimilarity(pglite);
      const rows = await ordered();

      expect(rows.map((row) => row.body).toSorted()).toEqual(["apple", "banana"]);
    }));

  test("gives every row the same score for any search value", () =>
    withItems(async (pglite) => {
      await stubVectorSimilarity(pglite);

      const scores = await Promise.all(
        ["apple", "cherry"].map((value) =>
          pglite.query<{ score: number }>(
            `SELECT vector_similarity(body, $1) AS score FROM "Item"`,
            [value],
          ),
        ),
      );

      expect(new Set(scores.flatMap((result) => result.rows.map((row) => row.score))).size).toBe(1);
    }));
});
