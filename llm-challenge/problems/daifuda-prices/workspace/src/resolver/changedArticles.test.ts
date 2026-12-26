import { PGlite } from "@electric-sql/pglite";
import { mockTailordbWithPGlite } from "@tailor-platform/sdk/vitest";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { getDB } from "../generated/db";
import { pgliteSchema } from "../generated/db.pglite";
import changedArticles from "./changedArticles";

const pglite = new PGlite();
const context = { caller: null, invoker: null, env: {} };

beforeAll(async () => {
  await pglite.exec(pgliteSchema.stock);
}, 60_000);

afterAll(async () => {
  await pglite.close();
});

beforeEach(async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { stock: pglite } });
  await getDB("stock").deleteFrom("Article").execute();
});

test("the shops get the articles that changed since they last asked", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { stock: pglite } });
  await getDB("stock")
    .insertInto("Article")
    .values([
      {
        code: "00012001",
        name: "奉書紙",
        price: "120.00",
        priceSince: "2026-04-01",
        updatedAt: "2026-04-01T00:00:00Z",
      },
      {
        code: "00012002",
        name: "楮紙 生成り",
        price: "98.50",
        priceSince: "2026-06-01",
        updatedAt: "2026-06-01T00:00:00Z",
      },
    ])
    .execute();
  const changed = await changedArticles.body({
    ...context,
    input: { since: "2026-05-01T00:00:00Z" },
  });
  expect(changed.map(({ code, price }) => [code, price])).toEqual([["00012002", "98.50"]]);
});
