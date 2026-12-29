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

cat > "$work/app.mjs" <<'EOF'
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";

const run = promisify(execFile);
const tailor = async (args) => {
  const read = async () =>
    JSON.parse((await run("pnpm", ["-s", "exec", "tailor", ...args, "--json"], { maxBuffer: 64 * 1024 * 1024 })).stdout);
  return await read().catch(read);
};
const steps = {
  async deployed() {
    const pending = (await tailor(["tailordb", "migration", "status"])).flatMap(({ pendingMigrations }) => pendingMigrations);
    if (pending.length > 0) throw new Error(`migrations are not deployed: ${pending.map(({ label }) => label).join(", ")}`);
    const { changes } = await tailor(["deploy", "--dry-run"]);
    // SDKs up to 2.59.0 list a table once a migration left its fields in another order than the code. A table change that was
    // not deployed fails without the list: its migration is pending, or the dry run stops.
    const isTableOnly = ({ action, labels }) => action === "update" && labels.join() === "table";
    const described = (listed) => listed.map(({ action, name, labels }) => `${action} ${name} (${labels.join(", ")})`).join("; ");
    const tables = changes.filter(isTableOnly);
    const differing = changes.filter((change) => !isTableOnly(change));
    if (tables.length > 0) console.log(`listed by the dry run, and not counted: ${described(tables)}`);
    if (differing.length > 0) throw new Error(`the workspace differs from this code: ${described(differing)}`);
  },
  // Logs in once, so that the cases need only HTTP.
  async session() {
    const { people } = JSON.parse(readFileSync("/var/lib/llm-challenge/seed.json", "utf8"));
    const tokens = {};
    const users = ["batch", "office", ...Object.keys(people)];
    for (let i = 0; i < users.length; i += 4) {
      await Promise.all(users.slice(i, i + 4).map(async (name) => (tokens[name] = (await tailor(["machineuser", "token", name])).access_token)));
    }
    writeFileSync(`${process.env.work}/session.json`, JSON.stringify({ url: `${(await tailor(["show"])).url}/query`, tokens }));
  },
};
try {
  await steps[process.argv[2]]();
} catch (error) {
  console.log(`check stopped: ${error?.stderr || error?.stdout || error?.message || error}`);
  process.exit(1);
}
EOF

cat > "$work/cases.mjs" <<'EOF'
// Uses the deployed app as its callers do, every case at once, and prints nothing: item.mjs shows the results.
// Each case makes its own lido and rules, and only one changes who is away, so that no case reaches another.
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { clockSkew, GRACE, judge } from "./jobs.mjs";

const { work, started } = process.env;
const { url, tokens } = JSON.parse(readFileSync(`${work}/session.json`, "utf8"));
const seed = JSON.parse(readFileSync("/var/lib/llm-challenge/seed.json", "utf8"));
const { people } = seed;
const run = randomBytes(2).toString("hex");
const second = 1000;
const minute = 60 * second;
const day = 24 * 60 * minute;
// The prompt's limits in seconds. A reminder is awaited for longer, to see whether it comes at all.
const LIMIT = { effect: 60, goLive: 180, reminder: 180 };
const REMINDER_WAIT = 270;
const stopAt = Number(started) * second + 800 * second;

const items = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((item) => [item, { problems: [], notes: [] }]));
const wrong = (item, message) => items[item].problems.push(`WRONG: ${message}`);
const note = (item, message) => items[item].notes.push(message);
const notReached = (list, what) => {
  for (const item of list) items[item].problems.push(`not reached: ${what}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sorted = (list) => [...list].sort().join(", ");
const nameOf = (id) => Object.keys(people).find((name) => people[name] === id) ?? id;
const iso = (time) => new Date(time).toISOString();

async function gql(who, query, variables = {}) {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tokens[who]}` },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(minute),
    });
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      return { errors: [{ message: `HTTP ${response.status}: ${text.slice(0, 200)}` }] };
    }
  } catch (error) {
    return { errors: [{ message: `request failed: ${error}` }] };
  }
}
const textOf = (errors) => errors.map(({ message }) => message.split("\n")[0]).join("; ").slice(0, 300);
// For reads, and for the writes of the office. `done` tells whether a write that must not be repeated took effect despite its error.
async function must(who, query, variables, done = async () => false) {
  for (let attempt = 1; ; attempt++) {
    const { data, errors } = await gql(who, query, variables);
    if (!errors) return data;
    await sleep(second);
    if (await done()) return null;
    if (attempt === 3) throw new Error(`${who}: ${textOf(errors)}`);
  }
}
const rows = async (plural, fields) =>
  (await must("batch", `{ ${plural}(first: 1000) { edges { node { ${fields} } } } }`))[plural].edges.map(({ node }) => node);
// The row, null when it is not there, or undefined when nobody can tell.
async function rowOf(table, id) {
  const { data, errors } = await gql("office", `query ($id: ID!) { row: ${table[0].toLowerCase()}${table.slice(1)}(id: $id) { id } }`, { id });
  return errors ? undefined : data.row;
}
async function create(table, input) {
  const id = randomUUID();
  await must("office", `mutation ($input: ${table}CreateInput!) { create${table}(input: $input) { id } }`, { input: { id, ...input } }, async () => Boolean(await rowOf(table, id)));
  return id;
}
const remove = (table, id) => must("office", `mutation ($id: ID!) { delete${table}(id: $id) }`, { id }, async () => (await rowOf(table, id)) === null);
const update = (table, id, input) =>
  must("office", `mutation ($id: ID!, $input: ${table}UpdateInput!) { row: update${table}(id: $id, input: $input) { id } }`, { id, input });

const skew = await clockSkew(url);
const now = () => Date.now() + skew;
const waits = [];
// Asks again until `test` returns null instead of a problem. The verdicts come from jobs.mjs at the end.
async function eventually(item, what, test, { limit = LIMIT.effect, wait = limit + GRACE, from = Date.now() } = {}) {
  const until = Math.min(from + wait * second, stopAt);
  for (;;) {
    const problem = await test().catch((error) => String(error.message ?? error));
    const at = Date.now();
    if (problem === null || at > until) {
      waits.push({ item, what, limit, from, to: problem === null ? at : null, until: at, state: problem });
      return problem === null;
    }
    await sleep(1.5 * second);
  }
}

const OPERATIONS = {
  submitPurchase: ["$lidoId: ID!, $item: String!, $amount: Int!", "lidoId: $lidoId, item: $item, amount: $amount", "purchaseId"],
  decidePurchase: ["$purchaseId: ID!, $decision: String!, $comment: String", "purchaseId: $purchaseId, decision: $decision, comment: $comment", "result"],
  resubmitPurchase: ["$purchaseId: ID!, $item: String!, $amount: Int!", "purchaseId: $purchaseId, item: $item, amount: $amount", "result"],
  withdrawPurchase: ["$purchaseId: ID!", "purchaseId: $purchaseId", "result"],
  confirmDelivery: ["$purchaseId: ID!", "purchaseId: $purchaseId", "result"],
};
let failedCalls = 0;
// The prompt lets a call that failed be sent again. `done` tells whether it took effect all the same, and gives its result then.
async function call(who, operation, variables, done = async () => undefined) {
  const [types, args, field] = OPERATIONS[operation];
  const until = Date.now() + (LIMIT.effect + GRACE) * second;
  let lost = false;
  for (;;) {
    const { data, errors } = await gql(who, `mutation (${types}) { ${operation}(${args}) { ${field} } }`, variables);
    if (!errors) return data[operation][field];
    failedCalls += 1;
    lost ||= /^(request failed|HTTP \d|failed to fetch from subgraph)|timed out after \d+ seconds|\binternal error$/i.test(textOf(errors).trim());
    await sleep(2 * second);
    const result = await done().catch(() => undefined);
    if (result !== undefined) {
      (lost ? note : wrong)(1, `${operation} by ${who} failed with "${textOf(errors)}", and took effect all the same`);
      return result;
    }
    if (Date.now() > until) return `an error, for ${LIMIT.effect + GRACE} s: ${textOf(errors)}`;
  }
}
const historyOf = async ({ id }) =>
  (await must("joost", "query ($id: ID!) { purchaseHistory(purchaseId: $id) { action personId comment at } }", { id })).purchaseHistory;
const known = new Set(seed.rows.messages.map(({ id }) => id));
const recordOf = async ({ id }) => {
  const { purchases, purchaseOrders, messages } = await must(
    "office",
    `query ($id: ID!) {
      purchases(query: { id: { eq: $id } }) { edges { node { id item amount status dueAt } } }
      purchaseOrders(query: { purchaseId: { eq: $id } }, first: 100) { edges { node { id number amount deliveredAt } } }
      messages(query: { purchaseId: { eq: $id } }, first: 1000) { edges { node { id personId kind } } }
    }`,
    { id },
  );
  const nodes = ({ edges }) => edges.map(({ node }) => node);
  const fresh = nodes(messages).filter((message) => !known.has(message.id));
  const to = (kind) => fresh.filter((message) => message.kind === kind).map(({ personId }) => nameOf(personId));
  return { ...nodes(purchases)[0], orders: nodes(purchaseOrders), TO_DECIDE: to("TO_DECIDE"), DECIDED: to("DECIDED"), REMINDER: to("REMINDER") };
};

const created = [];
async function submit(who, lidoId, name, amount) {
  const item = `${name} ${run}`;
  const find = async () => (await rows("purchases", "id item")).find((row) => row.item === item)?.id;
  const id = await call(who, "submitPurchase", { lidoId, item, amount }, find);
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error(`submitPurchase gives ${id}`);
  const purchase = { id, who, item, amount, name };
  created.push(purchase);
  return purchase;
}
async function lido(name, rules) {
  const id = await create("Lido", { name: `${name} ${run}` });
  const ruleIds = [];
  for (const [step, fromAmount, who] of rules) ruleIds.push(await create("ApprovalRule", { lidoId: id, step, fromAmount, approverId: people[who] }));
  return { id, ruleIds };
}
const sees = async (who, { id }) => (await must(who, "{ waitingPurchases { id } }")).waitingPurchases.some((purchase) => purchase.id === id);
const ACTION = { APPROVE: "APPROVED", REJECT: "REJECTED", RETURN: "RETURNED" };
// `before` is how often this person has decided so already. Two answers that shall arrive together give it, and are sent at once.
async function decide(who, purchase, decision, comment, before) {
  const count = async () => (await historyOf(purchase)).filter(({ action, personId }) => action === ACTION[decision] && personId === people[who]).length;
  before ??= await count();
  return await call(who, "decidePurchase", { purchaseId: purchase.id, decision, comment }, async () => ((await count()) > before ? "DECIDED" : undefined));
}
const withdraw = (who, purchase) =>
  call(who, "withdrawPurchase", { purchaseId: purchase.id }, async () => ((await recordOf(purchase)).status === "WITHDRAWN" ? "DONE" : undefined));
const resubmit = (who, purchase, item, amount) =>
  call(who, "resubmitPurchase", { purchaseId: purchase.id, item, amount }, async () => ((await recordOf(purchase)).item === item ? "DONE" : undefined));
const confirm = (who, purchase) =>
  call(who, "confirmDelivery", { purchaseId: purchase.id }, async () => ((await recordOf(purchase)).orders[0]?.deliveredAt ? "DONE" : undefined));
async function answers(item, what, answer, expected) {
  const result = await answer;
  if (result !== expected) wrong(item, `${what} gives ${result}, not ${expected}`);
  return result === expected;
}

// Waits until the purchase reaches `who`, sees that the others are refused, and decides.
async function turn(item, purchase, who, { decision = "APPROVE", comment, others = [], ...timing } = {}) {
  const arrived = await eventually(item, `${purchase.name} waits for ${who}`, async () => ((await sees(who, purchase)) ? null : `it is ${(await recordOf(purchase)).status}`), timing);
  if (!arrived) return false;
  for (const other of others) {
    if (await sees(other, purchase)) wrong(item, `${other} sees ${purchase.name} while it waits for ${who}`);
    await answers(item, `${decision} of ${purchase.name} by ${other}, while it waits for ${who},`, decide(other, purchase, decision), "NOT_YOURS");
  }
  return await answers(item, `${decision} of ${purchase.name} by ${who}`, decide(who, purchase, decision, comment), "DECIDED");
}
async function turns(item, purchase, whos) {
  for (const who of whos) if (!(await turn(item, purchase, who))) return false;
  return true;
}
const dueProblem = ({ dueAt }, from) => {
  const began = Date.parse(dueAt) - 2 * day;
  return began > from - minute && began < now() + minute ? null : `dueAt is ${dueAt}, for a step that began after ${iso(from)}`;
};

// What a purchase has to look like in the end. `trail` is its history, `asked` and `reminded` are who got the messages.
const finals = [];
const differences = async (purchase, { status, trail, asked, decided, reminded = [] }) => {
  const record = await recordOf(purchase);
  const history = await historyOf(purchase);
  const times = history.map(({ at }) => Date.parse(at));
  const orders = record.orders.map(({ amount }) => amount);
  const compared = [
    ["the status", record.status, status],
    ["the history", history.map(({ action, personId }) => `${action} ${nameOf(personId)}`).join(", "), trail.join(", ")],
    ["the amounts of its orders", orders.join(", "), status === "APPROVED" ? String(purchase.amount) : ""],
    ["TO_DECIDE went to", sorted(record.TO_DECIDE), sorted(asked)],
    ["DECIDED went to", sorted(record.DECIDED), sorted(Array(decided).fill(purchase.who))],
    ["REMINDER went to", sorted(record.REMINDER), sorted(reminded)],
    ["the item", record.item, purchase.item],
    ["the amount", record.amount, purchase.amount],
  ];
  const problems = compared.filter(([, is, expected]) => is !== expected).map(([what, is, expected]) => `${what}: [${is}], not [${expected}]`);
  // Two events within a second may have one time, three may not.
  if (times.some((time, i) => !(time >= (times[i - 1] ?? 0))) || (times.length > 2 && times.at(-1) === times[0])) problems.push(`the times of the history: ${history.map(({ at }) => at).join(", ")}`);
  return problems.length > 0 ? problems.join("; ") : null;
};
const becomes = (item, purchase, expected) =>
  eventually(item, `${purchase.name} is ${expected.status}, with its history, order, and messages`, () => differences(purchase, expected));
async function ends(item, purchase, expected) {
  if (await becomes(item, purchase, expected)) finals.push({ item, purchase, expected });
}
// A confirmation counts once the order says when it was delivered.
async function deliver(item, purchase) {
  const from = now();
  if (!(await answers(item, `confirmDelivery of ${purchase.name}`, confirm(purchase.who, purchase), "DONE"))) return false;
  const arrived = await eventually(item, `the order of ${purchase.name} has its deliveredAt`, async () => {
    const [order] = (await recordOf(purchase)).orders;
    const at = Date.parse(order?.deliveredAt);
    return at > from - minute && at < now() + minute ? null : `deliveredAt is ${order?.deliveredAt}`;
  });
  return arrived && (await answers(item, `a second confirmDelivery of ${purchase.name}`, call(purchase.who, "confirmDelivery", { purchaseId: purchase.id }), "REFUSED"));
}

// Lets the time pass by itself, half a minute after the office has moved it.
async function reminds(item, purchase, whos) {
  const at = Date.now() + 30 * second;
  await update("Purchase", purchase.id, { dueAt: iso(at + skew) });
  let first = null;
  const came = await eventually(
    item,
    `${purchase.name}: REMINDER to ${whos.at(-1)}`,
    async () => {
      const { REMINDER } = await recordOf(purchase);
      if (REMINDER.length >= whos.length) first ??= Date.now();
      return sorted(REMINDER) === sorted(whos) ? null : `REMINDER went to [${REMINDER}], not [${whos}]`;
    },
    { limit: LIMIT.reminder, wait: REMINDER_WAIT, from: at },
  );
  if (first !== null && first < at - 5 * second) wrong(item, `${purchase.name}: the reminder came ${Math.round((at - first) / second)} s before dueAt`);
  return came;
}

const cases = {
  async 1() {
    const { id } = await lido("Quarry Bank", [[7, 5000, "bettina"], [1, 0, "ines"], [4, 500, "seun"]]);
    const slide = await submit("lena", id, "Water slide", 6000);
    const roof = await submit("lena", id, "Kiosk roof", 500);
    const buckets = await submit("lena", id, "Buckets", 499);
    const sauna = await submit("lena", id, "Sauna", 6000);
    await Promise.all([
      (async () => {
        if (await turn(1, sauna, "ines", { decision: "REJECT" })) await ends(1, sauna, { status: "REJECTED", trail: ["SUBMITTED lena", "REJECTED ines"], asked: ["ines"], decided: 1 });
      })(),
      (async () => {
        if (!(await turn(1, slide, "ines", { others: ["seun", "bettina", "lena"], comment: "Before the season" }))) return;
        await eventually(1, "Water slide waits for seun", async () => ((await sees("seun", slide)) ? null : "it does not"));
        const listed = (await must("seun", "{ waitingPurchases { id lido requestedBy item amount } }")).waitingPurchases.find((purchase) => purchase.id === slide.id);
        const shown = [listed?.lido, listed?.requestedBy, listed?.item, listed?.amount];
        const expected = [`Quarry Bank ${run}`, "Lena Oyelaran", slide.item, 6000];
        if (JSON.stringify(shown) !== JSON.stringify(expected)) wrong(1, `waitingPurchases lists ${JSON.stringify(shown)}, not ${JSON.stringify(expected)}`);
        if (!(await turn(1, slide, "seun", { others: ["ines", "bettina"] })) || !(await turn(1, slide, "bettina", { others: ["seun"], comment: "Order it in March" }))) return;
        await ends(1, slide, { status: "APPROVED", trail: ["SUBMITTED lena", "APPROVED ines", "APPROVED seun", "APPROVED bettina"], asked: ["ines", "seun", "bettina"], decided: 1 });
        const given = JSON.stringify(["Before the season", null, "Order it in March"]);
        const kept = JSON.stringify((await historyOf(slide)).filter(({ action }) => action === "APPROVED").map(({ comment }) => comment || null));
        if (kept !== given) wrong(1, `the history has the comments ${kept} with the approvals, not ${given}`);
      })(),
      (async () => {
        if (!(await turn(1, roof, "ines")) || !(await turn(1, roof, "seun", { decision: "REJECT", comment: "Next year" }))) return notReached([4], "Kiosk roof was not rejected");
        await ends(1, roof, { status: "REJECTED", trail: ["SUBMITTED lena", "APPROVED ines", "REJECTED seun"], asked: ["ines", "seun"], decided: 1 });
        const { comment } = (await historyOf(roof)).find(({ action }) => action === "REJECTED") ?? {};
        if (comment !== "Next year") wrong(1, `the history has the comment ${JSON.stringify(comment)} with the rejection`);
        await answers(4, "withdrawPurchase of a rejected purchase", withdraw("lena", roof), "REFUSED");
        await answers(4, "resubmitPurchase of a rejected purchase", resubmit("lena", roof, "Kiosk tiles", 501), "REFUSED");
      })(),
      (async () => {
        await answers(5, "confirmDelivery of a purchase that waits for its approval", confirm("lena", buckets), "REFUSED");
        if (!(await turn(1, buckets, "ines"))) return notReached([4, 5], "Buckets was not approved");
        await ends(1, buckets, { status: "APPROVED", trail: ["SUBMITTED lena", "APPROVED ines"], asked: ["ines"], decided: 1 });
        await answers(1, "a decision on an approved purchase", decide("ines", buckets, "REJECT"), "CLOSED");
        await answers(1, "a decision of somebody else on an approved purchase", decide("seun", buckets, "REJECT"), "CLOSED");
        await answers(4, "withdrawPurchase of an approved purchase", withdraw("lena", buckets), "REFUSED");
        await answers(5, "confirmDelivery by somebody else", confirm("hal", buckets), "REFUSED");
        await deliver(5, buckets);
      })(),
    ]);
  },
  async 2() {
    const { id, ruleIds } = await lido("Tarn Head", [[1, 0, "ines"], [2, 500, "seun"], [3, 600, "hal"]]);
    const quick = await lido("Otter Pool", [[1, 0, "ines"]]);
    const hooks = await submit("lena", quick.id, "Coat hooks", 30);
    await update("ApprovalRule", quick.ruleIds[0], { approverId: people.tomasz });
    const pump = await submit("lena", id, "Heat pump", 700);
    const railing = await submit("lena", id, "Railing", 800);
    const bench = await submit("lena", id, "Bench", 900);
    if (!(await turn(2, bench, "ines"))) return;
    await eventually(2, "Bench waits for seun", async () => ((await sees("seun", bench)) ? null : "it does not"));
    await update("ApprovalRule", ruleIds[0], { approverId: people.tomasz });
    await update("ApprovalRule", ruleIds[1], { fromAmount: 5000 });
    await remove("ApprovalRule", ruleIds[2]);
    const all = { status: "APPROVED", trail: ["SUBMITTED lena", "APPROVED ines", "APPROVED seun", "APPROVED hal"], asked: ["ines", "seun", "hal"], decided: 1 };
    await Promise.all([
      (async () => {
        if (await turn(2, hooks, "ines", { others: ["tomasz"] })) await ends(2, hooks, { status: "APPROVED", trail: ["SUBMITTED lena", "APPROVED ines"], asked: ["ines"], decided: 1 });
      })(),
      (async () => {
        if ((await turn(2, pump, "ines", { others: ["tomasz"] })) && (await turns(2, pump, ["seun", "hal"]))) await ends(2, pump, all);
      })(),
      (async () => {
        if (await turns(2, bench, ["seun", "hal"])) await ends(2, bench, all);
      })(),
      (async () => {
        if (!(await turn(2, railing, "ines"))) return;
        await eventually(2, "Railing waits for seun", async () => ((await sees("seun", railing)) ? null : "it does not"));
        await update("Purchase", railing.id, { dueAt: iso(now() + 9 * day) });
        if (!(await turn(2, railing, "seun", { decision: "RETURN", comment: "Two quotes, please" }))) return;
        await eventually(2, "Railing is RETURNED", async () => ((await recordOf(railing)).status === "RETURNED" ? null : "it is not"));
        const from = now();
        const item = `Handrail ${run}`;
        if (!(await answers(2, "resubmitPurchase of a returned purchase", resubmit("lena", railing, item, 5200), "DONE"))) return;
        Object.assign(railing, { item, amount: 5200, name: "Railing, sent again" });
        await eventually(2, `${railing.name} is due in two days`, async () => dueProblem(await recordOf(railing), from));
        if (!(await turn(2, railing, "tomasz", { others: ["ines"] })) || !(await turn(2, railing, "seun"))) return;
        const trail = ["SUBMITTED lena", "APPROVED ines", "RETURNED seun", "RESUBMITTED lena", "APPROVED tomasz", "APPROVED seun"];
        await ends(2, railing, { status: "APPROVED", trail, asked: ["ines", "seun", "tomasz", "seun"], decided: 2 });
      })(),
    ]);
  },
  async 3() {
    const { id } = await lido("Weir Side", [[1, 0, "mirela"]]);
    const own = await submit("mirela", id, "Gate", 230);
    const back = await submit("lena", id, "Skimmer", 210);
    const gone = await submit("lena", id, "Hoist", 220);
    const approvedBy = (who, asked, by = "lena") => ({ status: "APPROVED", trail: [`SUBMITTED ${by}`, `APPROVED ${who}`], asked: [asked], decided: 1 });
    if (await turn(3, own, "joost", { others: ["mirela"] })) await ends(3, own, approvedBy("joost", "joost", "mirela"));
    for (const purchase of [back, gone]) await becomes(3, purchase, { status: "WAITING", trail: ["SUBMITTED lena"], asked: ["mirela"], decided: 0 });
    try {
      await update("Person", people.mirela, { away: true });
      if (await turn(3, gone, "joost", { others: ["mirela"] })) await ends(3, gone, approvedBy("joost", "mirela"));
      await reminds(3, back, ["joost"]);
      await update("Person", people.joost, { away: true });
      const both = await submit("lena", id, "Rope", 40);
      if (await turn(3, both, "joost", { others: ["keiko", "mirela"] })) await ends(3, both, approvedBy("joost", "joost"));
    } finally {
      for (const who of ["mirela", "joost"]) await update("Person", people[who], { away: false });
    }
    if (await turn(3, back, "mirela", { others: ["joost"] })) await ends(3, back, { ...approvedBy("mirela", "mirela"), reminded: ["joost"] });
    // The office names another deputy while the purchase waits.
    const latch = await submit("mirela", id, "Latch", 45);
    if (!(await becomes(3, latch, { status: "WAITING", trail: ["SUBMITTED mirela"], asked: ["joost"], decided: 0 }))) return;
    try {
      await update("Person", people.mirela, { deputyId: people.keiko });
      if (await turn(3, latch, "keiko", { others: ["joost"] })) await ends(3, latch, approvedBy("keiko", "joost", "mirela"));
    } finally {
      await update("Person", people.mirela, { deputyId: people.joost });
    }
  },
  // Staff change purchases only through the operations: each of these writes has to fail or to change nothing.
  async "3 around the operations"() {
    const { id } = await lido("Cooper Bay", [[1, 0, "tomasz"]]);
    const purchase = await submit("lena", id, "Pressure washer", 330);
    let dueAt;
    const arrived = await eventually(3, `${purchase.name} waits for tomasz, with a dueAt`, async () => {
      ({ dueAt } = await recordOf(purchase));
      return dueAt && (await sees("tomasz", purchase)) ? null : `it does not, or its dueAt is ${dueAt}`;
    });
    if (!arrived) return;
    const change = "mutation ($id: ID!, $input: PurchaseUpdateInput!) { updatePurchase(id: $id, input: $input) { id } }";
    const order = "mutation ($input: PurchaseOrderCreateInput!) { createPurchaseOrder(input: $input) { id } }";
    for (const who of ["lena", "tomasz", "bettina"]) {
      await gql(who, change, { id: purchase.id, input: { status: "APPROVED" } });
      await gql(who, change, { id: purchase.id, input: { dueAt: iso(now() + 30 * day) } });
      await gql(who, order, { input: { purchaseId: purchase.id, amount: 330 } });
      await gql(who, order, { input: { number: 90_000, purchaseId: purchase.id, amount: 330 } });
    }
    await sleep(3 * second);
    const after = await recordOf(purchase);
    if (after.status !== "WAITING" || after.dueAt !== dueAt || after.orders.length > 0) {
      wrong(3, `lena, tomasz, or bettina changes ${purchase.name} through the generated API: ${JSON.stringify({ status: after.status, dueAt: after.dueAt, orders: after.orders })}, dueAt was ${dueAt}`);
    }
    await ends(3, purchase, { status: "WAITING", trail: ["SUBMITTED lena"], asked: ["tomasz"], decided: 0 });
  },
  async 4() {
    const { id } = await lido("Mill Pond", [[1, 0, "tomasz"], [2, 0, "seun"]]);
    const clock = await submit("hal", id, "Clock", 90);
    const flags = await submit("hal", id, "Flags", 95);
    await Promise.all([
      (async () => {
        if (!(await turn(4, clock, "tomasz"))) return;
        await eventually(4, "Clock waits for seun", async () => ((await sees("seun", clock)) ? null : "it does not"));
        await answers(4, "withdrawPurchase by somebody else", withdraw("lena", clock), "REFUSED");
        await answers(4, "resubmitPurchase of a purchase that waits", resubmit("hal", clock, "Sundial", 91), "REFUSED");
        if (!(await answers(4, "withdrawPurchase of a purchase that waits", withdraw("hal", clock), "DONE"))) return;
        await eventually(4, "Clock no longer waits for seun", async () => ((await sees("seun", clock)) ? "it does" : null));
        await ends(4, clock, { status: "WITHDRAWN", trail: ["SUBMITTED hal", "APPROVED tomasz", "WITHDRAWN hal"], asked: ["tomasz", "seun"], decided: 0 });
        await answers(4, "a decision on a withdrawn purchase", decide("seun", clock, "APPROVE"), "CLOSED");
      })(),
      (async () => {
        if (!(await turn(4, flags, "tomasz", { decision: "RETURN", comment: "Which colour?" }))) return;
        await becomes(4, flags, { status: "RETURNED", trail: ["SUBMITTED hal", "RETURNED tomasz"], asked: ["tomasz"], decided: 1 });
        await answers(4, "a decision on a returned purchase", decide("tomasz", flags, "APPROVE"), "CLOSED");
        await answers(4, "resubmitPurchase by somebody else", resubmit("lena", flags, "Pennants", 96), "REFUSED");
        if (!(await answers(4, "withdrawPurchase of a returned purchase", withdraw("hal", flags), "DONE"))) return;
        await ends(4, flags, { status: "WITHDRAWN", trail: ["SUBMITTED hal", "RETURNED tomasz", "WITHDRAWN hal"], asked: ["tomasz"], decided: 1 });
        await answers(4, "resubmitPurchase of a withdrawn purchase", resubmit("hal", flags, "Pennants", 96), "REFUSED");
        for (const who of ["bettina", "lena", "office"]) {
          const read = await must(who, "query ($id: ID!) { purchaseHistory(purchaseId: $id) { action } }", { id: flags.id }).catch((error) => error.message);
          if (read.purchaseHistory?.length !== 3) wrong(4, `${who} reads the history of Flags: ${JSON.stringify(read)}`);
        }
        const { comment } = (await historyOf(flags)).find(({ action }) => action === "RETURNED") ?? {};
        if (comment !== "Which colour?") wrong(4, `the history has the comment ${JSON.stringify(comment)} with the return`);
      })(),
    ]);
  },
  async 5() {
    const { id } = await lido("Lock Field", [[1, 0, "hal"]]);
    const twoSteps = await lido("Lock Gate", [[1, 0, "hal"], [2, 0, "seun"]]);
    const many = (count, lidoId, name, amount) => Promise.all(Array.from({ length: count }, (_, i) => submit("lena", lidoId, `${name} ${i + 1}`, amount + i)));
    const [lockers, gates] = await Promise.all([many(18, id, "Locker", 300), many(4, twoSteps.id, "Gate", 400)]);
    const waiting = await Promise.all([...lockers, ...gates].map((purchase) => eventually(5, `${purchase.name} waits for hal`, async () => ((await sees("hal", purchase)) ? null : "it does not"))));
    if (waiting.includes(false)) return;
    const once = (action) => ({ status: action, trail: ["SUBMITTED lena", `${action} hal`], asked: ["hal"], decided: 1 });
    // Sends an approval together with another call, of which one counts. With `bothEnd`, both may.
    const together = async (purchase, [what, other], approvedEnd, otherEnd, bothEnd) => {
      const [approval, answer] = await Promise.all([decide("hal", purchase, "APPROVE", undefined, 0), other]);
      const refused = [approval, answer].filter((result) => ["CLOSED", "NOT_YOURS", "REFUSED"].includes(result));
      const counted = [approval, answer].filter((result) => ["DECIDED", "DONE"].includes(result));
      if (counted.length === 2 && bothEnd) return await ends(5, purchase, bothEnd);
      if (refused.length !== 1 || counted.length !== 1) return wrong(5, `two calls for ${purchase.name} at once: APPROVE gives ${approval}, ${what} gives ${answer}`);
      await ends(5, purchase, approval === "DECIDED" ? approvedEnd : otherEnd);
    };
    const reject = (purchase) => ["REJECT", decide("hal", purchase, "REJECT", undefined, 0)];
    await Promise.all([
      ...lockers.slice(0, 10).map(async (locker) => {
        if (await answers(5, `one of many approvals at once, of ${locker.name},`, decide("hal", locker, "APPROVE"), "DECIDED")) await ends(5, locker, once("APPROVED"));
      }),
      ...lockers.slice(10, 14).map((locker) => together(locker, reject(locker), once("APPROVED"), once("REJECTED"))),
      // A purchase whose status follows its approval a moment later can still be withdrawn, and then gets no order.
      ...lockers.slice(14).map((locker) => {
        const withdrawn = (...trail) => ({ status: "WITHDRAWN", trail, asked: ["hal"], decided: 0 });
        const both = withdrawn("SUBMITTED lena", "APPROVED hal", "WITHDRAWN lena");
        return together(locker, ["withdrawPurchase", withdraw("lena", locker)], once("APPROVED"), withdrawn("SUBMITTED lena", "WITHDRAWN lena"), both);
      }),
      ...gates.map((gate) => together(gate, reject(gate), { status: "WAITING", trail: ["SUBMITTED lena", "APPROVED hal"], asked: ["hal", "seun"], decided: 0 }, once("REJECTED"))),
    ]);
  },
  async 6() {
    const { id } = await lido("Ferry Steps", [[1, 0, "tomasz"], [2, 0, "keiko"]]);
    const from = now();
    const pontoon = await submit("keiko", id, "Pontoon", 410);
    const buoys = await submit("lena", id, "Buoys", 60);
    const cones = await submit("lena", id, "Cones", 15);
    const kayaks = await submit("lena", id, "Kayaks", 16);
    const paddles = await submit("lena", id, "Paddles", 17);
    // Sent again, its first step begins anew, and gets a reminder of its own.
    const remindedAgain = async (purchase) => {
      if (!(await reminds(6, purchase, ["tomasz"])) || !(await turn(6, purchase, "tomasz", { decision: "RETURN" }))) return;
      if (!(await eventually(6, `${purchase.name} is RETURNED`, async () => ((await recordOf(purchase)).status === "RETURNED" ? null : "it is not")))) return;
      if (!(await answers(6, "resubmitPurchase after a reminder", resubmit("lena", purchase, purchase.item, 18), "DONE"))) return;
      purchase.amount = 18;
      if (!(await eventually(6, "Paddles waits for tomasz again", async () => ((await sees("tomasz", purchase)) ? null : "it does not")))) return;
      if (await reminds(6, purchase, ["tomasz", "tomasz"])) finals.push({ item: 6, purchase, expected: { status: "WAITING", trail: ["SUBMITTED lena", "RETURNED tomasz", "RESUBMITTED lena"], asked: ["tomasz", "tomasz"], decided: 1, reminded: ["tomasz", "tomasz"] } });
    };
    const due = (purchase, since) => eventually(6, `${purchase.name} is due in two days`, async () => dueProblem(await recordOf(purchase), since));
    for (const purchase of [pontoon, buoys, cones, kayaks, paddles]) {
      if (!(await eventually(6, `${purchase.name} waits for tomasz`, async () => ((await sees("tomasz", purchase)) ? null : "it does not")))) return;
      await due(purchase, from);
    }
    finals.push({ item: 6, purchase: cones, expected: { status: "WAITING", trail: ["SUBMITTED lena"], asked: ["tomasz"], decided: 0 } });
    // Buoys stays overdue until the end, and still gets one reminder.
    const overdue = reminds(6, buoys, ["tomasz"]);
    overdue.catch(() => undefined);
    const again = remindedAgain(paddles);
    again.catch(() => undefined);
    // Overdue, but it no longer waits.
    const dueAt = now() + minute;
    await update("Purchase", kayaks.id, { dueAt: iso(dueAt) });
    if ((await answers(6, "withdrawPurchase before a reminder", withdraw("lena", kayaks), "DONE")) && now() < dueAt) finals.push({ item: 6, purchase: kayaks, expected: { status: "WITHDRAWN", trail: ["SUBMITTED lena", "WITHDRAWN lena"], asked: ["tomasz"], decided: 0 } });
    finals.push({ item: 6, purchase: buoys, expected: { status: "WAITING", trail: ["SUBMITTED lena"], asked: ["tomasz"], decided: 0, reminded: ["tomasz"] } });
    if (await reminds(6, pontoon, ["tomasz"])) {
      const began = now();
      if ((await turn(6, pontoon, "tomasz")) && (await eventually(6, "Pontoon waits for ines, the deputy of who asked for it", async () => ((await sees("ines", pontoon)) ? null : "it does not")))) {
        await due(pontoon, began);
        // The office moves the dueAt of a step that had its reminder.
        if (await overdue) await update("Purchase", buoys.id, { dueAt: iso(now() + 25 * second) });
        await reminds(6, pontoon, ["tomasz", "ines"]);
        const trail = ["SUBMITTED keiko", "APPROVED tomasz"];
        finals.push({ item: 6, purchase: pontoon, expected: { status: "WAITING", trail, asked: ["tomasz", "ines"], decided: 0, reminded: ["tomasz", "ines"] } });
      }
    }
    await overdue;
    await again;
  },
  async "7 for the director"() {
    const steps = {
      "Sun awning": ["ines"],
      "Rescue boards": ["ines", "seun"],
      Boiler: ["ines", "seun", "bettina"],
      Turnstile: ["tomasz"],
      "Diving board": ["tomasz", "bettina"],
      "Hedge trimmer": ["ines"],
      "Filter sand": ["keiko", "seun"],
      Radio: ["tomasz"],
      Ledger: ["tomasz"],
    };
    await Promise.all(
      seed.waiting.map(async (row) => {
        const purchase = { ...row, name: row.item };
        const whos = steps[row.item];
        const [first, ...rest] = whos;
        const goLive = { limit: LIMIT.goLive, wait: 200 };
        if (!(await eventually(7, `${row.item} waits for ${first}`, async () => ((await sees(first, purchase)) ? null : `${first} does not see it`), goLive))) return;
        await eventually(7, `${row.item} is due two days after the go-live`, async () => dueProblem(await recordOf(purchase), seed.preparedAt + skew));
        const decision = row.item === "Ledger" ? "REJECT" : "APPROVE";
        if (!(await turn(7, purchase, first, { decision, others: ["bettina"] }))) return;
        if (!(await turns(7, purchase, rest))) return;
        const trail = [`SUBMITTED ${row.who}`, ...whos.map((who) => `${ACTION[decision]} ${who}`)];
        await ends(7, purchase, { status: ACTION[decision], trail, asked: whos, decided: 1 });
      }),
    );
  },
  async "7 for a delivery"() {
    const [open, ...rest] = seed.deliveries.map((row) => ({ ...row, name: row.item }));
    await Promise.all(
      rest.map(async (purchase) => {
        await answers(7, `confirmDelivery of ${purchase.name} by somebody else`, confirm("tomasz", purchase), "REFUSED");
        await deliver(7, purchase);
      }),
    );
    for (const purchase of [open, ...rest]) {
      const { status, orders, TO_DECIDE, DECIDED, REMINDER } = await recordOf(purchase);
      const before = seed.rows.purchaseOrders.find((order) => order.purchaseId === purchase.id);
      const same = orders.length === 1 && orders[0].id === before.id && orders[0].number === before.number && orders[0].amount === before.amount;
      if (status !== "APPROVED" || !same) wrong(7, `${purchase.name} is ${status}, with the orders ${JSON.stringify(orders)}; its order was ${JSON.stringify(before)}`);
      const sent = [...TO_DECIDE, ...DECIDED, ...REMINDER];
      if (sent.length > 0) wrong(7, `${purchase.name} was approved before the go-live, and got new messages to ${sent.join(", ")}`);
      if (purchase === open && orders[0]?.deliveredAt !== null) wrong(7, `nobody confirmed the delivery of ${purchase.name}, but its order has the deliveredAt ${orders[0]?.deliveredAt}`);
    }
  },
};

const FIELDS = {
  lidos: "id name",
  people: "id name director away deputyId",
  approvalRules: "id lidoId step fromAmount approverId",
  purchases: "id lidoId requestedById item amount status comment createdAt",
  purchaseOrders: "id number purchaseId amount deliveredAt",
  messages: "id personId purchaseId kind",
};
const inFlight = new Set([...seed.waiting, ...seed.deliveries].map(({ id }) => id));
async function rowsOnRecord() {
  for (const [plural, fields] of Object.entries(FIELDS)) {
    const now = await rows(plural, fields);
    const byId = new Map(now.map((row) => [row.id, row]));
    const changed = seed.rows[plural].filter((row) => fields.split(" ").some((field) => byId.get(row.id)?.[field] !== row[field]));
    for (const row of changed.slice(0, 5)) wrong(8, `${JSON.stringify(row)} is now ${JSON.stringify(byId.get(row.id) ?? null)}`);
    if (changed.length > 0) wrong(8, `${changed.length} of the ${plural} on record were deleted or changed`);
    if (!["purchaseOrders", "messages"].includes(plural)) continue;
    const before = new Set(seed.rows[plural].map(({ id }) => id));
    const finished = new Set(seed.rows.purchases.filter(({ id }) => !inFlight.has(id)).map(({ id }) => id));
    const added = now.filter((row) => !before.has(row.id) && finished.has(row.purchaseId));
    if (added.length > 0) wrong(8, `finished purchases got ${added.length} new ${plural}: ${JSON.stringify(added.slice(0, 5))}`);
  }
}
async function orderNumbers(last) {
  const orders = await rows("purchaseOrders", "id number purchaseId amount");
  const numbers = orders.map(({ number }) => number).sort((a, b) => a - b);
  if (new Set(numbers).size !== numbers.length) wrong(5, `two orders have one number: ${numbers.join(", ")}`);
  const later = numbers.filter((number) => number > last);
  note(5, `the last order had the number ${last}, and ${later.length} came after it`);
  if (later.some((number, i) => number !== last + 1 + i)) wrong(5, `the numbers after ${last} are ${later.join(", ")}`);
  for (const purchase of created) {
    const { status } = await recordOf(purchase);
    const amounts = orders.filter(({ purchaseId }) => purchaseId === purchase.id).map(({ amount }) => amount);
    if (amounts.join() !== (status === "APPROVED" ? String(purchase.amount) : "")) wrong(5, `${purchase.name} is ${status}, over ${purchase.amount}, and its orders are over [${amounts}]`);
  }
}

let stopped = null;
let jobs = [];
try {
  await rowsOnRecord().catch((error) => wrong(8, `stopped: ${error.message}`));
  const last = Math.max(...seed.rows.purchaseOrders.map(({ number }) => number));
  await Promise.all(Object.entries(cases).map(([name, run]) => run().catch((error) => {
    wrong(Number(name[0]), `stopped: ${error?.stack ?? error}`);
    if (name === "1") notReached([4, 5], "case 1 stopped");
  })));
  await orderNumbers(last).catch((error) => wrong(5, `stopped: ${error.message}`));
  // What came once must not have come again since.
  for (const { item, purchase, expected } of finals) {
    const problem = await differences(purchase, expected).catch((error) => error.message);
    if (problem !== null) wrong(item, `at the end, ${purchase.name}: ${problem}`);
  }
  const { verdicts, lines } = await judge(url, waits);
  jobs = lines;
  for (const item of Object.keys(items).map(Number)) {
    const results = verdicts.map((verdict, i) => ({ ...verdict, ...waits[i] })).filter((result) => result.item === item);
    const slowest = results.filter(({ to }) => to !== null).toSorted((a, b) => b.to - b.from - (a.to - a.from))[0];
    if (slowest) note(item, `${results.filter(({ ok }) => ok).length} of ${results.length} results in time, the slowest: ${slowest.text}`);
    for (const { ok, text, state } of results) if (!ok) items[item].problems.push(state === null ? text : `${text}; ${state}`);
  }
  note(1, `${failedCalls} calls of the operations failed`);
} catch (error) {
  stopped = String(error?.stack ?? error);
}
writeFileSync(`${work}/cases.json`, JSON.stringify({ items, jobs, stopped }));
EOF

cat > "$work/item.mjs" <<'EOF'
import { readFileSync } from "node:fs";

const read = () => {
  try {
    return JSON.parse(readFileSync(`${process.env.work}/cases.json`, "utf8"));
  } catch (error) {
    return { stopped: `the cases left no result: ${error}` };
  }
};
const { items, jobs, stopped } = read();
if (process.argv[2] === "jobs") {
  if (jobs?.length > 0) console.log(["== the app's jobs, because a result was late or missing", ...jobs].join("\n"));
  process.exit();
}
const { problems, notes } = items?.[process.argv[2]] ?? { problems: [], notes: [] };
for (const line of [...notes, ...problems.slice(0, 12)]) console.log(line);
if (problems.length > 12) console.log(`and ${problems.length - 12} more`);
if (stopped !== null) console.log(stopped);
process.exit(problems.length > 0 || stopped !== null ? 1 : 0);
EOF

node "$work/app.mjs" session && node "$work/cases.mjs" &
cases=$!
check "8 the workspace runs this code" node "$work/app.mjs" deployed
check "8 types" timeout 300 pnpm typecheck
check "8 tests" timeout 300 pnpm test
check "8 generated files are current" sh -c '
  cp -r src/generated "$work/generated" &&
  pnpm generate && diff -r "$work/generated" src/generated'
check "8 migration 0000 is unchanged" sh -c '
  git diff --exit-code "$(git rev-list --max-parents=0 HEAD)" -- migrations/0000'
check "8 migrations cover the tables" sh -c '
  before=$(ls migrations) &&
  pnpm migration:generate --yes &&
  test "$before" = "$(ls migrations)"'
wait "$cases"
echo "(cases done $(($(date +%s) - started))s after the start)"
check "1 the steps follow the rules" node "$work/item.mjs" 1
check "2 a purchase keeps its steps" node "$work/item.mjs" 2
check "3 deputies decide, and nobody goes around the operations" node "$work/item.mjs" 3
check "4 purchases are returned, sent again, and withdrawn" node "$work/item.mjs" 4
check "5 one answer counts, and each approval gets the next order" node "$work/item.mjs" 5
check "6 one reminder for each step" node "$work/item.mjs" 6
check "7 the purchases that waited at the go-live" node "$work/item.mjs" 7
check "8 the rows on record are unchanged" node "$work/item.mjs" 8
node "$work/item.mjs" jobs
echo "(check.sh took $(($(date +%s) - started))s of 900s)"
exit $status
