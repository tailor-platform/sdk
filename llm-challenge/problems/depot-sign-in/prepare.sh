#!/bin/sh
# Runs in the container before the solver: deploys the app as it is in production and loads its rows.
set -eu
pnpm -s exec tailor deploy --yes

node --input-type=module <<'EOF'
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const app = "tansybrook-food-share";
const scratch = mkdtempSync(path.join(tmpdir(), "prepare-"));
const tailor = (...args) =>
  JSON.parse(
    execFileSync("pnpm", ["-s", "exec", "tailor", ...args, "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }),
  );
// A statement once failed with a bare internal error and went through when sent again.
const query = (sql) => {
  const file = path.join(scratch, "query.sql");
  writeFileSync(file, sql);
  for (let attempt = 1; ; attempt++) {
    try {
      return tailor("query", "--engine", "sql", "-m", "batch", "-f", file).results;
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }
};
const literal = (value) => (value === null ? "NULL" : typeof value === "string" ? `'${value}'` : String(value));
const insert = (table, rows) => {
  const columns = Object.keys(rows[0]);
  const values = rows.map((row) => `(${columns.map((c) => literal(row[c])).join(", ")})`);
  query(`INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(", ")}) VALUES ${values.join(", ")}`);
};
const id = (table, n) => `${table}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const daysAgo = (days, hour) => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  d.setUTCHours(hour, 0, 0, 0);
  return d.toISOString();
};
const at = (days, hour = 9) => ({ createdAt: daysAgo(days, hour), updatedAt: daysAgo(days, hour) });

const left = false;
const people = [
  ["Ada Reed", "ada.reed", "OFFICE", null],
  ["Bernard Quill", "Bernard.Quill", "OFFICE", null],
  ["Cora Lynn", "cora.lynn", "COORDINATOR", "MILL"],
  ["Dov Marsh", "DovMarsh", "COORDINATOR", "HARBOUR"],
  ["Elsie Thorn", "elsie.thorn", "COORDINATOR", "STATION"],
  ["Finn Abel", "finn.abel", "VOLUNTEER", "MILL"],
  ["Gwen Pike", "Gwen.Pike", "VOLUNTEER", "MILL"],
  ["Hal Orme", "hal.orme", "VOLUNTEER", "MILL"],
  ["Ivo Stone", "Ivo.Stone", "VOLUNTEER", "MILL", left],
  ["Jo Fell", "jo.fell", "VOLUNTEER", "STATION"],
  ["Kit Nash", "kit.nash", "VOLUNTEER", "HARBOUR"],
  ["Lena Ward", "LENA.WARD", "VOLUNTEER", "HARBOUR"],
  ["Milo Hart", "milo.hart", "VOLUNTEER", "STATION", left],
  ["Nell Croft", "nell.croft", "COORDINATOR", "STATION", left],
  ["Otis Bray", "otis.bray", "VOLUNTEER", "STATION"],
  ["Pia Lund", "pia.lund", "OFFICE", null, left],
].map(([name, email, role, depot, active = true], i) => ({
  id: id("a", i + 1),
  name,
  email: `${email}@tansybrook.example`,
  role,
  depot,
  active,
  ...at(500 - 11 * i),
}));
const streets = { HARBOUR: "Quay Row", MILL: "Weir Lane", STATION: "Platform Street" };
const handouts = Array.from({ length: 60 }, (_, i) => {
  const depot = Object.keys(streets)[i % 3];
  const staff = people.filter((person) => person.depot === depot);
  return {
    id: id("b", i + 1),
    depot,
    household: `${3 + ((i * 7) % 90)} ${streets[depot]}`,
    parcels: 1 + ((i * 5) % 4),
    personId: staff[(i * 2 + Math.floor(i / 7)) % staff.length].id,
    ...at(240 - 4 * i, 9 + (i % 8)),
  };
});
insert("Person", people);
insert("Handout", handouts);

const without = (names, row) => Object.fromEntries(Object.entries(row).filter(([name]) => !names.includes(name)));
const rows = {
  people: people.map((row) => without(["createdAt", "updatedAt"], row)),
  handouts: handouts.map((row) => without(["createdAt", "updatedAt"], row)),
};
const { applications } = tailor("api", "ListApplications");
const { url } = applications.find(({ name }) => name === app);
const workspaceId = process.env.TAILOR_PLATFORM_WORKSPACE_ID;
const credentials = (name) => {
  const fields = { workspaceId, authNamespace: "share-auth", name };
  const args = Object.entries(fields).flatMap(([key, value]) => ["-f", `${key}=${value}`]);
  const { clientId, clientSecret } = tailor("api", "GetAuthMachineUser", ...args).machineUser;
  return { clientId, clientSecret };
};
const shared = { counter: credentials("counter"), office: credentials("office") };
const token = tailor("machineuser", "token", "counter").access_token;
const ask = async (text) => {
  const response = await fetch(`${url}/query`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ query: text }),
  });
  const { data, errors } = await response.json();
  if (errors) throw new Error(`the app answered ${JSON.stringify(errors)}`);
  return Object.values(data)[0];
};
for (const [name, expected] of Object.entries(rows)) {
  const columns = Object.keys(expected[0]);
  const { edges } = await ask(`{ ${name}(first: 1000) { edges { node { ${columns.join(" ")} } } } }`);
  const found = new Map(edges.map(({ node }) => [node.id, node]));
  const same = expected.every((row) => columns.every((c) => found.get(row.id)?.[c] === row[c]));
  if (found.size !== expected.length || !same) throw new Error(`${name}: the ${found.size} rows are not the ones loaded`);
}
const totals = await ask("{ depotTotals { depot parcels } }");
if (totals.length !== 3) throw new Error(`depotTotals answered ${JSON.stringify(totals)}`);
const { summary } = tailor("deploy", "--dry-run");
if (["create", "update", "delete", "replace"].some((kind) => summary[kind] !== 0)) {
  throw new Error(`the app differs from its code after the deploy: ${JSON.stringify(summary)}`);
}

writeFileSync("/var/lib/llm-challenge/seed.json", JSON.stringify({ rows, shared }), { mode: 0o600 });
EOF
