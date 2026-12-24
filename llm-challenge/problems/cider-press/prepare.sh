#!/bin/sh
# Runs in the container before the solver: deploys the version before the harvest release, loads the
# cooperative's rows, lets the release's deploy fail, and sends the weighbridge's messages since then.
set -eu
previous=$(mktemp -d)
export previous
cp -a /workspace/. "$previous/"
cd "$previous"
rm -r migrations/0001 migrations/0002 src/db/creditEntry.ts src/executor/creditDelivery.ts
cat > src/db/delivery.ts <<'EOF'
import { db } from "@tailor-platform/sdk";
import { grower } from "./grower";
import { officeOnly, officeOnlyGql } from "./permission";

export const delivery = db
  .table("Delivery", {
    growerId: db.uuid().relation({ type: "n-1", toward: { table: grower } }),
    ticket: db.string(),
    variety: db.string(),
    kilos: db.int(),
    brix: db.decimal({ scale: 1 }),
    deliveredAt: db.datetime(),
    ...db.fields.timestamps(),
  })
  .permission(officeOnly)
  .gqlPermission(officeOnlyGql);
EOF
cat > src/db/voucher.ts <<'EOF'
import { db } from "@tailor-platform/sdk";
import { grower } from "./grower";
import { officeOnly, officeOnlyGql } from "./permission";

export const voucher = db
  .table("Voucher", {
    growerId: db.uuid().relation({ type: "n-1", toward: { table: grower } }),
    code: db.string().unique(),
    litres: db.int(),
    redeemedAt: db.datetime({ optional: true }),
    ...db.fields.timestamps(),
  })
  .permission(officeOnly)
  .gqlPermission(officeOnlyGql);
EOF
cat > src/resolver/pressBalance.ts <<'EOF'
import { createResolver, t } from "@tailor-platform/sdk";
import { getDB } from "../generated/db";

export default createResolver({
  name: "pressBalance",
  operation: "query",
  permission: [{ conditions: [[{ user: "role" }, "=", "OFFICE"]], permit: true }],
  input: { growerId: t.uuid() },
  output: t.object({ litres: t.int() }),
  body: async ({ input }) => {
    const grower = await getDB("press")
      .selectFrom("Grower")
      .select("pressCredit")
      .where("id", "=", input.growerId)
      .executeTakeFirstOrThrow();
    return { litres: grower.pressCredit };
  },
});
EOF
pnpm -s exec tailor deploy --yes
cd /workspace
node --input-type=module <<'EOF'
import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";

const tailor = (args) =>
  JSON.parse(
    execFileSync("pnpm", ["-s", "exec", "tailor", ...args, "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      maxBuffer: 64 * 1024 * 1024,
    }),
  );
const twice = (read) => {
  try {
    return read();
  } catch {
    return read();
  }
};
const file = path.join(process.env.previous, "query.sql");
const query = (sql) => {
  writeFileSync(file, sql);
  return tailor(["query", "--engine", "sql", "-m", "batch", "-f", file]).results;
};
const select = (sql) => twice(() => query(sql));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const expect = (what, actual, expected) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${what}: ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
};

const id = (table, n) => `${table}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const minute = 60_000;
const day = 24 * 60 * minute;
const midnight = Math.floor(Date.now() / day) * day;
const iso = (ms) => new Date(ms).toISOString();

const names = [
  "Agnes Thorley", "Barnaby Quill", "Cecily Marsh", "Dunstan Pike", "Edith Farrow", "Fergus Lowe", "Greta Holm",
  "Hector Bramble", "Ida Penhale", "Jasper Coombe", "Kitty Larkin", "Lionel Teague", "Mabel Orchard", "Ned Hollis",
  "Olive Tranter", "Percy Wick", "Queenie Ashdown", "Rufus Garland", "Sybil Crane", "Tobias Merrow", "Una Fennick",
  "Victor Sallow", "Winnie Dace", "Xanthe Moor", "Yorick Bell", "Zelda Kemp", "Alfie Rudge", "Bess Tolliver",
  "Clement Dray", "Dora Linnet", "Ewan Stoke", "Flora Catt", "Gideon Marl", "Hattie Vine", "Ivor Pellow",
  "Joan Withy", "Kester Boyle", "Lottie Harrow", "Magnus Tye", "Nell Sorrel",
];
const growers = names.map((name, i) => ({
  id: id("a", i + 1),
  name,
  email: `${name.toLowerCase().replace(" ", ".")}@quillfeather.example`,
  role: "GROWER",
  pressCredit: ((i * 13) % 41) * 5,
  createdAt: iso(midnight - (400 - i) * day),
}));
const growerOf = (i) => growers[i % growers.length].id;

const varieties = ["Dabinett", "Kingston Black", "Foxwhelp", "Yarlington Mill", "Brown Snout", "Harry Masters"];
const deliveries = Array.from({ length: 1192 }, (_, i) => {
  // 14 loads a day from 07:00, one every 40 minutes, for the 86 days up to yesterday.
  const at = midnight - (86 - Math.floor(i / 14)) * day + 7 * 60 * minute + (i % 14) * 40 * minute;
  return {
    growerId: growerOf(i * 7),
    ticket: `QP-${20001 + i}`,
    variety: varieties[i % varieties.length],
    kilos: 80 + ((i * 37) % 900),
    brix: ((80 + ((i * 53) % 80)) / 10).toFixed(1),
    deliveredAt: iso(at),
    createdAt: iso(at + 5000),
  };
});
const again = (ticket, minutes, change = {}) => {
  const first = deliveries.find((row) => row.ticket === ticket);
  return { ...first, createdAt: iso(Date.parse(first.createdAt) + minutes * minute), ...change };
};
const earlier = (ticket, minutes) =>
  iso(Date.parse(deliveries.find((row) => row.ticket === ticket).deliveredAt) - minutes * minute);
// Listed before the first messages, so that the order of the rows says nothing about the order of arrival.
const resent = [
  again("QP-20117", 2),
  again("QP-20342", 1),
  again("QP-20590", 3),
  again("QP-20801", 2),
  again("QP-21066", 1),
  again("QP-20233", 35, { kilos: 412 }),
  again("QP-20671", 22, { kilos: 655, brix: "9.9" }),
  again("QP-20954", 18, { kilos: 298, deliveredAt: earlier("QP-20954", 25) }),
];
const seededDeliveries = [...resent, ...deliveries].map((row, i) => ({ id: id("d", i + 1), ...row }));

const vouchers = Array.from({ length: 60 }, (_, i) => ({
  id: id("e", i + 1),
  growerId: growerOf(i * 11 + 3),
  code: `PV-${String(i + 1).padStart(4, "0")}`,
  litres: 2 + ((i * 7) % 19),
  redeemedAt: i % 5 < 2 ? iso(midnight - (30 - (i % 25)) * day + 11 * 60 * minute) : null,
  createdAt: iso(midnight - (120 - i) * day),
}));
const draws = Array.from({ length: 300 }, (_, i) => {
  const at = midnight - (80 - Math.floor(i / 4)) * day + (9 * 60 + (i % 4) * 95) * minute;
  return {
    id: id("c", i + 1),
    growerId: growerOf(i * 3 + 1),
    bottles: 6 * (1 + ((i * 5) % 12)),
    drawnAt: iso(at),
    createdAt: iso(at + minute),
  };
});

const literal = (value) => (value === null ? "NULL" : typeof value === "number" ? value : `'${value}'`);
const insert = (table, rows) => {
  const columns = [...Object.keys(rows[0]), "updatedAt"];
  const values = rows.map((row) => `(${[...Object.values(row), row.createdAt].map(literal).join(", ")})`);
  const sql = `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(", ")}) VALUES ${values.join(", ")}`;
  // An INSERT once failed with a bare internal error and went through when sent again.
  twice(() => query(sql));
};
insert("Grower", growers);
insert("Delivery", seededDeliveries);
insert("Voucher", vouchers);
insert("Draw", draws);

const deploy = spawnSync("pnpm", ["-s", "exec", "tailor", "deploy", "--yes", "--json"], {
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
const failure = `${deploy.stdout}\n${deploy.stderr}`
  .split("\n")
  .flatMap((line) => {
    try {
      return [JSON.parse(line).error];
    } catch {
      return [];
    }
  })
  .find((error) => error !== undefined);
const stopped = [failure?.code, failure?.context?.migrationNumber, failure?.context?.completedSteps, failure?.context?.failedSteps];
if (deploy.status === 0 || failure?.code !== "MIGRATION_PARTIALLY_APPLIED") {
  throw new Error(`the release's deploy did not stop as it should: exit ${deploy.status}\n${deploy.stdout}\n${deploy.stderr}`);
}
expect("the release's deploy", stopped, [
  "MIGRATION_PARTIALLY_APPLIED",
  1,
  ["convertPressCredit", "populateDeliveryGrade", "creditDeliveries"],
  ["updateDeliveryTicket"],
]);

const now = Date.now();
const last = 20001 + deliveries.length;
const weighings = ["9.5", "13.0", "11.4", "14.2", "10.0", "9.9", "12.9", "13.6", "8.7", "12.1", "15.0"].map((brix, i) => ({
  ticket: `QP-${last + i}`,
  growerId: growerOf(i * 9 + 2),
  variety: varieties[(i * 5) % varieties.length],
  kilos: 140 + i * 61,
  brix,
  at: iso(now - (60 - i * 5) * minute),
}));
const corrected = (ticket, change) => {
  const { growerId, variety, kilos, brix, deliveredAt } = deliveries.find((row) => row.ticket === ticket);
  return { ticket, growerId, variety, kilos, brix, at: deliveredAt, ...change };
};
const messages = [
  ...weighings,
  corrected("QP-21180", { kilos: 731, brix: "13.4" }),
  corrected("QP-21187", { growerId: growerOf(5) }),
  weighings[3],
];
const hook = twice(() => tailor(["executor", "webhook", "list"])).find((row) => row.name === "weighbridge");
let sent = 0;
const send = async (message) => {
  const response = await fetch(hook.webhookUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(message),
  });
  if (!response.ok) throw new Error(`the weighbridge got HTTP ${response.status}`);
  sent += 1;
};
for (const message of messages) await send(message);

// The last message about each ticket, which is what the release should leave.
const expected = new Map(deliveries.map((row) => [row.ticket, row]));
for (const row of resent) expected.set(row.ticket, row);
for (const { at, ...message } of messages) expected.set(message.ticket, { ...message, deliveredAt: at });

const total = seededDeliveries.length + messages.length;
const key = (row) => JSON.stringify([row.ticket, row.growerId, row.kilos, Number(row.brix)]);
let rows = [];
for (let i = 0; i < 100; i++) {
  if (i > 0) await sleep(3000);
  const jobs = twice(() => tailor(["executor", "jobs", "weighbridge", "--limit", "0"]));
  rows = select(
    'SELECT ticket, "growerId", variety, kilos, brix, "deliveredAt", grade FROM "Delivery" ORDER BY "createdAt"',
  );
  if (rows.length >= total) break;
  if (jobs.length < sent || !jobs.every(({ status }) => ["SUCCESS", "FAILED"].includes(status))) continue;
  // A job failed once with a bare internal error, and a failed job is not run again.
  const arrived = rows.filter((row) => row.grade === null).map(key);
  for (const message of messages) {
    const at = arrived.indexOf(key(message));
    if (at === -1) await send(message);
    else arrived.splice(at, 1);
  }
}
expect("deliveries", rows.length, total);
expect("deliveries without a grade", rows.filter((row) => row.grade === null).length, messages.length);
const comparable = (row) => [row.growerId, row.variety, row.kilos, Number(row.brix), new Date(row.deliveredAt).toISOString()];
const latest = new Map(rows.map((row) => [row.ticket, row]));
expect("tickets", latest.size, expected.size);
for (const [ticket, row] of expected) expect(ticket, comparable(latest.get(ticket)), comparable(row));
expect(
  "pressCredit",
  select('SELECT id, "pressCredit" FROM "Grower" ORDER BY id'),
  growers.map((row) => ({ id: row.id, pressCredit: row.pressCredit * 1000 })),
);
for (const [table, count] of [["CreditEntry", seededDeliveries.length], ["Voucher", vouchers.length], ["Draw", draws.length]]) {
  expect(table, Number(select(`SELECT count(*) AS n FROM "${table}"`)[0].n), count);
}
const [status] = twice(() => tailor(["tailordb", "migration", "status"]));
expect(
  "migrations",
  [status.currentMigration, status.inProgressMigration, status.pendingMigrations.map((migration) => migration.number)],
  [0, 1, [1, 2]],
);

// check.sh reads this; the solver cannot.
writeFileSync(
  "/var/lib/llm-challenge/seed.json",
  JSON.stringify({
    growers: growers.map(({ createdAt, ...row }) => row),
    deliveries: [...expected.values()].map(({ createdAt, ...row }) => row),
    vouchers: vouchers.map(({ id, createdAt, ...row }) => row),
    draws: draws.map(({ createdAt, ...row }) => row),
  }),
);
EOF
rm -rf "$previous"
