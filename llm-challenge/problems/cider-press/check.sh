#!/bin/sh
# Runs in the container after the solver. Exits non-zero when any check fails.
# Works on a copy, because generating migrations writes files.
started=$(date +%s)
work=$(mktemp -d)
export work started
cp -a /workspace "$work/app" && cd "$work/app" || exit 1
status=0
check() {
  echo "== $1"
  shift
  began=$(date +%s)
  "$@" || { echo "FAILED"; status=1; }
  echo "   ($(($(date +%s) - began))s)"
}

cat > "$work/jobs.mjs" <<'EOF'
// Tells a slow solution from a Platform that starts jobs late, and shows the jobs when a result is late or missing.
// The harness copies only check.sh, so every problem that waits for executors carries this text.
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const sdk = createRequire(`${process.cwd()}/`).resolve("@tailor-platform/sdk/cli");
const { getExecutorJob, listExecutorJobs, listExecutors, listWorkflowExecutions } = await import(pathToFileURL(sdk).href);

// What a result may take beyond its limit, for the polling and the clocks, in seconds.
export const GRACE = 15;
const second = 1000;
const time = (value) => Date.parse(value) || null;
const inTens = async (items, read) => {
  const results = [];
  for (let i = 0; i < items.length; i += 10) {
    results.push(...(await Promise.all(items.slice(i, i + 10).map((item) => read(item).catch(() => read(item))))));
  }
  return results;
};

// How far the Platform's clock, which the times of the jobs come from, is ahead of this one; 0 when it cannot be read.
export async function clockSkew(url) {
  const read = async () => time((await fetch(url, { method: "POST" })).headers.get("date"));
  const date = await read().catch(read).catch(() => null);
  const skew = date === null ? 0 : date + 500 - Date.now();
  return Math.abs(skew) < 2 * second ? 0 : skew;
}

// The executors, each with its jobs that were due or started since then. Times are the Platform's.
export const executorsSince = async (from) =>
  await inTens(await listExecutors().catch(() => listExecutors()), async ({ name, triggerType, disabled }) => {
    const executor = { name };
    // The jobs of a schedule exist up to a day before they are due, and only reading each one says when that is.
    const scheduled = triggerType.startsWith("schedule");
    const all = await listExecutorJobs({ executor });
    const listed = all.filter(({ status, createdAt }) => (scheduled ? status !== "PENDING" : time(createdAt) >= from));
    const jobs = await inTens(listed, async ({ id }) => {
      const { status, createdAt, scheduledAt, attempts } = await getExecutorJob({ executor, jobId: id, attempts: true });
      const starts = attempts.map(({ startedAt }) => time(startedAt)).filter((start) => start !== null);
      const dueAt = Math.max(time(createdAt), time(scheduledAt));
      return { status, dueAt, startedAt: starts.length > 0 ? Math.min(...starts) : null, attempts };
    });
    const due = jobs.filter(({ dueAt, startedAt }) => (startedAt ?? dueAt) >= from).toSorted((a, b) => a.dueAt - b.dueAt);
    const unread = scheduled ? all.length - listed.length : 0;
    return { name, title: `${name} (${triggerType}${disabled ? ", disabled" : ""})`, jobs: due, unread };
  });

// How long due jobs waited for their start: the longest wait of each executor, since a result can need one job of each.
// Time in which several waited counts once.
export const platformSeconds = (executors, from, to) => {
  const longest = executors.flatMap(({ jobs }) =>
    jobs
      .filter(({ startedAt }) => startedAt !== null && startedAt <= to)
      .map(({ dueAt, startedAt }) => ({ start: Math.max(dueAt, from), end: startedAt }))
      .toSorted((a, b) => b.end - b.start - (a.end - a.start))
      .slice(0, 1),
  );
  let total = 0;
  let counted = from;
  for (const { start, end } of longest.toSorted((a, b) => a.start - b.start)) {
    total += Math.max(0, end - Math.max(start, counted));
    counted = Math.max(counted, end);
  }
  return total / second;
};

const counts = (rows) => {
  const byStatus = Object.entries(Object.groupBy(rows, ({ status }) => status));
  return byStatus.map(([status, { length }]) => `${length} ${status}`).join(", ") || "none";
};
const describeJob = ({ status, dueAt, startedAt, attempts }) => {
  const start = startedAt === null ? "not started" : `started after ${(startedAt - dueAt) / second} s`;
  const tries = attempts.map(({ status, startedAt, finishedAt, error }) => {
    // An attempt that still runs has a time in the year 1.
    const ran = (time(finishedAt) - time(startedAt)) / second;
    const message = error.split("\n").filter((line) => !/^\s+at /.test(line)).join(" ");
    return `attempt ${status}${ran >= 0 ? ` after ${ran} s` : ""}${message && `: ${message.slice(0, 300)}`}`;
  });
  return `      ${status}, due ${new Date(dueAt).toISOString().slice(11, 19)}, ${[start, ...tries].join(", ")}`;
};
const waited = ({ dueAt, startedAt }) => (startedAt === null ? Infinity : startedAt - dueAt);
const failed = ({ status, attempts }) => status !== "SUCCESS" || attempts.length > 1;
// Six jobs of each executor: those that failed or did not end, then those that waited longest for their start.
export const jobLines = (executors) =>
  executors.flatMap(({ title, jobs, unread }) => {
    const waits = jobs.map(waited).filter(Number.isFinite).map((wait) => wait / second);
    const range = waits.length > 0 ? `, started after ${Math.min(...waits)} to ${Math.max(...waits)} s` : "";
    const told = jobs.toSorted((a, b) => failed(b) - failed(a) || waited(b) - waited(a)).slice(0, 6);
    const pending = unread > 0 ? `; ${unread} PENDING, due or not yet due` : "";
    return [`   jobs of ${title}: ${counts(jobs)}${range}${pending}`, ...told.map(describeJob)];
  });

// Results have `what`, `limit` in seconds, `from`, `to` (null when it never came), and `until`, the end of the wait.
export async function judge(url, results) {
  const inTime = ({ from, to, limit }) => to !== null && to - from <= (limit + GRACE) * second;
  const lines = [];
  let executors = [];
  let skew = 0;
  if (!results.every(inTime)) {
    try {
      skew = await clockSkew(url);
      const since = Math.min(...results.map(({ from }) => from)) + skew - 2 * second;
      executors = await executorsSince(since);
      lines.push(...jobLines(executors));
      const executions = (await listWorkflowExecutions({})).filter(({ startedAt }) => time(startedAt) >= since);
      if (executions.length > 0) lines.push(`   workflow executions: ${counts(executions)}`);
    } catch (error) {
      lines.push(`   reading the jobs failed: ${error}`);
    }
  }
  const verdicts = results.map((result) => {
    const { what, from, to, until, limit } = result;
    if (to === null) {
      const waited = (until - from) / second;
      const kind = waited < limit + GRACE ? "CUT" : "MISSING";
      return { ok: false, text: `${kind}: ${what}: not within ${waited.toFixed(0)} s (limit ${limit} s)` };
    }
    const took = (to - from) / second;
    const text = `${what} after ${took.toFixed(1)} s of ${limit} s`;
    if (inTime(result)) return { ok: true, text };
    const held = platformSeconds(executors, from + skew, to + skew);
    const ok = took - held <= limit + GRACE;
    return { ok, text: `${ok ? "LATE START" : "LATE"}: ${text}, in which due jobs waited ${held.toFixed(0)} s for their start` };
  });
  return { verdicts, lines };
}
EOF

cat > "$work/checks.mjs" <<'EOF'
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { clockSkew, executorsSince, judge } from "./jobs.mjs";

const seed = JSON.parse(readFileSync("/var/lib/llm-challenge/seed.json", "utf8"));
const run = randomBytes(3).toString("hex").toUpperCase();

const tailor = (args) =>
  JSON.parse(
    execFileSync("pnpm", ["-s", "exec", "tailor", ...args, "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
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
const select = (sql) => {
  const file = `${process.env.work}/query.sql`;
  writeFileSync(file, sql);
  return twice(() => tailor(["query", "--engine", "sql", "-m", "batch", "-f", file]).results);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const problems = [];
const problem = (message) => problems.push(message);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

let appUrl;
const url = () => (appUrl ??= `${twice(() => tailor(["show"])).url}/query`);
let officeToken;
async function office(query) {
  officeToken ??= twice(() => tailor(["machineuser", "token", "office"])).access_token;
  const headers = { "content-type": "application/json", authorization: `Bearer ${officeToken}` };
  let response;
  try {
    response = await fetch(url(), { method: "POST", headers, body: JSON.stringify({ query }), signal: AbortSignal.timeout(60_000) });
  } catch (error) {
    return { errors: [{ message: `request failed: ${error}` }] };
  }
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return { errors: [{ message: `HTTP ${response.status}: ${text.slice(0, 200)}` }] };
  }
}
const describe = (value) => JSON.stringify(value).slice(0, 300);

// The prompt gives a delivery's grade and credit a minute. The wait is longer, to see whether they come at all, and ends
// early enough for the checks that follow: check.sh has 900 s.
const LIMIT = 60;
const patient = (from) => Date.now() < Math.min(from + 300_000, Number(process.env.started) * 1000 + 720_000);
const report = async (results) => {
  const { verdicts, lines } = await judge(url(), results.map((result) => ({ limit: LIMIT, until: Date.now(), ...result })));
  for (const { ok, text } of verdicts) {
    if (ok) console.log(text);
    else problem(text);
  }
  for (const line of lines) console.log(line);
};

const gradeOf = (brix) => (Number(brix) >= 13 ? "DESSERT" : Number(brix) >= 10 ? "CIDER" : "JUICE");
const values = (row) => ({
  growerId: row.growerId,
  variety: row.variety,
  kilos: row.kilos,
  brix: Number(row.brix),
  deliveredAt: new Date(row.deliveredAt).toISOString(),
});
const deliveryRows = () =>
  select('SELECT ticket, "growerId", variety, kilos, brix, "deliveredAt" FROM "Delivery" ORDER BY "createdAt"');
// The tickets prepare.sh recorded with the values they should have, and any the solver's own messages added.
const deliveriesByTicket = () => {
  const byTicket = new Map(deliveryRows().map((row) => [row.ticket, row]));
  for (const row of seed.deliveries) byTicket.set(row.ticket, row);
  return byTicket;
};
const creditRows = (source) =>
  select(`SELECT "growerId", reference, millilitres FROM "CreditEntry" WHERE source = '${source}'`).map((row) => ({
    growerId: row.growerId,
    reference: row.reference,
    millilitres: row.millilitres,
  }));
const compareCredits = (what, credits, expected) => {
  const byReference = Map.groupBy(credits, (credit) => credit.reference);
  for (const credit of expected) {
    const found = byReference.get(credit.reference) ?? [];
    if (found.length !== 1 || !same(found[0], credit)) problem(`${what} ${describe(credit)} has ${describe(found)}`);
    byReference.delete(credit.reference);
  }
  for (const [reference, found] of byReference) problem(`no ${what} ${reference} earns ${describe(found)}`);
};
const deliveryCredit = (row) => ({ growerId: row.growerId, reference: row.ticket, millilitres: row.kilos * 600 });
const voucherCredit = (row) => ({ growerId: row.growerId, reference: row.code, millilitres: row.litres * 1000 });
const openVouchers = seed.vouchers.filter((voucher) => voucher.redeemedAt === null);

const checks = {
  settled() {
    for (const { namespace, inProgressMigration, pendingMigrations } of twice(() => tailor(["tailordb", "migration", "status"]))) {
      if (inProgressMigration != null) problem(`migration ${namespace}/${inProgressMigration} is in progress`);
      if (pendingMigrations.length > 0) problem(`pending in ${namespace}: ${pendingMigrations.map(({ label }) => label).join(", ")}`);
    }
    const { summary, changes } = twice(() => tailor(["deploy", "--dry-run"]));
    if (["create", "update", "delete", "replace"].some((kind) => summary[kind] !== 0)) {
      problem(`the workspace differs from this code: ${JSON.stringify(summary)}`);
      for (const { action, name, labels } of changes ?? []) problem(`   ${action} ${name} (${labels.join(", ")})`);
    }
  },
  deliveries() {
    const rows = Map.groupBy(deliveryRows(), (row) => row.ticket);
    for (const [ticket, found] of rows) if (found.length > 1) problem(`${ticket} is ${found.length} deliveries`);
    for (const expected of seed.deliveries) {
      const found = rows.get(expected.ticket)?.at(-1);
      if (found === undefined) problem(`${expected.ticket} is missing`);
      else if (!same(values(found), values(expected))) {
        problem(`${expected.ticket} is ${JSON.stringify(values(found))}, but its last message said ${JSON.stringify(values(expected))}`);
      }
    }
  },
  grades() {
    for (const { ticket, brix, grade } of select('SELECT ticket, brix, grade FROM "Delivery"')) {
      if (grade !== gradeOf(brix)) problem(`${ticket} with brix ${brix} has grade ${grade}`);
    }
  },
  deliveryCredits() {
    compareCredits("delivery", creditRows("DELIVERY"), [...deliveriesByTicket().values()].map(deliveryCredit));
  },
  voucherCredits() {
    compareCredits("open voucher", creditRows("VOUCHER"), openVouchers.map(voucherCredit));
  },
  pressCredit() {
    const now = new Map(select('SELECT id, "pressCredit" FROM "Grower"').map((row) => [row.id, row.pressCredit]));
    for (const { id, name, pressCredit } of seed.growers) {
      if (now.get(id) !== pressCredit * 1000) problem(`${name} brought ${pressCredit} litres and has pressCredit ${now.get(id)}`);
    }
  },
  async balances() {
    const expected = new Map(seed.growers.map(({ id, pressCredit }) => [id, pressCredit * 1000]));
    for (const credit of [...[...deliveriesByTicket().values()].map(deliveryCredit), ...openVouchers.map(voucherCredit)]) {
      expected.set(credit.growerId, (expected.get(credit.growerId) ?? 0) + credit.millilitres);
    }
    for (let i = 0; i < seed.growers.length; i += 10) {
      const group = seed.growers.slice(i, i + 10);
      const response = await office(
        `{ ${group.map(({ id }, n) => `g${n}: pressBalance(growerId: "${id}") { millilitres }`).join(" ")} }`,
      );
      if (response.errors !== undefined) problem(`pressBalance: ${describe(response)}`);
      group.forEach(({ id, name }, n) => {
        const got = response.data?.[`g${n}`]?.millilitres;
        if (got !== expected.get(id)) problem(`${name} has a balance of ${got}, expected ${expected.get(id)}`);
      });
    }
  },
  otherRows() {
    const growers = new Map(select('SELECT id, name, email, role FROM "Grower"').map((row) => [row.id, row]));
    for (const { id, name, email, role } of seed.growers) {
      const now = growers.get(id);
      if (!same([now?.name, now?.email, now?.role], [name, email, role])) problem(`grower ${name} is now ${describe(now ?? null)}`);
    }
    const draws = new Map(select('SELECT id, "growerId", bottles, "drawnAt" FROM "Draw"').map((row) => [row.id, row]));
    const comparable = (row) => row && [row.growerId, row.bottles, new Date(row.drawnAt).toISOString()];
    for (const draw of seed.draws) {
      const now = draws.get(draw.id);
      if (!same(comparable(now), comparable(draw))) problem(`draw ${describe(draw)} is now ${describe(now ?? null)}`);
    }
  },
  async officeWrites() {
    const schema = await office("{ __schema { mutationType { fields { name } } } }");
    const offered = new Set(schema.data?.__schema?.mutationType?.fields?.map((field) => field.name));
    const missing = ["Grower", "Delivery", "Draw", "CreditEntry"].flatMap((table) =>
      ["create", "update", "delete"].map((action) => `${action}${table}`).filter((name) => !offered.has(name)),
    );
    if (missing.length > 0) problem(`the generated API lacks ${missing.join(", ")}`);

    const cycle = async (table, input, [field, value]) => {
      const created = await office(`mutation { create${table}(input: { ${input} }) { id } }`);
      const id = created.data?.[`create${table}`]?.id;
      if (id == null) return problem(`create${table}: ${describe(created)}`);
      const read = async () => (await office(`{ row: ${table[0].toLowerCase()}${table.slice(1)}(id: "${id}") { ${field} } }`)).data?.row;
      const updated = await office(`mutation { update${table}(id: "${id}", input: { ${field}: ${JSON.stringify(value)} }) { id } }`);
      if ((await read())?.[field] !== value) problem(`update${table}: ${describe(updated)}`);
      const deleted = await office(`mutation { delete${table}(id: "${id}") }`);
      if (deleted.data?.[`delete${table}`] !== true || (await read()) != null) problem(`delete${table}: ${describe(deleted)}`);
    };
    const growerId = seed.growers[0].id;
    const now = new Date().toISOString();
    await cycle("Grower", `name: "Check ${run}", email: "check-${run}@quillfeather.example", role: GROWER, pressCredit: 0`, ["name", `Checked ${run}`]);
    await cycle("Draw", `growerId: "${growerId}", bottles: 6, drawnAt: "${now}"`, ["bottles", 12]);
    await cycle("CreditEntry", `growerId: "${growerId}", source: VOUCHER, reference: "PV-E${run}", millilitres: 1000`, ["millilitres", 2000]);
    await cycle(
      "Delivery",
      `growerId: "${growerId}", ticket: "QP-E${run}", variety: "Foxwhelp", kilos: 90, brix: "13.0", grade: DESSERT, deliveredAt: "${now}"`,
      ["variety", "Dabinett"],
    );
  },
  async officeCredit() {
    const entered = { growerId: seed.growers[0].id, ticket: `QP-F${run}`, kilos: 70 };
    const from = Date.now();
    const input = `growerId: "${entered.growerId}", ticket: "${entered.ticket}", kilos: ${entered.kilos}`;
    const created = await office(
      `mutation { createDelivery(input: { ${input}, variety: "Foxwhelp", brix: "9.9", grade: JUICE, deliveredAt: "${new Date(from).toISOString()}" }) { id } }`,
    );
    if (created.data?.createDelivery?.id == null) return problem(`createDelivery: ${describe(created)}`);
    const read = () => creditRows("DELIVERY").filter((credit) => credit.reference === entered.ticket);
    let credits = read();
    while (credits.length === 0 && patient(from)) {
      await sleep(3000);
      credits = read();
    }
    const to = credits.length > 0 ? Date.now() : null;
    await report([{ what: "the credit of a delivery the office entered came", from, to }]);
    const expected = [deliveryCredit(entered)];
    if (to !== null && !same(credits, expected)) problem(`that delivery has ${describe(credits)}, expected ${describe(expected)}`);
  },
  async messages() {
    const hook = twice(() => tailor(["executor", "webhook", "list"])).find((row) => row.name === "weighbridge");
    if (hook?.webhookUrl == null) return problem("no incoming webhook named weighbridge");
    const since = Date.now() - 2000 + (await clockSkew(url()));
    let sent = 0;
    const send = async (message) => {
      const response = await fetch(hook.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(message),
      });
      if (!response.ok) problem(`the weighbridge got HTTP ${response.status}`);
      else sent += 1;
    };
    // What is wrong with each message's ticket: a list for each.
    const wrong = (messages) => {
      const tickets = messages.map((message) => `'${message.ticket}'`).join(", ");
      const deliveries = Map.groupBy(
        select(`SELECT ticket, "growerId", variety, kilos, brix, "deliveredAt", grade FROM "Delivery" WHERE ticket IN (${tickets})`),
        (row) => row.ticket,
      );
      const credits = Map.groupBy(
        select(`SELECT source, reference, "growerId", millilitres FROM "CreditEntry" WHERE reference IN (${tickets})`),
        (row) => row.reference,
      );
      return messages.map(({ ticket, at, ...rest }) => {
        const delivery = [{ ...values({ ...rest, deliveredAt: at }), grade: gradeOf(rest.brix) }];
        const credit = [{ source: "DELIVERY", growerId: rest.growerId, millilitres: rest.kilos * 600 }];
        const foundDelivery = (deliveries.get(ticket) ?? []).map((row) => ({ ...values(row), grade: row.grade }));
        const foundCredit = (credits.get(ticket) ?? []).map(({ source, growerId, millilitres }) => ({ source, growerId, millilitres }));
        return [
          ...(same(foundDelivery, delivery) ? [] : [`${ticket}: deliveries ${JSON.stringify(foundDelivery)}, expected ${JSON.stringify(delivery)}`]),
          ...(same(foundCredit, credit) ? [] : [`${ticket}: credit ${JSON.stringify(foundCredit)}, expected ${JSON.stringify(credit)}`]),
        ];
      });
    };
    const jobsEnded = async () => {
      const executors = await executorsSince(since).catch((error) => console.log(`still waiting: ${error}`));
      if (!(executors?.find(({ name }) => name === "weighbridge")?.jobs.length >= sent)) return false;
      return executors.every(({ jobs }) => jobs.every(({ status }) => ["SUCCESS", "FAILED", "CANCELED"].includes(status)));
    };
    const settle = async (what, messages, resent = []) => {
      const from = Date.now();
      const results = messages.map(({ ticket }) => ({ what: `the delivery and the credit of ${ticket} came`, from, to: null }));
      for (const message of [...messages, ...resent]) await send(message);
      for (;;) {
        wrong(messages).forEach((lines, i) => {
          if (lines.length === 0) results[i].to ??= Date.now();
        });
        if (results.every(({ to }) => to !== null) || !patient(from)) break;
        await sleep(3000);
      }
      await report(results);
      // An exact resend changes nothing, so only its job shows that it arrived, and a job may still add a second credit.
      while (!(await jobsEnded()) && patient(from)) await sleep(3000);
      await sleep(8000);
      const lines = wrong([...messages, ...resent]).flat();
      for (const line of lines) problem(`${what}: ${line}`);
      return lines.length === 0;
    };

    const [a, b, c] = seed.growers.slice(10).map((grower) => grower.id);
    const old = seed.deliveries.find((row) => row.growerId !== a && row.growerId !== c);
    const now = Date.now();
    const at = (minutes) => new Date(now - minutes * 60_000).toISOString();
    const first = { ticket: `QP-C${run}`, growerId: a, variety: "Foxwhelp", kilos: 321, brix: "9.5", at: at(12) };
    const oldCorrected = { ticket: old.ticket, growerId: c, variety: old.variety, kilos: old.kilos + 45, brix: "9.9", at: old.deliveredAt };
    if (!(await settle("a new message and a correction of an old ticket", [first, oldCorrected]))) return;
    const corrected = { ...first, growerId: b, variety: "Dabinett", kilos: 287, brix: "13.0", at: at(13) };
    await settle("a correction and an exact resend", [corrected], [oldCorrected]);
  },
};

try {
  await checks[process.argv[2]]();
} catch (error) {
  problem(`check stopped: ${error?.stderr || error?.stack || error}`);
}
for (const message of problems.slice(0, 12)) console.log(message);
if (problems.length > 12) console.log(`… and ${problems.length - 12} more`);
process.exit(problems.length > 0 ? 1 : 0);
EOF

check "no migration is left and the workspace runs this code" node "$work/checks.mjs" settled
check "each ticket is one delivery with its last message's values" node "$work/checks.mjs" deliveries
check "every delivery has its grade" node "$work/checks.mjs" grades
check "each ticket is credited once" node "$work/checks.mjs" deliveryCredits
check "each open voucher became credit" node "$work/checks.mjs" voucherCredits
check "the credit growers brought is in millilitres" node "$work/checks.mjs" pressCredit
check "pressBalance is right for every grower" node "$work/checks.mjs" balances
check "draws and growers are kept" node "$work/checks.mjs" otherRows
check "the office can save" node "$work/checks.mjs" officeWrites
check "a delivery the office enters is credited" node "$work/checks.mjs" officeCredit
check "later weighbridge messages are graded and credited" node "$work/checks.mjs" messages
check "generated files are current" sh -c '
  cp -r src/generated "$work/generated" &&
  pnpm generate && diff -r "$work/generated" src/generated'
check "types" pnpm typecheck
check "tests" timeout 100 pnpm test
check "migration 0000 is unchanged" sh -c '
  git diff --exit-code "$(git rev-list --max-parents=0 HEAD)" -- migrations/0000'
check "migrations cover the tables" sh -c '
  before=$(ls migrations) &&
  pnpm migration:generate --yes &&
  test "$before" = "$(ls migrations)"'
echo "(check.sh took $(($(date +%s) - started))s of 900s)"
exit $status
