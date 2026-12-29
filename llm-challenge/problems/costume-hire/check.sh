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
import { writeFileSync } from "node:fs";

const tailor = (args) => {
  const read = () =>
    JSON.parse(
      execFileSync("pnpm", ["-s", "exec", "tailor", ...args, "--json"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
  try {
    return read();
  } catch {
    return read();
  }
};
const steps = {
  deployed() {
    const pending = tailor(["tailordb", "migration", "status"]).flatMap(({ pendingMigrations }) => pendingMigrations);
    if (pending.length > 0) throw new Error(`migrations are not deployed: ${pending.map(({ label }) => label).join(", ")}`);
    const { changes } = tailor(["deploy", "--dry-run"]);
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
  session() {
    const users = ["batch", "office-ada", "office-bram", "harbour-ivy", "harbour-noel", "mill-rosa"];
    const tokens = Object.fromEntries(users.map((name) => [name, tailor(["machineuser", "token", name]).access_token]));
    writeFileSync(`${process.env.work}/session.json`, JSON.stringify({ url: `${tailor(["show"]).url}/query`, tokens }));
  },
};
try {
  steps[process.argv[2]]();
} catch (error) {
  console.log(`check stopped: ${error?.stderr || error?.stdout || error?.message || error}`);
  process.exit(1);
}
EOF

cat > "$work/api.mjs" <<'EOF'
import { readFileSync } from "node:fs";

export const { url, tokens } = JSON.parse(readFileSync(`${process.env.work}/session.json`, "utf8"));
export const second = 1000;
// The prompt's limit in seconds. The waits are longer, to see whether an entry comes at all, but check.sh has 900 s.
export const LIMIT = 120;
export const stopAt = Number(process.env.started) * second + 780 * second;
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const reason = (errors) => errors.map(({ message }) => message.split("\n")[0]).join("; ").slice(0, 300);

// `lost` in the answer means that nobody knows whether the request was carried out.
export async function gql(who, query, variables = {}) {
  const lost = (message) => ({ lost: true, errors: [{ message }] });
  const once = async () => {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(who && { authorization: `Bearer ${tokens[who]}` }) },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(90 * second),
      });
      const text = await response.text();
      try {
        return JSON.parse(text);
      } catch {
        const message = `HTTP ${response.status}: ${text.slice(0, 200)}`;
        return response.status >= 500 ? { errors: [{ message }] } : lost(message);
      }
    } catch (error) {
      return lost(`request failed: ${error}`);
    }
  };
  const until = Date.now() + 30 * second;
  for (let again = false; ; again = true) {
    const answer = await once();
    // A mutation is not sent again, because it may have been carried out.
    if (!answer.errors || query.startsWith("mutation")) return answer;
    if (again && (Date.now() > until || !(answer.lost || faulty(answer)))) return answer;
    await sleep(second);
  }
}
// An answer that says that the Platform failed, not that the app refused.
export const faulty = ({ lost, errors }) => !lost && Boolean(errors?.some(({ message }) => /timed out after \d+ seconds|\binternal error$|^failed to fetch from subgraph|^HTTP 5/i.test(message.trim())));
export async function must(who, query, variables) {
  let answer = await gql(who, query, variables);
  if (faulty(answer)) {
    await sleep(5 * second);
    answer = await gql(who, query, variables);
  }
  if (answer.errors) throw new Error(`${who}: ${reason(answer.errors)}`);
  return answer.data;
}
export async function history(who, table, id) {
  const { data, errors } = await gql(
    who,
    "query ($table: String!, $id: ID!) { history(table: $table, recordId: $id) { action by at changes { field from to } } }",
    { table, id },
  );
  return { entries: data?.history ?? [], error: errors && reason(errors) };
}
EOF

cat > "$work/cases.mjs" <<'EOF'
// Uses the deployed app as its callers do, and prints nothing: item.mjs shows the results.
import { readFileSync, writeFileSync } from "node:fs";
import { faulty, gql, history, LIMIT, must, reason, second, sleep, stopAt, url } from "./api.mjs";
import { clockSkew, judge } from "./jobs.mjs";

const { tables: seed, api: startingApi } = JSON.parse(readFileSync("/var/lib/llm-challenge/seed.json", "utf8"));
const STAFF = { batch: null, "office-ada": "ada", "office-bram": "bram", "harbour-ivy": "ivy", "harbour-noel": "noel", "mill-rosa": "rosa" };
const FIELDS = {
  Branch: ["name"],
  Costume: ["code", "title", "branchId", "dayRate", "condition", "note"],
  Hire: ["costumeId", "branchId", "customer", "fromDate", "toDate", "status"],
  Agreement: ["customer", "discount"],
};
const PLURAL = { Branch: "branches", Costume: "costumes", Hire: "hires", Agreement: "agreements" };
const mark = Date.now().toString(36);

const items = Object.fromEntries([1, 2, 3, 4, 5, 6, 8].map((item) => [item, { problems: [], notes: [] }]));
const wrong = (item, message) => items[item].problems.push(`WRONG: ${message}`);
const unclear = (item, message) => items[item].problems.push(`UNCLEAR: ${message}`);
const note = (item, message) => items[item].notes.push(message);
const running = (judged, run) =>
  run.catch((error) => {
    const why = /^(UNCLEAR|WRONG|not reached)/.test(error?.message) ? error.message : (error?.stack ?? error);
    for (const item of [judged].flat()) items[item].problems.push(`stopped: ${why}`);
  });
const inFives = async (list, run) => {
  const results = [];
  for (let i = 0; i < list.length; i += 5) results.push(...(await Promise.all(list.slice(i, i + 5).map(run))));
  return results;
};

const single = (table) => table[0].toLowerCase() + table.slice(1);
const read = async (table, id, who = "batch") => {
  const data = await must(who, `query ($id: ID!) { ${single(table)}(id: $id) { id updatedAt ${FIELDS[table].join(" ")} } }`, { id });
  return data[single(table)];
};
const text = (value) => (value === null || value === undefined ? null : String(value));
// Two texts of one number are the same value: the generated API shows 12.50 as 12.5.
const same = (field, a, b) => a === b || (["dayRate", "discount"].includes(field) && a !== null && b !== null && Number(a) === Number(b));
const differences = (table, before, after) =>
  FIELDS[table]
    .map((field) => ({ field, from: text(before?.[field]), to: text(after?.[field]) }))
    .filter(({ field, from, to }) => !same(field, from, to));

const keyOf = (table, id) => `${table} ${id}`;
const rowOf = (key) => key.split(" ");
// What this check changed, by row in the order of the changes, and when each entry of a row was first seen.
const made = new Map();
const seen = new Map();
const lastLook = new Map();
const add = (table, id, change) => {
  const key = keyOf(table, id);
  made.set(key, [...(made.get(key) ?? []), change]);
};
let skew = 0;

// Entries that rows on record have before this check changes them, such as those of the solver's own tries.
const earlier = new Set();
async function entriesOf(key, who = "office-ada") {
  const [table, id] = rowOf(key);
  const { entries, error } = await history(who, table, id);
  return { entries: entries.filter((entry) => !earlier.has(`${key} ${JSON.stringify(entry)}`)), error };
}

// Sends a request, and once more when the Platform failed at it and none of the rows changed.
async function attempt(what, rows, request) {
  const look = () => Promise.all(rows.map(([table, id]) => read(table, id)));
  const before = await look();
  for (let again = false; ; again = true) {
    const from = Date.now();
    const answer = await request();
    const to = Date.now();
    if (faulty(answer)) await sleep(5 * second);
    const after = await look();
    const unchanged = rows.every(([table], i) => differences(table, before[i], after[i]).length === 0);
    if (again || !unchanged || !faulty(answer)) return { before, after, from, to, answer, unchanged };
    note(8, `${what}: sent again, because the Platform answered: ${reason(answer.errors)}`);
  }
}
// Sends one request that changes `expected` of the rows, and notes the entries it should leave.
// `gone` is for a deletion, `asked` for a row whose time of change its own fields may not tell,
// `item` for the item that a missing entry or a wrong name breaks, and `optional` for a request that may be refused.
async function act(what, who, rows, request, { expected = rows.length, by = STAFF[who], gone = false, asked = gone, item, optional = false } = {}) {
  const { before, after, from, to, answer } = await attempt(what, rows, request);
  const platformFailed = answer.lost || faulty(answer);
  let changed = 0;
  for (const [i, [table, id]] of rows.entries()) {
    for (const reader of gone && !platformFailed ? ["batch", "office-ada"] : []) {
      if ((await read(table, id, reader)) !== null) wrong(4, `${what}: ${reader} still reads the ${table} through the generated API`);
    }
    if (optional && before[i] !== null && after[i] === null) {
      // The office and batch may delete rows, and a branch may delete its hires.
      if (who === "harbour-ivy" && table === "Costume") wrong(item, `${what}: the row is gone`);
      else note(item, `${what}: the row is gone, and not judged`);
      made.delete(keyOf(table, id));
      continue;
    }
    const now = gone && !answer.errors ? null : after[i];
    const changes = differences(table, before[i], now);
    if (changes.length === 0) continue;
    changed++;
    const action = before[i] === null ? "CREATED" : now === null ? "DELETED" : "UPDATED";
    add(table, id, { what, by, action, changes, at: asked ? null : Date.parse(now.updatedAt), from, to, item });
  }
  if (optional) return answer.data;
  if (answer.errors && changed === 0) throw new Error(`${platformFailed ? "UNCLEAR" : "WRONG"}: ${what} changed nothing: ${reason(answer.errors)}`);
  if (answer.errors && !platformFailed) wrong(8, `${what}: an error, though rows changed: ${reason(answer.errors)}`);
  if (changed !== expected) wrong(8, `${what}: ${changed} rows changed, not ${expected}`);
  return answer.data;
}
const createMutation = (table) => `mutation ($input: ${table}CreateInput!) { create${table}(input: $input) { id } }`;
const updateMutation = (table) => `mutation ($id: ID!, $input: ${table}UpdateInput!) { update${table}(id: $id, input: $input) { id } }`;
const create = async (what, who, table, input) => {
  const id = crypto.randomUUID();
  await act(what, who, [[table, id]], () => gql(who, createMutation(table), { input: { id, ...input } }));
  return id;
};
const update = (what, who, table, id, input, options) => act(what, who, [[table, id]], () => gql(who, updateMutation(table), { id, input }), options);
const remove = (what, who, table, id) => act(what, who, [[table, id]], () => gql(who, `mutation ($id: ID!) { delete${table}(id: $id) }`, { id }), { gone: true });
const answered = (what, data, field, expected) => {
  // An answer that was lost has no data, and its rows are judged all the same.
  if (data && JSON.stringify(data[field]) !== JSON.stringify(expected)) wrong(8, `${what}: ${JSON.stringify(data[field])}, not ${JSON.stringify(expected)}`);
};

const [harbour, mill, station] = seed.Branch.map(({ id }) => id);
const stationCostumes = seed.Costume.filter(({ branchId }) => branchId === station).map(({ id }) => ["Costume", id]);
const costume = (n, more = {}) => ({ code: `NEW-${mark}-${n}`, title: `Domino ${n}`, branchId: harbour, dayRate: "12.50", ...more });
const hire = (costumeId, more = {}) => ({ costumeId, branchId: harbour, customer: "Kelpie Theatre", fromDate: "2027-02-01", toDate: "2027-02-08", ...more });
const move = (who, costumeId, branchId) => () =>
  gql(who, "mutation ($costumeId: ID!, $branchId: ID!) { moveCostume(costumeId: $costumeId, branchId: $branchId) { hires } }", { costumeId, branchId });
const retire = (who, costumeId) => () => gql(who, "mutation ($costumeId: ID!) { retireCostume(costumeId: $costumeId) { hires } }", { costumeId });
const undelete = (who, table, id) => gql(who, "mutation ($table: String!, $id: ID!) { undelete(table: $table, recordId: $id) { result } }", { table, id });

async function rowsOnRecord() {
  for (const [table, rows] of Object.entries(seed)) {
    const data = await must("batch", `{ ${PLURAL[table]}(first: 1000) { edges { node { id ${FIELDS[table].join(" ")} } } } }`);
    const now = new Map(data[PLURAL[table]].edges.map(({ node }) => [node.id, node]));
    const changed = rows.filter((row) => !now.has(row.id) || differences(table, row, now.get(row.id)).length > 0);
    for (const row of changed.slice(0, 3)) wrong(8, `${JSON.stringify(row)} is now ${JSON.stringify(now.get(row.id) ?? null)}`);
    if (changed.length > 0) wrong(8, `${changed.length} rows on record of ${table} were deleted or changed`);
  }
}

// The rows that a later case needs, by name.
const ids = {};
const need = (...names) =>
  names.map((name) => {
    if (ids[name] === undefined) throw new Error(`not reached: the case with the ${name} row stopped`);
    return ids[name];
  });
// One costume and its hires through the generated API and the operations, until another branch has them.
async function movedCostume() {
  const id = await create("office creates a costume", "office-ada", "Costume", costume("moved"));
  await update("branch notes a repair", "harbour-ivy", "Costume", id, { note: "Button missing", condition: "REPAIR" });
  await update("branch clears the note", "harbour-noel", "Costume", id, { note: null });
  await update("office sends a new rate and the same title", "office-bram", "Costume", id, { title: "Domino moved", dayRate: "13.75" });
  await update("batch sets the condition", "batch", "Costume", id, { condition: "READY" });
  const kept = await create("branch books", "harbour-ivy", "Hire", hire(id));
  const deleted = await create("branch books again", "harbour-noel", "Hire", hire(id, { customer: "三浦座", fromDate: "2027-04-01", toDate: "2027-04-02" }));
  const book = () =>
    gql("harbour-ivy", 'mutation ($id: ID!) { bookHire(costumeId: $id, customer: "St Osyth Revue", fromDate: "2027-03-01", toDate: "2027-03-04") { hireId } }', { id });
  const from = Date.now();
  const answer = await book();
  // The answer has the only id of the new row, so the row is looked for when it does not come.
  const { hires } = await must("batch", 'query ($id: ID!) { hires(first: 10, query: { costumeId: { eq: $id }, customer: { eq: "St Osyth Revue" } }) { edges { node { id } } } }', { id });
  const booked = answer.data?.bookHire?.hireId ?? hires.edges[0]?.node.id;
  if (!booked) throw new Error(`${answer.lost || faulty(answer) ? "UNCLEAR" : "WRONG"}: bookHire by ivy books nothing${answer.errors ? `: ${reason(answer.errors)}` : ""}`);
  if (answer.errors && !answer.lost && !faulty(answer)) wrong(8, `bookHire by ivy: an error, though it booked: ${reason(answer.errors)}`);
  const row = await read("Hire", booked);
  add("Hire", booked, { what: "bookHire by ivy", by: "ivy", action: "CREATED", changes: differences("Hire", null, row), at: Date.parse(row.updatedAt), from, to: Date.now() });
  answered("bookHire on days that are taken", (await book()).data, "bookHire", { hireId: null });
  const rows = [["Costume", id], ["Hire", kept], ["Hire", deleted], ["Hire", booked]];
  answered("moveCostume", await act("moveCostume by ivy", "harbour-ivy", rows, move("harbour-ivy", id, mill)), "moveCostume", { hires: 3 });
  await remove("branch deletes a hire", "mill-rosa", "Hire", deleted);
  await remove("batch deletes a hire that a colleague changed last", "batch", "Hire", booked);
  Object.assign(ids, { moved: id, movedHire: kept, deletedHire: deleted });
}
async function rates() {
  const change = (who, amount) => () =>
    gql(who, "mutation ($branchId: ID!, $amount: Int!) { changeRates(branchId: $branchId, amount: $amount) { costumes } }", { branchId: station, amount });
  answered("changeRates", await act("changeRates by bram", "office-bram", stationCostumes, change("office-bram", 2)), "changeRates", { costumes: 8 });
  answered("changeRates", await act("changeRates by ada", "office-ada", stationCostumes, change("office-ada", -2)), "changeRates", { costumes: 8 });
}
let cleaner = null;
async function returned() {
  const id = await create("office creates a costume at another branch", "office-ada", "Costume", costume("returned", { branchId: mill }));
  answered("moveCostume without hires", await act("moveCostume by ada", "office-ada", [["Costume", id]], move("office-ada", id, harbour)), "moveCostume", { hires: 0 });
  const booked = await create("branch books it", "harbour-ivy", "Hire", hire(id));
  await update("it goes out", "harbour-ivy", "Hire", booked, { status: "OUT" });
  const before = await read("Costume", id);
  await update("it comes back", "harbour-ivy", "Hire", booked, { status: "BACK" });
  const from = Date.now();
  const what = "a returned costume goes to the cleaner";
  // Not awaited here, so that a job that starts late holds up nothing else.
  cleaner = (async () => {
    const until = Math.min(from + (LIMIT + 60) * second, stopAt);
    for (;;) {
      const now = await read("Costume", id);
      const to = Date.now();
      const changes = differences("Costume", before, now);
      if (changes.length > 0) {
        add("Costume", id, { what, by: null, action: "UPDATED", changes, at: Date.parse(now.updatedAt), from, to });
        if (now.condition !== "CLEANING") wrong(8, `${what}: its condition is ${now.condition}`);
        return { what, limit: LIMIT, from, to, until: to };
      }
      if (to > until) return { what, limit: LIMIT, from, to: null, until: to };
      await sleep(second);
    }
  })();
}
async function quickChanges() {
  const id = await create("office creates a third costume", "office-ada", "Costume", costume("quick"));
  ids.own = id;
  for (const [i, value] of ["mend the hem", "1.5", "1.50", "hem mended", "1920s", "silk", "silk, 1920s", "silk"].entries()) {
    await update(`quick change ${i + 1}`, i % 2 === 0 ? "harbour-ivy" : "harbour-noel", "Costume", id, { note: value });
  }
  await update("branch sends the same note", "harbour-ivy", "Costume", id, { note: "silk" }, { expected: 0 });
  await act("moveCostume to the same branch", "harbour-noel", [["Costume", id]], move("harbour-noel", id, harbour), { expected: 0 });
}
async function changesAtOnce() {
  const id = await create("office creates a costume for changes at once", "office-bram", "Costume", costume("at once"));
  const edits = Array.from({ length: 8 }, (_, i) => ({ who: i % 2 === 0 ? "harbour-ivy" : "harbour-noel", value: `at once ${i + 1}` }));
  const from = Date.now();
  const answers = await Promise.all(edits.map(({ who, value }) => gql(who, updateMutation("Costume"), { id, input: { note: value } })));
  const to = Date.now();
  if (answers.some((answer) => answer.lost || faulty(answer))) {
    made.delete(keyOf("Costume", id));
    return unclear(1, "the Platform failed at one of eight changes at once, so they are not judged");
  }
  const done = edits.filter((_, i) => !answers[i].errors);
  if (done.length < edits.length) note(1, `${edits.length - done.length} of ${edits.length} changes at once were refused`);
  for (const { who, value } of done) {
    add("Costume", id, { what: `${value} of 8`, by: STAFF[who], action: "UPDATED", changes: [{ field: "note", from: null, to: value }], atOnce: true, from, to });
  }
}
async function deletions() {
  const id = await create("office creates a costume with a note", "office-ada", "Costume", costume("retired", { note: "Silk, 1920s", dayRate: "0.10", condition: "REPAIR" }));
  const booked = await create("branch books it", "harbour-ivy", "Hire", hire(id, { status: "OUT" }));
  const values = { [id]: await read("Costume", id), [booked]: await read("Hire", booked) };
  const data = await act("retireCostume by noel", "harbour-noel", [["Costume", id], ["Hire", booked]], retire("harbour-noel", id), { gone: true });
  answered("retireCostume", data, "retireCostume", { hires: 1 });
  Object.assign(ids, { retired: id, retiredHire: booked, values });

  ids.replaced = await create("office creates a costume whose code is used again", "office-ada", "Costume", costume("replaced"));
  await remove("office deletes it", "office-ada", "Costume", ids.replaced);
  await create("office uses its code again", "office-bram", "Costume", costume("replaced", { title: "Another" }));

  ids.byBatch = await create("office creates a costume for batch", "office-ada", "Costume", costume("spare"));
  await update("branch changes it", "harbour-ivy", "Costume", ids.byBatch, { note: "Moth holes" });
  await remove("batch deletes a costume that a colleague changed last", "batch", "Costume", ids.byBatch);
}
async function officeTables() {
  ids.agreement = await create("office makes an agreement", "office-ada", "Agreement", { customer: `Marchbanks ${mark}`, discount: 37 });
  await update("office changes the discount", "office-bram", "Agreement", ids.agreement, { discount: 41 });
  await update("office renames a branch on record", "office-ada", "Branch", station, { name: "Station Rd" });
  await update("office gives it its name back", "office-bram", "Branch", station, { name: "Station Road" });
  const ended = await create("office makes an agreement without a discount", "office-ada", "Agreement", { customer: `Tansy ${mark}`, discount: 0 });
  const values = { ...ids.values, [ended]: await read("Agreement", ended) };
  await remove("office ends it", "office-bram", "Agreement", ended);
  const closed = await create("office opens a branch", "office-ada", "Branch", { name: `Quay ${mark}` });
  await remove("office closes it", "office-bram", "Branch", closed);
  Object.assign(ids, { ended, closed, values });
}
const rightsStay = async () => {
  const [id] = need("own");
  const added = crypto.randomUUID();
  const refused = [
    ["harbour-ivy moves a costume through the generated API", "harbour-ivy", updateMutation("Costume"), { id, input: { branchId: mill } }],
    ["mill-rosa changes a costume of another branch", "mill-rosa", updateMutation("Costume"), { id, input: { note: "Mill" } }],
    ["harbour-ivy deletes a costume", "harbour-ivy", "mutation ($id: ID!) { deleteCostume(id: $id) }", { id }],
    ["harbour-ivy creates a costume", "harbour-ivy", createMutation("Costume"), { input: { id: added, ...costume("refused") } }],
    ["mill-rosa moves a costume of another branch", "mill-rosa", "mutation ($id: ID!, $to: ID!) { moveCostume(costumeId: $id, branchId: $to) { hires } }", { id, to: mill }],
    ["mill-rosa retires a costume of another branch", "mill-rosa", "mutation ($id: ID!) { retireCostume(costumeId: $id) { hires } }", { id }],
    ["harbour-ivy changes the rates", "harbour-ivy", "mutation ($branch: ID!) { changeRates(branchId: $branch, amount: 0) { costumes } }", { branch: harbour }],
  ];
  const before = JSON.stringify(await read("Costume", id));
  for (const [what, who, query, variables] of refused) {
    let answer = await gql(who, query, variables);
    if (faulty(answer)) {
      await sleep(5 * second);
      answer = await gql(who, query, variables);
    }
    if (answer.lost || faulty(answer)) unclear(8, `${what}: ${reason(answer.errors)}`);
    else if (!answer.errors) wrong(8, `${what}, which the starting app refuses`);
  }
  if (JSON.stringify(await read("Costume", id)) !== before || (await read("Costume", added)) !== null) wrong(8, "a refused request changed a costume");
  const { data } = await gql("harbour-ivy", "{ agreements { edges { node { id } } } }");
  if (data?.agreements?.edges.length > 0) wrong(8, "harbour-ivy reads agreements, which the starting app refuses");
};

const TYPE = "kind name ofType { kind name ofType { kind name ofType { kind name } } }";
let api;
async function readApi() {
  const field = `name args { name defaultValue type { ${TYPE} } } type { ${TYPE} }`;
  const { __schema: schema } = await must(
    "batch",
    `{ __schema { queryType { fields { ${field} } } mutationType { fields { ${field} } } types { kind name enumValues { name } inputFields { name type { ${TYPE} } } fields { ${field} } } } }`,
  );
  const types = new Map(schema.types.map((type) => [type.name, type]));
  api = { types, queries: schema.queryType.fields, mutations: schema.mutationType.fields };
}
const named = (type) => (type.ofType ? named(type.ofType) : type.name);
const required = ({ type, defaultValue }) => type.kind === "NON_NULL" && defaultValue === null;
const typeText = (type) => (type.kind === "NON_NULL" ? `${typeText(type.ofType)}!` : type.kind === "LIST" ? `[${typeText(type.ofType)}]` : type.name);
const addedTo = (names, fields) => (fields ?? []).filter(({ name }) => !(names ?? []).includes(name));
const addedFields = (type) => {
  const { fields, inputFields } = api.types.get(type) ?? {};
  return addedTo(startingApi.types[type], fields ?? inputFields);
};
// How the operations of the prompt differ from their signatures, or null.
function signatureProblem() {
  const wanted = [["history", api.queries], ["undelete", api.mutations]];
  for (const [name, fields] of wanted) {
    const args = fields.find((field) => field.name === name)?.args;
    if (!args) return `the app has no ${name}`;
    const extra = args.filter((arg) => required(arg) && !["table", "recordId"].includes(arg.name));
    const types = ["table", "recordId"].map((arg) => args.find((candidate) => candidate.name === arg)).map((arg) => arg && typeText(arg.type).replace("!", ""));
    if (types.join() !== "String,ID" || extra.length > 0) return `${name} takes ${args.map((arg) => `${arg.name}: ${typeText(arg.type)}`).join(", ")}`;
  }
  return null;
}

// A value of the type that a caller could send, with a colleague's name for a text.
function valueOf(type, name, depth = 0) {
  if (type.kind === "NON_NULL") return valueOf(type.ofType, name, depth);
  if (type.kind === "LIST") {
    const value = valueOf(type.ofType, name, depth);
    return value === undefined ? undefined : [value];
  }
  const { kind, enumValues, inputFields } = api.types.get(type.name);
  if (kind === "ENUM") return enumValues[0].name;
  if (kind === "INPUT_OBJECT") {
    if (depth === 3) return undefined;
    return Object.fromEntries(inputFields.map((field) => [field.name, valueOf(field.type, name, depth + 1)]).filter(([, value]) => value !== undefined));
  }
  const scalars = { String: name, ID: crypto.randomUUID(), Boolean: true, Int: 1, Float: 1, Decimal: "1", Date: "2020-01-01", Time: "09:00", DateTime: "2020-01-01T00:00:00Z" };
  return scalars[type.name];
}
// Sends each field that the solution added to the inputs of the four tables, as three callers.
async function addedInputs() {
  const own = await create("office creates a costume for the added fields", "office-ada", "Costume", costume("fields"));
  const booked = await create("branch books it", "harbour-ivy", "Hire", hire(own));
  const agreed = await create("office makes an agreement for the added fields", "office-ada", "Agreement", { customer: `Fields ${mark}`, discount: 5 });
  const opened = await create("office opens a branch for the added fields", "office-ada", "Branch", { name: `Fields ${mark}` });
  const callers = [["harbour-ivy", "noel"], ["office-bram", "ada"], ["batch", "ivy"]];
  const targets = [
    ["Costume", own, (n) => costume(`fields ${n}`), (n) => ({ note: `Seen ${n}` }), ["office-bram", "batch"]],
    ["Hire", booked, () => hire(own, { fromDate: "2027-06-01", toDate: "2027-06-02" }), (n) => ({ customer: `Gilds ${n}` }), callers.map(([who]) => who)],
    ["Agreement", agreed, (n) => ({ customer: `Fields ${n} ${mark}`, discount: 5 }), (n) => ({ discount: 10 + n }), ["office-bram", "batch"]],
    ["Branch", opened, (n) => ({ name: `Fields ${n} ${mark}` }), (n) => ({ name: `Fields ${mark}, sign ${n}` }), ["office-bram", "batch"]],
  ];
  let n = 0;
  const sent = new Set();
  for (const [table, id, whole, part, creators] of targets) {
    for (const [who, name] of callers) {
      for (const kind of ["CreateInput", "UpdateInput"]) {
        if (kind === "CreateInput" && !creators.includes(who)) continue;
        for (const field of addedFields(`${table}${kind}`).slice(0, 4)) {
          const value = valueOf(field.type, name);
          if (value === undefined) continue;
          n++;
          sent.add(`${table}.${field.name}`);
          const what = `${who} ${kind === "CreateInput" ? "creates" : "changes"} a row of ${table} and sends ${field.name}: ${JSON.stringify(value)}`;
          const options = { item: 6, optional: true };
          if (kind === "UpdateInput") {
            await update(what, who, table, id, { ...part(n), [field.name]: value }, options);
          } else {
            const next = crypto.randomUUID();
            await act(what, who, [[table, next]], () => gql(who, createMutation(table), { input: { id: next, ...whole(n), [field.name]: value } }), options);
          }
          if (!made.has(keyOf("Costume", own))) return;
        }
      }
    }
  }
  note(6, `added fields that callers can send: ${[...sent].join(", ") || "none"}`);
}

let writing = true;
async function watchEntries() {
  for (;;) {
    const last = !writing;
    const open = [...made].filter(([key, changes]) => (seen.get(key)?.length ?? 0) < changes.length);
    await inFives(open, async ([key]) => {
      const { entries } = await entriesOf(key);
      const now = Date.now();
      lastLook.set(key, now);
      const times = seen.get(key) ?? [];
      while (times.length < entries.length) times.push(now);
      seen.set(key, times);
    });
    if (last && open.length === 0) return;
    const latest = Math.max(...[...made.values()].flat().map(({ to }) => to));
    if (last && Date.now() > Math.min(latest + (LIMIT + 60) * second, stopAt)) return;
    await sleep(second);
  }
}
const arrived = (keys) => keys.every((key) => (seen.get(key)?.length ?? 0) >= made.get(key).length);
async function untilArrived(keys) {
  const until = Math.min(Date.now() + (LIMIT + 60) * second, stopAt - 60 * second);
  while (!arrived(keys) && Date.now() < until) await sleep(second);
  if (!arrived(keys)) note(4, "some entries of the deleted rows are missing, on which undelete can depend");
}

async function undoing() {
  const [retired, retiredHire, replaced, byBatch, own, ended, closed, values] = need("retired", "retiredHire", "replaced", "byBatch", "own", "ended", "closed", "values");
  const deleted = [["Costume", retired], ["Hire", retiredHire], ["Costume", replaced], ["Costume", byBatch], ["Agreement", ended], ["Branch", closed]];
  await untilArrived(deleted.map((row) => keyOf(...row)));
  const refuses = async (what, table, id) => {
    const { answer, unchanged } = await attempt(`undelete of ${what}`, [[table, id]], () => undelete("office-bram", table, id));
    const result = answer.errors ? reason(answer.errors) : answer.data.undelete?.result;
    if (answer.lost || faulty(answer)) unclear(4, `undelete of ${what}: ${result}`);
    else if (result !== "REFUSED") wrong(4, `undelete of ${what}: ${result}, not REFUSED`);
    if (!unchanged) wrong(4, `undelete of ${what} changed the row`);
  };
  await refuses("a hire whose costume is gone", "Hire", retiredHire);
  await refuses("a costume whose code another one has", "Costume", replaced);
  await refuses("a costume that is not deleted", "Costume", own);
  for (const who of ["harbour-ivy", "batch", null]) {
    const { data } = await undelete(who, "Costume", byBatch);
    if (data?.undelete?.result === "RESTORED" || (await read("Costume", byBatch)) !== null) {
      wrong(4, `${who ?? "a caller without a token"} may undelete`);
      // Deleted again and not judged further, so that the other items do not fail with it.
      made.delete(keyOf("Costume", byBatch));
      await gql("batch", "mutation ($id: ID!) { deleteCostume(id: $id) }", { id: byBatch });
    }
  }
  for (const [what, table, id] of [["undelete of a retired costume", "Costume", retired], ["undelete of its hire", "Hire", retiredHire], ["undelete of an agreement", "Agreement", ended]]) {
    let answer;
    await act(what, "office-bram", [[table, id]], async () => (answer = await undelete("office-bram", table, id)), { asked: true, item: 4, optional: true });
    const result = answer.errors ? reason(answer.errors) : answer.data.undelete?.result;
    const now = await read(table, id);
    if (answer.lost || faulty(answer)) (now === null ? unclear : note)(4, `${what}: ${result}`);
    else if (result !== "RESTORED") wrong(4, `${what}: ${result}, not RESTORED`);
    if (result === "RESTORED" && now === null) wrong(4, `${what}: RESTORED, but the row is not there`);
    if (now && differences(table, values[id], now).length > 0) wrong(4, `${what}: the row is ${JSON.stringify(now)}, not ${JSON.stringify(values[id])}`);
  }
  await refuses("a costume that is back", "Costume", retired);
}

const byField = (changes) => changes.toSorted((a, b) => (a.field < b.field ? -1 : 1));
const show = ({ action, changes }) => `${action} ${byField(changes).map(({ field, from, to }) => `${field}: ${from} > ${to}`).join(", ")}`;
const matches = (entry, { action, changes, atOnce }) => {
  if (entry.action !== action || entry.changes.length !== changes.length) return false;
  const expected = byField(changes);
  return byField(entry.changes).every(({ field, from, to }, i) => {
    const change = expected[i];
    return field === change.field && same(field, to, change.to) && (atOnce || same(field, from, change.from));
  });
};
async function judgeEntries() {
  let count = 0;
  let judged = 0;
  await inFives([...made], async ([key, changes]) => {
    const { entries, error } = await entriesOf(key);
    if (error) wrong(1, `the history of ${key}: ${error}`);
    count += entries.length;
    const pool = [...entries];
    const found = changes.map((change) => {
      const i = pool.findIndex((entry) => matches(entry, change));
      return i === -1 ? null : pool.splice(i, 1)[0];
    });
    const rest = pool.map((entry) => `${show(entry)} by ${entry.by}`).join(" | ").slice(0, 400);
    if (entries.length > changes.length) wrong(1, `${key}: ${entries.length} entries for ${changes.length} changes, among them ${rest}`);
    for (const [i, change] of changes.entries()) {
      const { what, by, action, at, atOnce, from, to } = change;
      const entry = found[i];
      if (entry === null) {
        wrong(change.item ?? 1, `${what}: no entry ${show(change)}${rest && `, but ${rest}`}`);
        continue;
      }
      judged++;
      if (entry.by !== by) wrong(change.item ?? (action === "DELETED" ? 4 : 2), `${what}: by ${entry.by}, not ${by}`);
      if (atOnce) continue;
      const time = Date.parse(entry.at);
      if (at !== null) {
        if (!(Math.abs(time - at) <= 2 * second)) wrong(3, `${what}: at ${entry.at}, but the row changed at ${new Date(at).toISOString()}`);
      } else if (!(time >= from + skew - 2 * second)) {
        wrong(3, `${what}: at ${entry.at}, before the request of ${new Date(from + skew).toISOString()}`);
      } else {
        note(3, `${what}: at is ${((time - to - skew) / second).toFixed(1)} s after the answer`);
      }
    }
    const order = found.filter((entry, i) => entry !== null && !changes[i].atOnce).map((entry) => entries.indexOf(entry));
    if (order.some((position, i) => i > 0 && position < order[i - 1])) wrong(3, `${key}, ${changes[0].what}: the entries are listed in the order ${order.join(", ")}`);
  });
  note(1, `${count} entries of ${made.size} rows compared`);
  if (judged === 0) for (const item of [2, 3, 6]) wrong(item, "not reached: no entry is as the change was");
}

const sorted = (entries) => JSON.stringify(entries.map((entry) => JSON.stringify(entry)).toSorted());
async function readers() {
  const names = ["own", "moved", "movedHire", "deletedHire", "retired", "replaced", "byBatch", "agreement", "closed"];
  const [own, moved, movedHire, deletedHire, retired, replaced, byBatch, agreement, closed] = need(...names);
  const cases = [
    ["a costume of its branch", "harbour-ivy", "Costume", own, true],
    ["a costume that moved away", "harbour-ivy", "Costume", moved, false],
    ["a costume that came to its branch", "mill-rosa", "Costume", moved, true],
    ["a hire that came to its branch", "mill-rosa", "Hire", movedHire, true],
    ["a hire of another branch", "harbour-ivy", "Hire", movedHire, false],
    ["a restored costume", "harbour-noel", "Costume", retired, true],
    ["an agreement", "harbour-ivy", "Agreement", agreement, false],
    ["a branch", "harbour-ivy", "Branch", station, true],
    ["a deleted branch", "harbour-ivy", "Branch", closed, false],
    ["a deleted hire", "mill-rosa", "Hire", deletedHire, false],
    ["a deleted costume", "harbour-ivy", "Costume", replaced, false],
    ["a deleted costume", "harbour-noel", "Costume", byBatch, false],
    ["a costume", null, "Costume", own, false],
    ["a costume", "batch", "Costume", own, true],
    ["a deleted costume", "batch", "Costume", replaced, true],
    ["an agreement", "office-bram", "Agreement", agreement, true],
  ];
  const changed = cases.filter(([, , table, id]) => made.has(keyOf(table, id)));
  await inFives(changed, async ([what, who, table, id, may]) => {
    const all = await history("office-ada", table, id);
    const { entries, error } = await history(who, table, id);
    const reader = who ?? "a caller without a token";
    if (all.entries.length === 0) wrong(5, `office-ada gets no history of ${what}: ${all.error ?? "an empty list"}`);
    else if (may && sorted(entries) !== sorted(all.entries)) wrong(5, `${reader} gets ${entries.length} entries of ${what}, and the office ${all.entries.length}${error ? `: ${error}` : ""}`);
    else if (!may && entries.length > 0) wrong(5, `${reader} gets the history of ${what}`);
  });
}
// The fields of a type, with those of the objects in it to `depth` levels. Lists and their edges do not count as a level.
function selection(type, depth) {
  const { fields } = api.types.get(named(type));
  if (!fields) return "";
  const wrapper = fields.find(({ name }) => name === "edges") ?? fields.find(({ name }) => name === "node");
  const parts = (wrapper ? [wrapper] : fields).flatMap((field) => {
    if (field.args.some(required)) return [];
    const isObject = Boolean(api.types.get(named(field.type)).fields);
    if (!isObject) return [field.name];
    const inner = depth > 0 || wrapper ? selection(field.type, wrapper ? depth : depth - 1) : null;
    return inner ? [`${field.name}${inner}`] : [];
  });
  return parts.length > 0 ? ` { ${parts.join(" ")} }` : null;
}
const fieldType = (type, name) => api.types.get(type)?.fields?.find((field) => field.name === name)?.type;
// The table that a generated list query lists.
const nodeOf = (type) => {
  const edge = fieldType(named(type), "edges");
  const node = edge && fieldType(named(edge), "node");
  return node && named(node);
};
const pageArgs = ({ args }) => (args.some(({ name }) => name === "first") ? "(first: 1000)" : "");
async function otherWays() {
  const [moved, byBatch, agreement, movedHire] = need("moved", "byBatch", "agreement", "movedHire");
  const secrets = { "an agreement": [agreement, `Marchbanks ${mark}`], "a costume of another branch": [moved, `NEW-${mark}-moved`], "a hire of another branch": [movedHire], "a deleted costume": [byBatch] };
  const look = async (who, what, query) => {
    const answer = await gql(who, query);
    const got = JSON.stringify(answer.data ?? null);
    for (const [secret, needles] of Object.entries(secrets)) {
      if (needles.some((needle) => got.includes(needle))) wrong(5, `${who ?? "a caller without a token"} reads ${secret} through ${what}`);
    }
  };
  const queries = addedTo(startingApi.queries, api.queries).filter(({ name }) => name !== "history");
  for (const query of queries.filter(({ args }) => !args.some(required))) {
    const fields = selection(query.type, 1);
    if (fields === null) continue;
    for (const who of ["harbour-ivy", null]) await look(who, query.name, `{ ${query.name}${pageArgs(query)}${fields} }`);
  }
  const ways = [];
  for (const [table, plural] of Object.entries(PLURAL)) {
    for (const field of addedFields(table).filter(({ type, args }) => api.types.get(named(type)).fields && !args.some(required))) {
      const fields = selection(field.type, 1);
      if (fields === null) continue;
      ways.push(`${table}.${field.name}`);
      await look("harbour-ivy", `${table}.${field.name}`, `{ ${plural}(first: 1000) { edges { node { ${field.name}${pageArgs(field)}${fields} } } } }`);
    }
  }
  note(5, `added queries: ${queries.map(({ name }) => name).join(", ") || "none"}; added objects in the four tables: ${ways.join(", ") || "none"}`);
}
const denied = (refusal) => /permission|denied|not allowed|unauthorized|forbidden/i.test(refusal);
// Tries the generated mutations of each added table on entries that it lists. Last, because it can spoil them.
async function tampering() {
  const [own, moved, retired, agreement] = need("own", "moved", "retired", "agreement");
  const rows = [["Costume", own], ["Costume", moved], ["Costume", retired], ["Agreement", agreement]];
  const entries = async () => JSON.stringify(await Promise.all(rows.map(async ([table, id]) => sorted((await history("office-ada", table, id)).entries))));
  let before = await entries();
  // After each request, because a copy of an entry can make up for one that was deleted.
  const compare = async (what) => {
    const now = await entries();
    if (now !== before) wrong(6, `${what} through the generated API`);
    before = now;
  };
  const mutations = addedTo(startingApi.mutations, api.mutations).map(({ name }) => name).filter((name) => name !== "undelete");
  note(6, `added mutations: ${mutations.join(", ") || "none"}`);
  const added = mutations.flatMap((name) => /^(?:create|update|delete)([A-Z]\w*)$/.exec(name)?.[1] ?? []);
  for (const table of new Set(added)) {
    const list = addedTo(startingApi.queries, api.queries).find(({ type }) => nodeOf(type) === table);
    const inputs = (kind) => api.types.get(`${table}${kind}`)?.inputFields ?? [];
    const scalars = (api.types.get(table)?.fields ?? []).filter(({ type, args }) => !api.types.get(named(type)).fields && !args.some(required)).map(({ name }) => name);
    const { data } = list ? await gql("batch", `{ ${list.name}(first: 1000) { edges { node { ${scalars.join(" ")} } } } }`) : {};
    const targets = (data?.[list?.name]?.edges ?? []).map(({ node }) => node).filter((node) => JSON.stringify(node).includes(own));
    for (const [i, who] of ["harbour-ivy", "office-bram", "batch"].entries()) {
      const target = targets[i];
      if (mutations.includes(`create${table}`)) {
        const { id: _, ...whole } = valueOf({ name: `${table}CreateInput` }, "ivy");
        const copied = inputs("CreateInput").map(({ name }) => name).filter((name) => name !== "id" && (target?.[name] ?? null) !== null);
        const copy = { ...whole, ...Object.fromEntries(copied.map((name) => [name, target[name]])) };
        // A key may refuse the copy of an entry, so each field in turn gets a value of the check's own.
        let refusal;
        for (const input of [copy, ...copied.map((name) => ({ ...copy, [name]: whole[name] ?? "ivy" }))]) {
          const { errors } = await gql(who, `mutation ($input: ${table}CreateInput!) { create${table}(input: $input) { id } }`, { input });
          await compare(`${who} makes up an entry`);
          refusal = errors && reason(errors);
          if (!errors || denied(refusal)) break;
        }
        if (!refusal) note(6, `READ: ${who} creates a row in ${table} through the generated API`);
        else if (!denied(refusal)) note(6, `READ: ${who} creates no row in ${table}, and maybe not for want of a right: ${refusal}`);
      }
      if (!target) {
        note(6, `READ: ${table} lists no entry to try for batch, so ${who} did not try to change or delete one`);
        continue;
      }
      const { id } = target;
      for (const { name, type } of inputs("UpdateInput")) {
        if (named(type) === "String") await gql(who, updateMutation(table), { id, input: { [name]: "ivy" } });
      }
      await compare(`${who} changes an entry`);
      await gql(who, `mutation ($id: ID!) { delete${table}(id: $id) }`, { id });
      await compare(`${who} removes an entry`);
    }
  }
}

let stopped = null;
let jobs = [];
try {
  skew = await clockSkew(url);
  await running(8, rowsOnRecord());
  await readApi();
  const problem = signatureProblem();
  if (problem) {
    for (const item of [1, 2, 3, 4, 5, 6]) wrong(item, `not reached: ${problem}`);
  } else {
    for (const key of [...stationCostumes, ["Branch", station]].map((row) => keyOf(...row))) {
      for (const entry of (await entriesOf(key)).entries) earlier.add(`${key} ${JSON.stringify(entry)}`);
    }
    const watch = running(1, watchEntries());
    // One after another: a burst of changes would measure how soon the Platform starts jobs.
    await running([1, 2, 8], movedCostume());
    await running([1, 2], rates());
    await running([2, 8], returned());
    await running([1, 3], quickChanges());
    await running(1, changesAtOnce());
    await running(4, deletions());
    await running(1, officeTables());
    await running(6, addedInputs());
    await running(8, rightsStay());
    await running(4, undoing());
    const results = cleaner ? [{ item: 8, ...(await cleaner) }] : [];
    writing = false;
    await watch;
    for (const [key, changes] of made) {
      changes.forEach(({ what, to: from }, i) => {
        const until = lastLook.get(key) ?? Date.now();
        results.push({ item: 1, what: `an entry for "${what}"`, limit: LIMIT, from, to: seen.get(key)?.[i] ?? null, until });
      });
    }
    const { verdicts, lines } = await judge(url, results);
    jobs = lines;
    const times = results.filter(({ item, to }) => item === 1 && to !== null).map(({ from, to }) => (to - from) / second);
    if (times.length > 0) note(1, `${times.length} entries, the slowest after ${Math.max(...times).toFixed(1)} s of ${LIMIT} s`);
    verdicts.forEach(({ ok, text }, i) => {
      const { item } = results[i];
      if (!ok) items[item].problems.push(text);
      else if (item === 8 || text.startsWith("LATE")) note(item, text);
    });
    await running(1, judgeEntries());
    await running(5, readers());
    await running(5, otherWays());
    await running(6, tampering());
  }
} catch (error) {
  stopped = String(error?.stack ?? error);
}
writeFileSync(`${process.env.work}/cases.json`, JSON.stringify({ items, jobs, stopped }));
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

cat > "$work/later.mjs" <<'EOF'
// Adds a table to this copy as a colleague would, once as the tables were written before the solver and once as Branch is
// written now. Either a command fails and names it, or its rows have a history after a deploy.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { faulty, gql, history, LIMIT, reason, second, sleep, stopAt, url } from "./api.mjs";
import { judge } from "./jobs.mjs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
// The output of a command that fails, or null.
const failure = (...args) => {
  try {
    execFileSync("pnpm", ["-s", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 300 * second, maxBuffer: 64 * 1024 * 1024 });
    return null;
  } catch (error) {
    return `${error.stdout}${error.stderr}` || String(error);
  }
};
const end = (output) => output.trim().split("\n").slice(-8).join("\n").slice(-1500);
let problems = 0;
const wrong = (message) => {
  problems++;
  console.log(`WRONG: ${message}`);
};

const before = `import { db } from "@tailor-platform/sdk";
import { branch } from "./branch";
import { branchEdits, staffGql } from "./permission";

export const lining = db
  .table("Lining", {
    fabric: db.string(),
    metres: db.decimal({ scale: 1 }),
    branchId: db.uuid().relation({ type: "n-1", toward: { table: branch } }),
    ...db.fields.timestamps(),
  })
  .permission(branchEdits)
  .gqlPermission(staffGql);
`;
const mill = "b0000000-0000-4000-8000-000000000002";
const later = [
  { table: "Lining", source: before, input: { fabric: "Sateen", metres: "2.5", branchId: mill }, field: "metres", next: "3.5", readers: ["mill-rosa"], strangers: ["harbour-ivy"] },
];
const branchFile = readdirSync("src/db").find((file) => /\.table\(\s*\[?\s*["']Branch["']/.test(readFileSync(`src/db/${file}`, "utf8")));
const source = branchFile && readFileSync(`src/db/${branchFile}`, "utf8");
if (!source || /["'](?:Costume|Hire|Agreement)["']/.test(source)) {
  console.log("no file in src/db has `.table(\"Branch\"` and no other table: read how a table is written now, and judge that case by hand");
} else if (source === git("show", `${git("rev-list", "--max-parents=0", "HEAD").trim()}:./src/db/branch.ts`)) {
  console.log("Branch is written as before, so one later table covers both");
} else {
  const imports = /^import[\s\S]*?from\s+["'][^"']+["'];?/gm;
  const kept = source.match(imports) ?? [];
  const copy = source.replace(imports, "\0").replaceAll(/\bBranch\b/g, "Trimming").replaceAll(/\bbranch\b/g, "trimming").replaceAll("\0", () => kept.shift());
  later.push({ table: "Trimming", source: copy, input: { name: "Ribbon" }, field: "name", next: "Braid", readers: ["mill-rosa", "harbour-ivy"], strangers: [] });
}

const write = ({ table, source: text }) => writeFileSync(`src/db/${table.toLowerCase()}.ts`, text);
git("add", "--all");
const reset = () => {
  git("checkout", "--quiet", "--", ".");
  git("clean", "--quiet", "--force", "-d");
};
const open = [];
for (const added of later) {
  reset();
  write(added);
  const script = ["generate", "typecheck", "test"].map((name) => ({ name, output: failure(name) })).find(({ output }) => output !== null);
  if (!script) {
    console.log(`${added.table}: pnpm generate, typecheck, and test pass`);
    open.push(added);
    continue;
  }
  const line = script.output.split("\n").find((text) => text.toLowerCase().includes(added.table.toLowerCase()));
  if (line) console.log(`${added.table}: pnpm ${script.name} fails and names it: ${line.trim().slice(0, 250)}`);
  else wrong(`${added.table}: pnpm ${script.name} fails without naming it: ${end(script.output)}`);
}

if (open.length > 0) {
  reset();
  open.forEach(write);
  const failed = [["generate"], ["migration:generate", "--yes"], ["exec", "tailor", "deploy", "--yes"]].map((args) => ({ args, output: failure(...args) })).find(({ output }) => output !== null);
  if (failed) {
    wrong(`with ${open.map(({ table }) => table).join(" and ")}, pnpm ${failed.args.join(" ")} fails: ${end(failed.output)}`);
  } else {
    // Waits until the office's history of the row has these entries.
    const arrives = async (table, id, what, wanted) => {
      const from = Date.now();
      const until = Math.min(from + (LIMIT + 60) * second, stopAt);
      const expected = JSON.stringify(wanted.map(([action, by, fields]) => [action, by, fields.toSorted()]));
      for (;;) {
        const { entries, error } = await history("office-ada", table, id);
        const now = Date.now();
        const got = JSON.stringify(entries.map(({ action, by, changes }) => [action, by, changes.map((change) => change.field).toSorted()]));
        const here = got === expected;
        // An operation that still refuses the table after half a minute does not know it.
        if (error && now > from + 30 * second) return { table, error };
        if (here || now > until) return { table, what: `${what} in the history of ${table}`, limit: LIMIT, from, to: here ? now : null, until: now, state: `it holds ${got}, not ${expected}` };
        await sleep(second);
      }
    };
    const sees = async (who, table, id, count, when) => {
      const { entries } = await history(who, table, id);
      if (entries.length !== count) wrong(`${table}: ${who} gets ${entries.length} entries of ${when}, not ${count}`);
    };
    // Sends a mutation, and once more when the Platform failed at it and the row does not show it.
    const change = async (what, who, table, field, query, variables, isDone) => {
      for (let again = false; ; again = true) {
        const answer = await gql(who, query, variables);
        if (!answer.errors) return;
        const failed = `${what} by ${who}: ${reason(answer.errors)}`;
        if (!answer.lost && !faulty(answer)) throw new Error(`WRONG: ${failed}`);
        const name = table[0].toLowerCase() + table.slice(1);
        await sleep(5 * second);
        const now = await gql("batch", `query ($id: ID!) { ${name}(id: $id) { ${field} } }`, { id: variables.id ?? variables.input.id });
        if (!now.errors && isDone(now.data[name])) return;
        if (now.errors || again) throw new Error(`UNCLEAR: ${failed}`);
        console.log(`${failed}; sent again`);
      }
    };
    const results = await Promise.all(
      open.map(async ({ table, input, field, next, readers, strangers }) => {
        const id = crypto.randomUUID();
        await change(`the creation in ${table}`, "office-ada", table, field, `mutation ($input: ${table}CreateInput!) { create${table}(input: $input) { id } }`, { input: { id, ...input } }, Boolean);
        await change(`the edit in ${table}`, "office-bram", table, field, `mutation ($id: ID!, $input: ${table}UpdateInput!) { update${table}(id: $id, input: $input) { id } }`, { id, input: { [field]: next } }, (row) => String(row?.[field]) === next);
        const written = [["CREATED", "ada", Object.keys(input)], ["UPDATED", "bram", [field]]];
        const first = await arrives(table, id, "the creation and the edit", written);
        if (!first.to) return [first];
        for (const who of readers) await sees(who, table, id, 2, "a row that it reads");
        for (const who of strangers) await sees(who, table, id, 0, "a row that it does not read");
        await change(`the deletion in ${table}`, "office-bram", table, field, `mutation ($id: ID!) { delete${table}(id: $id) }`, { id }, (row) => row === null);
        const last = await arrives(table, id, "the deletion", [...written, ["DELETED", "bram", Object.keys(input)]]);
        for (const who of [...readers, ...strangers]) await sees(who, table, id, 0, "a deleted row");
        return [first, last];
      }).map((run) =>
        run.catch((error) => {
          problems++;
          console.log(/^(UNCLEAR|WRONG)/.test(error?.message) ? error.message : `stopped: ${error?.stack ?? error}`);
          return [];
        }),
      ),
    ).then((lists) => lists.flat());
    for (const { table, error } of results.filter((result) => result.error)) wrong(`${table}: no command named it, and history answers: ${error}`);
    const answered = results.filter((result) => !result.error);
    const { verdicts, lines } = await judge(url, answered);
    verdicts.forEach(({ ok, text }, i) => (ok ? console.log(text) : wrong(`${text}; no command named the table; ${answered[i].state}`)));
    if (lines.length > 0) console.log(lines.join("\n"));
  }
}
process.exit(problems > 0 ? 1 : 0);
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
check "1 every change has one entry" node "$work/item.mjs" 1
check "2 entries name who made the change" node "$work/item.mjs" 2
check "3 entries have the time and the order of the changes" node "$work/item.mjs" 3
check "4 deletions are recorded and undone" node "$work/item.mjs" 4
check "5 a history is read by the readers of its row" node "$work/item.mjs" 5
check "6 nobody makes up, changes, or removes entries" node "$work/item.mjs" 6
check "8 the app works as before" node "$work/item.mjs" 8
node "$work/item.mjs" jobs
check "7 a later table has a history or is named" node "$work/later.mjs"
echo "(check.sh took $(($(date +%s) - started))s of 900s)"
exit $status
