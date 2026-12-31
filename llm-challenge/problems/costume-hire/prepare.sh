#!/bin/sh
# Runs in the container before the solver: deploys the app as it is in production, and loads the firm's rows.
set -eu
pnpm -s exec tailor deploy --yes

node --input-type=module <<'EOF'
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

// check.sh compares what is recorded here with the app after the solver.
const handoff = "/var/lib/llm-challenge";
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
    const answer = await ask(who, query, variables).catch((error) => ({ errors: [String(error)] }));
    if (!answer.errors) return answer.data;
    if (attempt === 3) throw new Error(JSON.stringify(answer.errors).slice(0, 600));
  }
};
const id = (table, n) => `${table}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const branches = ["Harbour", "Mill Lane", "Station Road"].map((name, i) => ({ id: id("b", i + 1), name }));
const titles = ["Frock coat", "Tricorn", "Ruff", "Pierrot", "Doublet", "Crinoline", "Hussar jacket", "Tabard"];
const costumes = Array.from({ length: 24 }, (_, i) => ({
  id: id("c", i + 1),
  code: `QM-${String(i + 1).padStart(3, "0")}`,
  title: `${titles[i % titles.length]} ${i + 1}`,
  branchId: branches[i % branches.length].id,
  dayRate: `${4 + (i % 9)}.${i % 2 === 0 ? "25" : "50"}`,
  condition: i % 3 === 2 ? "REPAIR" : "READY",
  note: i % 4 === 0 ? "Mended sleeve" : null,
}));
const customers = ["Dunmarrow Players", "St Osyth Revue", "Kelpie Theatre", "三浦座", "Brännö Teater"];
const hires = Array.from({ length: 40 }, (_, i) => {
  const { id: costumeId, branchId } = costumes[i % costumes.length];
  const month = `2026-0${1 + (i % 6)}`;
  return {
    id: id("d", i + 1),
    costumeId,
    branchId,
    customer: customers[i % customers.length],
    fromDate: `${month}-05`,
    toDate: `${month}-12`,
    status: i % 2 === 0 ? "BACK" : "BOOKED",
  };
});
const agreements = customers.map((customer, i) => ({ id: id("a", i + 1), customer, discount: 5 + i }));

const tables = { Branch: branches, Costume: costumes, Hire: hires, Agreement: agreements };
for (const [table, rows] of Object.entries(tables)) {
  for (let i = 0; i < rows.length; i += 4) {
    await Promise.all(
      rows.slice(i, i + 4).map((input) => send("batch", `mutation ($input: ${table}CreateInput!) { create${table}(input: $input) { id } }`, { input })),
    );
  }
}

const expect = (what, actual, expected) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${what}: ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
};
const page = "(first: 1000) { edges { node { id } } }";
const counts = async (who) => {
  const { data } = await ask(who, `{ branches${page} costumes${page} hires${page} agreements${page} }`);
  return Object.values(data).map((connection) => connection?.edges.length ?? 0);
};
expect("the rows of batch", await counts("batch"), [3, 24, 40, 5]);
expect("the rows of harbour-ivy", await counts("harbour-ivy"), [3, 8, hires.filter(({ branchId }) => branchId === branches[0].id).length, 0]);
const { summary } = tailor(["deploy", "--dry-run"]);
if (["create", "update", "delete", "replace"].some((kind) => summary[kind] !== 0)) {
  throw new Error(`the workspace differs from the code after the deploy: ${JSON.stringify(summary)}`);
}

const { __schema: schema } = await send(
  "batch",
  "{ __schema { queryType { fields { name } } mutationType { fields { name } } types { name fields { name } inputFields { name } } } }",
);
const names = (list) => (list ?? []).map(({ name }) => name);
writeFileSync(
  `${handoff}/seed.json`,
  JSON.stringify({
    tables,
    api: {
      queries: names(schema.queryType.fields),
      mutations: names(schema.mutationType.fields),
      types: Object.fromEntries(schema.types.map(({ name, fields, inputFields }) => [name, names(fields ?? inputFields)])),
    },
  }),
);
EOF
