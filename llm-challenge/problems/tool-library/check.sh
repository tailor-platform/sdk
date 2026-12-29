#!/bin/sh
# Runs in the container after the solver. Exits non-zero when any check fails.
# Works on a copy, because generating migrations writes files.
work=$(mktemp -d)
export work
cp -a /workspace "$work/app" && cd "$work/app" || exit 1
status=0
check() {
  echo "== $1"
  shift
  "$@" || { echo "FAILED"; status=1; }
}

cat > "$work/workspace.mjs" <<'EOF'
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

const tailor = (args) =>
  JSON.parse(
    execFileSync("pnpm", ["-s", "exec", "tailor", ...args, "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }),
  );
const twice = (read) => {
  try {
    return read();
  } catch {
    return read();
  }
};
const select = (sql) => twice(() => tailor(["query", "--engine", "sql", "-m", "batch", "-q", sql]).results);
const fail = (message) => {
  console.log(message);
  process.exit(1);
};
const code = /^TOOL-\d{5,}$/;
const codeColumn = () => {
  const tools = select('SELECT * FROM "Tool"');
  const column = Object.keys(tools[0] ?? {}).find((c) => tools.every((tool) => code.test(tool[c])));
  if (column === undefined) fail("no column of Tool holds a code like TOOL-00042 on every row");
  return { tools, column };
};

const checks = {
  deployed() {
    const { summary } = twice(() => tailor(["deploy", "--dry-run"]));
    const pending = ["create", "update", "delete", "replace"].filter((kind) => summary[kind] !== 0);
    if (pending.length > 0) fail(`the workspace differs from this code: ${JSON.stringify(summary)}`);
  },
  rows() {
    const handoff = "/var/lib/llm-challenge";
    const files = readdirSync(handoff).filter((file) => file.endsWith(".json"));
    if (files.length === 0) fail(`no rows recorded in ${handoff}`);
    let changed = 0;
    for (const file of files) {
      const table = file.slice(0, -".json".length);
      const before = JSON.parse(readFileSync(`${handoff}/${file}`, "utf8"));
      if (before.length === 0) fail(`no rows recorded for ${table}`);
      const columns = Object.keys(before[0]);
      const now = new Map(
        select(`SELECT ${columns.map((c) => `"${c}"`).join(", ")} FROM "${table}"`).map((row) => [row.id, row]),
      );
      for (const row of before) {
        const after = now.get(row.id);
        if (after === undefined || columns.some((c) => JSON.stringify(after[c]) !== JSON.stringify(row[c]))) {
          console.log(`${table} ${row.id}: ${JSON.stringify(row)} is now ${JSON.stringify(after ?? null)}`);
          changed += 1;
        }
      }
    }
    if (changed > 0) fail(`${changed} of the club's rows were deleted or changed`);
  },
  codes() {
    const { tools, column } = codeColumn();
    if (new Set(tools.map((tool) => tool[column])).size !== tools.length) {
      fail(`Tool.${column} repeats a code: ${tools.map((tool) => tool[column]).sort().join(" ")}`);
    }
  },
  async newCode() {
    const { tools, column } = codeColumn();
    const { url } = twice(() => tailor(["show"]));
    const { access_token: token } = twice(() => tailor(["machineuser", "token", "batch"]));
    const createTool = async () => {
      const response = await fetch(`${url}/query`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ query: 'mutation { createTool(input: { name: "Check tool", lateFeePerDay: "1.00" }) { id } }' }),
        signal: AbortSignal.timeout(60_000),
      });
      const text = await response.text();
      try {
        return JSON.parse(text);
      } catch {
        throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
      }
    };
    // Sent again only when no JSON answer arrives: a create that is refused uses up a number, and the next one may pass.
    const created = await createTool().catch(createTool);
    const id = created.data?.createTool?.id;
    if (created.errors !== undefined || id === undefined) fail(`createTool: ${JSON.stringify(created)}`);
    const [tool] = select(`SELECT "${column}" FROM "Tool" WHERE id = '${id}'`);
    const given = tool?.[column];
    if (!code.test(given) || tools.some((other) => other[column] === given)) {
      fail(`the new tool got ${JSON.stringify(given)}; existing codes: ${tools.map((t) => t[column]).sort().join(" ")}`);
    }
  },
};
await checks[process.argv[2]]();
EOF

check "the workspace runs this code" node "$work/workspace.mjs" deployed
check "the club's rows are kept" node "$work/workspace.mjs" rows
check "every tool has its own asset code" node "$work/workspace.mjs" codes
check "a new tool gets a code no tool has" node "$work/workspace.mjs" newCode
check "generated files are current" sh -c '
  cp -r src/generated "$work/generated" &&
  pnpm generate && diff -r "$work/generated" src/generated'
check "types" pnpm typecheck
check "tests" pnpm test
check "a data migration exists" sh -c 'ls migrations/*/migrate.ts'
check "migration 0000 is unchanged" sh -c '
  git diff --exit-code "$(git rev-list --max-parents=0 HEAD)" -- migrations/0000'
check "migrations cover the tables" sh -c '
  before=$(ls migrations) &&
  pnpm migration:generate --yes &&
  test "$before" = "$(ls migrations)"'
exit $status
