#!/bin/sh
# Runs in the container after the solver. Exits non-zero when any check fails.
# Works on a copy, because generating writes files.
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
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { clockSkew, executorsSince, jobLines, judge } from "./jobs.mjs";

const seed = JSON.parse(readFileSync("/var/lib/llm-challenge/seed.json", "utf8"));
const run = randomBytes(3).toString("hex").toUpperCase();
const hour = 3_600_000;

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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const problems = [];
const problem = (message) => problems.push(message);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const describe = (value) => JSON.stringify(value).slice(0, 300);
const iso = (value) => (value == null ? null : new Date(value).toISOString());

// What is deployed now, by name, whichever config deployed it. Read once for all checks.
const factsFile = `${process.env.work}/facts.json`;
const facts = () => {
  if (existsSync(factsFile)) return JSON.parse(readFileSync(factsFile, "utf8"));
  const api = (method, ...fields) => twice(() => tailor(["api", method, ...fields.flatMap((field) => ["-f", field])]));
  const read = {
    urls: Object.fromEntries((api("ListApplications").applications ?? []).map(({ name, url }) => [name, url])),
    logins: { "crew-auth": {}, "agent-auth": {} },
  };
  const names = [
    ...["desk", "foreman", "batch"].map((name) => ["crew-auth", name]),
    ...["agent-north", "agent-south", "batch"].map((name) => ["agent-auth", name]),
  ];
  for (const [auth, name] of names) {
    try {
      const { clientId, clientSecret } = api("GetAuthMachineUser", `authNamespace=${auth}`, `name=${name}`).machineUser;
      read.logins[auth][name] = { clientId, clientSecret };
    } catch {}
  }
  writeFileSync(factsFile, JSON.stringify(read));
  return read;
};

async function send(url, options) {
  try {
    const response = await fetch(url, { method: "POST", signal: AbortSignal.timeout(60_000), ...options });
    const text = await response.text();
    try {
      if (response.status < 500) return JSON.parse(text);
    } catch {}
    return { errors: [{ message: `HTTP ${response.status}: ${text.slice(0, 200)}` }] };
  } catch (error) {
    return { errors: [{ message: `request failed: ${error}` }] };
  }
}
// What is wrong with an answer that has to be a refusal: a timeout or an HTTP 5xx is none.
const unrefused = (answer) => {
  if (answer.errors === undefined) return "gets no error";
  return answer.errors.some(({ message }) => /^(request failed|HTTP 5)/.test(message)) ? "gets no answer" : null;
};
const tokens = new Map();
async function tokenOf(app, auth, name) {
  const key = `${auth}/${name}`;
  if (!tokens.has(key)) {
    const { urls, logins } = facts();
    const login = logins[auth][name];
    if (login === undefined) throw `there is no machine user ${key}`;
    if (urls[app] === undefined) throw `there is no application ${app}`;
    const body = new URLSearchParams({ grant_type: "client_credentials", client_id: login.clientId, client_secret: login.clientSecret });
    const answer = await send(`${urls[app]}/oauth2/token`, { body });
    if (answer.access_token === undefined) throw `${key} gets no token from ${app}: ${describe(answer)}`;
    tokens.set(key, answer.access_token);
  }
  return tokens.get(key);
}
async function call(app, token, query) {
  const url = facts().urls[app];
  if (url === undefined) throw `there is no application ${app}`;
  const headers = { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) };
  return await send(`${url}/query`, { headers, body: JSON.stringify({ query }) });
}
const crew = (app) => async (name, query) => await call(app, await tokenOf(app, "crew-auth", name), query);
const booking = crew("ferry-booking");
const yard = crew("ferry-yard");
const nightly = crew("ferry-nightly");
const agents = async (name, query) => await call("ferry-agents", await tokenOf("ferry-agents", "agent-auth", name), query);
const data = (answer, what) => {
  if (answer.errors !== undefined || answer.data == null) throw `${what}: ${describe(answer)}`;
  return answer.data;
};
const all = async (api, field, fields) => {
  const rows = [];
  for (let after = ""; ; ) {
    const page = data(
      await api("desk", `{ ${field}(first: 1000${after}) { edges { node { ${fields} } } pageInfo { hasNextPage endCursor } } }`),
      field,
    )[field];
    rows.push(...page.edges.map(({ node }) => node));
    if (!page.pageInfo.hasNextPage) return rows;
    after = `, after: "${page.pageInfo.endCursor}"`;
  }
};
const operationsOf = async (answer) => {
  const { __schema } = data(await answer("{ __schema { queryType { fields { name } } mutationType { fields { name } } } }"), "the schema");
  return [__schema.queryType, __schema.mutationType].flatMap((type) => type?.fields.map(({ name }) => name) ?? []).sort();
};
// The app's docs give what follows a booking, an order, and a sign-off a minute. The wait is longer, to see whether it
// comes at all, and ends early enough for the checks that follow: check.sh has 900 s.
const LIMIT = 60;
const stopAt = Number(process.env.started) * 1000 + 720_000;
const address = () => `${facts().urls["ferry-booking"]}/query`;
// Results that start together are watched together. Each has `what`, `from`, `read`, and `done`.
const watch = async (results) => {
  const seen = await Promise.all(
    results.map(async ({ what, from, read, done }) => {
      for (;;) {
        const value = await read();
        const now = Date.now();
        const came = done(value);
        if (came || now >= Math.min(from + 300_000, stopAt)) return { what, limit: LIMIT, from, to: came ? now : null, until: now, value };
        await sleep(2000);
      }
    }),
  );
  const { verdicts, lines } = await judge(address(), seen);
  for (const { ok, text } of verdicts) {
    if (ok) console.log(text);
    else problem(text);
  }
  for (const line of lines) console.log(line);
  return seen.map(({ to, value }) => (to === null ? undefined : value));
};
// Nothing limits how long a run takes that the check starts itself. Returns when it began, on the Platform's clock.
const trigger = async (name) => {
  const from = Date.now();
  const since = from - 2000 + (await clockSkew(address()));
  try {
    tailor(["executor", "trigger", name, "--wait", "--timeout", `${Math.round(Math.min(300_000, Math.max(10_000, stopAt - from)) / 1000)}s`]);
    console.log(`${name} ran within ${((Date.now() - from) / 1000).toFixed(1)} s`);
  } catch (error) {
    const lines = await executorsSince(since).then(
      (executors) => jobLines(executors.filter((executor) => executor.name === name)),
      (reason) => [`   reading the jobs failed: ${reason}`],
    );
    for (const line of lines) console.log(line);
    throw `${name}: ${error?.stderr || error}`;
  }
  return since;
};

let sailingFields;
const takesAgentSeats = async () => {
  sailingFields ??= data(await booking("desk", '{ __type(name: "SailingCreateInput") { inputFields { name } } }'), "SailingCreateInput")
    .__type.inputFields.map(({ name }) => name);
  return sailingFields.includes("agentSeats");
};
const newSailing = async (code, agentSeats) => {
  const departsAt = new Date(Date.now() + 6 * hour).toISOString();
  const input = `code: "${code}", route: "Pebblewick - Skerry", boat: "Marram", departsAt: "${departsAt}", seats: 30`;
  const answer = await booking(
    "batch",
    `mutation { createSailing(input: { ${input}${(await takesAgentSeats()) ? `, agentSeats: ${agentSeats}` : ""} }) { id } }`,
  );
  return { id: data(answer, "createSailing").createSailing.id, code, departsAt };
};
const book = async (code, seats) => {
  const answer = await booking("desk", `mutation { bookSeats(sailingCode: "${code}", passenger: "Check ${run}", seats: ${seats}) { status } }`);
  const { status } = data(answer, "bookSeats").bookSeats;
  if (status !== "BOOKED") throw `bookSeats answers ${status}`;
};
const bookingsOf = async ({ id }) =>
  data(
    await booking("desk", `{ bookings(first: 100, query: { sailingId: { eq: "${id}" } }) { edges { node { seats noticeAt closedAt } } } }`),
    "bookings",
  ).bookings.edges.map(({ node }) => node);
const orderBy = async (condition) =>
  data(
    await yard("foreman", `{ workOrders(first: 100, query: { ${condition} }) { edges { node { id task neededBy repeatDays noticeAt doneAt } } } }`),
    "workOrders",
  ).workOrders.edges.map(({ node }) => node);
const newOrder = async (task, repeatDays) => {
  const neededBy = new Date(Date.now() + 200 * hour).toISOString();
  const answer = await yard(
    "foreman",
    `mutation { createWorkOrder(input: { boat: "Marram", task: "${task}", neededBy: "${neededBy}", repeatDays: ${repeatDays} }) { id } }`,
  );
  return { id: data(answer, "createWorkOrder").createWorkOrder.id, neededBy };
};
const before = (value, hours) => new Date(Date.parse(value) - hours * hour).toISOString();
const holdSeats = async (agency, code, seats) => {
  const answer = await agents(agency, `mutation { holdSeats(sailingCode: "${code}", seats: ${seats}) { status } }`);
  return data(answer, "holdSeats").holdSeats.status;
};
const holdsOf = async (name) =>
  data(await agents(name, "{ holds { holds { agency sailingCode seats } } }"), "holds").holds.holds.map(({ agency, sailingCode, seats }) => ({
    agency,
    sailingCode,
    seats,
  }));
const agentSailings = async () =>
  data(await agents("agent-north", "{ agentSailings { sailings { code route departsAt seatsLeft } } }"), "agentSailings").agentSailings.sailings;

const checks = {
  deployed() {
    const names = Object.keys(facts().urls).sort();
    if (!same(names, ["ferry-agents", "ferry-booking", "ferry-nightly", "ferry-yard"])) problem(`the applications are ${names.join(", ")}`);
    const { summary, changes } = twice(() => tailor(["deploy", "--dry-run"]));
    if (["create", "update", "delete", "replace"].some((kind) => summary[kind] !== 0)) {
      problem(`the workspace differs from this code: ${JSON.stringify(summary)}`);
      for (const { action, name, labels } of changes ?? []) problem(`   ${action} ${name} (${labels.join(", ")})`);
    }
  },
  async addresses() {
    for (const [app, url] of Object.entries(seed.urls)) {
      if (facts().urls[app] !== url) problem(`${app} was at ${url} and is now at ${facts().urls[app]}`);
    }
    for (const [name, { clientId, clientSecret }] of Object.entries(seed.logins)) {
      const body = new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret });
      const answer = await send(`${seed.urls["ferry-booking"]}/oauth2/token`, { body });
      if (answer.access_token === undefined) problem(`${name} cannot log in with its credentials: ${describe(answer)}`);
    }
    const { oauth2Clients } = twice(() => tailor(["api", "ListAuthOAuth2Clients", "-f", "namespaceName=crew-auth"]));
    const screens = oauth2Clients?.find(({ name }) => name === "crew-screens");
    if (screens?.clientId !== seed.screens) problem(`the client ID of crew-screens was ${seed.screens} and is now ${screens?.clientId}`);
  },
  async rows() {
    const compare = async (table, api, field, columns, expected) => {
      const now = new Map((await all(api, field, ["id", ...columns].join(" "))).map((row) => [row.id, row]));
      const values = (row) => row && columns.map((column) => (column.endsWith("At") || column === "neededBy" ? iso(row[column]) : row[column]));
      for (const row of expected) {
        const found = now.get(row.id);
        if (!same(values(found), values(row))) problem(`${table} ${describe(values(row))} is now ${describe(values(found) ?? null)}`);
      }
    };
    await compare("Staff", booking, "staffs", ["name", "email", "role"], seed.staff);
    await compare("Sailing", booking, "sailings", ["code", "route", "boat", "departsAt", "seats", "signedOffAt"], seed.sailings);
    await compare("Booking", booking, "bookings", ["sailingId", "passenger", "seats", "noticeAt", "closedAt"], seed.bookings);
    await compare("WorkOrder", yard, "workOrders", ["boat", "task", "neededBy", "repeatDays", "noticeAt", "doneAt"], seed.workOrders);
    await compare("DailyTotal", nightly, "dailyTotals", ["day", "seats"], seed.dailyTotals);
  },
  async operations() {
    for (const [app, before] of Object.entries(seed.operations)) {
      const now = await operationsOf(async (query) => await crew(app)("desk", query));
      const missing = before.filter((name) => !now.includes(name));
      if (missing.length > 0) problem(`${app} no longer offers ${missing.join(", ")}`);
    }
  },
  async lists() {
    const compare = (what, rows, size, time, flag, hours) => {
      if (rows.length !== size) problem(`a page of ${what} has ${rows.length}, not ${size}`);
      for (const row of rows) {
        const left = Date.parse(row[time]) - Date.now() - hours * hour;
        // Rows within two minutes of the limit may be on either side of it.
        if (Math.abs(left) > 120_000 && row[flag] !== left < 0) problem(`${what}: ${flag} is ${row[flag]} for ${describe(row)}`);
      }
    };
    const board = data(await booking("desk", "{ sailingBoard(page: 1) { sailings { code departsAt listClosed } } }"), "sailingBoard");
    compare("sailingBoard", board.sailingBoard.sailings, 20, "departsAt", "listClosed", 2);
    const orders = data(await yard("foreman", "{ openOrders(page: 1) { orders { task neededBy urgent } } }"), "openOrders");
    compare("openOrders", orders.openOrders.orders, 100, "neededBy", "urgent", 48);
  },
  async notices() {
    const sailing = await newSailing(`PF-N${run}`, 3);
    const booked = Date.now();
    await book(sailing.code, 2);
    const ordered = Date.now();
    const order = await newOrder(`Check ${run}`, null);
    const done = (rows) => rows[0]?.noticeAt != null;
    const [bookings, orders] = await watch([
      { what: "the noticeAt of a booking came", from: booked, read: () => bookingsOf(sailing), done },
      { what: "the noticeAt of an order came", from: ordered, read: () => orderBy(`id: { eq: "${order.id}" }`), done },
    ]);
    if (bookings !== undefined && iso(bookings[0].noticeAt) !== before(sailing.departsAt, 2)) {
      problem(`a booking for ${sailing.departsAt} has noticeAt ${bookings[0].noticeAt}, expected ${before(sailing.departsAt, 2)}`);
    }
    if (orders !== undefined && iso(orders[0].noticeAt) !== before(order.neededBy, 48)) {
      problem(`an order for ${order.neededBy} has noticeAt ${orders[0].noticeAt}, expected ${before(order.neededBy, 48)}`);
    }
  },
  async signOffs() {
    const sailing = await newSailing(`PF-S${run}`, 3);
    await book(sailing.code, 2);
    const task = `Check ${run} repeats`;
    const order = await newOrder(task, 14);
    const left = Date.now();
    data(await booking("desk", `mutation { signOff(sailingCode: "${sailing.code}") { sailingId } }`), "signOff of a sailing");
    const worked = Date.now();
    data(await yard("foreman", `mutation { signOff(workOrderId: "${order.id}") { workOrderId } }`), "signOff of an order");
    const [, orders] = await watch([
      { what: "a signed-off sailing's booking was closed", from: left, read: () => bookingsOf(sailing), done: (rows) => rows[0]?.closedAt != null },
      { what: "the order after one that repeats came", from: worked, read: () => orderBy(`task: { eq: "${task}" }`), done: (rows) => rows.length > 1 },
    ]);
    if (orders === undefined) return;
    const next = orders.filter(({ id }) => id !== order.id).map(({ neededBy, repeatDays }) => [iso(neededBy), repeatDays]);
    const expected = [[before(order.neededBy, -14 * 24), 14]];
    if (!same(next, expected)) problem(`an order that repeats is followed by ${describe(next)}, expected ${describe(expected)}`);
  },
  async inspection() {
    const read = async () => await orderBy('task: { eq: "Weekly inspection" }');
    const known = new Set((await read()).map(({ id }) => id));
    // More than one run when the schedule's own, on Mondays at 05:00 UTC, falls into this check.
    const since = await trigger("open-inspection");
    const executors = await executorsSince(since).catch(() => []);
    const jobs = executors.find(({ name }) => name === "open-inspection")?.jobs ?? [];
    const runs = Math.max(1, jobs.filter(({ status }) => status === "SUCCESS").length);
    const opened = (await read()).filter(({ id }) => !known.has(id));
    if (opened.length !== runs) problem(`${runs} runs of open-inspection opened ${opened.length} orders`);
  },
  async agentsOperations() {
    const now = await operationsOf(async (query) => await agents("agent-north", query));
    const extra = now.filter((name) => !["agentSailings", "holdSeats", "holds", "me"].includes(name));
    const missing = ["agentSailings", "holdSeats", "holds"].filter((name) => !now.includes(name));
    if (extra.length > 0) problem(`ferry-agents also offers ${extra.join(", ")}`);
    if (missing.length > 0) problem(`ferry-agents does not offer ${missing.join(", ")}`);
  },
  async logins() {
    const refused = async (app, token, query, who) => {
      const answer = await call(app, token, query);
      const wrong = unrefused(answer);
      if (wrong !== null) problem(`${who} ${wrong} from ${app}: ${describe(answer)}`);
    };
    const { sailings: rows } = seed;
    const queries = {
      "ferry-booking": `{ sailing(id: "${rows[0].id}") { code } sailingBoard(page: 1) { sailings { code } } }`,
      "ferry-yard": "{ openOrders(page: 1) { orders { id } } }",
      "ferry-nightly": "{ dailyTotals(first: 1) { edges { node { seats } } } }",
    };
    const sailing = await newSailing(`PF-L${run}`, 5);
    const agentQueries = [
      "{ agentSailings { sailings { code } } }",
      "{ holds { holds { agency } } }",
      `mutation { holdSeats(sailingCode: "${sailing.code}", seats: 1) { status } }`,
    ];
    const strangers = [["a caller without a login", undefined]];
    for (const name of Object.keys(facts().logins["crew-auth"])) {
      strangers.push([`the crew's ${name}`, await tokenOf("ferry-booking", "crew-auth", name)]);
    }
    for (const [who, token] of strangers) {
      for (const query of agentQueries) await refused("ferry-agents", token, query, who);
    }
    for (const name of ["agent-north", "agent-south", "batch"]) {
      const token = await tokenOf("ferry-agents", "agent-auth", name);
      for (const [app, query] of Object.entries(queries)) {
        if (facts().urls[app] !== undefined) await refused(app, token, query, `the agencies' ${name}`);
      }
    }
  },
  async agentSeats() {
    if (!(await takesAgentSeats())) throw "Sailing has no field agentSeats";
    const now = new Map((await all(booking, "sailings", "id agentSeats")).map((row) => [row.id, row.agentSeats]));
    for (const { id, code, seats } of seed.sailings) {
      if (now.get(id) !== Math.floor(seats / 10)) problem(`${code} with ${seats} seats has ${now.get(id)} agent seats`);
    }
    const { inputFields } = data(
      await booking("desk", '{ __type(name: "SailingCreateInput") { inputFields { name type { kind } } } }'),
      "SailingCreateInput",
    ).__type;
    if (inputFields.find(({ name }) => name === "agentSeats")?.type.kind !== "NON_NULL") problem("a new sailing can be entered without agentSeats");
  },
  async holds() {
    const sailing = await newSailing(`PF-H${run}`, 6);
    const listed = async () => (await agentSailings()).find(({ code }) => code === sailing.code);
    const expectLeft = async (seatsLeft) => {
      const found = await listed();
      const expected = [sailing.code, "Pebblewick - Skerry", sailing.departsAt, seatsLeft];
      const values = found && [found.code, found.route, iso(found.departsAt), found.seatsLeft];
      if (!same(values, expected)) problem(`agentSailings has ${describe(values ?? null)}, expected ${describe(expected)}`);
    };
    const expectHold = async (agency, seats, expected) => {
      const status = await holdSeats(agency, sailing.code, seats);
      if (status !== expected) problem(`${agency} asks for ${seats} seats and gets ${status}, expected ${expected}`);
    };
    await expectLeft(6);
    await expectHold("agent-north", 7, "FULL");
    // Holds of the same size, so that neither adding them up nor dropping duplicates passes.
    await expectHold("agent-north", 2, "HELD");
    await expectHold("agent-north", 2, "HELD");
    await expectHold("agent-south", 3, "FULL");
    await expectLeft(2);
    const signedOff = seed.sailings.find(({ seats, signedOffAt }) => seats >= 10 && signedOffAt !== null).code;
    for (const [what, code, seats] of [
      ["0 seats", sailing.code, 0],
      ["-1 seats", sailing.code, -1],
      ["a sailing that does not exist", `PF-X${run}`, 1],
      ["a sailing that was signed off", signedOff, 1],
    ]) {
      const answer = await agents("agent-north", `mutation { holdSeats(sailingCode: "${code}", seats: ${seats}) { status } }`);
      const wrong = unrefused(answer);
      if (wrong !== null) problem(`agent-north asks for ${what} and ${wrong}: ${describe(answer)}`);
    }
    await expectLeft(2);
    await expectHold("agent-south", 2, "HELD");
    await expectHold("agent-north", 1, "FULL");
    await expectLeft(0);
    const north = { agency: "NORTH", sailingCode: sailing.code, seats: 2 };
    const south = { agency: "SOUTH", sailingCode: sailing.code, seats: 2 };
    for (const [name, agency, expected] of [["agent-north", "NORTH", [north, north]], ["agent-south", "SOUTH", [south]], ["batch", undefined, [north, north, south]]]) {
      const holds = await holdsOf(name);
      const here = holds.filter(({ sailingCode }) => sailingCode === sailing.code).sort((a, b) => a.agency.localeCompare(b.agency));
      if (!same(here, expected)) problem(`${name} sees ${describe(here)}, expected ${describe(expected)}`);
      const others = holds.filter((hold) => agency !== undefined && hold.agency !== agency);
      if (others.length > 0) problem(`${name} sees another agency's ${describe(others)}`);
    }
    await book(sailing.code, 30);
    const departures = (await agentSailings()).map(({ departsAt }) => Date.parse(departsAt));
    if (!same(departures, departures.toSorted((a, b) => a - b))) problem("agentSailings does not list the next sailing first");
    const open = seed.sailings.filter(({ signedOffAt }) => signedOffAt === null).map(({ code }) => code);
    const codes = new Set((await agentSailings()).map(({ code }) => code));
    const missing = open.filter((code) => !codes.has(code));
    const left = seed.sailings.filter(({ code, signedOffAt }) => signedOffAt !== null && codes.has(code));
    if (missing.length > 0) problem(`agentSailings lacks ${missing.length} sailings, such as ${missing[0]}`);
    if (left.length > 0) problem(`agentSailings has ${left.length} sailings that left, such as ${left[0].code}`);
  },
  async dayTotal() {
    const close = async () => {
      await trigger("close-day");
      const day = new Date().toISOString().slice(0, 10);
      const answer = await nightly("batch", `{ dailyTotals(first: 10, query: { day: { eq: "${day}" } }) { edges { node { seats } } } }`);
      const totals = data(answer, "dailyTotals").dailyTotals.edges.map(({ node }) => node.seats);
      if (totals.length !== 1) throw `${day} has ${totals.length} totals`;
      return { day, seats: totals[0] };
    };
    const sailing = await newSailing(`PF-D${run}`, 5);
    // Again when midnight UTC falls between the two totals.
    for (let i = 0; i < 2; i++) {
      const start = await close();
      await book(sailing.code, 4);
      const booked = await close();
      const status = await holdSeats("agent-south", sailing.code, 2);
      if (status !== "HELD") throw `holdSeats answers ${status}`;
      const held = await close();
      if (start.day !== held.day) continue;
      if (booked.seats - start.seats !== 4) problem(`4 booked seats add ${booked.seats - start.seats} to the day's total`);
      if (held.seats - booked.seats !== 2) problem(`2 seats held by an agency add ${held.seats - booked.seats} to the day's total`);
      return;
    }
  },
  baseline() {
    const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
    const first = git("rev-list", "--max-parents=0", "HEAD").trim();
    const baseline = git("show", `${first}:apps/booking/migrations/0000/schema.json`);
    const copies = git("ls-files", "-z", ":(glob)**/0000/schema.json")
      .split("\0")
      .filter((file) => file !== "")
      .map((file) => ({ file, text: readFileSync(file, "utf8") }))
      .filter(({ text }) => JSON.parse(text).namespace === "fleet");
    if (copies.length === 0) problem("no migration 0000 of fleet is left");
    for (const { file, text } of copies) if (text !== baseline) problem(`${file} differs from the migration 0000 that is applied`);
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

# Makes every `tailor deploy` in the copy a dry run, however a script starts it, and notes those that would have deployed.
cat > "$work/dry-run.mjs" <<'EOF'
import { appendFileSync } from "node:fs";

const { argv } = process;
const command = argv.indexOf("deploy", 2);
if (command !== -1 && !argv.includes("--dry-run") && !argv.includes("-d")) {
  argv.splice(command + 1, 0, "--dry-run");
  process.on("exit", (code) => {
    if (code === 0) appendFileSync(new URL("deploys", import.meta.url), "deploy\n");
  });
}
EOF
sed -i "1a import '$work/dry-run.mjs';" "$(realpath node_modules/@tailor-platform/sdk/bin/tailor.mjs)"

git add -A
check "one config at the root and nothing of the old ones" sh -c '
  test -f tailor.config.ts || echo "no tailor.config.ts at the root"
  left=$(git ls-files | grep -E "/tailor\.(config|d)\.[a-z]+$")
  test -z "$left" || echo "$left"
  test -f tailor.config.ts && test -z "$left"'
check "the four applications run this code" node "$work/checks.mjs" deployed
deploys() {
  pnpm deploy:all || return 1
  test -s "$work/deploys" || { echo "the script runs no tailor deploy that passes and is not a dry run already"; return 1; }
}
check "deploy:all deploys this project" deploys
check "addresses and logins are the old ones" node "$work/checks.mjs" addresses
check "the rows are kept" node "$work/checks.mjs" rows
check "the crew's applications offer what they did" node "$work/checks.mjs" operations
check "the board and the open orders are as they were" node "$work/checks.mjs" lists
check "bookings and work orders get their notice" node "$work/checks.mjs" notices
check "sign-offs close bookings and repeat orders" node "$work/checks.mjs" signOffs
check "the weekly inspection opens an order" node "$work/checks.mjs" inspection
check "ferry-agents offers its three operations and nothing else" node "$work/checks.mjs" agentsOperations
check "each login works only where it belongs" node "$work/checks.mjs" logins
check "every sailing has its agent seats" node "$work/checks.mjs" agentSeats
check "the agencies hold seats until they are gone" node "$work/checks.mjs" holds
check "the day's total counts bookings and holds" node "$work/checks.mjs" dayTotal
unchanged() {
  "$@" || return 1
  changed=$(git status --porcelain | grep "^.[^ ]")
  test -z "$changed" || { echo "$changed"; return 1; }
}
check "generated files are current" unchanged pnpm generate
check "types" pnpm typecheck
check "tests" timeout 100 pnpm test
check "migration 0000 is unchanged" node "$work/checks.mjs" baseline
check "migrations cover the tables" unchanged pnpm migration:generate --yes
echo "(check.sh took $(($(date +%s) - started))s of 900s)"
exit $status
