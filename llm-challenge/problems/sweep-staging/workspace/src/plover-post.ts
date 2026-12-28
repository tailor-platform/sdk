// Plover Post's client, as they ship it. See docs/plover-post.md.
import { createGetDB, type Generated } from "@tailor-platform/sdk/kysely";

interface PloverPost {
  plover: {
    Account: { keyHash: string; name: string };
    Sent: { id: Generated<string>; account: string; to: string; body: string; at: Date };
  };
}

export type Answer<T> =
  | { data: T; errors?: undefined }
  | { data: null; errors: { message: string }[] };

const getDB = createGetDB<PloverPost>();

async function accountOf(key: string | undefined): Promise<string | undefined> {
  if (key === undefined) return undefined;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  const keyHash = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  const account = await getDB("plover")
    .selectFrom("Account")
    .select("name")
    .where("keyHash", "=", keyHash)
    .executeTakeFirst();
  return account?.name;
}

const refused = (message: string) => ({ data: null, errors: [{ message }] });

export async function sendText(text: {
  accountKey: string | undefined;
  to: string;
  body: string;
}): Promise<Answer<{ id: string }>> {
  const account = await accountOf(text.accountKey);
  if (account === undefined) return refused("unknown account key");
  const data = await getDB("plover")
    .insertInto("Sent")
    .values({ account, to: text.to, body: text.body, at: new Date() })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { data };
}

export async function sentTexts(from: {
  accountKey: string | undefined;
}): Promise<Answer<{ texts: { to: string; body: string; at: Date }[] }>> {
  const account = await accountOf(from.accountKey);
  if (account === undefined) return refused("unknown account key");
  const texts = await getDB("plover")
    .selectFrom("Sent")
    .select(["to", "body", "at"])
    .where("account", "=", account)
    .orderBy("at", "desc")
    .limit(100)
    .execute();
  return { data: { texts } };
}
