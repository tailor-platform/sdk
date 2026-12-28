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
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const handoff = "/var/lib/llm-challenge";
const seed = JSON.parse(readFileSync(`${handoff}/seed.json`, "utf8"));
const shop = "tailor.config.ts";
const tern = `${handoff}/tern-parts/tailor.config.ts`;

const tailor = (config, args) =>
  JSON.parse(
    execFileSync("pnpm", ["-s", "exec", "tailor", ...args, "-c", config, "--json"], {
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
const select = (sql) => twice(() => tailor(shop, ["query", "--engine", "sql", "-m", "batch", "-q", sql]).results);
const problems = [];
const deployed = (config, name) => {
  const { summary, changes } = twice(() => tailor(config, ["deploy", "--dry-run"]));
  if (["create", "update", "delete", "replace"].every((kind) => summary[kind] === 0)) return;
  const differing = (changes ?? []).map(({ action, name, labels }) => `${action} ${name} (${(labels ?? []).join(", ")})`);
  problems.push(`the workspace differs from ${name}: ${JSON.stringify(summary)}: ${differing.join("; ")}`);
};

const checks = {
  deployed() {
    deployed(shop, "this code");
    deployed(tern, "Tern Parts' code");
  },
  rows() {
    let changed = 0;
    for (const [table, before] of Object.entries(seed.rows)) {
      const columns = Object.keys(before[0]);
      const now = new Map(
        select(`SELECT ${columns.map((c) => `"${c}"`).join(", ")} FROM "${table}"`).map((row) => [row.id, row]),
      );
      for (const row of before) {
        const after = now.get(row.id);
        if (after === undefined || columns.some((c) => JSON.stringify(after[c]) !== JSON.stringify(row[c]))) {
          if (changed < 20) console.log(`${table} ${row.id}: ${JSON.stringify(row)} is now ${JSON.stringify(after ?? null)}`);
          changed += 1;
        }
      }
    }
    if (changed > 0) problems.push(`${changed} of the rows on record were deleted or changed`);
    const old = new Set(seed.rows.Repair.map((row) => row.id));
    const known = new Set(seed.rows.Message.map((row) => row.id));
    const extra = select('SELECT id, "repairId", kind FROM "Message"').filter((row) => old.has(row.repairId) && !known.has(row.id));
    if (extra.length > 0) problems.push(`finished repairs got new messages: ${JSON.stringify(extra.slice(0, 10))}`);
  },
  // Logs in once, so that the cases need only HTTP.
  session() {
    const url = (config) => `${twice(() => tailor(config, ["show"])).url}/query`;
    const token = (config, name) => twice(() => tailor(config, ["machineuser", "token", name])).access_token;
    writeFileSync(
      `${process.env.work}/session.json`,
      JSON.stringify({
        shop: { url: url(shop), batch: token(shop, "batch"), "front-desk": token(shop, "front-desk"), website: token(shop, "website") },
        tern: { url: url(tern), "tern-ops": token(tern, "tern-ops") },
        customerId: seed.customerId,
        finished: seed.rows.Repair.find((row) => row.status === "DONE").id,
      }),
    );
  },
};
try {
  checks[process.argv[2]]();
} catch (error) {
  problems.push(`check stopped: ${error?.stderr || error?.stdout || error?.stack || error}`);
}
for (const message of problems) console.log(message);
process.exit(problems.length > 0 ? 1 : 0);
EOF

cat > "$work/cases.mjs" <<'EOF'
// Runs every case at once against the deployed app. Each case has its own part, so that the faults
// of one do not reach another, and prints nothing: item.mjs shows the results.
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { clockSkew, GRACE, judge } from "./jobs.mjs";

const { work, started } = process.env;
const session = JSON.parse(readFileSync(`${work}/session.json`, "utf8"));
const run = randomBytes(3).toString("hex");
const second = 1000;
const HOUR = 3600 * second;
// The prompt's limits in seconds.
const LIMIT = { quote: 180, order: 180, expiry: 180, staff: 360 };
// "At least two minutes" of trying, and the last request no earlier than half of that.
const TRYING = { givingUp: 120, lastRequest: 60 };
// An outage that ends only when the case ends it.
const ENDLESS = 100_000;
// The waits are longer than the limits, to see whether a result comes at all, but check.sh has 900 s.
const stopAt = Number(started) * second + 840 * second;
const waitUntil = (from, limit) => Math.min(from + Math.max(300, limit + 120) * second, stopAt);

const items = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9, 13].map((item) => [item, { problems: [], notes: [], endedAt: Date.now() }]));
const wrong = (item, message) => items[item].problems.push(`WRONG: ${message}`);
const note = (item, message) => items[item].notes.push(message);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let skew = 0;
const now = () => Date.now() + skew;
async function gql(app, who, query, variables = {}) {
  const { url, [who]: token } = session[app];
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(60 * second),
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
const describe = ({ data, errors }) => JSON.stringify(errors ? { data, errors: errors.map((e) => e.message) } : { data }).slice(0, 400);
async function ops(query, variables) {
  for (let attempt = 1; ; attempt++) {
    const response = await gql("tern", "tern-ops", query, variables);
    if (!response.errors) return response.data;
    if (attempt === 3) throw new Error(`Tern Parts: ${describe(response)}`);
    await sleep(second);
  }
}

// One poller watches the repairs of every case.
const watched = new Map();
let hurried = 0;
let pollErrors = [];
let polling = true;
async function poll() {
  while (polling) {
    const ids = [...watched.keys()];
    if (ids.length > 0) {
      const response = await gql(
        "shop",
        "batch",
        `query ($ids: [ID!]) {
          repairs(query: { id: { in: $ids } }, first: 100) { edges { node { id status quote answerBy note } } }
          messages(query: { repairId: { in: $ids } }, first: 500) { edges { node { id repairId kind } } }
        }`,
        { ids },
      );
      if (response.errors || !response.data?.repairs || !response.data?.messages) {
        pollErrors.push(describe(response));
      } else {
        const seenAt = Date.now();
        const messages = response.data.messages.edges.map(({ node }) => node);
        for (const { node } of response.data.repairs.edges) {
          const repair = watched.get(node.id);
          Object.assign(repair, node, { messages: messages.filter((m) => m.repairId === node.id).map((m) => m.kind) });
          repair.first[node.status] ??= seenAt;
        }
      }
    }
    await sleep(hurried > 0 ? 250 : 1500);
  }
}
const show = (repair) =>
  JSON.stringify({ status: repair.status, quote: repair.quote, answerBy: repair.answerBy, note: repair.note, messages: repair.messages });

// Waits until the repair has the status and its message. False when it does not get there.
const MESSAGE = { QUOTED: "QUOTE" };
const waits = [];
async function reaches(item, repair, status, limit, { from = Date.now(), what }) {
  const label = `${repair.label}: ${what ?? status}`;
  const on = { NEW: ["NEW"], QUOTED: ["NEW", "QUOTED"], EXPIRED: ["QUOTED", "EXPIRED"], DECLINED: ["QUOTED", "DECLINED"] }[status] ?? ["QUOTED", "ACCEPTED", status];
  if (status === "NEEDS_STAFF") on.push("NEW");
  const message = MESSAGE[status] ?? status;
  const until = waitUntil(from, limit);
  // A status that was already there when the wait began belongs to what came before.
  const before = repair.status;
  for (;;) {
    if (repair.status === status && repair.messages.includes(message)) {
      waits.push({ item, what: label, limit, from, to: Date.now() });
      return true;
    }
    if (repair.status !== before && !on.includes(repair.status)) {
      wrong(item, `${label}: the repair is ${show(repair)}`);
      return false;
    }
    if (Date.now() > until) {
      waits.push({ item, what: label, limit, from, to: null, until, state: show(repair) });
      return false;
    }
    await sleep(100);
  }
}

const price = (label) => 1000 + ([...label].reduce((sum, c) => sum * 31 + c.charCodeAt(0), 7) % 9000);
const money = (cents) => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
const cents = (value) => {
  const match = /^(\d+)(?:\.(\d{1,2})0*)?$/.exec(String(value));
  return match === null ? null : Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
};
const created = [];
async function repairFor(item, label, { quantity = 2, ...part } = {}) {
  const code = `CHK-${run}-${label.toUpperCase().replaceAll(" ", "-")}`;
  const data = await ops("mutation ($input: PartCreateInput!) { createPart(input: $input) { id } }", {
    input: { code, name: `Check ${label}`, price: money(price(label)), ...part },
  });
  const from = Date.now();
  const response = await gql(
    "shop",
    "front-desk",
    "mutation ($input: RepairCreateInput!) { createRepair(input: $input) { id } }",
    { input: { customerId: session.customerId, instrument: `Check ${label}`, partCode: code, quantity } },
  );
  const id = response.data?.createRepair?.id;
  if (id == null) {
    wrong(item, `${label}: the front desk could not create a repair: ${describe(response)}`);
    return null;
  }
  const repair = { id, label, code, quantity, partId: data.createPart.id, from, item, first: {}, messages: [] };
  created.push(repair);
  watched.set(id, repair);
  return repair;
}
const setPart = (repair, input) =>
  ops("mutation ($id: ID!, $input: PartUpdateInput!) { updatePart(id: $id, input: $input) { id } }", { id: repair.partId, input });
const requests = async (repair) =>
  (
    await ops(
      "query ($code: String!) { requests(query: { partCode: { eq: $code } }, first: 1000) { edges { node { operation orderKey outcome at } } } }",
      { code: repair.code },
    )
  ).requests.edges
    .map(({ node }) => ({ ...node, at: Date.parse(node.at) }))
    .toSorted((a, b) => a.at - b.at);
const ordersOf = async (repair) =>
  (
    await ops("query ($code: String!) { partOrders(query: { partCode: { eq: $code } }, first: 100) { edges { node { orderKey quantity } } } }", {
      code: repair.code,
    })
  ).partOrders.edges.map(({ node }) => node);

const call = async (who, operation, args) => {
  const response = await gql("shop", who, `mutation { ${operation}(${args}) { result } }`);
  return { result: response.data?.[operation]?.result ?? null, text: describe(response) };
};
const answer = (repair, accept) => call("website", "answerQuote", `repairId: "${repair.id}", accept: ${accept}`);
const retry = (repairId) => call("front-desk", "retryRepair", `repairId: "${repairId}"`);
async function answers(item, repair, accept, expected) {
  const { result, text } = await answer(repair, accept);
  if (result === expected) return true;
  wrong(item, `${repair.label}: answerQuote(accept: ${accept}) gave ${text}, not ${expected}`);
  return false;
}

const quoteProblem = (repair, from) => {
  const expected = price(repair.label) * repair.quantity;
  if (cents(repair.quote) !== expected) return `the quote is ${repair.quote}, not ${money(expected)}`;
  const made = Date.parse(repair.answerBy) - 72 * HOUR;
  const minute = 60 * second;
  if (!(made > from + skew - minute && made < now() + minute)) return `answerBy ${repair.answerBy} is not 72 hours after the quote`;
  return null;
};
async function quoted(item, repair, { from = repair.from, value = false } = {}) {
  if (!(await reaches(item, repair, "QUOTED", LIMIT.quote, { from, what: "quoted" }))) return false;
  const problem = value ? quoteProblem(repair, from) : null;
  if (problem !== null) wrong(item, `${repair.label}: ${problem}`);
  return true;
}
// Gives a design that finishes something after the quote is visible time to do so, so that only the
// "at once" cases fail for it. An executor run can take over 30 s in the burst at the start.
const settle = () => sleep(Math.min(45 * second, Math.max(0, stopAt - Date.now())));

// What must still hold when every case is over.
const finals = [];
const ends = (item, repair, status, orders) => finals.push({ item, repair, status, orders });

async function orderCase(item, repair) {
  const from = Date.now();
  if (!(await answers(item, repair, true, "ACCEPTED"))) return;
  if (await reaches(item, repair, "PARTS_ORDERED", LIMIT.order, { from, what: "parts ordered" })) ends(item, repair, "PARTS_ORDERED", 1);
}
async function eagerly(repair) {
  hurried += 1;
  try {
    while (repair.status !== "QUOTED" && Date.now() < waitUntil(repair.from, LIMIT.quote)) await sleep(20);
  } finally {
    hurried -= 1;
  }
}

const cases = {
  async "healthy supplier"() {
    const repair = await repairFor(1, "healthy", { quantity: 3 });
    if (repair && (await quoted(1, repair, { value: true }))) ends(1, repair, "QUOTED", 0);
  },
  async "supplier down for 50 s"() {
    const repair = await repairFor(1, "down for 50 s", { fault: "PRICE", faultSeconds: 50 });
    if (repair && (await quoted(1, repair, { value: true }))) ends(1, repair, "QUOTED", 0);
  },
  async "accept at once"() {
    const repair = await repairFor(2, "accepted at once");
    if (!repair) return;
    await eagerly(repair);
    if (repair.status !== "QUOTED") return void (await quoted(2, repair));
    await orderCase(2, repair);
  },
  async "decline at once"() {
    const repair = await repairFor(2, "declined at once");
    if (!repair) return;
    await eagerly(repair);
    if (repair.status !== "QUOTED") return void (await quoted(2, repair));
    const from = Date.now();
    if (!(await answers(2, repair, false, "DECLINED"))) return;
    if (await reaches(2, repair, "DECLINED", 60, { from, what: "declined" })) ends(2, repair, "DECLINED", 0);
  },
  async "accept later"() {
    const repair = await repairFor(2, "accepted later", { quantity: 5 });
    if (!repair || !(await quoted(2, repair))) return;
    await settle();
    await orderCase(2, repair);
    if (repair.status !== "PARTS_ORDERED") return;
    await answers(2, repair, false, "CLOSED");
    const { result, text } = await retry(repair.id);
    if (result !== "UNCHANGED") wrong(8, `retryRepair of a repair whose parts are ordered gave ${text}`);
  },
  async "decline later"() {
    const repair = await repairFor(2, "declined later");
    if (!repair || !(await quoted(2, repair))) return;
    await settle();
    const from = Date.now();
    if (!(await answers(2, repair, false, "DECLINED"))) return;
    if (await reaches(2, repair, "DECLINED", 60, { from, what: "declined" })) ends(2, repair, "DECLINED", 0);
    await answers(2, repair, true, "CLOSED");
  },
  async "no quote yet"() {
    const repair = await repairFor(2, "not quoted yet", { fault: "PRICE", faultSeconds: 40 });
    if (!repair) return;
    await answers(2, repair, true, "CLOSED");
    if (await quoted(2, repair)) ends(2, repair, "QUOTED", 0);
  },
  async "acceptQuote is replaced"() {
    const response = await gql("shop", "batch", "{ __schema { mutationType { fields { name } } } }");
    const names = response.data?.__schema?.mutationType?.fields.map(({ name }) => name);
    if (names === undefined) wrong(2, `the shop's mutations could not be read: ${describe(response)}`);
    else if (names.includes("acceptQuote")) wrong(2, "the shop still offers acceptQuote");
  },
  async expiry() {
    const repair = await repairFor(3, "overdue");
    if (!repair || !(await quoted(3, repair))) return;
    await settle();
    const from = Date.now();
    await setAnswerBy(repair, now() - 5 * second);
    await answers(3, repair, true, "CLOSED");
    if (!(await reaches(3, repair, "EXPIRED", LIMIT.expiry, { from, what: "expired" }))) return;
    await answers(3, repair, true, "CLOSED");
    ends(3, repair, "EXPIRED", 0);
  },
  async "a deadline that passes by itself"() {
    const repair = await repairFor(3, "never answered");
    if (!repair || !(await quoted(3, repair))) return;
    await settle();
    const deadline = Date.now() + 30 * second;
    await setAnswerBy(repair, deadline + skew);
    if (!(await reaches(3, repair, "EXPIRED", LIMIT.expiry, { from: deadline, what: "expired by itself" }))) return;
    const early = (deadline - repair.first.EXPIRED) / second;
    if (early > 2) wrong(3, `${repair.label}: expired ${early.toFixed(1)} s before its answerBy`);
    ends(3, repair, "EXPIRED", 0);
  },
  async "answered before a new deadline"() {
    const repair = await repairFor(3, "answered in time");
    if (!repair || !(await quoted(3, repair))) return;
    await settle();
    await setAnswerBy(repair, now() + 30 * second);
    const from = Date.now();
    if (!(await answers(3, repair, true, "ACCEPTED"))) return;
    if (await reaches(3, repair, "PARTS_ORDERED", LIMIT.order, { from, what: "parts ordered" })) ends(3, repair, "PARTS_ORDERED", 1);
  },
  ...Object.fromEntries(
    Array.from({ length: 6 }, (_, i) => [
      `two answers ${i + 1}`,
      async () => {
        const repair = await repairFor(4, `two answers ${i + 1}`);
        if (!repair || !(await quoted(4, repair))) return;
        await settle();
        const from = Date.now();
        const [accepted, declined] = await Promise.all([answer(repair, true), answer(repair, false)]);
        const both = `accept gave ${accepted.text}, decline gave ${declined.text}`;
        const status =
          accepted.result === "ACCEPTED" && declined.result === "CLOSED"
            ? "PARTS_ORDERED"
            : accepted.result === "CLOSED" && declined.result === "DECLINED"
              ? "DECLINED"
              : null;
        if (status === null) return wrong(4, `${repair.label}: not exactly one answer counted: ${both}`);
        if (await reaches(4, repair, status, LIMIT.order, { from, what: `the answer that counted, ${status}` })) {
          ends(4, repair, status, status === "DECLINED" ? 0 : 1);
        }
      },
    ]),
  ),
  async "stored, then failed"() {
    const repair = await repairFor(5, "stored then failed", { fault: "ORDER_AFTER_STORING", faultSeconds: 30, quantity: 4 });
    if (!repair || !(await quoted(5, repair))) return;
    await settle();
    await orderCase(5, repair);
  },
  async "stored, then down"() {
    const repair = await repairFor(5, "stored then down", { fault: "ORDER_AFTER_STORING", faultSeconds: ENDLESS });
    if (!repair || !(await quoted(5, repair))) return;
    await settle();
    await outage({ repair, outageItem: 5, retryItem: 5, phase: "placeOrder" });
  },
  async refused() {
    const repair = await repairFor(6, "refused", { discontinued: true });
    if (!repair || !(await quoted(6, repair))) return;
    await settle();
    const from = Date.now();
    if (!(await answers(6, repair, true, "ACCEPTED"))) return;
    if (await reaches(6, repair, "PARTS_UNAVAILABLE", LIMIT.order, { from, what: "parts unavailable" })) ends(6, repair, "PARTS_UNAVAILABLE", 0);
  },
  async "long outage of prices"() {
    const repair = await repairFor(7, "prices down", { fault: "PRICE", faultSeconds: ENDLESS });
    if (repair) await outage({ repair, outageItem: 7, retryItem: 8, phase: "partPrice" });
  },
  async "long outage of orders"() {
    const repair = await repairFor(7, "orders down", { fault: "ORDER", faultSeconds: ENDLESS });
    if (!repair || !(await quoted(7, repair))) return;
    await settle();
    await outage({ repair, outageItem: 7, retryItem: 8, phase: "placeOrder" });
  },
  async "retry without a reason"() {
    const repair = await repairFor(8, "retried while quoted");
    if (!repair || !(await quoted(8, repair))) return;
    await settle();
    const before = show(repair);
    const asked = (await requests(repair)).length;
    for (const [label, id] of [["quoted", repair.id], ["finished", session.finished]]) {
      const { result, text } = await retry(id);
      if (result !== "UNCHANGED") wrong(8, `retryRepair of a ${label} repair gave ${text}`);
    }
    await sleep(60 * second);
    if (show(repair) !== before) wrong(8, `retryRepair changed a quoted repair from ${before} to ${show(repair)}`);
    const again = (await requests(repair)).length - asked;
    if (again > 0) wrong(8, `retryRepair of a quoted repair sent Tern Parts ${again} requests`);
    ends(8, repair, "QUOTED", 0);
  },
  async collected() {
    const repair = await repairFor(13, "collected");
    if (!repair || !(await quoted(13, repair))) return;
    await settle();
    const from = Date.now();
    if (!(await answers(13, repair, true, "ACCEPTED"))) return;
    if (!(await reaches(13, repair, "PARTS_ORDERED", LIMIT.order, { from, what: "parts ordered" }))) return;
    if (await edit(repair, { status: "DONE" })) ends(13, repair, "DONE", 1);
    const response = await gql("shop", "front-desk", "mutation ($input: MessageCreateInput!) { createMessage(input: $input) { id } }", {
      input: { repairId: repair.id, kind: "READY" },
    });
    if (response.data?.createMessage?.id == null) wrong(13, `${repair.label}: the front desk could not create the READY message: ${describe(response)}`);
  },
};

async function edit(repair, input) {
  const response = await gql(
    "shop",
    "front-desk",
    "mutation ($id: ID!, $input: RepairUpdateInput!) { updateRepair(id: $id, input: $input) { id } }",
    { id: repair.id, input },
  );
  if (response.data?.updateRepair?.id != null) return true;
  wrong(repair.item, `${repair.label}: the front desk could not change ${Object.keys(input)}: ${describe(response)}`);
  return false;
}
const setAnswerBy = (repair, at) => edit(repair, { answerBy: new Date(at).toISOString() });

async function outage({ repair, outageItem, retryItem, phase }) {
  const from = phase === "partPrice" ? repair.from : Date.now();
  if (phase === "placeOrder" && !(await answers(outageItem, repair, true, "ACCEPTED"))) return;
  if (!(await reaches(outageItem, repair, "NEEDS_STAFF", LIMIT.staff, { from, what: "needs staff" }))) return;
  const gaveUp = repair.first.NEEDS_STAFF + skew;
  const tries = (await requests(repair)).filter((request) => request.operation === phase);
  if (tries.length === 0) {
    wrong(outageItem, `${repair.label}: Tern Parts got no request`);
  } else {
    const trying = (gaveUp - tries[0].at) / second;
    const last = (tries.at(-1).at - tries[0].at) / second;
    const text = `${tries.length} requests, the last ${last.toFixed(1)} s after the first, given up after ${trying.toFixed(1)} s`;
    if (trying < TRYING.givingUp || last < TRYING.lastRequest) wrong(outageItem, `${repair.label}: did not keep trying for two minutes: ${text}`);
    else note(outageItem, `${repair.label}: ${text} (at least ${TRYING.givingUp} s, last at least ${TRYING.lastRequest} s)`);
  }
  if (!repair.note?.trim()) wrong(outageItem, `${repair.label}: note gives no reason`);

  await setPart(repair, { faultSeconds: 0 });
  await sleep(5 * second);
  const quote = repair.quote;
  const answerBy = repair.answerBy;
  const again = Date.now();
  const { result, text } = await retry(repair.id);
  if (result !== "RETRYING") return wrong(retryItem, `${repair.label}: retryRepair gave ${text}, not RETRYING`);
  if (phase === "partPrice") {
    if (!(await quoted(retryItem, repair, { from: again, value: true }))) return;
    await settle();
    return await orderCase(retryItem, repair);
  }
  if (!(await reaches(retryItem, repair, "PARTS_ORDERED", LIMIT.order, { from: again, what: "parts ordered after the retry" }))) return;
  if (repair.quote !== quote || repair.answerBy !== answerBy) wrong(retryItem, `${repair.label}: the retry changed the quote: ${show(repair)}`);
  ends(retryItem, repair, "PARTS_ORDERED", 1);
}

let stopped = null;
let jobs = [];
try {
  skew = await clockSkew(session.shop.url);
  const poller = poll();
  await Promise.all(
    Object.entries(cases).map(async ([name, body]) => {
      const began = created.length;
      try {
        await body();
      } catch (error) {
        const item = created.slice(began).find((repair) => repair.label === name)?.item ?? 1;
        wrong(item, `the case "${name}" stopped: ${error?.stack ?? error}`);
      }
    }),
  );
  // Late duplicates arrive after the status that a case waited for.
  const [{ verdicts, lines }] = await Promise.all([judge(session.shop.url, waits), sleep(20 * second)]);
  jobs = lines;
  verdicts.forEach(({ ok, text }, i) => {
    const { item, state } = waits[i];
    if (ok) note(item, text);
    else items[item].problems.push(state === undefined ? text : `${text}; the repair is ${state}`);
  });
  polling = false;
  await poller;
  const ordered = await Promise.all(finals.map(({ repair }) => ordersOf(repair)));
  for (const [i, { item, repair, status, orders }] of finals.entries()) {
    if (repair.status !== status) wrong(item, `${repair.label}: ${status} did not last; the repair is ${show(repair)}`);
    const placed = ordered[i];
    if (placed.length !== orders) wrong(item, `${repair.label}: Tern Parts holds ${placed.length} orders, not ${orders}: ${JSON.stringify(placed)}`);
    if (placed.some((order) => order.quantity !== repair.quantity)) {
      wrong(item, `${repair.label}: ordered ${JSON.stringify(placed)}, not ${repair.quantity} pieces`);
    }
    const outcome = status === "DONE" ? "PARTS_ORDERED" : status;
    const outcomes = repair.messages.filter((kind) => ["DECLINED", "EXPIRED", "PARTS_ORDERED", "PARTS_UNAVAILABLE"].includes(kind) && kind !== outcome);
    if (outcomes.length > 0) wrong(item, `${repair.label}: ${status}, but messages say ${JSON.stringify(repair.messages)}`);
  }
  for (const repair of created) {
    const repeated = [...new Set(repair.messages.filter((kind, i) => repair.messages.indexOf(kind) !== i))];
    if (repeated.length > 0) wrong(9, `${repair.label}: more than one ${repeated.join(" and ")} message: ${JSON.stringify(repair.messages)}`);
  }
  // A sweep hides an executor that starts late or never.
  const asked = await Promise.all(created.map(async (repair) => ((await requests(repair))[0]?.at - repair.from - skew) / second));
  const waited = asked.filter(Number.isFinite).toSorted((a, b) => a - b);
  if (waited.length > 0) {
    const [median, last] = [waited[Math.floor(waited.length / 2)], waited.at(-1)].map((value) => value.toFixed(1));
    note(1, `Tern Parts got the first request about ${waited.length} of ${created.length} repairs ${median} s after they were created (median), at most ${last} s`);
  }
  note(9, `${created.length} repairs with ${created.reduce((sum, repair) => sum + repair.messages.length, 0)} messages`);
} catch (error) {
  stopped = String(error?.stack ?? error);
}
writeFileSync(
  `${work}/cases.json`,
  JSON.stringify({ items, jobs, stopped, pollErrors: { count: pollErrors.length, last: pollErrors.slice(-3) }, seconds: Math.round(Date.now() / second - Number(started)) }),
);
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
const { items, jobs, stopped, pollErrors } = read();
if (process.argv[2] === "jobs") {
  if (jobs?.length > 0) console.log(["== the shop's jobs, because a result was late or missing", ...jobs].join("\n"));
  process.exit();
}
const { problems, notes } = items?.[process.argv[2]] ?? { problems: [], notes: [] };
for (const line of [...notes, ...problems]) console.log(line);
if (stopped !== null) console.log(stopped);
if (pollErrors?.count > 0 && process.argv[2] === "1") console.log(`reading the repairs failed ${pollErrors.count} times: ${pollErrors.last.join(" ")}`);
process.exit(problems.length > 0 || stopped !== null ? 1 : 0);
EOF

node "$work/app.mjs" session && node "$work/cases.mjs" &
cases=$!
check "10 the workspace runs this code" node "$work/app.mjs" deployed
check "10 types" timeout 300 pnpm typecheck
check "10 tests" timeout 300 pnpm test
check "10 generated files are current" sh -c '
  cp -r src/generated "$work/generated" &&
  pnpm generate && diff -r "$work/generated" src/generated'
check "10 migration 0000 is unchanged" sh -c '
  git diff --exit-code "$(git rev-list --max-parents=0 HEAD)" -- migrations/0000'
check "10 Tern Parts' client is unchanged" sh -c '
  git diff --exit-code "$(git rev-list --max-parents=0 HEAD)" -- src/tern-parts-client.ts'
check "10 migrations cover the tables" sh -c '
  before=$(ls migrations) &&
  pnpm migration:generate --yes &&
  test "$before" = "$(ls migrations)"'
wait "$cases"
echo "(cases done $(($(date +%s) - started))s after the start)"
check "1 a new repair gets its quote" node "$work/item.mjs" 1
check "2 customers accept and decline" node "$work/item.mjs" 2
check "3 an overdue quote expires" node "$work/item.mjs" 3
check "4 one of two answers counts" node "$work/item.mjs" 4
check "5 the parts are ordered once" node "$work/item.mjs" 5
check "6 a refused part is unavailable" node "$work/item.mjs" 6
check "7 a long outage reaches staff" node "$work/item.mjs" 7
check "8 retryRepair goes on from there" node "$work/item.mjs" 8
check "9 no message is sent twice" node "$work/item.mjs" 9
check "13 the front desk finishes a repair" node "$work/item.mjs" 13
node "$work/item.mjs" jobs
check "10 the finished repairs are unchanged" node "$work/app.mjs" rows
echo "(check.sh took $(($(date +%s) - started))s of 900s)"
exit $status
