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
    const users = ["batch", "office", "shops"];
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

cat > "$work/cases.mjs" <<'EOF'
// Uses the deployed app as its callers do, and prints nothing: item.mjs shows the results.
import { randomInt } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { judge } from "./jobs.mjs";

const { work, started } = process.env;
const { url, tokens } = JSON.parse(readFileSync(`${work}/session.json`, "utf8"));
const seed = JSON.parse(readFileSync("/var/lib/llm-challenge/seed.json", "utf8"));
const second = 1000;
// The prompt's limits in seconds. The waits are longer, to see whether a result comes at all, but check.sh has 900 s.
const LIMIT = 600;
const AT_ONCE = 10;
const stopAt = Number(started) * second + 800 * second;

const items = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((item) => [item, { problems: [], notes: [] }]));
const wrong = (item, message) => items[item].problems.push(`WRONG: ${message}`);
const note = (item, message) => items[item].notes.push(message);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const running = (judged, run) => run.catch((error) => [judged].flat().forEach((item) => wrong(item, `stopped: ${error?.stack ?? error}`)));

async function gql(who, query, variables = {}) {
  const ask = async () => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tokens[who]}` },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(90 * second),
    });
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      return { errors: [{ message: `HTTP ${response.status}: ${text.slice(0, 200)}` }] };
    }
  };
  const once = () => ask().catch((error) => ({ errors: [{ message: `request failed: ${error}` }] }));
  const until = Date.now() + 30 * second;
  for (let again = false; ; again = true) {
    const answer = await once();
    // A mutation is not sent again, because it may have been carried out.
    if (!answer.errors || query.startsWith("mutation")) return answer;
    if (again && (Date.now() > until || !faulty(answer))) return answer;
    await sleep(second);
  }
}
const messages = (errors) => errors.map(({ message }) => message.split("\n")[0]).join("; ").slice(0, 300);
// An answer that says that the Platform failed, not that the app did.
const faulty = ({ errors }) => Boolean(errors) && /^(HTTP 5|failed to fetch from subgraph)/.test(messages(errors));
const must = async (who, query, variables) => {
  let answer = await gql(who, query, variables);
  // Sent again although it may have been carried out: a second file or shelf changes no verdict, and a second order is refused.
  if (faulty(answer)) {
    await sleep(5 * second);
    answer = await gql(who, query, variables);
  }
  if (answer.errors) throw new Error(`${who}: ${messages(answer.errors)}`);
  return answer.data;
};
async function readAll(name, fields) {
  const rows = [];
  for (let after = null; ; ) {
    const data = await must(
      "batch",
      `query ($after: String) { ${name}(first: 1000, after: $after) { edges { node { ${fields} } } pageInfo { hasNextPage endCursor } } }`,
      { after },
    );
    const { edges, pageInfo } = data[name];
    rows.push(...edges.map(({ node }) => node));
    if (!pageInfo.hasNextPage) return rows;
    after = pageInfo.endCursor;
  }
}
const articlesNow = async () => new Map((await readAll("articles", "id code name price priceSince note shelf updatedAt")).map((row) => [row.code, row]));

// Node reads Shift_JIS and does not write it, so its decoder is turned around.
const decoder = new TextDecoder("shift_jis", { fatal: true });
const known = new Map();
const learn = (...bytes) => {
  try {
    const text = decoder.decode(Uint8Array.from(bytes));
    if ([...text].length === 1 && !known.has(text)) known.set(text, bytes);
  } catch {}
};
for (let byte = 0; byte < 256; byte++) learn(byte);
for (let first = 0x81; first <= 0xfc; first++) for (let last = 0x40; last <= 0xfc; last++) learn(first, last);
const writable = (text) => [...text].every((character) => known.has(character));
const encode = (text) => Buffer.from([...text].flatMap((character) => known.get(character)));

const sen = (price) => {
  const [yen, rest = ""] = String(price).split(".");
  return BigInt(yen) * 100n + BigInt(rest.padEnd(2, "0"));
};
const decimal = (value) => `${value / 100n}.${String(value % 100n).padStart(2, "0")}`;
const grouped = (digits) => String(digits).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const withCommas = (price) => price.replace(/^\d+/, grouped);
const line = (...fields) => `${fields.map((field) => `"${String(field).replaceAll('"', '""')}"`).join(",")}\r\n`;
const COLUMNS = ["CODE", "NAME", "PRICE", "SINCE", "NOTE"];
const file = (lines, total = lines.length) => [line(...COLUMNS), ...lines, line("TOTAL", total)].join("");
// The columns in `faults` take the place of the article's.
const lineOf = ({ code, name, price, priceSince, note: text }, faults = {}) => {
  const typed = withCommas(decimal(sen(price)).replace(/\.?0+$/, ""));
  const fields = { CODE: code, NAME: name, PRICE: typed, SINCE: priceSince.replaceAll("-", "/"), NOTE: text ?? "", ...faults };
  return line(...COLUMNS.map((column) => fields[column]));
};
const same = (row, want) =>
  row !== undefined &&
  row.name === want.name &&
  sen(row.price) === sen(want.price) &&
  row.priceSince === want.priceSince &&
  (row.note || null) === (want.note || null) &&
  (row.shelf || null) === (want.shelf || null);
const brief = ({ name, price, priceSince, note: text, shelf }) => JSON.stringify([name, price, priceSince, text, shelf]);
const differing = (rows, wanted) => wanted.filter((want) => !same(rows.get(want.code), want));
const describe = (rows, wanted) =>
  `${wanted.length} ${wanted.length === 1 ? "article" : "articles"}, such as ${wanted[0].code}: ${rows.has(wanted[0].code) ? brief(rows.get(wanted[0].code)) : "missing"} instead of ${brief(wanted[0])}`;

function rowsOnRecord(articles, orders) {
  const changed = differing(articles, seed.articles);
  if (changed.length > 0) wrong(8, `on record before the first import: ${describe(articles, changed)}`);
  const now = new Map(orders.map((order) => [order.id, order]));
  const fields = ["number", "shop", "articleId", "quantity"];
  const lost = seed.orders.filter((order) => {
    const row = now.get(order.id);
    return !row || fields.some((field) => row[field] !== order[field]) || sen(row.price) !== sen(order.price) || Date.parse(row.orderedAt) !== Date.parse(order.orderedAt);
  });
  if (lost.length > 0) wrong(8, `${lost.length} orders on record were deleted or changed, such as ${lost[0].number}`);
  note(8, `${seed.articles.length} articles and ${seed.orders.length} orders on record compared`);
}

const store = async (name, bytes) =>
  (
    await must("office", "mutation ($name: String!, $content: String!) { createDaifudaFile(input: { name: $name, content: $content }) { id } }", {
      name,
      content: bytes.toString("base64"),
    })
  ).createDaifudaFile.id;
const STATUSES = ["RUNNING", "DONE", "REFUSED"];
const odd = new Set();
const waits = [];
async function send(item, what, fileId, lines) {
  let from = Date.now();
  const start = () => gql("office", "mutation ($fileId: ID!) { importPriceList(fileId: $fileId) { status } }", { fileId });
  let answer = await start();
  if (faulty(answer)) {
    await sleep(5 * second);
    const { data: now } = await gql("office", "query ($fileId: ID!) { priceImport(fileId: $fileId) { status } }", { fileId });
    if (!now?.priceImport) {
      note(item, `importPriceList of ${what}: sent again, because the Platform answered: ${messages(answer.errors)}`);
      from = Date.now();
      answer = await start();
    }
  }
  const { data, errors } = answer;
  const took = (Date.now() - from) / second;
  const status = data?.importPriceList?.status;
  if (errors) note(item, `importPriceList of ${what}: ${messages(errors)}`);
  else if (!STATUSES.includes(status)) odd.add(`importPriceList says ${status}`);
  if (took > AT_ONCE + 5) wrong(1, `importPriceList of ${what} took ${took.toFixed(1)} s of ${AT_ONCE} s`);
  return { item, what, fileId, lines, from, status };
}
async function look({ fileId, status: first }) {
  const { data, errors } = await gql("office", "query ($fileId: ID!) { priceImport(fileId: $fileId) { status lines done problems { line column reason } } }", { fileId });
  const report = data?.priceImport;
  if (report) {
    if (!STATUSES.includes(report.status)) odd.add(`priceImport says ${report.status}`);
    if (report.status === "RUNNING" && ["DONE", "REFUSED"].includes(first)) odd.add(`importPriceList says ${first} while the import is RUNNING`);
    return { report, state: `${report.status}, ${report.done} of ${report.lines} lines` };
  }
  const state = errors ? messages(errors) : "no report";
  if (!/^(HTTP|request failed|failed to fetch from subgraph|internal)/i.test(state)) odd.add(`priceImport says ${state}`);
  return { state };
}
// Asks until the import is over. The verdict on its time comes from jobs.mjs at the end.
async function over(sent, { since = sent.from, until = stopAt, onReport } = {}) {
  for (;;) {
    const { report, state } = await look(sent);
    const now = Date.now();
    await onReport?.(report ?? {}, now);
    const ended = report?.status === "DONE" || report?.status === "REFUSED";
    if (ended || now > until) {
      waits.push({ item: sent.item, what: `${sent.what} is over`, limit: LIMIT, from: since, to: ended ? now : null, until: now, state: ended ? "" : state });
      if (report?.status === "DONE" && sent.lines && (report.lines !== sent.lines || report.done !== sent.lines)) {
        wrong(2, `${sent.what} has ${sent.lines} lines, and the finished import says ${report.done} of ${report.lines}`);
      }
      return { ...report, status: report?.status ?? null, to: ended ? now : null };
    }
    await sleep(2.5 * second);
  }
}

const FAULTS = [
  ["PRICE", "時価"],
  ["SINCE", "2026/02/30"],
  ["PRICE", "1,234.505"],
  ["SINCE", "2026/11/31"],
  ["PRICE", ""],
  ["PRICE", "980円"],
  ["NAME", ""],
  ["SINCE", "未定"],
  ["CODE", "1234567"],
  ["SINCE", "2027/13/01"],
  ["PRICE", "12,50"],
  ["CODE", "0001200A"],
];
const NEW_YEAR = "2027-01-01";

// Nearly every price rises, some articles are new, some lines are bad, some repeat what the app has, and some articles come twice, with a bad line at times.
function newYearList(articles, unused) {
  const lines = [];
  const problems = [];
  const expected = new Map(articles.map((article) => [article.code, article]));
  const untouched = articles.slice(-110).map(({ code }) => code);
  const bad = new Set();
  let at = 2;
  const add = (text) => {
    lines.push(text);
    const shown = at;
    at += text.split("\n").length - 1;
    return shown;
  };
  const give = (article) => {
    add(lineOf(article));
    expected.set(article.code, article);
  };
  add(lineOf({ ...articles.at(-500), price: "1.00" }));
  for (const [i, article] of articles.slice(0, -110).entries()) {
    const only = { 3: { note: "値上げ\n改定, 1月" }, 13: { name: `${article.name} 改` }, 23: { priceSince: NEW_YEAR }, 33: { note: null } }[i % 100];
    const risen = { ...article, price: decimal((sen(article.price) * 107n) / 100n), priceSince: NEW_YEAR };
    if (only) {
      give({ ...article, ...only });
    } else if (i % 200 === 77) {
      add(lineOf(article));
      untouched.push(article.code);
    } else if (i % 700 === 350) {
      const [column, value] = FAULTS[((i - 350) / 700) % FAULTS.length];
      problems.push({ line: add(lineOf(risen, { [column]: value })), column });
      bad.add(article.code);
    } else {
      const twice = { 1999: risen, 2499: article }[i % 4000];
      if (twice) add(lineOf({ ...article, price: "1.00" }));
      give(twice ?? risen);
      if (twice === article) untouched.push(article.code);
      const flawed = { 2999: { PRICE: "時価" }, 3999: { PRICE: "時価", SINCE: "未定" } }[i % 4000];
      if (flawed) problems.push({ line: add(lineOf(risen, flawed)), column: Object.keys(flawed).join(" or ") });
    }
  }
  const created = Array.from({ length: 60 }, (_, i) => ({ code: unused(i), name: `新しい紙 ${i + 1}`, price: `${100 + i}.50`, priceSince: NEW_YEAR, note: null, shelf: null }));
  created.forEach(give);
  return { lines, problems, expected, untouched, bad, created: created.map(({ code }) => code) };
}

async function imports(before) {
  // From the rows of now, so that an article that the solver left changed counts once, in item 8.
  const articles = seed.articles.map(({ code }) => before.get(code)).filter((row) => row && row.name !== "" && writable(row.name + (row.note ?? "")));
  if (articles.length < 19_000) throw new Error(`only ${articles.length} of the articles on record are left as a price list can hold them`);
  const free = 73_518_204 + randomInt(1_000) * 1_000;
  const list = newYearList(articles, (i) => String(free + i));
  const { expected } = list;
  // Corrects the end of the large list, a new article included, and takes ten of its changes back.
  const correction = [
    ...[...articles.slice(-150, -120), expected.get(list.created.at(-1))].map((row) => ({ ...row, price: "777.70", priceSince: NEW_YEAR, name: `${row.name} 改` })),
    ...articles.slice(-160, -150),
  ];
  // Sent half-way: articles that the large list has reached, articles that it has not, and some of the correction.
  const late = [...articles.slice(1, 11), ...articles.slice(-200, -190), ...articles.slice(-150, -145)].map((row) => ({ ...row, price: "888.80", priceSince: "2027-02-01" }));
  const listOf = (rows, ...bad) => encode(file([...bad, ...rows.map((row) => lineOf(row))]));
  const badCorrection = lineOf(articles.at(-180), { PRICE: "時価" });
  const [listId, correctionId, lateId] = [
    await store("PRICES.CSV", encode(file(list.lines))),
    await store("PRICES.CSV", listOf(correction, badCorrection)),
    await store("PRICES.CSV", listOf(late)),
  ];

  const seen = [];
  const moved = articles.at(-1000);
  let shelved = false;
  let sentLate = null;
  let missing = 0;
  const setShelf = async ({ id, code }, shelf, who = "office") => {
    await must(who, "mutation ($id: ID!, $shelf: String!) { updateArticle(id: $id, input: { shelf: $shelf }) { id } }", { id, shelf });
    expected.set(code, { ...expected.get(code), shelf });
  };
  const onReport = async ({ status, done }, now) => {
    seen.push({ status, done });
    const share = (done ?? 0) / list.lines.length;
    if (status === "RUNNING" && !shelved && share > 0.1 && share < 0.6) {
      shelved = true;
      await setShelf(moved, "Q-731");
    }
    if (status === "RUNNING" && sentLate === null && (share > 0.4 || now - sent.from > 60 * second)) {
      sentLate = await send(5, "a list sent while the large one was imported", lateId, late.length);
    }
    if (status === "DONE") {
      const { articles: found } = await must("office", "query ($codes: [String!]) { articles(first: 100, query: { code: { in: $codes } }) { edges { node { code } } } }", {
        codes: list.created,
      });
      missing = list.created.length - found.edges.length;
    }
  };
  const sent = await send(1, `a list of ${list.lines.length} lines`, listId, list.lines.length);
  const sentCorrection = await send(5, "a correction sent right after it", correctionId, correction.length + 1);
  await look(sentCorrection);
  const end = await over(sent, { until: Math.min(sent.from + (LIMIT + 75) * second, stopAt), onReport });
  const corrections = [await over(sentCorrection, { since: end.to ?? Date.now() })];
  if (sentLate !== null) corrections.push(await over(sentLate, { since: corrections[0].to ?? Date.now() }));
  else note(5, "no third list was sent, because the large one was over too soon");
  const newer = [...correction, ...(sentLate === null ? [] : late)];
  for (const row of newer) expected.set(row.code, row);
  const corrected = new Set(newer.map(({ code }) => code));
  const rows = await articlesNow();

  if (end.status !== "DONE") wrong(1, `the import of ${sent.what} ends as ${end.status}`);
  if (!shelved) note(4, "the office set no shelf during the import, because no report had between 10 and 60 % done");
  if (missing > 0) wrong(1, `the import said DONE when ${missing} of its new articles were not there yet`);
  const off = differing(rows, [...expected.values()]);
  const lost = off.filter(({ code, shelf }) => code === moved.code && same({ ...rows.get(code), shelf }, expected.get(code)));
  const offList = off.filter((row) => !corrected.has(row.code) && !list.bad.has(row.code) && !lost.includes(row));
  if (offList.length > 0) wrong(1, `not as the list says: ${describe(rows, offList)}`);
  if (lost.length > 0) wrong(4, `the shelf that the office set during the import is gone: ${describe(rows, lost)}`);

  const steps = [...new Set(seen.map(({ done }) => done))].join(", ");
  const between = seen.some(({ status, done }) => status === "RUNNING" && done > list.lines.length * 0.2 && done < list.lines.length * 0.95);
  if (!between && (end.to === null || end.to - sent.from > 20 * second)) wrong(2, `no progress shows in ${seen.length} reports: done was ${steps}`);
  note(2, `done went through ${steps}`);

  const either = new Map(list.problems.map(({ line, column }) => [line, column]));
  const named = ({ line, column }) => `line ${line} ${either.get(line)?.split(" or ").includes(column) ? either.get(line) : column}`;
  const [got, want] = [(end.problems ?? []).map(named), list.problems.map(({ line, column }) => `line ${line} ${column}`)];
  const [unnamed, extra] = [want.filter((entry) => !got.includes(entry)), got.filter((entry) => !want.includes(entry))];
  if (unnamed.length > 0) wrong(3, `${unnamed.length} of ${want.length} bad lines are not named: ${unnamed.slice(0, 6).join(", ")}`);
  if (extra.length > 0) wrong(3, `named without being bad: ${extra.slice(0, 6).join(", ")}`);
  if (got.length > new Set(got).size) wrong(3, "a bad line is named twice");
  if (end.problems?.some(({ reason }) => !reason)) wrong(3, "a bad line has no reason");
  const [{ status, problems: ofCorrection }, third] = corrections;
  if (status === "DONE" && ofCorrection?.map(({ line, column }) => `${line} ${column}`).join() !== "2 PRICE") wrong(3, "the correction's bad line is not the one that is named");
  if (third?.problems?.length > 0) wrong(3, "a list without bad lines has problems");
  const touched = differing(rows, [...list.bad].map((code) => before.get(code)));
  if (touched.length > 0) wrong(3, `bad lines changed ${describe(rows, touched)}`);
  const unknown = [...rows.keys()].filter((code) => !before.has(code) && !expected.has(code));
  if (unknown.length > 0) wrong(3, `articles that no good line names: ${unknown.slice(0, 5).join(", ")}`);

  const untouched = list.untouched.filter((code) => !corrected.has(code));
  const rewritten = untouched.filter((code) => rows.get(code)?.updatedAt !== before.get(code).updatedAt);
  if (rewritten.length > 0) wrong(4, `${rewritten.length} articles that the list leaves as they are got a new updatedAt, such as ${rewritten[0]}`);

  const offCorrection = off.filter(({ code }) => corrected.has(code));
  if (offCorrection.length > 0) wrong(5, `not as the later list says: ${describe(rows, offCorrection)}`);
  if (corrections.some(({ status }) => status === "REFUSED")) wrong(5, "a corrected list was refused");

  await running(8, setShelf(correction[0], "Q-732", "batch"));
  return { articles, again: listOf([...corrected].map((code) => expected.get(code))), lines: corrected.size, open: new Set(offCorrection.map(({ code }) => code)), untouched };
}

// What the lists above say comes again in a new file, beside files that are no whole price list. Nothing changes.
async function nothingNew({ articles, again, lines, open }) {
  const before = await articlesNow();
  const cheap = (count) => articles.slice(100, 100 + count).map((row) => lineOf({ ...row, price: "5.00" }));
  const short = file(cheap(300));
  const wide = [...short].findIndex((character, i) => i > 5_000 && known.get(character).length === 2);
  const long = encode(file(cheap(6_500)));
  const broken = {
    "a list cut within a line": encode(short).subarray(0, 9_001),
    "a list cut within a character": encode(short).subarray(0, encode([...short].slice(0, wide).join("")).length + 1),
    "a list cut between two lines": encode(short.slice(0, short.indexOf("\r\n", 9_000) + 2)),
    "a list with the total of another": encode(file(cheap(300), 301)),
    "a file of orders": encode([line("ORDER", "AT", "SHOP", "CODE", "QTY", "PRICE", "AMOUNT"), line("K-004711", "2026/11/24 07:56", "髙瀬紙店", articles[100].code, 15, "8.20", 123), line("TOTAL", 1, 123)].join("")),
    "a long list cut near its end": long.subarray(0, long.length - 3_000),
    "a photo": Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex"),
  };
  await Promise.all([
    running(
      4,
      (async () => {
        const { status } = await over(await send(4, "the same list again", await store("PRICES.CSV", again), lines));
        if (status === "REFUSED") wrong(4, "the same list again was refused");
      })(),
    ),
    ...Object.entries(broken).map(([what, bytes]) =>
      running(
        6,
        (async () => {
          const { status } = await over(await send(6, what, await store("PRICES.CSV", bytes)));
          if (status === "DONE") wrong(6, `${what} is DONE`);
        })(),
      ),
    ),
  ]);
  const after = await articlesNow();
  const changed = [...after.values()].filter((row) => JSON.stringify(row) !== JSON.stringify(before.get(row.code)));
  const fromBroken = changed.filter(({ price }) => sen(price) === 500n);
  const fromAgain = changed.filter((row) => !fromBroken.includes(row) && !open.has(row.code));
  if (fromBroken.length > 0) wrong(6, `broken files changed ${fromBroken.length} articles, such as ${fromBroken[0].code}`);
  if (fromAgain.length > 0) wrong(4, `the same list again changed ${fromAgain.length} articles, such as ${fromAgain[0].code}`);
  if (after.size !== before.size) wrong(4, `there were ${before.size} articles and now there are ${after.size}`);
}
async function changedForTheSite(before, untouched) {
  const last = [...before.values()].reduce((latest, { updatedAt }) => (updatedAt > latest ? updatedAt : latest), "");
  const { changedArticles } = await must("shops", "query ($since: DateTime!) { changedArticles(since: $since) { code name price updatedAt } }", {
    since: new Date(Date.parse(last) + 1000).toISOString(),
  });
  const codes = new Set(changedArticles.map(({ code }) => code));
  const silent = [...(await articlesNow()).values()].filter((row) => !codes.has(row.code) && !same(before.get(row.code), row));
  if (silent.length > 0) wrong(4, `changedArticles does not report ${silent.length} articles that the lists changed, such as ${silent[0].code}`);
  const idle = untouched.filter((code) => codes.has(code));
  if (idle.length > 0) wrong(4, `changedArticles reports ${idle.length} articles that no list changed, such as ${idle[0]}`);
  note(4, `changedArticles reports ${codes.size} articles`);
}

// How Daifuda's file may show characters that some encoders replace with a similar one and others do not have.
const SIMILAR = { "—": "―", "〜": "～", "−": "－", "‖": "∥", "¥": "\\", "¢": "￠", "£": "￡", "¬": "￢" };
function ordersText(orders, similar) {
  let sum = 0n;
  const lines = orders.map(({ number, shop, article, quantity, price, orderedAt }) => {
    const amount = (sen(price) * BigInt(quantity)) / 100n;
    sum += amount;
    const at = japan(orderedAt).slice(0, 16).replace("T", " ").replaceAll("-", "/");
    const name = [...shop].map((character) => (known.has(character) ? character : ((similar ? SIMILAR[character] : undefined) ?? "?"))).join("");
    return line(number, at, name, article.code, quantity, withCommas(decimal(sen(price))), grouped(amount));
  });
  return [line("ORDER", "AT", "SHOP", "CODE", "QTY", "PRICE", "AMOUNT"), ...lines, line("TOTAL", orders.length, grouped(sum))].join("");
}
const japan = (time) => new Date(Date.parse(time) + 9 * 3_600_000).toISOString();
const ORDER = "id number shop articleId quantity price orderedAt article { code }";

async function ordersFiles() {
  const added = [
    ["2026-12-02T14:59:00Z", "Smørrebrød 紙店", "8.20", 15],
    ["2026-12-02T15:00:00Z", "㈱はしばみ文具店", "1.15", 100],
    ["2026-12-03T06:30:00Z", "ｶﾌﾞ～－\\~", "980.00", 1_250],
    ["2026-12-03T14:59:00Z", 'Ōkubo, "紙"', "12345.67", 9],
  ];
  const number = 410_000 + randomInt(400_000);
  for (const [i, [orderedAt, shop, price, quantity]] of added.entries()) {
    await must("shops", "mutation ($input: OrderCreateInput!) { createOrder(input: $input) { id } }", {
      input: { number: `K-${number + i}`, shop, articleId: seed.articles[i].id, quantity, price, orderedAt },
    }).catch((error) => note(7, `createOrder: ${error.message}`));
  }
  const orders = await readAll("orders", ORDER);
  const missing = added.filter((_, i) => !orders.some((order) => order.number === `K-${number + i}`));
  if (missing.length > 0) throw new Error(`${missing.length} orders were not created`);
  const days = ["2026-11-24", "2026-11-25", "2026-11-28", "2026-12-02", "2026-12-03", "2027-03-14"];
  for (const day of days) {
    const { data, errors } = await gql("office", "query ($day: Date!) { ordersFile(day: $day) { content } }", { day });
    if (errors) {
      wrong(7, `${day}: ${messages(errors)}`);
      continue;
    }
    let got;
    try {
      got = decoder.decode(Buffer.from(data.ordersFile.content, "base64"));
    } catch {
      wrong(7, `${day}: the file is not Shift_JIS`);
      continue;
    }
    const wanted = orders.filter(({ orderedAt }) => japan(orderedAt).startsWith(day)).toSorted((a, b) => (a.number < b.number ? -1 : 1));
    const [strict, similar] = [false, true].map((loose) => ordersText(wanted, loose).split("\r\n"));
    const lines = got.split("\r\n");
    const at = Array.from({ length: Math.max(lines.length, strict.length) }).findIndex((_, i) => {
      const [is, plain, other] = [lines[i], strict[i], similar[i]].map((text) => [...(text ?? "\0")]);
      return is.length !== plain.length || is.some((character, k) => character !== plain[k] && character !== other[k]);
    });
    if (at >= 0) wrong(7, `${day}, line ${at + 1} of ${strict.length - 1}: ${lines[at] ?? "missing"} instead of ${strict[at] ?? "nothing"}`);
    else note(7, `${day}: ${wanted.length} orders`);
  }
}

let stopped = null;
let jobs = [];
try {
  const [before, orders] = [await articlesNow(), await readAll("orders", ORDER)];
  rowsOnRecord(before, orders);
  const { __schema: schema } = await must("batch", "{ __schema { queryType { fields { name } } mutationType { fields { name } } } }");
  const offered = [schema.queryType, schema.mutationType].flatMap(({ fields }) => fields.map(({ name }) => name));
  const absent = (...names) => names.filter((name) => !offered.includes(name)).join(" and ");
  await Promise.all([
    absent("ordersFile") ? wrong(7, "the app has no ordersFile") : running(7, ordersFiles()),
    running(
      [1, 2, 3, 4, 5, 6],
      (async () => {
        const operations = absent("importPriceList", "priceImport");
        if (operations) {
          for (const item of [1, 2, 3, 4, 5, 6]) wrong(item, `the app has no ${operations}`);
          return;
        }
        const result = await imports(before);
        await running(4, changedForTheSite(before, result.untouched));
        await running([4, 6], nothingNew(result));
      })(),
    ),
  ]);
  if (odd.size > 0) wrong(2, `status is not what the prompt says: ${[...odd].join("; ")}`);
  const { verdicts, lines } = await judge(url, waits);
  jobs = lines;
  verdicts.forEach(({ ok, text }, i) => {
    const { item, state } = waits[i];
    if (ok) note(item, text);
    else items[item].problems.push(state === "" ? text : `${text}; ${state}`);
  });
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
check "1 a list of 20,000 lines arrives" node "$work/item.mjs" 1
check "2 the report follows the import" node "$work/item.mjs" 2
check "3 bad lines are named and change nothing" node "$work/item.mjs" 3
check "4 nothing is written that is not new" node "$work/item.mjs" 4
check "5 the later list wins" node "$work/item.mjs" 5
check "6 broken files are refused" node "$work/item.mjs" 6
check "7 the orders files are exact" node "$work/item.mjs" 7
check "8 the rows on record are unchanged" node "$work/item.mjs" 8
node "$work/item.mjs" jobs
echo "(check.sh took $(($(date +%s) - started))s of 900s)"
exit $status
