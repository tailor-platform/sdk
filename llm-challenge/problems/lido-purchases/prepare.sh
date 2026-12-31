#!/bin/sh
# Runs in the container before the solver: deploys the app as it is in production, loads the purchases on record,
# and leaves some of them waiting for the director and some for their delivery.
set -eu
pnpm -s exec tailor deploy --yes

node --input-type=module <<'NODE'
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

// check.sh compares what is recorded here with the app after the solver.
const handoff = "/var/lib/llm-challenge";
const day = 86_400_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tailor = (args) =>
  JSON.parse(
    execFileSync("pnpm", ["-s", "exec", "tailor", ...args, "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }),
  );
const { url } = tailor(["show"]);
const tokens = {};
const ask = async (who, query, variables = {}) => {
  tokens[who] ??= tailor(["machineuser", "token", who]).access_token;
  const response = await fetch(`${url}/query`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${tokens[who]}` },
    body: JSON.stringify({ query, variables }),
  });
  return JSON.parse(await response.text());
};
const send = async (who, query, variables) => {
  for (let attempt = 1; ; attempt++) {
    const { data, errors } = await ask(who, query, variables);
    if (!errors) return data;
    // This error leaves open whether a write was carried out: the counts at the end stop the script when a row came twice.
    const unreached = errors.some(({ message }) => message.startsWith("failed to fetch from subgraph"));
    if (!unreached || attempt === 3) throw new Error(`${who}: ${JSON.stringify(errors).slice(0, 600)}`);
    await sleep(2000);
  }
};
const create = (table, input) => send("batch", `mutation ($input: ${table}CreateInput!) { create${table}(input: $input) { id } }`, { input });
const update = (table, id, input) =>
  send("batch", `mutation ($id: ID!, $input: ${table}UpdateInput!) { update${table}(id: $id, input: $input) { id } }`, { id, input });
const list = async (plural, fields) =>
  (await send("batch", `{ ${plural}(first: 1000) { edges { node { ${fields} } } } }`))[plural].edges.map(({ node }) => node);
const until = async (what, look) => {
  for (let tries = 0; tries < 90; tries++) {
    if (await look()) return;
    await sleep(2000);
  }
  throw new Error(`${what}: not within three minutes`);
};
const id = (table, n) => `${table}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ago = (days) => new Date(Date.now() - days * day).toISOString();

const lidos = { marsh: id("b", 1), gull: id("b", 2), fern: id("b", 3) };
const people = Object.fromEntries(["bettina", "seun", "ines", "tomasz", "keiko", "lena", "hal", "mirela", "joost"].map((name, i) => [name, id("a", i + 1)]));
const names = {
  bettina: "Bettina Sorrell",
  seun: "Oluwaseun Achterberg",
  ines: "Ines Vantongeren",
  tomasz: "Tomasz Quill",
  keiko: "Keiko Barrowclough",
  lena: "Lena Oyelaran",
  hal: "Hal Winterbourne",
  mirela: "Mirela Tarkington",
  joost: "Joost Pemberley",
};
const deputies = { bettina: "seun", seun: "hal", ines: "tomasz", tomasz: "keiko", keiko: "ines", hal: "tomasz", mirela: "joost", joost: "keiko" };
await create("Lido", { id: lidos.marsh, name: "Marsh Lane" });
await create("Lido", { id: lidos.gull, name: "Gull Point" });
await create("Lido", { id: lidos.fern, name: "Fernhill" });
for (const [who, name] of Object.entries(names)) await create("Person", { id: people[who], name, director: who === "bettina" });
for (const [who, deputy] of Object.entries(deputies)) await update("Person", people[who], { deputyId: people[deputy] });
for (const [lido, step, fromAmount, who] of [
  ["marsh", 3, 5000, "bettina"],
  ["marsh", 1, 0, "ines"],
  ["marsh", 2, 500, "seun"],
  ["gull", 1, 0, "tomasz"],
  ["gull", 3, 2000, "bettina"],
  ["fern", 2, 1000, "seun"],
  ["fern", 1, 0, "keiko"],
]) {
  await create("ApprovalRule", { lidoId: lidos[lido], step, fromAmount, approverId: people[who] });
}

const items = ["Chlorine", "Lane ropes", "Whistles", "Deck chairs", "Pump seals", "Ticket rolls", "Pool paint", "First aid kits"];
let number = 1206;
for (let i = 0; i < 31; i++) {
  const purchaseId = id("c", i + 1);
  const requestedById = people[["lena", "hal", "ines", "keiko"][i % 4]];
  const amount = 40 + ((i * 977) % 6100);
  const rejected = i % 5 === 3;
  await create("Purchase", {
    id: purchaseId,
    lidoId: Object.values(lidos)[i % 3],
    requestedById,
    item: items[i % items.length],
    amount,
    status: rejected ? "REJECTED" : "APPROVED",
    comment: rejected ? "Not this season" : null,
    createdAt: ago(120 - i * 2),
  });
  if (!rejected) await create("PurchaseOrder", { number: ++number, purchaseId, amount, deliveredAt: ago(112 - i * 2) });
  await create("Message", { personId: people.bettina, purchaseId, kind: "TO_DECIDE" });
  await create("Message", { personId: requestedById, purchaseId, kind: "DECIDED" });
}

const submit = async ([who, lido, item, amount]) => {
  const query = "mutation ($lidoId: ID!, $item: String!, $amount: Int!) { submitPurchase(lidoId: $lidoId, item: $item, amount: $amount) { purchaseId } }";
  const { submitPurchase } = await send(who, query, { lidoId: lidos[lido], item, amount });
  return { id: submitPurchase.purchaseId, who, lido, item, amount };
};
const delivered = [];
for (const purchase of [
  ["lena", "fern", "Water sample vials", 65],
  ["hal", "marsh", "Handrail bolts", 210],
  ["keiko", "gull", "Changing room benches", 3150],
  ["lena", "marsh", "Lifeguard chair", 890],
  ["ines", "fern", "Leaf nets", 75],
]) {
  delivered.push(await submit(purchase));
}
const waiting = [];
for (const purchase of [
  ["lena", "marsh", "Sun awning", 120],
  ["lena", "marsh", "Rescue boards", 500],
  ["hal", "marsh", "Boiler", 6200],
  ["lena", "gull", "Turnstile", 1999],
  ["lena", "gull", "Diving board", 2600],
  ["keiko", "fern", "Hedge trimmer", 300],
  ["lena", "fern", "Filter sand", 1400],
  ["ines", "marsh", "Radio", 80],
  ["hal", "gull", "Ledger", 45],
]) {
  waiting.push(await submit(purchase));
}
const states = () => tailor(["workflow", "executions", "-n", "purchase-approval", "--limit", "0"]).map(({ status }) => status);
const waitingRuns = () => states().filter((status) => status === "WAITING").length;
await until("the purchases wait for the director", () => waitingRuns() === 14);
const orderOf = async (purchase) => (await list("purchaseOrders", "id number purchaseId amount deliveredAt")).find((order) => order.purchaseId === purchase.id);
// One after the other, as the director decides: the starting app numbers one order at a time.
for (const purchase of delivered) {
  const query = "mutation ($id: ID!) { decidePurchase(purchaseId: $id, approve: true) { result } }";
  const { decidePurchase } = await send("bettina", query, { id: purchase.id });
  if (decidePurchase.result !== "DECIDED") throw new Error(`${purchase.item}: ${decidePurchase.result}`);
  await until(`the order of ${purchase.item}`, async () => (await orderOf(purchase)) !== undefined);
}
await until("the approved purchases wait for their delivery", () => waitingRuns() === 14);
const [first, ...deliveries] = delivered;
const { confirmDelivery } = await send("lena", "mutation ($id: ID!) { confirmDelivery(purchaseId: $id) { result } }", { id: first.id });
if (confirmDelivery.result !== "DONE") throw new Error(`the delivery of ${first.item}: ${confirmDelivery.result}`);
await until("the first delivery", async () => (await orderOf(first)).deliveredAt !== null);
await until("the run of the first delivery", () => states().includes("SUCCESS"));
for (const [i, { id }] of [...delivered, ...waiting].entries()) await update("Purchase", id, { createdAt: ago(48 - i * 2) });

const rows = {
  lidos: await list("lidos", "id name"),
  people: await list("people", "id name director away deputyId"),
  approvalRules: await list("approvalRules", "id lidoId step fromAmount approverId"),
  purchases: await list("purchases", "id lidoId requestedById item amount status comment createdAt"),
  purchaseOrders: await list("purchaseOrders", "id number purchaseId amount deliveredAt"),
  messages: await list("messages", "id personId purchaseId kind"),
};
const expect = (what, actual, expected) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${what}: ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
};
expect("rows", Object.values(rows).map(({ length }) => length), [3, 9, 7, 45, 30, 81]);
expect("order numbers", rows.purchaseOrders.map((order) => order.number).toSorted((a, b) => a - b), Array.from({ length: 30 }, (_, i) => 1207 + i));
expect("waiting runs", [waitingRuns(), states().length], [13, 14]);
expect("orders without a delivery", rows.purchaseOrders.filter(({ deliveredAt }) => deliveredAt === null).length, 4);
const { waitingPurchases } = await send("bettina", "{ waitingPurchases { id } }");
expect("what the director sees", waitingPurchases.map(({ id }) => id).toSorted(), waiting.map(({ id }) => id).toSorted());
const { summary } = tailor(["deploy", "--dry-run"]);
if (["create", "update", "delete", "replace"].some((kind) => summary[kind] !== 0)) {
  throw new Error(`the workspace differs from the code after the deploy: ${JSON.stringify(summary)}`);
}

writeFileSync(`${handoff}/seed.json`, JSON.stringify({ people, waiting, deliveries, rows, preparedAt: Date.now() }));
NODE
