#!/bin/sh
# Runs in the container before the solver: deploys the app as it is in production and loads the club's rows.
set -eu
pnpm -s exec tailor deploy --yes
node --input-type=module <<'EOF'
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

// check.sh compares the rows written here with the workspace after the solver.
const handoff = "/var/lib/llm-challenge";

const query = (sql) =>
  JSON.parse(
    execFileSync("pnpm", ["-s", "exec", "tailor", "query", "--engine", "sql", "-m", "batch", "--json", "-q", sql], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }),
  );
const id = (table, n) => `${table}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const shift = (date, days) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
// Open loans fall due relative to today in Tokyo, where the late-fee rules count days.
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(new Date());
const tokyo = (date, time) => new Date(`${date}T${time}+09:00`).toISOString();

const people = [
  ["Aoi Sato", "STAFF"], ["Ren Ito", "STAFF"], ["Hana Kato", "MEMBER"], ["Sota Mori", "MEMBER"],
  ["Yui Abe", "MEMBER"], ["Kaito Ono", "MEMBER"], ["Mio Ueda", "MEMBER"], ["Riku Endo", "MEMBER"],
  ["Saki Kudo", "MEMBER"], ["Daiki Sano", "MEMBER"], ["Nana Imai", "MEMBER"], ["Taro Hori", "MEMBER"],
];
const members = people.map(([name, role], i) => ({
  id: id("a", i + 1),
  name,
  email: `${name.toLowerCase().replace(" ", ".")}@toolshed.example`,
  role,
  createdAt: tokyo(shift("2023-12-01", 7 * i), "09:00:00"),
}));

// More than 42 tools, so that TOOL-00042 exists and a sequence that starts at 1 repeats a code an existing tool gets.
const names = [
  "Cordless drill", "Circular saw", "Jigsaw", "Orbital sander", "Belt sander", "Angle grinder", "Hammer drill",
  "Impact driver", "Router", "Power planer", "Mitre saw", "Table saw", "Tile cutter", "Heat gun", "Glue gun",
  "Soldering iron", "Multimeter", "Stud finder", "Laser level", "Spirit level", "Socket set", "Torque wrench",
  "Pipe wrench", "Bolt cutter", "Hacksaw", "Hand plane", "Chisel set", "Clamp set", "Folding workbench",
  "Step ladder", "Extension ladder", "Wheelbarrow", "Hedge trimmer", "Lawn mower", "Leaf blower", "Chainsaw",
  "Pressure washer", "Wet vacuum", "Paint sprayer", "Wallpaper steamer", "Carpet cleaner", "Concrete mixer",
  "Post hole digger", "Pruning saw", "Log splitter",
];
const retired = new Set([7, 19, 33]);
const onLoan = [2, 11, 15, 24, 28, 36, 40];
const fees = ["0.50", "1.00", "1.50", "2.00", "2.50", "3.00"];
const tools = names.map((name, i) => ({
  id: id("b", i + 1),
  name,
  status: retired.has(i + 1) ? "RETIRED" : onLoan.includes(i + 1) ? "ON_LOAN" : "AVAILABLE",
  lateFeePerDay: fees[i % fees.length],
  createdAt: tokyo(shift("2024-01-15", 14 * i), "10:00:00"),
}));

// No loan came back late, so the first late-fee run charges only the open overdue loans.
const shelf = tools.filter((tool) => tool.status !== "ON_LOAN");
const returned = Array.from({ length: 30 }, (_, k) => {
  const start = shift("2025-11-01", 9 * k);
  const dueOn = shift(start, 14);
  return {
    toolId: shelf[k % shelf.length].id,
    memberId: members[2 + (k % 10)].id,
    dueOn,
    returnedAt: tokyo(shift(dueOn, -(k % 5)), "18:00:00"),
    createdAt: tokyo(start, "10:00:00"),
  };
});
const open = [2, 3, 5, 6, 8, -1, -3].map((days, j) => {
  const dueOn = shift(today, days);
  return {
    toolId: tools[onLoan[j] - 1].id,
    memberId: members[2 + j].id,
    dueOn,
    returnedAt: null,
    createdAt: tokyo(shift(dueOn, -14), "10:00:00"),
  };
});
const loans = [...returned, ...open].map((loan, i) => ({ id: id("c", i + 1), ...loan }));

const literal = (value) => (value === null ? "NULL" : `'${value}'`);
const insert = (table, rows) => {
  const columns = [...Object.keys(rows[0]), "updatedAt"];
  const values = rows.map((row) => `(${[...Object.values(row), row.createdAt].map(literal).join(", ")})`);
  query(`INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(", ")}) VALUES ${values.join(", ")}`);
};
insert("Member", members);
insert("Tool", tools);
insert("Loan", loans);

const kept = {
  Member: ["id", "name", "email", "role"],
  Tool: ["id", "name", "lateFeePerDay", "createdAt"],
  Loan: ["id", "memberId", "toolId", "dueOn", "returnedAt"],
};
const inserted = { Member: members.length, Tool: tools.length, Loan: loans.length };
for (const [table, columns] of Object.entries(kept)) {
  const { results } = query(`SELECT ${columns.map((c) => `"${c}"`).join(", ")} FROM "${table}" ORDER BY id`);
  if (results.length !== inserted[table]) {
    throw new Error(`${table}: ${results.length} rows, expected ${inserted[table]}`);
  }
  writeFileSync(`${handoff}/${table}.json`, JSON.stringify(results));
}
EOF
