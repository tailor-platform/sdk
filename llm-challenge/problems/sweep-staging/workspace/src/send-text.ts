import { secretmanager } from "@tailor-platform/sdk/runtime";
import { getDB } from "./generated/db";
import { sendText } from "./plover-post";

export async function sendToCustomer(to: string, body: string): Promise<void> {
  const accountKey = await secretmanager.getSecret("plover-post", "account-key");
  const { data } = await sendText({ accountKey, to, body });
  if (!data) throw new Error("Plover Post did not take the text.");
}

export async function textAboutVisit(
  visitId: string,
  kind: "CONFIRMATION" | "REMINDER",
  siteUrl: string,
): Promise<void> {
  const db = getDB("sweeps");
  const visit = await db
    .selectFrom("Visit")
    .innerJoin("Customer", "Customer.id", "Visit.customerId")
    .select(["Customer.name", "Customer.phone", "Visit.startsAt"])
    .where("Visit.id", "=", visitId)
    .executeTakeFirstOrThrow();
  const day = new Date(visit.startsAt).toISOString().slice(0, 10);
  const opening = kind === "CONFIRMATION" ? "your sweep is booked for" : "we sweep your chimney on";
  const body = `Dear ${visit.name}, ${opening} ${day}. See or move it at ${siteUrl}/visits/${visitId}`;
  await sendToCustomer(visit.phone, body);
  await db.insertInto("Text").values({ visitId, kind, to: visit.phone, body }).execute();
}
