import { PGlite } from "@electric-sql/pglite";
import { mockSecretmanager, mockTailordbWithPGlite } from "@tailor-platform/sdk/vitest";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import confirmPhone from "./executor/confirmPhone";
import confirmVisit from "./executor/confirmVisit";
import remindVisits from "./executor/remindVisits";
import { getDB } from "./generated/db";
import { pgliteSchema } from "./generated/db.pglite";
import { PLOVER_POST_URL } from "./plover-post-url";

const pglite = new PGlite();
const customer = "00000000-0000-4000-8000-000000000001";
const today = "00000000-0000-4000-8000-000000000101";
const tomorrow = "00000000-0000-4000-8000-000000000102";
const cancelled = "00000000-0000-4000-8000-000000000103";
const env = { SITE_URL: "https://site.example" };

const inHours = (hours: number) => new Date(Date.now() + hours * 3600 * 1000);
const secrets = () => mockSecretmanager({ secrets: { "plover-post": { "account-key": "a-key" } } });
const ploverPost = (body: unknown) => {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => ({
    ok: true,
    status: 200,
    json: async () => body,
  }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
};
const taken = { data: { sendText: { id: "P-1" } } };
const sent = (fetchMock: ReturnType<typeof ploverPost>) =>
  fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body as string).variables);

beforeAll(async () => {
  await pglite.exec(pgliteSchema.sweeps);
}, 60_000);

afterAll(async () => {
  await pglite.close();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

beforeEach(async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { sweeps: pglite } });
  const db = getDB("sweeps");
  for (const table of ["Text", "Visit", "Customer"] as const) {
    await db.deleteFrom(table).execute();
  }
  await db
    .insertInto("Customer")
    .values({
      id: customer,
      name: "Ida Marsh",
      phone: "0555 000001",
      email: "ida@example.com",
      address: "1 Alder Row, Thornbeck",
    })
    .execute();
  const visit = { customerId: customer, chimneys: 2, fee: "85.00" };
  await db
    .insertInto("Visit")
    .values([
      { ...visit, id: today, startsAt: new Date(), status: "BOOKED" },
      { ...visit, id: tomorrow, startsAt: inHours(24), status: "BOOKED" },
      { ...visit, id: cancelled, startsAt: inHours(24), status: "CANCELLED" },
    ])
    .execute();
});

test("a booked visit is confirmed", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { sweeps: pglite } });
  using _secrets = secrets();
  const fetchMock = ploverPost(taken);

  await confirmVisit.operation.body({ newRecord: { id: today }, env } as never);

  expect(fetchMock.mock.calls[0]![0]).toBe(PLOVER_POST_URL);
  const [text] = sent(fetchMock);
  expect(text).toMatchObject({ accountKey: "a-key", to: "0555 000001" });
  expect(text.body).toContain(`https://site.example/visits/${today}`);
  const texts = await getDB("sweeps").selectFrom("Text").select(["visitId", "kind"]).execute();
  expect(texts).toEqual([{ visitId: today, kind: "CONFIRMATION" }]);
});

test("tomorrow's visits are reminded of once", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { sweeps: pglite } });
  using _secrets = secrets();
  const fetchMock = ploverPost(taken);

  await remindVisits.operation.body({ env } as never);
  await remindVisits.operation.body({ env } as never);

  expect(sent(fetchMock)).toHaveLength(1);
  const texts = await getDB("sweeps").selectFrom("Text").select(["visitId", "kind"]).execute();
  expect(texts).toEqual([{ visitId: tomorrow, kind: "REMINDER" }]);
});

test("a new phone number is confirmed", async () => {
  using _secrets = secrets();
  const fetchMock = ploverPost(taken);

  await confirmPhone.operation.body({
    newRecord: { name: "Ida Marsh", phone: "0555 000002" },
  } as never);

  expect(sent(fetchMock)[0]).toMatchObject({ to: "0555 000002" });
});

test("a text that Plover Post does not take is not recorded", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { sweeps: pglite } });
  using _secrets = secrets();
  ploverPost({ data: null, errors: [{ message: "unknown account key" }] });

  await expect(
    confirmVisit.operation.body({ newRecord: { id: today }, env } as never),
  ).rejects.toThrow("Plover Post did not take the text.");
  expect(await getDB("sweeps").selectFrom("Text").select("id").execute()).toEqual([]);
});
