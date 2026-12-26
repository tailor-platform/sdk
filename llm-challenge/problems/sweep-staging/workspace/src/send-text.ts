import { secretmanager } from "@tailor-platform/sdk/runtime";
import { getDB } from "./generated/db";
import { PLOVER_POST_URL } from "./plover-post-url";

const SEND_TEXT = `mutation ($accountKey: String!, $to: String!, $body: String!) {
  sendText(accountKey: $accountKey, to: $to, body: $body) { id }
}`;

export async function sendToCustomer(to: string, body: string): Promise<void> {
  const accountKey = await secretmanager.getSecret("plover-post", "account-key");
  const response = await fetch(PLOVER_POST_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query: SEND_TEXT, variables: { accountKey, to, body } }),
  });
  const { data } = (await response.json()) as {
    data?: { sendText?: { id: string } | null } | null;
  };
  if (!data?.sendText?.id) throw new Error("Plover Post did not take the text.");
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
