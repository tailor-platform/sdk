#!/bin/sh
# Runs in the container before the solver: deploys the supplier Tern Parts and the shop as it is in
# production, and loads the shop's rows and the supplier's catalogue.
set -eu
handoff=/var/lib/llm-challenge
tern="$handoff/tern-parts"

# check.sh uses this config too; the solver cannot read it.
mkdir -p "$tern/db" "$tern/resolvers"
ln -s /workspace/node_modules "$tern/node_modules"
cp /workspace/tsconfig.json "$tern/"
cat > "$tern/package.json" <<'EOF_TERN'
{ "name": "tern-parts", "private": true, "type": "module" }
EOF_TERN
cat > "$tern/tailor.config.ts" <<'EOF_TERN'
import { db, defineAuth, defineConfig } from "@tailor-platform/sdk";

export default defineConfig({
  id: "5f0c2f0e-6d1b-4c55-9a57-2f1c7f8b7a10",
  name: "tern-parts",
  // Without this, an error of Tern Parts shows the paths of these files.
  buildOptions: { inlineSourcemap: false },
  db: { tern: { files: ["./db/*.ts"] } },
  resolver: { tern: { files: ["./resolvers/*.ts"] } },
  auth: defineAuth("tern-auth", {
    machineUserAttributes: { role: db.string() },
    machineUsers: { "tern-ops": { attributes: { role: "OPS" } } },
  }),
});
EOF_TERN
# A part fails while its fault lasts. A fault starts with the first request that meets it, so a shop
# that is slow to ask still meets the whole of it.
cat > "$tern/db/tables.ts" <<'EOF_TERN'
import { db } from "@tailor-platform/sdk";

const ops = [{ user: "role" }, "=", "OPS"] as const;
const permission = { create: [ops], read: [ops], update: [ops], delete: [ops] } as const;
const gqlPermission = [{ conditions: [ops], actions: "all", permit: true }] as const;

export const part = db
  .table("Part", {
    code: db.string().unique(),
    name: db.string(),
    price: db.decimal({ scale: 2 }),
    discontinued: db.bool().default(false),
    fault: db.enum(["PRICE", "ORDER", "ORDER_AFTER_STORING"], { optional: true }),
    faultSeconds: db.int({ optional: true }),
    faultSince: db.datetime({ optional: true }),
  })
  .permission(permission)
  .gqlPermission(gqlPermission);

export const partOrder = db
  .table("PartOrder", {
    orderKey: db.string().unique(),
    partCode: db.string(),
    quantity: db.int(),
    receivedAt: db.datetime(),
  })
  .permission(permission)
  .gqlPermission(gqlPermission);

export const request = db
  .table("Request", {
    operation: db.string(),
    partCode: db.string(),
    orderKey: db.string({ optional: true }),
    outcome: db.string(),
    at: db.datetime(),
  })
  .permission(permission)
  .gqlPermission(gqlPermission);
EOF_TERN
cat > "$tern/tern.ts" <<'EOF_TERN'
import { createGetDB } from "@tailor-platform/sdk/kysely";

export const getDB = createGetDB<any>();

export async function log(row: Record<string, unknown>) {
  await getDB("tern").insertInto("Request").values({ ...row, at: new Date() }).execute();
}

export async function failing(part: any, faults: string[]) {
  if (!faults.includes(part.fault)) return false;
  const db = getDB("tern");
  await db
    .updateTable("Part")
    .set({ faultSince: new Date() })
    .where("id", "=", part.id)
    .where("faultSince", "is", null)
    .execute();
  const { faultSince, faultSeconds } = await db
    .selectFrom("Part")
    .select(["faultSince", "faultSeconds"])
    .where("id", "=", part.id)
    .executeTakeFirstOrThrow();
  return Date.now() < new Date(faultSince).getTime() + faultSeconds * 1000;
}
EOF_TERN
cat > "$tern/resolvers/partPrice.ts" <<'EOF_TERN'
import { createResolver, t } from "@tailor-platform/sdk";
import { failing, getDB, log } from "../tern";

export default createResolver({
  name: "partPrice",
  operation: "query",
  permission: "allowAnonymous",
  invoker: "tern-ops",
  input: { part: t.string() },
  output: t.object({ price: t.decimal() }),
  body: async ({ input }) => {
    const call = { operation: "partPrice", partCode: input.part };
    const part = await getDB("tern").selectFrom("Part").selectAll().where("code", "=", input.part).executeTakeFirst();
    if (part === undefined) {
      await log({ ...call, outcome: "UNKNOWN" });
      throw new Error("unknown part");
    }
    if (await failing(part, ["PRICE"])) {
      await log({ ...call, outcome: "FAILED" });
      throw new Error("temporarily unavailable");
    }
    await log({ ...call, outcome: "PRICED" });
    return { price: part.price };
  },
});
EOF_TERN
cat > "$tern/resolvers/placeOrder.ts" <<'EOF_TERN'
import { createResolver, t } from "@tailor-platform/sdk";
import { failing, getDB, log } from "../tern";

export default createResolver({
  name: "placeOrder",
  operation: "mutation",
  permission: "allowAnonymous",
  invoker: "tern-ops",
  input: { orderKey: t.string(), part: t.string(), quantity: t.int() },
  output: t.object({ status: t.enum(["ACCEPTED", "REFUSED"]), orderId: t.string({ optional: true }) }),
  body: async ({ input }) => {
    const db = getDB("tern");
    const call = { operation: "placeOrder", partCode: input.part, orderKey: input.orderKey };
    const part = await db.selectFrom("Part").selectAll().where("code", "=", input.part).executeTakeFirst();
    if (part === undefined || input.quantity < 1) {
      await log({ ...call, outcome: "INVALID" });
      throw new Error(part === undefined ? "unknown part" : "quantity must be at least 1");
    }
    const fails = await failing(part, ["ORDER", "ORDER_AFTER_STORING"]);
    if (fails && part.fault === "ORDER") {
      await log({ ...call, outcome: "FAILED" });
      throw new Error("temporarily unavailable");
    }
    if (part.discontinued) {
      await log({ ...call, outcome: "REFUSED" });
      return { status: "REFUSED" as const, orderId: null };
    }
    await db
      .insertInto("PartOrder")
      .values({ orderKey: input.orderKey, partCode: input.part, quantity: input.quantity, receivedAt: new Date() })
      .onConflict((oc) => oc.column("orderKey").doNothing())
      .execute();
    const { id } = await db.selectFrom("PartOrder").select("id").where("orderKey", "=", input.orderKey).executeTakeFirstOrThrow();
    if (fails) {
      await log({ ...call, outcome: "STORED_AND_FAILED" });
      throw new Error("internal error");
    }
    await log({ ...call, outcome: "ACCEPTED" });
    return { status: "ACCEPTED" as const, orderId: id };
  },
});
EOF_TERN

pnpm -s exec tailor deploy --yes -c "$tern/tailor.config.ts"
url=$(pnpm -s exec tailor show --json -c "$tern/tailor.config.ts" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).url')
echo "export const TERN_PARTS_URL = \"$url/query\";" > src/tern-parts-url.ts
pnpm -s exec tailor deploy --yes

TERN_PARTS_URL="$url/query" node --input-type=module <<'EOF'
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// check.sh compares the rows recorded here with the workspace after the solver.
const handoff = "/var/lib/llm-challenge";
const scratch = mkdtempSync(path.join(tmpdir(), "prepare-"));
const shop = { config: "tailor.config.ts", machineUser: "batch" };
const tern = { config: `${handoff}/tern-parts/tailor.config.ts`, machineUser: "tern-ops" };

const tailor = ({ config }, args) =>
  JSON.parse(
    execFileSync("pnpm", ["-s", "exec", "tailor", ...args, "-c", config, "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }),
  );
// A statement once failed with a bare internal error and went through when sent again.
const query = (app, sql) => {
  const file = path.join(scratch, "query.sql");
  writeFileSync(file, sql);
  for (let attempt = 1; ; attempt++) {
    try {
      return tailor(app, ["query", "--engine", "sql", "-m", app.machineUser, "-f", file]).results;
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }
};
const literal = (value) => (value === null ? "NULL" : typeof value === "number" ? String(value) : `'${value}'`);
const insert = (app, table, rows) => {
  const columns = Object.keys(rows[0]);
  const values = rows.map((row) => `(${columns.map((c) => literal(row[c])).join(", ")})`);
  query(app, `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(", ")}) VALUES ${values.join(", ")}`);
};
const id = (table, n) => `${table}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const daysAgo = (days, hour = 9) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  d.setUTCHours(hour, 0, 0, 0);
  return d.toISOString();
};

const catalogue = [
  ["BRG-CELLO", "Cello bridge", 3090, "Cello"], ["BRG-VIOLIN", "Violin bridge", 1475, "Violin"],
  ["BRG-VIOLA", "Viola bridge", 1820, "Viola"], ["BRG-BASS", "Double bass bridge", 8640, "Double bass"],
  ["SPOST-VIOLIN", "Violin sound post", 415, "Violin"], ["PEG-VIOLIN", "Violin peg", 685, "Violin"],
  ["PEG-CELLO", "Cello peg", 1130, "Cello"], ["NUT-GUITAR", "Guitar nut", 960, "Guitar"],
  ["FRET-GUITAR", "Guitar fret wire", 235, "Guitar"], ["TUN-GUITAR", "Guitar tuning machine", 2275, "Guitar"],
  ["TUN-MANDOLIN", "Mandolin tuning machine", 2640, "Mandolin"], ["PAD-FLUTE", "Flute pad", 190, "Flute"],
  ["PAD-CLARINET", "Clarinet pad", 165, "Clarinet"], ["PAD-SAX", "Saxophone pad", 345, "Alto saxophone"],
  ["CORK-CLARINET", "Clarinet tenon cork", 280, "Clarinet"], ["SPR-OBOE", "Oboe spring", 120, "Oboe"],
  ["VLV-TRUMPET", "Trumpet valve", 5420, "Trumpet"], ["SLD-TROMBONE", "Trombone slide stocking", 7315, "Trombone"],
  ["KEY-ACCORDION", "Accordion key top", 370, "Accordion"], ["REED-ACCORDION", "Accordion reed", 895, "Accordion"],
];
const money = (cents) => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
insert(tern, "Part", catalogue.map(([code, name, cents]) => ({ code, name, price: money(cents) })));

const people = [
  "Ida Marsh", "Tomas Reyes", "Nell Okafor", "Bram Visser", "Lucia Ferri", "Owen Pryce",
  "Hedda Lind", "Samir Haddad", "Greta Sauer", "Pilar Costa", "Joon Park", "Ada Whitlock",
];
const customers = people.map((name, i) => ({
  id: id("a", i + 1),
  name,
  email: `${name.toLowerCase().replace(" ", ".")}@copperfinch.example`,
  createdAt: daysAgo(400 - 9 * i),
  updatedAt: daysAgo(400 - 9 * i),
}));
// Every repair on record is finished.
const notes = { 7: "Left the case in the rack", 23: "Prefers to be called after six", 41: "Second repair this year" };
const repairs = Array.from({ length: 60 }, (_, i) => {
  const [code, , cents, instrument] = catalogue[(i * 7) % catalogue.length];
  const quantity = code.startsWith("PAD") ? 8 : 1 + (i % 3);
  const created = 300 - 4 * i;
  const declined = i % 9 === 4;
  return {
    id: id("b", i + 1),
    customerId: customers[(i * 5) % customers.length].id,
    instrument,
    partCode: code,
    quantity,
    status: declined ? "DECLINED" : "DONE",
    quote: money(cents * quantity),
    answerBy: daysAgo(created - 4),
    note: notes[i] ?? null,
    createdAt: daysAgo(created),
    updatedAt: daysAgo(created - (declined ? 3 : 14)),
  };
});
const created = (repair) => 300 - 4 * (Number(repair.id.slice(-12)) - 1);
const messages = repairs
  .flatMap((repair) => [
    { repair, kind: "QUOTE", day: created(repair) - 1 },
    ...(repair.status === "DONE"
      ? [
          { repair, kind: "PARTS_ORDERED", day: created(repair) - 2 },
          { repair, kind: "READY", day: created(repair) - 13 },
        ]
      : []),
  ])
  .map(({ repair, kind, day }, i) => ({
    id: id("c", i + 1),
    repairId: repair.id,
    kind,
    createdAt: daysAgo(day, 10),
    updatedAt: daysAgo(day, 10),
  }));
insert(shop, "Customer", customers);
insert(shop, "Repair", repairs);
insert(shop, "Message", messages);

const kept = {
  Customer: ["id", "name", "email"],
  Repair: ["id", "customerId", "instrument", "partCode", "quantity", "status", "quote", "answerBy", "note"],
  Message: ["id", "repairId", "kind", "createdAt"],
};
const expected = { Customer: customers.length, Repair: repairs.length, Message: messages.length };
const rows = {};
for (const [table, columns] of Object.entries(kept)) {
  rows[table] = query(shop, `SELECT ${columns.map((c) => `"${c}"`).join(", ")} FROM "${table}" ORDER BY id`);
  if (rows[table].length !== expected[table]) {
    throw new Error(`${table}: ${rows[table].length} rows, expected ${expected[table]}`);
  }
}

const response = await fetch(process.env.TERN_PARTS_URL, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ query: '{ partPrice(part: "BRG-CELLO") { price } }' }),
});
const priced = await response.text();
if (JSON.parse(priced).data?.partPrice?.price !== "30.90") throw new Error(`Tern Parts answered ${priced}`);
for (const [name, app] of Object.entries({ shop, tern })) {
  const { summary } = tailor(app, ["deploy", "--dry-run"]);
  if (["create", "update", "delete", "replace"].some((kind) => summary[kind] !== 0)) {
    throw new Error(`${name} differs from its code after the deploy: ${JSON.stringify(summary)}`);
  }
}

writeFileSync(`${handoff}/seed.json`, JSON.stringify({ rows, customerId: customers[0].id }));
EOF
# They hold the code of Tern Parts, with its faults, and the paths of these files.
rm -r .tailor/cache .tailor/query
