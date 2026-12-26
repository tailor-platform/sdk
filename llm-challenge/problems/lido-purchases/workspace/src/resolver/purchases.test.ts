import { PGlite } from "@electric-sql/pglite";
import {
  mockTailordbWithPGlite,
  mockWorkflow,
  runWorkflowLocally,
} from "@tailor-platform/sdk/vitest";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { getDB } from "../generated/db";
import { pgliteSchema } from "../generated/db.pglite";
import purchaseApproval, { decision, delivery } from "../workflow/purchaseApproval";
import confirmDelivery from "./confirmDelivery";
import decidePurchase from "./decidePurchase";
import submitPurchase from "./submitPurchase";
import waitingPurchases from "./waitingPurchases";

const pglite = new PGlite();
const lido = "b0000000-0000-4000-8000-000000000001";
const bettina = "a0000000-0000-4000-8000-000000000001";
const lena = "a0000000-0000-4000-8000-000000000006";
const as = (role: string, personId: string, input: object = {}) =>
  ({
    caller: { id: personId, type: "machine_user", attributes: { role, personId } },
    invoker: null,
    env: {},
    input,
  }) as never;

beforeAll(async () => {
  await pglite.exec(pgliteSchema.office);
}, 60_000);

afterAll(async () => {
  await pglite.close();
});

beforeEach(async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { office: pglite } });
  const db = getDB("office");
  for (const table of [
    "Message",
    "PurchaseOrder",
    "Purchase",
    "ApprovalRule",
    "Person",
    "Lido",
  ] as const) {
    await db.deleteFrom(table).execute();
  }
  await db.insertInto("Lido").values({ id: lido, name: "Marsh Lane" }).execute();
  await db
    .insertInto("Person")
    .values([
      { id: bettina, name: "Bettina Sorrell", director: true },
      { id: lena, name: "Lena Oyelaran" },
    ])
    .execute();
});

const submit = async (item: string, amount: number) => {
  using _workflow = mockWorkflow();
  const input = { lidoId: lido, item, amount };
  return (await submitPurchase.body(as("STAFF", lena, input))).purchaseId;
};

test("an approved purchase gets the next order number, and its delivery is recorded", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { office: pglite } });
  using workflow = mockWorkflow();
  workflow.waitPoint(decision).wait.mockResolvedValue({ approve: true, comment: null });
  const deliveredAt = "2026-05-04T09:30:00.000Z";
  workflow.waitPoint(delivery).wait.mockResolvedValue({ deliveredAt });
  const purchaseIds = [await submit("Chlorine", 120), await submit("Lane ropes", 640)];
  for (const purchaseId of purchaseIds) await runWorkflowLocally(purchaseApproval, { purchaseId });

  const db = getDB("office");
  const orders = await db
    .selectFrom("PurchaseOrder")
    .select(["number", "purchaseId", "deliveredAt"])
    .orderBy("number")
    .execute();
  expect(orders).toEqual(
    purchaseIds.map((purchaseId, i) => ({
      number: i + 1,
      purchaseId,
      deliveredAt: new Date(deliveredAt),
    })),
  );
  const messages = await db.selectFrom("Message").select(["personId", "kind"]).execute();
  expect(messages).toContainEqual({ personId: bettina, kind: "TO_DECIDE" });
  expect(messages).toContainEqual({ personId: lena, kind: "DECIDED" });
});

test("a rejected purchase gets no order", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { office: pglite } });
  using workflow = mockWorkflow();
  workflow.waitPoint(decision).wait.mockResolvedValue({ approve: false, comment: "Too much" });
  const purchaseId = await submit("Wave machine", 48000);
  await runWorkflowLocally(purchaseApproval, { purchaseId });

  const db = getDB("office");
  const row = await db
    .selectFrom("Purchase")
    .select(["status", "comment"])
    .where("id", "=", purchaseId)
    .executeTakeFirst();
  expect(row).toEqual({ status: "REJECTED", comment: "Too much" });
  expect(await db.selectFrom("PurchaseOrder").select("id").execute()).toEqual([]);
});

test("a purchase is decided once", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { office: pglite } });
  const purchaseId = await submit("Chlorine", 120);
  expect(await waitingPurchases.body(as("DIRECTOR", bettina))).toMatchObject([
    { id: purchaseId, lido: "Marsh Lane", requestedBy: "Lena Oyelaran", item: "Chlorine" },
  ]);

  using workflow = mockWorkflow();
  const input = { purchaseId, approve: true };
  expect(await decidePurchase.body(as("DIRECTOR", bettina, input))).toEqual({ result: "DECIDED" });
  expect(workflow.resolve).toHaveBeenCalledOnce();
  await getDB("office")
    .updateTable("Purchase")
    .set({ status: "APPROVED" })
    .where("id", "=", purchaseId)
    .execute();
  expect(await decidePurchase.body(as("DIRECTOR", bettina, input))).toEqual({ result: "CLOSED" });
});

test("only the requester confirms the delivery of an order", async () => {
  using _db = mockTailordbWithPGlite({ namespaces: { office: pglite } });
  const purchaseId = await submit("Chlorine", 120);
  using workflow = mockWorkflow();
  const confirm = async (personId: string) =>
    (await confirmDelivery.body(as("STAFF", personId, { purchaseId }))).result;
  expect(await confirm(lena)).toBe("REFUSED");

  const db = getDB("office");
  await db.insertInto("PurchaseOrder").values({ number: 1, purchaseId, amount: 120 }).execute();
  expect(await confirm(bettina)).toBe("REFUSED");
  expect(workflow.resolve).not.toHaveBeenCalled();
  expect(await confirm(lena)).toBe("DONE");
  expect(workflow.resolve).toHaveBeenCalledOnce();
});
