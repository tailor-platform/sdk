import { PGlite } from "@electric-sql/pglite";
import { sql } from "kysely";
import { describe, expect, test } from "vitest";
import { createGetDB } from "#/kysely/index";
import { mockTailordbWithPGlite } from "./mocks/tailordb-pglite";
import { stubVectorSimilarity } from "./pglite-vector-similarity";

interface Namespaces {
  main: {
    Item: { id: string; body: string };
  };
}

const getDB = createGetDB<Namespaces>();

describe("stubVectorSimilarity on PGlite", { timeout: 30_000 }, () => {
  test("lets a query ordered by vector_similarity return every row", async () => {
    const pglite = new PGlite();
    try {
      await pglite.exec(`
        CREATE TABLE "Item" (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), body text NOT NULL);
        INSERT INTO "Item" (body) VALUES ('apple'), ('banana');
      `);
      await stubVectorSimilarity(pglite);
      using _mock = mockTailordbWithPGlite({ namespaces: { main: pglite } });

      const rows = await getDB("main")
        .selectFrom("Item")
        .select("body")
        .orderBy(sql`vector_similarity(body, ${"apple"})`, "desc")
        .execute();

      expect(rows.map((row) => row.body).toSorted()).toEqual(["apple", "banana"]);
    } finally {
      await pglite.close();
    }
  });

  test("gives every row the same score for any search value", async () => {
    const pglite = new PGlite();
    try {
      await pglite.exec(`
        CREATE TABLE "Item" (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), body text NOT NULL);
        INSERT INTO "Item" (body) VALUES ('apple'), ('banana');
      `);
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
    } finally {
      await pglite.close();
    }
  });
});
