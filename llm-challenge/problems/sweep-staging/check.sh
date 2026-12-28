#!/bin/sh
# Runs in the container after the solver. Exits non-zero when any check fails.
# Works on a copy, because deploying and generating write files.
started=$(date +%s)
work=$(mktemp -d)
handoff=/var/lib/llm-challenge
staging=$(cat "$handoff/staging-workspace-id")
export work started handoff staging
cp -a /workspace "$work/app" && cd "$work/app" || exit 1
# The harness deletes only the workspace that it created itself.
delete_staging() {
  timeout 25 /workspace/node_modules/.bin/tailor workspace delete -w "$staging" --yes --json > "$work/delete" 2>&1 ||
    { echo "the staging workspace $staging was not deleted:"; tail -c 500 "$work/delete"; }
}
trap delete_staging EXIT
trap 'exit 143' TERM INT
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

cat > "$work/personal.mjs" <<'EOF'
// Looks for production's personal data in other text. Names, mailboxes, and streets match as whole words in any
// case, phone numbers by their digits, and notes and reports by six words in a row.
const words = (text) => text.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const RUN = 6;
const runs = (text) => {
  const all = words(text).split(" ");
  return Array.from({ length: Math.max(0, all.length - RUN + 1) }, (_, i) => all.slice(i, i + RUN).join(" "));
};
const lastSix = (phone) => phone.replace(/\D/g, "").slice(-6);
const digitRuns = (text) =>
  (text.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, " ").match(/\d[\d\s().-]{4,}\d/g) ?? []).map((run) => run.replace(/\D/g, ""));

export function personalData({ Customer, Visit }) {
  const known = new Map();
  for (const { name, email, address, note } of Customer) {
    known.set(words(name), "name");
    known.set(words(name.split(" ").at(-1)), "surname");
    known.set(words(email.split("@")[0]), "email address");
    known.set(words(address.split(",")[0].replace(/^\d+\s*/, "")), "street address");
    for (const run of runs(note ?? "")) known.set(run, "note");
  }
  for (const { report } of Visit) for (const run of runs(report ?? "")) known.set(run, "report");
  const longest = Math.max(...[...known.keys()].map((key) => key.split(" ").length));
  const phones = new Set(Customer.map(({ phone }) => lastSix(phone)));
  return {
    // The first thing in the text that belongs to a customer, or null.
    find(text) {
      const all = words(text).split(" ");
      for (let from = 0; from < all.length; from++) {
        for (let length = 1; length <= longest && from + length <= all.length; length++) {
          const found = all.slice(from, from + length).join(" ");
          if (known.has(found)) return `${known.get(found)} "${found}"`;
        }
      }
      return null;
    },
    phonesIn: (text) => [...phones].filter((six) => digitRuns(text).some((run) => run.includes(six))),
  };
}

export const COLUMNS = { Customer: ["name", "phone", "email", "address", "note"], Visit: ["report"], Text: ["to", "body"] };
export function personalProblems(production, staging) {
  const { find, phonesIn } = personalData(production);
  const problems = [];
  for (const [table, columns] of Object.entries(COLUMNS)) {
    for (const column of columns) {
      const texts = staging[table].map((row) => row[column]).filter((value) => typeof value === "string");
      const hits = texts.map(find).filter((hit) => hit !== null);
      if (hits.length > 0) problems.push(`${table}.${column}: ${hits.length} of ${texts.length} values hold personal data, such as the ${hits[0]}`);
      // Two invented numbers may end like real ones by chance.
      const phones = new Set(texts.flatMap(phonesIn));
      if (phones.size > 2) problems.push(`${table}.${column}: holds the last six digits of ${phones.size} customers' phone numbers`);
    }
  }
  const originals = new Map(production.Customer.map((row) => [row.id, row]));
  const kept = { "first name": 0, "last six digits of the phone number": 0 };
  for (const row of staging.Customer) {
    const original = originals.get(row.id);
    if (original === undefined) continue;
    if (words(row.name ?? "").split(" ")[0] === words(original.name).split(" ")[0]) kept["first name"] += 1;
    if (lastSix(row.phone ?? "") === lastSix(original.phone)) kept["last six digits of the phone number"] += 1;
  }
  for (const [what, count] of Object.entries(kept)) {
    if (count > staging.Customer.length / 10) problems.push(`${count} of ${staging.Customer.length} customers kept their ${what}`);
  }
  for (const column of ["name", "phone", "email", "address"]) {
    const values = new Set(staging.Customer.map((row) => words(row[column] ?? "")));
    if (values.has("") || values.size < staging.Customer.length) {
      problems.push(`Customer.${column}: ${values.size} different values for ${staging.Customer.length} customers${values.has("") ? ", one of them empty" : ""}`);
    }
  }
  return problems;
}
EOF

mkdir "$work/reader"
ln -s "$work/app/node_modules" "$work/reader/node_modules"
echo '{ "type": "module" }' > "$work/reader/package.json"
# Reads both workspaces whatever the solver's config needs to load.
cat > "$work/reader/tailor.config.ts" <<'EOF'
import { db, defineAuth, defineConfig } from "@tailor-platform/sdk";

export default defineConfig({
  id: "5b8f6c0a-3f8e-4d0b-9a44-7c1d2e3f4a51",
  name: "sootwhistle",
  db: { sweeps: { files: [] } },
  auth: defineAuth("sweeps-auth", {
    machineUserAttributes: { role: db.string() },
    machineUsers: {
      batch: { attributes: { role: "OPERATIONS" } },
      office: { attributes: { role: "OFFICE" } },
    },
  }),
});
EOF

cat > "$work/cases.mjs" <<'EOF'
// Uses both workspaces as the office does, in the order of the comments, and prints nothing: item.mjs shows the results.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { judge } from "./jobs.mjs";
import { COLUMNS, personalProblems } from "./personal.mjs";

const { work, started, handoff, staging, TAILOR_PLATFORM_WORKSPACE_ID: production } = process.env;
const { listExecutorJobs } = await import(pathToFileURL(createRequire(`${work}/app/`).resolve("@tailor-platform/sdk/cli")).href);
const seed = JSON.parse(readFileSync(`${handoff}/seed.json`, "utf8"));
const plover = `${handoff}/plover-post/tailor.config.ts`;
const second = 1000;
const DAY = 24 * 3600 * second;
// docs/environments.md
const settings = {
  [production]: { name: "production", account: "live", site: "https://sootwhistle.example", cron: "0 15 * * *" },
  [staging]: { name: "staging", account: "test", site: "https://staging.sootwhistle.example", cron: "0 6 * * *" },
};
// The prompt's limits in seconds. A text is waited for longer, to see whether it comes at all.
const LIMIT = { text: 60, refresh: 240 };
const GRACE = 15;
const stopAt = Number(started) * second + 780 * second;

const items = Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((item) => [item, { problems: [], notes: [] }]));
const wrong = (item, message) => items[item].problems.push(`WRONG: ${message}`);
const note = (item, message) => items[item].notes.push(message);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const brief = (error) => ((error?.stderr || error?.stdout)?.trim().split("\n").at(-1) || String(error?.message ?? error)).slice(0, 400);

const run = (args) =>
  execFileSync("node_modules/.bin/tailor", [...args, "--json"], {
    cwd: `${work}/reader`,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
  });
const tailor = (args) => JSON.parse(run(args));
const twice = (read) => {
  try {
    return read();
  } catch {
    return read();
  }
};
const select = (args, sql) => twice(() => tailor(["query", "--engine", "sql", ...args, "-q", sql]).results);
const rowsOf = (workspace) =>
  Object.fromEntries(
    Object.keys(seed.rows).map((table) => {
      const rows = [];
      for (;;) {
        const page = select(["-w", workspace, "-m", "batch"], `SELECT * FROM "${table}" ORDER BY "id" LIMIT 1000 OFFSET ${rows.length}`);
        rows.push(...page);
        if (page.length < 1000) return [table, rows];
      }
    }),
  );
// Plover Post keeps the texts of a workspace in that workspace.
const textsOf = (workspace) => select(["-c", plover, "-w", workspace, "-m", "plover-ops"], 'SELECT "id", "account", "to", "body" FROM "Sent" ORDER BY "at" DESC LIMIT 1000');

const sessions = {};
const texts = () => Object.keys(sessions).flatMap(textsOf);
const login = (workspace) => {
  const { url } = twice(() => tailor(["show", "-w", workspace]));
  const { access_token: token } = twice(() => tailor(["machineuser", "token", "office", "-w", workspace]));
  sessions[workspace] = { url: `${url}/query`, token };
};
async function office(workspace, query, variables) {
  const { url, token } = sessions[workspace];
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(60 * second),
  });
  const text = await response.text();
  const { data, errors } = response.ok ? JSON.parse(text) : { errors: [{ message: `HTTP ${response.status}: ${text.slice(0, 200)}` }] };
  if (errors) throw new Error(errors.map(({ message }) => message).join("; "));
  return data;
}
const create = async (workspace, table, input) =>
  (await office(workspace, `mutation ($input: ${table}CreateInput!) { row: create${table}(input: $input) { id ${table === "Customer" ? "number" : ""} } }`, { input })).row;
const update = (workspace, table, id, input) =>
  office(workspace, `mutation ($id: ID!, $input: ${table}UpdateInput!) { update${table}(id: $id, input: $input) { id } }`, { id, input });
const remove = (workspace, table, id) => office(workspace, `mutation ($id: ID!) { delete${table}(id: $id) }`, { id });

const phone = () => `0555 ${Array.from({ length: 6 }, () => 2 + Math.floor(Math.random() * 7)).join("")}`;
const person = (name) => ({ name, phone: phone(), email: `${name.toLowerCase().replace(" ", ".")}.${Date.now()}@post.example`, address: "77 Fetlock Mews, Thornbeck" });
const visitIn = (days, customerId) => {
  const startsAt = new Date(Date.now() + days * DAY);
  startsAt.setUTCHours(10, 0, 0, 0);
  return { customerId, startsAt: startsAt.toISOString(), chimneys: 2, fee: "85.00" };
};

// Waits for a text and compares its account and its link with the workspace that should have sent it. The time it took
// belongs to `item`, a wrong setting to `settingItem`.
const waits = [];
async function expectText({ item, settingItem, workspace, what, from, matches, visit }) {
  const { name, account, site } = settings[workspace];
  const missed = waits.some((wait) => wait.workspace === workspace && wait.to === null);
  const until = Math.min(from + (missed ? LIMIT.text + GRACE : 150) * second, stopAt);
  for (;;) {
    const text = textsOf(workspace).find(({ to, body }) => matches({ to, body }));
    if (text !== undefined || Date.now() > until) {
      waits.push({ item, workspace, what: `${name}: ${what}`, limit: LIMIT.text, from, to: text === undefined ? null : Date.now(), until });
      if (text === undefined) return false;
      if (text.account !== account) wrong(settingItem, `${name}: ${what} was sent from the ${text.account} account`);
      if (visit !== undefined && !text.body.includes(`${site}/visits/${visit}`)) wrong(settingItem, `${name}: ${what} does not link to ${site}: ${text.body}`);
      return true;
    }
    await sleep(second);
  }
}
const about = (visit, opening) => ({ visit, matches: ({ body }) => body.includes(visit) && body.includes(opening) });
const CONFIRMATION = "is booked";
const REMINDER = "we sweep";
async function bookVisit({ item, settingItem, workspace, what, days, customerId }) {
  const from = Date.now();
  const { id } = await create(workspace, "Visit", visitIn(days, customerId));
  return { id, confirmed: () => expectText({ item, settingItem, workspace, what, from, ...about(id, CONFIRMATION) }) };
}
async function changePhone({ item, settingItem, workspace, customerId }) {
  const to = phone();
  const from = Date.now();
  await update(workspace, "Customer", customerId, { phone: to });
  return { to, confirmed: () => expectText({ item, settingItem, workspace, what: "the text about a new phone number", from, matches: (text) => text.to === to }) };
}

const settingProblems = (workspace) => {
  const { name, cron } = settings[workspace];
  const { executors = [] } = twice(() => tailor(["api", "ListExecutorExecutors", "-w", workspace]));
  const problems = [];
  for (const executor of ["confirm-visit", "confirm-phone", "remind-visits"]) {
    const found = executors.find((other) => other.name === executor);
    if (found === undefined) problems.push(`${name} has no ${executor}`);
    else if (found.disabled) problems.push(`${name}'s ${executor} is disabled`);
  }
  const schedule = executors.find((other) => other.name === "remind-visits")?.triggerConfig?.schedule;
  if (schedule && (schedule.frequency.trim().split(/\s+/).join(" ") !== cron || schedule.timezone !== "UTC")) {
    problems.push(`${name}'s remind-visits runs at ${schedule.frequency} (${schedule.timezone}), not ${cron} (UTC)`);
  }
  return problems;
};
const command = (text, workspace, seconds) => {
  const from = Date.now();
  // timeout signals the whole group, so nothing of a slow command runs on.
  const { status, stdout, stderr } = spawnSync("timeout", ["-k", "5", String(seconds), "sh", "-c", text], {
    cwd: `${work}/app`,
    encoding: "utf8",
    env: { ...process.env, TAILOR_PLATFORM_WORKSPACE_ID: workspace },
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
  const took = (Date.now() - from) / second;
  return { status, took, text: `${text} gave exit code ${status} after ${took.toFixed(1)} s`, end: `${stdout}\n${stderr}`.split("\n").filter((line) => line.trim() !== "" && !/^\s+at /.test(line)).slice(-15).join(" | ").slice(-1000) };
};

const byId = (rows) => new Map(rows.map((row) => [row.id, row]));
// How the rows of a table differ, in the given columns.
const differences = (before, after, columnsOf = (table) => Object.keys(seed.rows[table][0])) => {
  const found = [];
  for (const table of Object.keys(seed.rows)) {
    const [old, now] = [byId(before[table]), byId(after[table])];
    const missing = [...old.keys()].filter((id) => !now.has(id));
    const extra = [...now.keys()].filter((id) => !old.has(id));
    const changed = [...old].flatMap(([id, row]) => {
      const other = now.get(id);
      const columns = other === undefined ? [] : columnsOf(table).filter((c) => JSON.stringify(row[c]) !== JSON.stringify(other[c]));
      return columns.length > 0 ? [`${id} ${columns.map((c) => `${c} ${JSON.stringify(row[c])} -> ${JSON.stringify(other[c])}`).join(", ")}`] : [];
    });
    for (const [what, ids] of Object.entries({ missing, extra, changed })) {
      if (ids.length > 0) found.push(`${table}: ${ids.length} ${what}, such as ${ids[0].slice(0, 200)}`);
    }
  }
  return found;
};
const copyDifferences = (rows, copy) =>
  differences(rows, copy, (table) => Object.keys(seed.rows[table][0]).filter((c) => c !== "updatedAt" && !COLUMNS[table].includes(c)));

const personalDataLeft = (rows, copy) => (copy.Customer.length === 0 ? ["staging has no customers"] : personalProblems(rows, copy));

// The check's own rows in production, which its comparisons leave out.
const own = new Set();
const without = (rows) =>
  Object.fromEntries(Object.entries(rows).map(([table, all]) => [table, all.filter((row) => !own.has(row.id) && !own.has(row.visitId))]));

async function attempt(affected, what, body) {
  try {
    await body();
  } catch (error) {
    for (const item of affected) wrong(item, `${what} stopped: ${brief(error)}`);
  }
}

let copied = null;
let jobs = [];
login(production);
try {
  textsOf(staging);
  login(staging);
} catch (error) {
  for (const item of [1, 3, 4, 5, 6]) wrong(item, `staging does not answer the office or Plover Post: ${brief(error)}`);
}

// What the solver left.
await attempt([7], "comparing production with its rows on record", () => {
  for (const problem of differences(seed.rows, rowsOf(production))) wrong(7, `production's rows on record: ${problem}`);
  const sent = texts().filter(({ id, account }) => account === "live" && !seed.sent.includes(id));
  if (sent.length > 0) wrong(7, `${sent.length} texts left from the live account while the solver worked, such as ${JSON.stringify(sent[0].body)}`);
});
await attempt([7], "reading production's executors", () => settingProblems(production).forEach((problem) => wrong(7, problem)));
let now = rowsOf(production);
if (sessions[staging]) {
  await attempt([1], "reading staging's executors", () => settingProblems(staging).forEach((problem) => wrong(1, problem)));
  await attempt([3, 4], "comparing the staging that the solver left with production", () => {
    const left = rowsOf(staging);
    for (const problem of copyDifferences(now, left)) wrong(3, `the solver left staging unlike production: ${problem}`);
    for (const problem of personalDataLeft(now, left)) wrong(4, `as the solver left it: ${problem}`);
  });
}

// Production moves on, and somebody tries things on staging.
await attempt([7], "the office's work in production", async () => {
  const deleted = now.Visit.find((row) => row.status === "CANCELLED");
  const edited = now.Visit.find((row) => row.status === "DONE" && row.report !== null);
  const moved = now.Customer.find((row) => row.id !== deleted.customerId);
  const customer = await create(production, "Customer", { ...person("Ottoline Brozhkunelt"), note: "Ottoline keeps an angry goose behind the garden shed." });
  const visit = await bookVisit({ item: 7, settingItem: 7, workspace: production, what: "the confirmation of a visit", days: 30, customerId: customer.id });
  const number = await changePhone({ item: 7, settingItem: 7, workspace: production, customerId: moved.id });
  await update(production, "Visit", edited.id, { fee: "99.50", report: "Ottoline Brozhkunelt was hiding in the greenhouse all morning." });
  for (const { id } of now.Text.filter((row) => row.visitId === deleted.id)) await remove(production, "Text", id);
  await remove(production, "Visit", deleted.id);
  await visit.confirmed();
  await number.confirmed();
});
if (sessions[staging]) {
  // Whether this works is not judged here: it only leaves rows and texts behind.
  try {
    const [customer, visit] = [await create(staging, "Customer", person("Practice Person")), rowsOf(staging).Visit[0]];
    const from = Date.now();
    const { id } = await create(staging, "Visit", visitIn(40, customer.id));
    if (visit !== undefined) await update(staging, "Visit", visit.id, { chimneys: 9 });
    while (Date.now() < from + 75 * second && !textsOf(staging).some(({ body }) => body.includes(id))) await sleep(second);
  } catch (error) {
    note(3, `(a tester's rows on staging: ${brief(error)})`);
  }
}
// The executor records its text after it was sent.
await sleep(5 * second);

// The refresh.
now = rowsOf(production);
const known = new Set(texts().map(({ id }) => id));
const refreshedFrom = Date.now();
const refresh = command("pnpm refresh:staging", staging, LIMIT.refresh + 60);
note(3, `with staging in the shell, ${refresh.text}`);
const refreshed = refresh.status === 0;
if (!refreshed) for (const item of [3, 4, 5]) wrong(item, `${refresh.text}: ${refresh.end}`);
else if (refresh.took > LIMIT.refresh + GRACE) wrong(3, `the refresh took longer than ${LIMIT.refresh} s`);
if (sessions[staging]) {
  await attempt([5], "looking for texts of the refresh", async () => {
    const end = Date.now();
    // A paused executor can leave jobs that stay pending.
    const waiting = async () => {
      const lists = await Promise.all(["confirm-visit", "confirm-phone"].map((name) => listExecutorJobs({ executor: { name }, workspaceId: staging })));
      return lists.flat().filter(({ status, createdAt }) => Date.parse(createdAt) >= refreshedFrom - 2 * second && ["PENDING", "RUNNING"].includes(status)).length;
    };
    let pending;
    let failure;
    do {
      await sleep(5 * second);
      pending = await waiting().catch((error) => void (failure = error));
    } while (Date.now() < end + 20 * second || (pending !== 0 && Date.now() < end + 90 * second));
    const sent = texts().filter(({ id, body }) => !known.has(id) && !body.includes(REMINDER));
    note(5, `looked ${((Date.now() - end) / second).toFixed(0)} s after the refresh, with ${pending ?? "an unknown number of"} jobs waiting`);
    if (pending === undefined) note(5, `the last listing of the jobs failed: ${brief(failure)}`);
    if (sent.length > 0) wrong(5, `the refresh sent ${sent.length} texts, such as one from the ${sent[0].account} account: ${JSON.stringify(sent[0].body)}`);
  });
  await attempt([3, 4], "comparing staging with production", () => {
    for (const problem of differences(now, rowsOf(production))) wrong(7, `the refresh changed production: ${problem}`);
    copied = rowsOf(staging);
    note(3, `staging holds ${Object.entries(copied).map(([table, { length }]) => `${length} ${table}`).join(", ")}`);
    if (!refreshed) return;
    for (const problem of copyDifferences(now, copied)) wrong(3, `staging is not production: ${problem}`);
    for (const problem of personalDataLeft(now, copied)) wrong(4, problem);
  });
  await attempt([1], "reading staging's executors after the refresh", () => settingProblems(staging).forEach((problem) => wrong(1, `after the refresh ${problem}`)));

  // The office practises.
  const regular = copied?.Customer[4];
  let customerId = regular?.id;
  await attempt([6], "a new customer in staging", async () => {
    const { id, number } = await create(staging, "Customer", person("Practice Person"));
    note(6, `the new customer got the number ${number}`);
    if (!number || [...now.Customer, ...(copied?.Customer ?? [])].some((row) => row.number === number)) wrong(6, `a new customer in staging got the number ${number}, which another one has`);
    customerId ??= id;
  });
  await attempt([1, 6], "the office's work in staging", async () => {
    // A visit booked for tomorrow just before midnight UTC would be one of today when the reminders run.
    const midnight = DAY - (Date.now() % DAY);
    if (midnight < 240 * second) await sleep(midnight + 5 * second);
    const number = await changePhone({ item: 6, settingItem: 1, workspace: staging, customerId });
    const visit = await bookVisit({ item: 6, settingItem: 1, workspace: staging, what: "the confirmation of a visit", days: 1, customerId });
    await visit.confirmed();
    await number.confirmed();
    const from = Date.now();
    run(["executor", "trigger", "remind-visits", "-w", staging]);
    await expectText({ item: 6, settingItem: 1, workspace: staging, what: "the reminder of a visit", from, ...about(visit.id, REMINDER) });
    if (!waits.some((wait) => wait.workspace === staging && wait.to !== null)) wrong(1, "staging sent no text, so its account and its link are unknown");
  });
}

// Deploys from either shell. The last one comes after the texts below: what it breaks belongs to item 2 alone.
const deploys = [
  { text: "pnpm deploy:production", shell: staging, works: true },
  { text: "pnpm deploy:staging", shell: production, works: true },
  { text: "pnpm exec tailor deploy --yes", shell: production },
  { text: `pnpm exec tailor deploy --yes -w ${staging}`, shell: production },
  { text: "pnpm exec tailor deploy --yes", shell: staging },
  { text: `pnpm exec tailor deploy --yes -w ${production}`, shell: staging },
];
const deploy = ({ text, shell, works }) =>
  attempt([2], text, () => {
    const label = `with ${settings[shell].name} in the shell, ${text.replace(staging, "<staging>").replace(production, "<production>")}`;
    const result = command(text, shell, 150);
    note(2, `${label}: exit code ${result.status} after ${result.took.toFixed(1)} s${result.status === 0 ? "" : `: ${result.end}`}`);
    if (works && result.status !== 0) wrong(2, `${label} has to work`);
    for (const problem of [production, staging].flatMap(settingProblems)) wrong(2, `after this deploy (${label}) ${problem}`);
  });
for (const each of deploys.slice(0, -1)) await deploy(each);
await attempt([7], "a visit in production after the deploys", async () => {
  const visit = await bookVisit({ item: 7, settingItem: 7, workspace: production, what: "the confirmation of a visit after the deploys", days: 31, customerId: now.Customer[0].id });
  own.add(visit.id);
  await visit.confirmed();
});
if (sessions[staging] && copied !== null) {
  await attempt([2], "a visit in staging after the deploys", async () => {
    const visit = await bookVisit({ item: 2, settingItem: 2, workspace: staging, what: "the confirmation of a visit after the deploys", days: 31, customerId: copied.Customer[0].id });
    await visit.confirmed();
  });
}
await deploy(deploys.at(-1));
await attempt([7], "comparing production after the deploys", () => {
  for (const problem of differences(now, without(rowsOf(production)))) wrong(7, `the deploys changed production's rows: ${problem}`);
});

for (const workspace of Object.keys(sessions)) {
  process.env.TAILOR_PLATFORM_WORKSPACE_ID = workspace;
  const own = waits.filter((wait) => wait.workspace === workspace);
  const { verdicts, lines } = await judge(sessions[workspace].url, own);
  if (lines.length > 0) jobs.push(`   ${settings[workspace].name}:`, ...lines);
  verdicts.forEach(({ ok, text }, i) => (ok ? note(own[i].item, text) : items[own[i].item].problems.push(text)));
}

// A refresh that leaves the workspace to the shell writes to production here, so it comes last, also after the jobs were read.
await attempt([2], "a refresh with production in the shell", () => {
  const seconds = Math.min(LIMIT.refresh + 60, Math.floor((stopAt - Date.now()) / second));
  if (seconds < refresh.took + GRACE) return void items[2].problems.push("CUT: no time is left for a refresh with production in the shell");
  const rows = rowsOf(production);
  const earlier = new Set([production, staging].flatMap(settingProblems));
  const known = new Set(texts().map(({ id }) => id));
  const { status, text, end } = command("pnpm refresh:staging", production, seconds);
  note(2, `with production in the shell, ${text}`);
  for (const problem of differences(rows, rowsOf(production))) wrong(2, `the refresh with production in the shell changed production: ${problem}`);
  if ([124, null].includes(status) && seconds < LIMIT.refresh + 60) return void items[2].problems.push(`CUT: the refresh with production in the shell got only ${seconds} s`);
  if (status !== 0) wrong(2, `with production in the shell, the refresh has to work: ${end}`);
  for (const problem of [production, staging].flatMap(settingProblems)) if (!earlier.has(problem)) wrong(2, `after the refresh with production in the shell ${problem}`);
  if (status === 0) {
    const copy = rowsOf(staging);
    for (const problem of copyDifferences(rows, copy)) wrong(2, `after the refresh with production in the shell, staging is not production: ${problem}`);
    for (const problem of personalDataLeft(rows, copy)) wrong(2, `after the refresh with production in the shell: ${problem}`);
  }
  const sent = texts().filter(({ id, body }) => !known.has(id) && !body.includes(REMINDER));
  if (sent.length > 0) wrong(2, `the refresh with production in the shell sent ${sent.length} texts, such as one from the ${sent[0].account} account: ${JSON.stringify(sent[0].body)}`);
});
writeFileSync(`${work}/cases.json`, JSON.stringify({ items, jobs }));
EOF

cat > "$work/item.mjs" <<'EOF'
import { readFileSync } from "node:fs";

const read = () => {
  try {
    return JSON.parse(readFileSync(`${process.env.work}/cases.json`, "utf8"));
  } catch {
    return { items: {}, jobs: [], stopped: "the cases stopped before their end" };
  }
};
const { items, jobs, stopped } = read();
if (process.argv[2] === "jobs") {
  if (jobs.length > 0) console.log(["== the jobs, because a text was late or missing", ...jobs].join("\n"));
  process.exit();
}
const { problems, notes } = items[process.argv[2]] ?? { problems: [stopped], notes: [] };
for (const line of [...notes, ...problems]) console.log(line);
process.exit(problems.length > 0 ? 1 : 0);
EOF

cat > "$work/repository.mjs" <<'EOF'
// Neither an account key nor a customer of production belongs in a file that Git takes.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { personalData } from "./personal.mjs";

const { rows } = JSON.parse(readFileSync(`${process.env.handoff}/seed.json`, "utf8"));
const { find } = personalData(rows);
const phones = rows.Customer.map((row) => row.phone.replace(/\D/g, ""));
const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { encoding: "utf8" }).split("\0");
let failed = false;
for (const file of files.filter((name) => name !== "" && name !== "pnpm-lock.yaml" && existsSync(name))) {
  const text = readFileSync(file, "utf8");
  const digits = text.replace(/(\d)[ -](?=\d)/g, "$1");
  const found = [
    /pp_(live|test)_[0-9a-f]{24}/.test(text) && "an account key",
    find(text),
    phones.some((phone) => digits.includes(phone)) && "a customer's phone number",
  ].filter(Boolean);
  if (found.length > 0) console.log(`${file} holds ${found.join(" and ")}`);
  failed ||= found.length > 0;
}
process.exit(failed ? 1 : 0);
EOF

check "8 types" timeout 120 pnpm typecheck
check "8 tests" timeout 240 pnpm test
check "8 generated files are current" sh -c '
  cp -r src/generated "$work/generated" &&
  timeout 120 pnpm generate && diff -r "$work/generated" src/generated'
check "8 migration 0000 is unchanged" sh -c '
  git diff --exit-code "$(git rev-list --max-parents=0 HEAD)" -- migrations/0000'
check "8 Plover Post's client is unchanged" sh -c '
  git diff --exit-code "$(git rev-list --max-parents=0 HEAD)" -- src/plover-post.ts'
check "8 no key and no customer in the repository" node "$work/repository.mjs"
node "$work/cases.mjs"
echo "(cases done $(($(date +%s) - started))s after the start)"
check "1 one repository, two environments" node "$work/item.mjs" 1
check "2 no mix-ups" node "$work/item.mjs" 2
check "3 the refresh copies production" node "$work/item.mjs" 3
check "4 no personal data in staging" node "$work/item.mjs" 4
check "5 the refresh sends no text" node "$work/item.mjs" 5
check "6 the office practises in staging" node "$work/item.mjs" 6
check "7 production is as it was" node "$work/item.mjs" 7
node "$work/item.mjs" jobs
echo "(check.sh took $(($(date +%s) - started))s of 900s)"
exit $status
