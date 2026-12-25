#!/bin/sh
# Runs in the container before the solver: deploys the three projects and loads the company's rows.
set -eu
first=$(mktemp -d)
export first
cp -a /workspace/. "$first/"
cd "$first"
# Rows loaded with these executors deployed would start one run each.
rm apps/booking/executors/noticePassenger.ts apps/yard/executors/noticeForeman.ts
pnpm -s deploy:all --yes
cat > "$first/seed.mjs" <<'EOF'
import { execFileSync } from "node:child_process";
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
const query = (project, sql) => {
  const file = path.join(process.env.first, "query.sql");
  writeFileSync(file, sql);
  return tailor(["query", "-c", `${project}/tailor.config.ts`, "--engine", "sql", "-m", "batch", "-f", file]).results;
};

const id = (table, n) => `${table}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const hour = 3_600_000;
const day = 24 * hour;
const now = Date.now();
const midnight = Math.floor(now / day) * day;
const iso = (ms) => new Date(ms).toISOString();

const staff = [
  ["Orla Penhallow", "OFFICE"], ["Tobias Gannet", "OFFICE"], ["Maren Skarle", "DESK"], ["Ffion Tully", "DESK"],
  ["Ruben Achterberg", "DESK"], ["Wilf Garrow", "DESK"], ["Sanna Lindqvist", "DESK"], ["Callum Reave", "YARD"],
  ["Ines Barrow", "YARD"], ["Dov Marshman", "YARD"], ["Petra Quayle", "YARD"], ["Hamish Orde", "YARD"],
].map(([name, role], i) => ({
  id: id("a", i + 1),
  name,
  email: `${name.toLowerCase().replace(" ", ".")}@pebblewick.example`,
  role,
  createdAt: iso(midnight - (500 - i) * day),
}));

const boats = [["Marram", 24], ["Samphire", 36], ["Thrift", 40], ["Sea Rocket", 48], ["Eelgrass", 55]];
const routes = ["Pebblewick - Skerry", "Skerry - Pebblewick", "Pebblewick - Long Holm", "Long Holm - Pebblewick"];
// Four sailings a day, from 60 days ago to 30 days ahead.
const sailings = Array.from({ length: 91 * 4 }, (_, i) => {
  const departsAt = midnight + (Math.floor(i / 4) - 60) * day + (7 + (i % 4) * 4) * hour;
  const [boat, seats] = boats[(i * 3) % boats.length];
  return {
    id: id("b", i + 1),
    code: `PF-${4001 + i}`,
    route: routes[i % 4],
    boat,
    departsAt: iso(departsAt),
    seats,
    signedOffAt: departsAt < now ? iso(departsAt + (3 + (i % 5)) * 60_000) : null,
    createdAt: iso(midnight - 90 * day),
  };
});

const first = ["Ada", "Bram", "Cleo", "Dagny", "Emrys", "Fia", "Gus", "Hedda", "Ivo", "Juno", "Kit", "Lise", "Moss"];
const last = ["Finch", "Harrow", "Ibsen", "Jessop", "Kestrel", "Loveday", "Mott", "Nairn", "Oakes", "Pryor", "Quist"];
const bookings = sailings.slice(0, 75 * 4).flatMap((sailing, i) =>
  Array.from({ length: 2 + (i % 3) }, (_, n) => {
    const departsAt = Date.parse(sailing.departsAt);
    const k = i * 5 + n;
    return {
      id: id("c", k + 1),
      sailingId: sailing.id,
      passenger: `${first[k % first.length]} ${last[(k * 3) % last.length]}`,
      seats: 1 + ((k * 7) % 5),
      noticeAt: iso(departsAt - 2 * hour),
      closedAt: sailing.signedOffAt === null ? null : iso(Date.parse(sailing.signedOffAt) + 5000),
      createdAt: iso(Math.min(departsAt, midnight) - (1 + (k % 9)) * day + (8 + (k % 10)) * hour),
    };
  }),
);

const tasks = [["Change the oil", 30], ["Test the bilge pump", 14], ["Check the life rafts", 90], ["Mend the railing", null], ["Repaint the hull", null]];
// 60 orders that are done, then 130 that are open.
const workOrders = Array.from({ length: 190 }, (_, i) => {
  const neededBy = midnight + (i < 60 ? i - 62 : Math.floor((i - 60) / 2) + 1) * day + (6 + (i % 9)) * hour;
  const [task, repeatDays] = tasks[(i * 2) % tasks.length];
  return {
    id: id("d", i + 1),
    boat: boats[(i * 4) % boats.length][0],
    task,
    neededBy: iso(neededBy),
    repeatDays,
    noticeAt: iso(neededBy - 48 * hour),
    doneAt: i < 60 ? iso(neededBy - (1 + (i % 20)) * hour) : null,
    createdAt: iso(Math.min(neededBy, midnight) - (3 + (i % 6)) * day),
  };
});

const bookedOn = Map.groupBy(bookings, (booking) => booking.createdAt.slice(0, 10));
// A year up to yesterday. Bookings of sailings that left more than 60 days ago are no longer kept.
const dailyTotals = Array.from({ length: 365 }, (_, i) => {
  const at = midnight - (365 - i) * day;
  const booked = i < 305 ? undefined : bookedOn.get(iso(at).slice(0, 10));
  return {
    id: id("e", i + 1),
    day: iso(at).slice(0, 10),
    seats: booked?.reduce((sum, booking) => sum + booking.seats, 0) ?? (i < 305 ? 20 + ((i * 17) % 83) : 0),
    createdAt: iso(at + 23 * hour + 55 * 60_000),
  };
});

const literal = (value) => (value === null ? "NULL" : typeof value === "number" ? value : `'${value}'`);
const insert = (project, table, rows) => {
  const columns = [...Object.keys(rows[0]), "updatedAt"];
  const values = rows.map((row) => `(${[...Object.values(row), row.createdAt].map(literal).join(", ")})`);
  const sql = `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(", ")}) VALUES ${values.join(", ")}`;
  // An INSERT once failed with a bare internal error and went through when sent again.
  twice(() => query(project, sql));
};
insert("apps/booking", "Staff", staff);
insert("apps/booking", "Sailing", sailings);
insert("apps/booking", "Booking", bookings);
insert("apps/yard", "WorkOrder", workOrders);
insert("ops/nightly", "DailyTotal", dailyTotals);
writeFileSync(path.join(process.env.first, "rows.json"), JSON.stringify({ staff, sailings, bookings, workOrders, dailyTotals }));
EOF
node "$first/seed.mjs"

cd /workspace
pnpm -s deploy:all --yes
node --input-type=module <<'EOF'
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const api = (method, ...fields) => {
  const args = ["-s", "exec", "tailor", "api", method, ...fields.flatMap((field) => ["-f", field]), "--json"];
  const call = () => JSON.parse(execFileSync("pnpm", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
  try {
    return call();
  } catch {
    return call();
  }
};
const rows = JSON.parse(readFileSync(`${process.env.first}/rows.json`, "utf8"));
const urls = Object.fromEntries(api("ListApplications").applications.map(({ name, url }) => [name, url]));
const logins = Object.fromEntries(
  ["desk", "foreman", "batch"].map((name) => {
    const { clientId, clientSecret } = api("GetAuthMachineUser", "authNamespace=crew-auth", `name=${name}`).machineUser;
    return [name, { clientId, clientSecret }];
  }),
);
const screens = api("ListAuthOAuth2Clients", "namespaceName=crew-auth").oauth2Clients.find(({ name }) => name === "crew-screens");

const { clientId, clientSecret } = logins.batch;
const answer = await fetch(`${urls["ferry-yard"]}/oauth2/token`, {
  method: "POST",
  body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret }),
});
const { access_token: token } = await answer.json();
const call = async (app, query) => {
  const headers = { "content-type": "application/json", authorization: `Bearer ${token}` };
  const response = await fetch(`${urls[app]}/query`, { method: "POST", headers, body: JSON.stringify({ query }) });
  const { data, errors } = await response.json();
  if (errors !== undefined) throw new Error(`${app}: ${JSON.stringify(errors)}`);
  return data;
};
const operations = {};
for (const app of ["ferry-booking", "ferry-yard", "ferry-nightly"]) {
  const { __schema } = await call(app, "{ __schema { queryType { fields { name } } mutationType { fields { name } } } }");
  operations[app] = [__schema.queryType, __schema.mutationType].flatMap(({ fields }) => fields.map(({ name }) => name)).sort();
}

const expect = (what, actual, expected) => {
  if (actual !== expected) throw new Error(`${what}: ${actual}, expected ${expected}`);
};
expect("applications", Object.keys(urls).sort().join(), "ferry-booking,ferry-nightly,ferry-yard");
expect("the board's first page", (await call("ferry-booking", "{ sailingBoard(page: 1) { sailings { code } } }")).sailingBoard.sailings.length, 20);
expect("the first page of orders", (await call("ferry-yard", "{ openOrders(page: 1) { orders { id } } }")).openOrders.orders.length, 100);

// check.sh reads this; the solver cannot.
writeFileSync("/var/lib/llm-challenge/seed.json", JSON.stringify({ urls, logins, screens: screens.clientId, operations, ...rows }));
EOF
rm -rf "$first"
