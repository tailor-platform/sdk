import { PGlite } from "@electric-sql/pglite";
import { mockTailordbWithPGlite } from "@tailor-platform/sdk/vitest";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { getDB } from "../generated/db";
import { pgliteSchema } from "../generated/db.pglite";
import { TERN_PARTS_URL } from "../tern-parts-url";
import acceptQuote from "./acceptQuote";
import repairStatus from "./repairStatus";

const pglite = new PGlite();
const customer = "00000000-0000-4000-8000-000000000001";
const cello = "00000000-0000-4000-8000-000000000101";
const flute = "00000000-0000-4000-8000-000000000102";
const website = {
  id: "00000000-0000-4000-8000-000000000901",
  type: "machine_user",
  attributes: { role: "WEBSITE" },
} as never;
const context = { caller: website, invoker: website, env: {} };

const ternParts = (body: unknown) => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ({
    ok: true,
    status: 200,
    json: async () => body,
  }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};

beforeAll(async () => {
  await pglite.exec(pgliteSchema.shop);
}, 60_000);

afterAll(async () => {
  await pglite.close();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

beforeEach(async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { shop: pglite } });
  const db = getDB("shop");
  for (const table of ["Message", "Repair", "Customer"] as const) {
    await db.deleteFrom(table).execute();
  }
  await db
    .insertInto("Customer")
    .values({ id: customer, name: "Ida Marsh", email: "ida@example.com" })
    .execute();
  await db
    .insertInto("Repair")
    .values([
      {
        id: cello,
        customerId: customer,
        instrument: "Cello",
        partCode: "BRG-CELLO",
        quantity: 2,
        status: "QUOTED",
        quote: "61.80",
        answerBy: new Date("2030-01-04T09:00:00Z"),
      },
      { id: flute, customerId: customer, instrument: "Flute", partCode: "PAD-FLUTE", quantity: 16 },
    ])
    .execute();
});

test("the website sees a repair's quote", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { shop: pglite } });

  const quoted = await repairStatus.body({ ...context, input: { repairId: cello } } as never);
  expect(quoted).toEqual({
    status: "QUOTED",
    quote: "61.80",
    answerBy: new Date("2030-01-04T09:00:00Z"),
  });
  const fresh = await repairStatus.body({ ...context, input: { repairId: flute } } as never);
  expect(fresh).toEqual({ status: "NEW", quote: null, answerBy: null });
});

test("accepting a quote orders the parts and tells the customer", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { shop: pglite } });
  const fetchMock = ternParts({ data: { placeOrder: { status: "ACCEPTED", orderId: "T-1" } } });

  const result = await acceptQuote.body({ ...context, input: { repairId: cello } } as never);
  expect(result).toEqual({ orderId: "T-1" });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(url).toBe(TERN_PARTS_URL);
  expect(JSON.parse(init.body as string).variables).toMatchObject({
    part: "BRG-CELLO",
    quantity: 2,
  });

  const db = getDB("shop");
  const repair = await db
    .selectFrom("Repair")
    .select("status")
    .where("id", "=", cello)
    .executeTakeFirstOrThrow();
  expect(repair.status).toBe("PARTS_ORDERED");
  const messages = await db.selectFrom("Message").select(["repairId", "kind"]).execute();
  expect(messages).toEqual([{ repairId: cello, kind: "PARTS_ORDERED" }]);
});

test("a repair without a quote cannot be accepted", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { shop: pglite } });
  const fetchMock = ternParts({ data: { placeOrder: { status: "ACCEPTED", orderId: "T-1" } } });

  await expect(
    acceptQuote.body({ ...context, input: { repairId: flute } } as never),
  ).rejects.toThrow("There is no quote to accept.");
  expect(fetchMock).not.toHaveBeenCalled();
});
