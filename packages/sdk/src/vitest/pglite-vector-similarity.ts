import type { PGliteClient } from "./pglite-kysely";

/**
 * Create a stand-in `vector_similarity` function on a PGlite instance, so code that orders rows
 * with `ORDER BY vector_similarity(column, value)` runs in tests. The PGlite schema script creates
 * no such function, and without one the query fails with
 * `function vector_similarity(text, unknown) does not exist`.
 *
 * **Beta:** This API may change in future releases.
 *
 * The stand-in returns the same score for every row and search value, so it does not rank rows as
 * TailorDB does: do not assert on the order such a query returns, and test vector ranking with E2E
 * tests. With the stand-in, PGlite also runs some orderings TailorDB rejects, such as by a string
 * field without `.vector()`, or in a query with `GROUP BY`.
 * @param client - A `PGlite` instance from `@electric-sql/pglite`
 * @returns Resolves once the function exists on the instance
 * @example
 * ```typescript
 * import { PGlite } from "@electric-sql/pglite";
 * import { stubVectorSimilarity } from "@tailor-platform/sdk/vitest";
 * import { pgliteSchema } from "../generated/db.pglite";
 *
 * const pglite = new PGlite();
 * await pglite.exec(pgliteSchema["main-db"]);
 * await stubVectorSimilarity(pglite);
 * ```
 */
export async function stubVectorSimilarity(client: PGliteClient): Promise<void> {
  await client.query(
    "CREATE OR REPLACE FUNCTION vector_similarity(text, text) RETURNS double precision LANGUAGE sql IMMUTABLE AS 'SELECT 0'",
  );
}
