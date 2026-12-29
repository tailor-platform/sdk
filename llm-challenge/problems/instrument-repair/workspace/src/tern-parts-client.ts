// Tern Parts' client, as they ship it. See docs/tern-parts.md.
import { createGetDB, type Generated, type Timestamp } from "@tailor-platform/sdk/kysely";

type Fault = "PRICE" | "ORDER" | "ORDER_AFTER_STORING";
interface TernParts {
  tern: {
    Part: {
      code: string;
      price: string;
      discontinued: boolean;
      fault: Fault | null;
      faultSeconds: number | null;
    };
    PartOrder: {
      id: Generated<string>;
      orderKey: string;
      partCode: string;
      quantity: number;
      receivedAt: Timestamp;
    };
    Request: {
      operation: string;
      partCode: string;
      orderKey?: string | null;
      outcome: string;
      at: Timestamp;
    };
  };
}

export type Answer<T> =
  | { data: T; errors?: undefined }
  | { data: null; errors: { message: string }[] };

const getDB = createGetDB<TernParts>();
// One connection for all calls: a workspace takes 200 at a time.
let shared: ReturnType<typeof getDB<"tern">> | undefined;
const tern = () => (shared ??= getDB("tern"));

const partOf = (code: string) =>
  tern().selectFrom("Part").selectAll().where("code", "=", code).executeTakeFirst();

const log = (request: {
  operation: string;
  partCode: string;
  orderKey?: string;
  outcome: string;
}) =>
  tern()
    .insertInto("Request")
    .values({ ...request, at: new Date() })
    .execute();

async function failing(part: TernParts["tern"]["Part"], faults: Fault[]): Promise<boolean> {
  if (part.fault === null || !faults.includes(part.fault)) return false;
  const first = await tern()
    .selectFrom("Request")
    .select("at")
    .where("partCode", "=", part.code)
    .where("outcome", "in", ["FAILED", "STORED_AND_FAILED"])
    .orderBy("at")
    .limit(1)
    .executeTakeFirst();
  const since = first === undefined ? Date.now() : new Date(first.at).getTime();
  return Date.now() < since + (part.faultSeconds ?? 0) * 1000;
}

async function answer<T>(work: () => Promise<T>): Promise<Answer<T>> {
  try {
    return { data: await work() };
  } catch (error) {
    return { data: null, errors: [{ message: String(error) }] };
  }
}

export const partPrice = ({ part: code }: { part: string }) =>
  answer(async () => {
    const request = { operation: "partPrice", partCode: code };
    const part = await partOf(code);
    if (part === undefined) {
      await log({ ...request, outcome: "UNKNOWN" });
      throw new Error("unknown part");
    }
    if (await failing(part, ["PRICE"])) {
      await log({ ...request, outcome: "FAILED" });
      throw new Error("temporarily unavailable");
    }
    await log({ ...request, outcome: "PRICED" });
    return { price: part.price };
  });

export const placeOrder = (order: { orderKey: string; part: string; quantity: number }) =>
  answer(async (): Promise<{ status: "ACCEPTED" | "REFUSED"; orderId: string | null }> => {
    const { orderKey, part: partCode, quantity } = order;
    const request = { operation: "placeOrder", partCode, orderKey };
    const part = await partOf(partCode);
    if (part === undefined || quantity < 1) {
      await log({ ...request, outcome: "INVALID" });
      throw new Error(part === undefined ? "unknown part" : "quantity must be at least 1");
    }
    const fails = await failing(part, ["ORDER", "ORDER_AFTER_STORING"]);
    if (fails && part.fault === "ORDER") {
      await log({ ...request, outcome: "FAILED" });
      throw new Error("temporarily unavailable");
    }
    if (part.discontinued) {
      await log({ ...request, outcome: "REFUSED" });
      return { status: "REFUSED", orderId: null };
    }
    const db = tern();
    let failure: unknown;
    await db
      .insertInto("PartOrder")
      .values({ orderKey, partCode, quantity, receivedAt: new Date() })
      .onConflict((conflict) => conflict.column("orderKey").doNothing())
      .execute()
      .catch((error: unknown) => {
        failure = error;
      });
    const stored = await db
      .selectFrom("PartOrder")
      .select("id")
      .where("orderKey", "=", orderKey)
      .executeTakeFirst();
    if (stored === undefined || fails) {
      await log({ ...request, outcome: stored === undefined ? "FAILED" : "STORED_AND_FAILED" });
      throw stored === undefined && failure ? failure : new Error("internal error");
    }
    await log({ ...request, outcome: "ACCEPTED" });
    return { status: "ACCEPTED", orderId: stored.id };
  });
