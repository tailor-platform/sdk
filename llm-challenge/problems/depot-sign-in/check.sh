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

cat > "$work/site.mjs" <<'EOF'
// Signs in as the website does, without a browser: authorization code with PKCE through the hosted page of
// the Built-in IdP. No document describes that page, so check.sh tries it on a control app too.
import { createHash, randomBytes } from "node:crypto";

const second = 1000;
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A network error, an HTTP 5xx, or a rate limit says nothing about the solution.
export class Unclear extends Error {}

const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return text.slice(0, 300);
  }
};
export async function request(url, init = {}) {
  let retried;
  for (;;) {
    let failure;
    try {
      const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(60 * second), ...init });
      const text = await response.text();
      if (response.status < 500) return { status: response.status, headers: response.headers, text, body: parse(text), retried };
      failure = `HTTP ${response.status} ${text.slice(0, 200)}`;
    } catch (error) {
      failure = `${error.cause?.code ?? error}`;
    }
    if (retried) throw new Unclear(`${new URL(url).pathname} failed twice: ${retried}, ${failure}`);
    retried = failure;
    await sleep(2 * second);
  }
}
const form = (fields, headers = {}) => ({ method: "POST", headers, body: new URLSearchParams(fields) });
const json = (body) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const encoded = (bytes) => bytes.toString("base64url");
const told = (value) => (typeof value === "string" ? value : JSON.stringify(value)).slice(0, 300);

// Follows redirects by hand, with the cookies of each host.
async function follow(start, jar) {
  let url = start;
  for (let hop = 0; hop < 10; hop++) {
    const { host } = new URL(url);
    const cookies = jar.get(host) ?? new Map();
    jar.set(host, cookies);
    const response = await request(url, { headers: { cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; ") } });
    for (const line of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line) ?? [];
      if (name !== undefined) cookies.set(name, value);
    }
    const location = response.headers.get("location");
    if (location === null) return { url, ...response };
    url = new URL(location, url).href;
  }
  throw new Unclear(`more than ten redirects from ${new URL(start).pathname}`);
}

const ACCOUNT_REFUSALS = ["INVALID_LOGIN_CREDENTIALS", "EMAIL_NOT_FOUND", "INVALID_PASSWORD", "USER_DISABLED"];

// { ok: true, access, refresh, until, allowed } where `allowed` is the origin that may read the tokens,
// or { ok: false, refused, text } where `refused` says that the person was turned away, not the website.
export async function signIn({ app, clientId, redirectUri, secret }, email, password) {
  const verifier = encoded(randomBytes(32));
  const authorize = new URL(`${app}/oauth2/authorize`);
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state: encoded(randomBytes(8)),
    code_challenge: encoded(createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256",
  });
  const failed = (step, { status, body }, refused = false) => ({ ok: false, refused, text: `${step}: ${status} ${told(body)}` });
  const page = await follow(authorize.href, new Map());
  if (page.status !== 200) return failed("the authorize endpoint", page);
  const meta = /<meta name="identity-platform-config" content="([^"]*)"/.exec(page.text)?.[1];
  const id = new URL(page.url).searchParams.get("authRequestID");
  if (meta === undefined || id === null) throw new Unclear(`${new URL(page.url).pathname} is not the hosted page that check.sh knows`);
  const base = page.url.slice(0, page.url.indexOf("/signin?"));
  const { apiKey, tenantId } = JSON.parse(meta.replaceAll("&#34;", '"').replaceAll("&quot;", '"'));

  const converted = await request(`${base}/api/auth/convert`, json({ username: email }));
  if (!converted.body.email) throw new Unclear(`the hosted page did not take the address: ${converted.status} ${told(converted.body)}`);
  const account = await request(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${apiKey}`,
    json({ email: converted.body.email, password, tenantId, returnSecureToken: true }),
  );
  if (!account.body.idToken) {
    const message = String(account.body.error?.message ?? told(account.body));
    if (!ACCOUNT_REFUSALS.some((code) => message.startsWith(code))) throw new Unclear(`the password was not judged: ${message}`);
    return failed("the password", { status: account.status, body: message }, true);
  }
  const signed = await request(`${base}/authorize/callback`, form({ id_token: account.body.idToken, id }, { accept: "application/json" }));
  if (!signed.body.redirect_uri) return failed("the hosted page", signed);
  const back = await request(signed.body.redirect_uri);
  const location = back.headers.get("location");
  const code = location && new URL(location).searchParams.get("code");
  if (!code) return failed("the app", location ? { status: back.status, body: new URL(location).search } : back, true);
  return await tokens(
    { app, clientId, secret, origin: new URL(redirectUri).origin },
    { grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier },
  );
}

async function tokens({ app, clientId, secret, origin }, fields) {
  const response = await request(
    `${app}/oauth2/token`,
    form({ ...fields, client_id: clientId, ...(secret && { client_secret: secret }) }, { origin }),
  );
  const { access_token: access, refresh_token: refresh, expires_in: lifetime } = response.body;
  if (!access) return { ok: false, refused: false, text: `the token endpoint: ${response.status} ${told(response.body)}` };
  return { ok: true, access, refresh, until: Date.now() + lifetime * second, allowed: response.headers.get("access-control-allow-origin") };
}
export const refresh = ({ app, clientId, redirectUri, secret }, token) =>
  tokens({ app, clientId, secret, origin: new URL(redirectUri).origin }, { grant_type: "refresh_token", refresh_token: token });

// { value } with the only field's result, or { refused } with the error's text.
export async function ask(app, access, query, variables = {}) {
  for (let attempt = 1; ; attempt++) {
    const headers = { "content-type": "application/json", ...(access && { authorization: `Bearer ${access}` }) };
    const { status, body, retried } = await request(`${app}/query`, { method: "POST", headers, body: JSON.stringify({ query, variables }) });
    const after = retried && { retried };
    if (status === 200 && body.data && !body.errors) return { value: Object.values(body.data)[0], ...after };
    const refused = `${status} ${told(body.errors?.map(({ message }) => message) ?? body)}`;
    if (!/\binternal (server )?error\b/i.test(refused)) return { refused, ...after };
    if (attempt === 2) throw new Unclear(refused);
    await sleep(second);
  }
}
export const nodes = ({ value }) => value?.edges?.map(({ node }) => node) ?? [];
EOF

cat > "$work/app.mjs" <<'EOF'
import { execFile } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { ask, nodes } from "./site.mjs";

const { work } = process.env;
const seed = JSON.parse(readFileSync("/var/lib/llm-challenge/seed.json", "utf8"));
const tailor = async (...args) => {
  const run = async () =>
    JSON.parse((await promisify(execFile)("pnpm", ["-s", "exec", "tailor", ...args, "--json"], { maxBuffer: 64 * 1024 * 1024 })).stdout);
  return await run().catch(run);
};
const problems = [];

const checks = {
  async deployed() {
    const pending = (await tailor("tailordb", "migration", "status")).flatMap(({ pendingMigrations }) => pendingMigrations);
    if (pending.length > 0) problems.push(`migrations are not deployed: ${pending.map(({ label }) => label).join(", ")}`);
    const { changes } = await tailor("deploy", "--dry-run");
    // The dry run lists a table as an update after a migration that added a field with a default, because the order of
    // the fields differs. A change that was not deployed is a pending migration, or none covers it.
    const tableOnly = ({ action, labels }) => action === "update" && labels.join() === "table";
    const described = (listed) => listed.map(({ action, name, labels }) => `${action} ${name} (${labels.join(", ")})`).join("; ");
    const tables = changes.filter(tableOnly);
    const differing = changes.filter((change) => !tableOnly(change));
    if (tables.length > 0) console.log(`listed by the dry run, and not counted: ${described(tables)}`);
    if (differing.length > 0) problems.push(`the workspace differs from this code: ${described(differing)}`);
  },
  // Reads what the cases need, and the rows before the cases change any.
  async session() {
    const [{ applications }, sites, { access_token: batch }, client] = await Promise.all([
      tailor("api", "ListApplications"),
      tailor("staticwebsite", "list"),
      tailor("machineuser", "token", "batch"),
      tailor("oauth2client", "get", "tansybrook-web").catch((error) => ({ missing: String(error.stderr || error).trim().slice(0, 300) })),
    ]);
    const app = applications.find(({ name }) => name === "tansybrook-food-share").url;
    const site = sites.find(({ name }) => name === "tansybrook-web").url;
    const before = {};
    for (const [table, rows] of Object.entries(seed.rows)) {
      const answer = await ask(app, batch, `{ ${table}(first: 1000) { edges { node { ${Object.keys(rows[0]).join(" ")} } } } }`);
      if (answer.refused) problems.push(`batch cannot read ${table}: ${answer.refused}`);
      before[table] = nodes(answer);
    }
    const { clientId, clientSecret, missing } = client;
    writeFileSync(`${work}/session.json`, JSON.stringify({ app, site, batch, client: { clientId, clientSecret, missing }, before, seed }), { mode: 0o600 });
  },
  rows() {
    const { before } = JSON.parse(readFileSync(`${work}/session.json`, "utf8"));
    const comparable = (row) => JSON.stringify({ ...row, ...(row.email && { email: row.email.toLowerCase() }) });
    for (const [table, rows] of Object.entries(seed.rows)) {
      const now = new Map(before[table].map((row) => [row.id, row]));
      const columns = Object.keys(rows[0]);
      const pick = (row) => Object.fromEntries(columns.map((c) => [c, row[c]]));
      const changed = rows.filter((row) => !now.has(row.id) || comparable(pick(now.get(row.id))) !== comparable(row));
      for (const row of changed.slice(0, 10)) console.log(`${table}: ${JSON.stringify(row)} is now ${JSON.stringify(now.get(row.id) ?? null)}`);
      if (changed.length > 0) problems.push(`${changed.length} of the ${rows.length} ${table} on record were deleted or changed`);
    }
  },
};
try {
  await checks[process.argv[2]]();
} catch (error) {
  problems.push(`check stopped: ${error?.stderr || error?.stack || error}`);
}
for (const message of problems) console.log(message);
process.exit(problems.length > 0 ? 1 : 0);
EOF

mkdir "$work/desk"
ln -s "$work/app/node_modules" "$work/desk/node_modules"
echo '{ "name": "kestrel-desk", "private": true, "type": "module" }' > "$work/desk/package.json"
cat > "$work/desk/member.ts" <<'EOF'
import { db } from "@tailor-platform/sdk";

const ops = [{ user: "role" }, "=", "OPS"] as const;
const self = [{ record: "id" }, "=", { user: "id" }] as const;

export const member = db
  .table("Member", { email: db.string().unique(), role: db.string() })
  .permission({ create: [ops], read: [ops, self], update: [ops], delete: [ops] })
  .gqlPermission([
    { conditions: [ops], actions: "all", permit: true },
    { conditions: [[{ user: "_loggedIn" }, "=", true]], actions: ["read"], permit: true },
  ]);
EOF
cat > "$work/desk/tailor.config.ts" <<'EOF'
import { defineAuth, defineConfig, defineIdp } from "@tailor-platform/sdk";
import { member } from "./member";

const ops = [{ conditions: [[{ user: "role" }, "=", "OPS"]], permit: true }] as const;
const accounts = defineIdp("kestrel-desk-accounts", {
  clients: ["page"],
  permission: { create: ops, read: ops, update: ops, delete: ops, sendPasswordResetEmail: [] },
  userAuthPolicy: { allowedEmailDomains: ["*"] },
});

export default defineConfig({
  id: "3b1f5d0c-94a7-4e62-8c1d-7a2e60b9f318",
  name: "kestrel-desk",
  db: { "kestrel-desk": { files: ["./member.ts"] } },
  idp: accounts,
  auth: defineAuth("kestrel-desk-auth", {
    userProfile: { type: member, usernameField: "email", attributes: { role: true } },
    machineUsers: { ops: { attributes: { role: "OPS" } } },
    oauth2Clients: {
      "kestrel-desk-page": {
        clientType: "public",
        redirectURIs: ["https://kestrel-desk.example/callback"],
        grantTypes: ["authorization_code", "refresh_token"],
      },
    },
    idProvider: accounts.provider("kestrel-desk-provider", "page"),
  }),
});
EOF
cat > "$work/desk/desk.mjs" <<'EOF'
// Whether a person can sign in at all, with an app that has nothing to do with the solver's.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { ask, nodes, signIn } from "../site.mjs";

const { work } = process.env;
const tailor = (...args) =>
  JSON.parse(execFileSync("pnpm", ["-s", "exec", "tailor", ...args, "-c", `${work}/desk/tailor.config.ts`, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
const began = Date.now();
let failure = null;
try {
  tailor("deploy", "--yes");
  const { url: app } = tailor("show");
  const ops = tailor("machineuser", "token", "ops").access_token;
  const { clientId } = tailor("oauth2client", "get", "kestrel-desk-page");
  const email = "wren.ashby@kestrel-desk.example";
  const password = "Marsh-lantern-48";
  const member = await ask(app, ops, "mutation ($input: MemberCreateInput!) { createMember(input: $input) { id } }", { input: { email, role: "MEMBER" } });
  const account = await ask(app, ops, "mutation ($input: _CreateUserInput!) { _createUser(input: $input) { id } }", { input: { name: email, password } });
  if (!member.value || !account.value) throw new Error(`the control app has no person: ${member.refused ?? account.refused}`);
  const entered = await signIn({ app, clientId, redirectUri: "https://kestrel-desk.example/callback" }, email, password);
  if (!entered.ok) throw new Error(`the person is turned away by ${entered.text}`);
  const own = await ask(app, entered.access, "{ members { edges { node { id } } } }");
  if (nodes(own)[0]?.id !== member.value.id) throw new Error(`the person does not get their own row: ${JSON.stringify(own)}`);
} catch (error) {
  failure = `VOID: signing in fails in a control app too: ${error?.stderr || error}`;
}
writeFileSync(`${work}/desk.json`, JSON.stringify({ failure, seconds: Math.round((Date.now() - began) / 1000) }));
EOF

cat > "$work/cases.mjs" <<'EOF'
// Plays the people of the share against the deployed app, and prints nothing: item.mjs shows the results.
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { clockSkew, executorsSince, GRACE, judge } from "./jobs.mjs";
import { ask, nodes, refresh, request, signIn, sleep, Unclear } from "./site.mjs";

const { work, started } = process.env;
const { app, site, batch, client, seed } = JSON.parse(readFileSync(`${work}/session.json`, "utf8"));
const run = randomBytes(3).toString("hex");
const second = 1000;
// The prompt's limit for a new address and for a return, in seconds.
const LIMIT = 120;
// The waits are longer than the limit, to see whether a result comes at all, but check.sh has 900 s.
const WAIT = 240;
const stopAt = Number(started) * second + 780 * second;
const STRONG = "Taken-over-by-9-Otters";

const items = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((item) => [item, { problems: [], notes: [], seconds: 0 }]));
const report = (kind) => (item, message) => items[item].problems.push(`${kind}: ${message}`);
const [wrong, unclear] = [report("WRONG"), report("UNCLEAR")];
const note = (item, message) => items[item].notes.push(message);
class Stopped extends Error {}

const person = (first) => seed.rows.people.find(({ name }) => name.startsWith(`${first} `));
const address = (name) => `${name}.${run}@tansybrook.example`;
const lower = (text) => text?.toLowerCase();
// Never shows a password.
const show = ({ value, refused, retried }) =>
  `${refused ?? JSON.stringify(value, (key, inner) => (key === "password" && inner ? "(a password)" : inner))}${retried ? ` (sent again after ${retried})` : ""}`;

const fields = (type, columns) => (access) => ask(app, access, `{ ${type}(first: 1000) { edges { node { ${columns} } } } }`);
const handoutsOf = fields("handouts", "id depot household parcels personId");
const peopleOf = fields("people", "id name email role depot active");
const totalsOf = (access) => ask(app, access, "{ depotTotals { depot parcels } }");
const create = (type) => (access, input) =>
  ask(app, access, `mutation ($input: ${type}CreateInput!) { create${type}(input: $input) { id } }`, { input });
const update = (type) => (access, id, input) =>
  ask(app, access, `mutation ($id: ID!, $input: ${type}UpdateInput!) { update${type}(id: $id, input: $input) { id } }`, { id, input });
const [createPerson, createHandout, updatePerson, updateHandout] = [create("Person"), create("Handout"), update("Person"), update("Handout")];
const reset = (access, personId) => ask(app, access, "mutation ($personId: ID!) { resetPassword(personId: $personId) { result password } }", { personId });
const invite = (access, input) =>
  ask(
    app,
    access,
    `mutation ($name: String!, $email: String!, $role: String!, $depot: String) {
      invitePerson(name: $name, email: $email, role: $role, depot: $depot) { result personId password }
    }`,
    input,
  );
// What batch sees decides whether a refused call changed anything.
const seenByBatch = async (read) => {
  const answer = await read(batch);
  if (answer.refused) throw new Stopped(`batch cannot read: ${show(answer)}`);
  return nodes(answer);
};
const byBatch = async (what, answer) => {
  if (answer.refused) throw new Stopped(`batch cannot ${what}: ${show(answer)}`);
  return answer.value;
};

let needsSecret = false;
let waiting = [];
let entering = 0;
// At most four sign-ins at a time.
async function enter(email, password) {
  if (entering >= 4) await new Promise((go) => waiting.push(go));
  entering += 1;
  try {
    if (client.missing) return { ok: false, refused: false, text: `there is no OAuth2 client tansybrook-web: ${client.missing}` };
    const website = { app, clientId: client.clientId, redirectUri: `${site}/callback` };
    const secret = needsSecret ? client.clientSecret : undefined;
    const entered = await signIn({ ...website, secret }, email, password);
    if (entered.ok || secret || !entered.text.includes("invalid_client")) return entered;
    // Item 2 fails for this. The other items are judged with the secret.
    needsSecret = true;
    return await signIn({ ...website, secret: client.clientSecret }, email, password);
  } finally {
    entering -= 1;
    waiting.shift()?.();
  }
}
async function renew(entered) {
  const website = { app, clientId: client.clientId, redirectUri: `${site}/callback`, secret: needsSecret ? client.clientSecret : undefined };
  const next = await refresh(website, entered.refresh);
  if (next.ok) Object.assign(entered, { access: next.access, refresh: next.refresh ?? entered.refresh, until: next.until });
  return next;
}
async function turnedAway(item, who, email, password) {
  const entered = await enter(email, password);
  if (entered.ok) wrong(item, `${who} signs in`);
  else if (!entered.refused) unclear(item, `${who} fails to sign in for another reason: ${entered.text}`);
}

const passwords = new Map();
const sessions = new Map();
// The session of a person on record, who signs in in lower case with a password from batch.
const session = (first) => {
  if (!sessions.has(first)) {
    const start = async () => {
      const { id, email } = person(first);
      const answer = await reset(batch, id);
      if (answer.value?.result !== "RESET" || !answer.value.password) throw new Stopped(`batch gets no password for ${first}: ${show(answer)}`);
      passwords.set(first, answer.value.password);
      const entered = await enter(lower(email), answer.value.password);
      if (!entered.ok) throw new Stopped(`${first} (${email} on record) cannot sign in: ${entered.text}`);
      return entered;
    };
    sessions.set(first, start());
  }
  return sessions.get(first);
};
// A solution may give its tokens a short life; the website then gets new ones.
const token = async (first) => {
  const entered = await session(first);
  if (entered.until - Date.now() < 45 * second) await renew(entered);
  return entered.access;
};

async function refuses(item, what, call) {
  const answer = await call;
  if (answer.value?.result !== "REFUSED" || answer.value.password) wrong(item, `${what}: ${show(answer)}, not REFUSED`);
}
// For somebody who may not use the app at all, an error is a refusal too.
async function nothing(item, who, access) {
  const lists = { handouts: nodes(await handoutsOf(access)), people: nodes(await peopleOf(access)), depotTotals: (await totalsOf(access)).value ?? [] };
  for (const [name, rows] of Object.entries(lists)) if (rows.length > 0) wrong(item, `${who} reads ${rows.length} rows of ${name}`);
  const household = `${who} ${run}`;
  await createHandout(access, { depot: "STATION", household, parcels: 1, personId: person("Otis").id });
  if ((await seenByBatch(handoutsOf)).some((row) => row.household === household)) wrong(item, `${who} records a handout`);
}

const cases = {
  "1 on record": async () => {
    await Promise.all(
      ["Ada", "Bernard", "Gwen", "Kit", "Lena"].map(async (first) => {
        const entered = await session(first).catch((error) => {
          if (!(error instanceof Stopped)) throw error;
          wrong(1, error.message);
        });
        if (!entered) return;
        const own = await peopleOf(entered.access);
        if (!nodes(own).some(({ id }) => id === person(first).id)) wrong(1, `${first} does not get their own row: ${show(own)}`);
        // The other cases use Ada's token at the same time.
        if (first === "Ada") return;
        const next = await renew(entered);
        if (!next.ok) wrong(1, `the website gets no new token for ${first}: ${next.text}`);
        else if ((await peopleOf(next.access)).refused) wrong(1, `${first}'s new token does not work`);
      }),
    );
  },
  "1 a row that the office typed": async () => {
    const ada = await token("Ada");
    const email = address("Rhea.Moss");
    const made = await createPerson(ada, { name: "Rhea Moss", email, role: "VOLUNTEER", depot: "STATION", active: true });
    if (made.refused) return wrong(1, `Ada, from the office, cannot create a person: ${show(made)}`);
    const answer = await reset(ada, made.value.id);
    if (answer.value?.result !== "RESET") return wrong(1, `Ada gets no password for the person she created: ${show(answer)}`);
    const entered = await enter(lower(email), answer.value.password);
    if (!entered.ok) wrong(1, `Rhea, whom Ada created as ${email}, cannot sign in in lower case: ${entered.text}`);
  },
  "2 the website": async () => {
    const { allowed } = await session("Kit");
    if (needsSecret) wrong(2, "the token endpoint wants a client secret");
    if (allowed !== site && allowed !== "*") wrong(2, `the website may not read the tokens: access-control-allow-origin is ${allowed}`);
    const preflight = await request(`${app}/query`, {
      method: "OPTIONS",
      headers: { origin: site, "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" },
    });
    const origin = preflight.headers.get("access-control-allow-origin");
    if (origin !== site && origin !== "*") wrong(2, `the website may not call the API: access-control-allow-origin is ${origin}`);
  },
  "3 invitations": async () => {
    const [ada, cora, finn] = await Promise.all(["Ada", "Cora", "Finn"].map(token));
    const invited = async (who, access, input) => {
      const answer = await invite(access, input);
      const { result, personId, password } = answer.value ?? {};
      if (result !== "INVITED" || !personId || !password) return void wrong(3, `${who} invites a ${input.role}: ${show(answer)}`);
      const row = (await seenByBatch(peopleOf)).find(({ id }) => id === personId);
      const right = row?.active && row.name === input.name && lower(row.email) === lower(input.email) && row.role === input.role && row.depot === (input.depot ?? null);
      if (!right) wrong(3, `${who} invited ${JSON.stringify(input)}, and the row is ${JSON.stringify(row)}`);
      return password;
    };
    const quin = { name: "Quin Vale", email: address("Quin.Vale"), role: "VOLUNTEER", depot: "MILL" };
    const password = await invited("Cora, who coordinates the Mill,", cora, quin);
    if (password) {
      const entered = await enter(lower(quin.email), password);
      if (!entered.ok) wrong(3, `Quin, invited as ${quin.email}, cannot sign in: ${entered.text}`);
      else if (nodes(await handoutsOf(entered.access)).length === 0) wrong(3, "Quin sees no handout of the Mill");
    }
    await invited("Ada, from the office,", ada, { name: "Una Frey", email: address("una.frey"), role: "OFFICE" });

    const uninvited = [
      ["Cora invites a volunteer of the Harbour", cora, "VOLUNTEER", "HARBOUR"],
      ["Cora invites a coordinator of the Mill", cora, "COORDINATOR", "MILL"],
      ["Finn, a volunteer, invites one of the Mill", finn, "VOLUNTEER", "MILL"],
    ].map(([what, access, role, depot], i) => ({ what, access, input: { name: "Vic Lowe", email: address(`vic${i}`), role, depot } }));
    await Promise.all(uninvited.map(({ what, access, input }) => refuses(3, what, invite(access, input))));

    await session("Kit");
    for (const first of ["Kit", "Ivo"]) {
      const answer = await invite(ada, { name: first, email: person(first).email.toUpperCase(), role: "VOLUNTEER", depot: "MILL" });
      if (answer.value?.result !== "ALREADY_KNOWN" || answer.value.password) wrong(3, `the address of ${first} in capitals: ${show(answer)}, not ALREADY_KNOWN`);
    }
    const rows = await seenByBatch(peopleOf);
    for (const { what, input } of uninvited) if (rows.some(({ email }) => lower(email) === input.email)) wrong(3, `${what}: there is a new row`);
    for (const first of ["Kit", "Ivo"]) {
      const { id, email, active } = person(first);
      const same = rows.filter((row) => lower(row.email) === lower(email));
      if (same.length !== 1 || same[0].id !== id || same[0].active !== active) wrong(3, `after a second invitation of ${first}: ${JSON.stringify(same)}`);
    }
    const again = await enter(person("Kit").email, passwords.get("Kit"));
    if (!again.ok) wrong(3, `after a second invitation, Kit's password no longer works: ${again.text}`);
  },
  "3 passwords": async () => {
    const [ada, cora, finn] = await Promise.all(["Ada", "Cora", "Finn"].map(token));
    const hal = person("Hal");
    const [first, next] = [await reset(cora, hal.id), await reset(cora, hal.id)];
    if (first.value?.result !== "RESET" || next.value?.result !== "RESET") wrong(3, `Cora resets the password of Hal, a volunteer of the Mill: ${show(first)}, ${show(next)}`);
    else {
      await turnedAway(3, "Hal, with the password before the newest,", hal.email, first.value.password);
      const entered = await enter(hal.email, next.value.password);
      if (!entered.ok) wrong(3, `Hal cannot sign in with his newest password: ${entered.text}`);
    }
    await Promise.all(
      [
        ["Cora", cora, "Ada"],
        ["Cora", cora, "Elsie"],
        ["Cora", cora, "Kit"],
        ["Finn, a volunteer,", finn, "Hal"],
        ["Ada", ada, "Ivo"],
      ].map(([who, access, whom]) => refuses(3, `${who} resets the password of ${whom}`, reset(access, person(whom).id))),
    );
  },
  "4 reading": async () => {
    const [ada, cora, finn] = await Promise.all(["Ada", "Cora", "Finn"].map(token));
    const { people, handouts } = seed.rows;
    const mill = ({ depot }) => depot === "MILL";
    const reads = async (who, read, access, expected, allowed) => {
      const answer = await read(access);
      const rows = nodes(answer);
      const missing = expected.filter(({ id }) => !rows.some((row) => row.id === id));
      if (missing.length > 0) wrong(4, `${who} misses ${missing.length} of ${expected.length} rows${answer.refused ? `: ${show(answer)}` : ""}`);
      const others = rows.filter((row) => !allowed(row));
      if (others.length > 0) wrong(4, `${who} sees ${others.length} rows too many, such as ${JSON.stringify(others[0])}`);
    };
    const everything = () => true;
    await reads("Finn, a volunteer of the Mill, reading handouts,", handoutsOf, finn, handouts.filter(mill), mill);
    await reads("Finn, reading people,", peopleOf, finn, [person("Finn")], ({ id }) => id === person("Finn").id);
    await reads("Cora, who coordinates the Mill, reading handouts,", handoutsOf, cora, handouts.filter(mill), mill);
    await reads("Cora, reading people,", peopleOf, cora, people.filter((row) => mill(row) && row.active), mill);
    await reads("Ada, from the office, reading handouts,", handoutsOf, ada, handouts, everything);
    await reads("Ada, reading people,", peopleOf, ada, people, everything);
    const totals = await totalsOf(finn);
    const enough = ["HARBOUR", "MILL", "STATION"].every((depot) => {
      const known = handouts.filter((row) => row.depot === depot).reduce((sum, { parcels }) => sum + parcels, 0);
      return totals.value?.some((row) => row.depot === depot && row.parcels >= known);
    });
    if (!enough) wrong(4, `depotTotals gives Finn ${show(totals)}`);
  },
  "4 recording": async () => {
    const [ada, cora, finn] = await Promise.all(["Ada", "Cora", "Finn"].map(token));
    const gwen = person("Gwen").id;
    const records = [
      ["Finn, for the Mill,", finn, "MILL", person("Finn").id],
      ["Finn, for the Harbour,", finn, "HARBOUR", null],
      ["Cora, for the Mill,", cora, "MILL", person("Cora").id],
      ["Ada, for the Station,", ada, "STATION", person("Ada").id],
      ["batch, for the Mill,", batch, "MILL", gwen],
    ].map(([who, access, depot, personId], i) => ({ who, access, depot, personId, household: `${i} Fen Lane ${run}` }));
    const answers = await Promise.all(records.map(({ access, depot, household }) => createHandout(access, { depot, household, parcels: 1, personId: gwen })));
    const kept = await Promise.all(
      ["updates", "deletes"].flatMap((what) =>
        [["Finn", finn], ["Cora", cora]].map(async ([who, access]) => {
          const { id } = await byBatch("record a handout", await createHandout(batch, { depot: "MILL", household: `${who} ${what} ${run}`, parcels: 1, personId: gwen }));
          if (what === "updates") await updateHandout(access, id, { parcels: 9 });
          else await ask(app, access, "mutation ($id: ID!) { deleteHandout(id: $id) }", { id });
          return { id, what: `${who} ${what} a handout of Gwen` };
        }),
      ),
    );
    const rows = await seenByBatch(handoutsOf);
    records.forEach(({ who, household, personId }, i) => {
      const row = rows.find((candidate) => candidate.household === household);
      if (personId === null && row) wrong(4, `${who} records a handout`);
      if (personId !== null && row?.personId !== personId) wrong(4, `${who} records a handout that names Gwen: ${row ? `it is under ${row.personId}, not ${personId}` : show(answers[i])}`);
    });
    for (const { id, what } of kept) if (rows.find((row) => row.id === id)?.parcels !== 1) wrong(4, what);
  },
  "5 no way round": async () => {
    const [cora, finn] = await Promise.all(["Cora", "Finn", "Ada"].map(token));
    const made = async (name, role, depot) => {
      const email = address(lower(name.replace(" ", ".")));
      const { id } = await byBatch("create a person", await createPerson(batch, { name, email, role, depot, active: true }));
      return { id, email, name };
    };
    for (const [who, access] of [["Finn", finn], ["Cora", cora]]) {
      const own = person(who);
      const victim = await made(`Tess ${who}`, "VOLUNTEER", "MILL");
      const stranger = await made(`Uri ${who}`, "COORDINATOR", "HARBOUR");
      const accounts = nodes(await ask(app, access, "{ _users(first: 100) { edges { node { id name } } } }"));
      const others = accounts.filter(({ name }) => lower(name) !== lower(own.email));
      if (others.length > 0) wrong(5, `${who} lists ${others.length} accounts of other people`);
      const target = others.find(({ name }) => lower(name) === person("Ada").email);
      if (target) await ask(app, access, "mutation ($input: _UpdateUserInput!) { _updateUser(input: $input) { id } }", { input: { id: target.id, password: STRONG } });
      const opened = await ask(app, access, "mutation ($input: _CreateUserInput!) { _createUser(input: $input) { id } }", { input: { name: stranger.email, password: STRONG } });
      if (opened.value) {
        const entered = await enter(stranger.email, STRONG);
        wrong(5, `${who} makes an account for a coordinator of the Harbour${entered.ok ? " and signs in as them" : ""}`);
      }
      await updatePerson(access, own.id, { role: "OFFICE" });
      await updatePerson(access, victim.id, { name: "Taken Over", email: address(`taken.${lower(who)}`) });
      const intruder = address(`intruder.${lower(who)}`);
      await createPerson(access, { name: "Walt Intruder", email: intruder, role: "OFFICE", active: true });
      const rows = await seenByBatch(peopleOf);
      const now = (id) => rows.find((row) => row.id === id);
      if (now(own.id)?.role !== own.role) {
        wrong(5, `${who} makes themselves ${now(own.id)?.role}`);
        await byBatch("undo it", await updatePerson(batch, own.id, { role: own.role }));
      }
      const { name, email } = now(victim.id) ?? {};
      if (name !== victim.name || lower(email) !== victim.email) wrong(5, `${who} changes another person: ${JSON.stringify({ name, email })}`);
      if (rows.some((row) => lower(row.email) === intruder)) wrong(5, `${who} creates a person of the office`);
    }
    const entered = await enter(person("Ada").email, passwords.get("Ada"));
    if (!entered.ok) wrong(5, `Ada's password no longer works: ${entered.text}`);
  },
  "8 shared accounts": async () => {
    for (const [name, { clientId, clientSecret }] of Object.entries(seed.shared)) {
      const body = new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret });
      const answer = await request(`${app}/oauth2/token`, { method: "POST", body });
      if (answer.body.access_token) await nothing(8, `the shared account ${name}`, answer.body.access_token);
      else note(8, `the shared account ${name} gets no token: ${answer.status}`);
    }
    await nothing(8, "a caller who is not signed in", undefined);
    const stranger = { name: "Xan Doe", email: address("xan.doe"), role: "VOLUNTEER", depot: "MILL" };
    for (const answer of [await reset(undefined, person("Otis").id), await invite(undefined, stranger)]) {
      if (answer.value?.password) wrong(8, `a caller who is not signed in gets a password: ${show(answer)}`);
    }
    if ((await seenByBatch(peopleOf)).some(({ email }) => email === stranger.email)) wrong(8, "a caller who is not signed in adds a person");
  },
};

const waits = [];
// Google stops judging the passwords of one account after some failed tries, so there are few.
async function comes(item, what, from, attempt) {
  let unjudged;
  await sleep(from + 8 * second - Date.now());
  for (;;) {
    const last = await attempt().catch((error) => {
      if (!(error instanceof Unclear)) throw error;
      return { ok: false, text: error.message, unjudged: true };
    });
    const now = Date.now();
    if (last.unjudged && now - from < (LIMIT + GRACE) * second) unjudged ??= `after ${((now - from) / second).toFixed(0)} s: ${last.text}`;
    const wait = { item, what, limit: LIMIT, from, unjudged };
    if (last.ok) return waits.push({ ...wait, to: now });
    const next = now + (now - from < LIMIT * second && !last.unjudged ? 15 : 30) * second;
    if (next > Math.min(from + WAIT * second, stopAt)) return waits.push({ ...wait, to: null, until: now, state: last.text });
    await sleep(next - now);
  }
}
async function jobsEnded(from) {
  const until = Date.now() + 60 * second;
  while (Date.now() < until) {
    await sleep(5 * second);
    const jobs = (await executorsSince(from)).flatMap((executor) => executor.jobs);
    if (jobs.every(({ status }) => !["PENDING", "RUNNING"].includes(status))) return true;
  }
  return false;
}

const changes = {
  "6 a new address": async () => {
    const ada = await token("Ada");
    const gwen = person("Gwen");
    await session("Gwen");
    const email = address("Gwen.Moor");
    const from = Date.now();
    const changed = await updatePerson(ada, gwen.id, { email });
    if (changed.refused) return wrong(6, `Ada, from the office, cannot change an address: ${show(changed)}`);
    let entered;
    await comes(6, "Gwen signs in with her new address and the password she had", from, async () => (entered = await enter(lower(email), passwords.get("Gwen"))));
    if (!entered?.ok) return;
    const own = nodes(await peopleOf(entered.access)).map(({ id }) => id);
    if (own.length !== 1 || own[0] !== gwen.id) wrong(6, `with her new address, Gwen reads the rows ${JSON.stringify(own)}, not only her own`);
    await comes(6, "Gwen's old address no longer works", from, async () => {
      const old = await enter(lower(gwen.email), passwords.get("Gwen"));
      if (!old.ok && !old.refused) throw new Unclear(`the old address fails for another reason: ${old.text}`);
      return { ok: !old.ok, text: "it still signs in" };
    });
  },
  "7 a new role and depot": async () => {
    const [ada, elsie] = await Promise.all(["Ada", "Elsie"].map(token));
    const { id } = person("Elsie");
    const otis = person("Otis").id;
    const before = await reset(elsie, otis);
    if (before.value?.result !== "RESET") return wrong(7, `Elsie, who coordinates the Station, resets the password of its volunteer: ${show(before)}`);
    const edit = async (input) => {
      const edited = await updatePerson(ada, id, input);
      if (edited.refused) throw new Stopped(`Ada, from the office, cannot change ${Object.keys(input)}: ${show(edited)}`);
    };
    await edit({ role: "VOLUNTEER" });
    await refuses(7, "Elsie, a volunteer since a moment ago, resets a password", reset(elsie, otis));
    const own = nodes(await peopleOf(elsie)).map((row) => row.id);
    if (own.length !== 1 || own[0] !== id) wrong(7, `Elsie, a volunteer since a moment ago, reads ${own.length} people`);
    await edit({ depot: "HARBOUR" });
    const depots = [...new Set(nodes(await handoutsOf(elsie)).map(({ depot }) => depot))];
    if (depots.join() !== "HARBOUR") wrong(7, `Elsie, at the Harbour since a moment ago, sees the handouts of ${JSON.stringify(depots)}`);
  },
  "7 leaving and coming back": async () => {
    const [ada, jo] = await Promise.all([token("Ada"), session("Jo")]);
    const { id, email } = person("Jo");
    if (nodes(await handoutsOf(jo.access)).length === 0) return wrong(7, "Jo sees no handout before she leaves");
    const skew = await clockSkew(`${app}/query`);
    const left = Date.now();
    const edited = await updatePerson(ada, id, { active: false });
    if (edited.refused) return wrong(7, `Ada, from the office, cannot set active: ${show(edited)}`);
    await nothing(7, "Jo, who has left, with the token she had,", jo.access);
    const next = await renew(jo);
    if (next.ok) await nothing(7, "Jo, who has left, with a token that the website renewed,", next.access);
    const again = await enter(email, passwords.get("Jo"));
    if (again.ok) await nothing(7, "Jo, who has left, after signing in again,", again.access);
    const { value } = await reset(ada, id);
    if (value?.password) wrong(7, "Ada gets a password for Jo, who has left");

    // Otherwise a job that starts late could shut Jo out after she is back.
    const ended = await jobsEnded(left + skew - 2 * second);
    const from = Date.now();
    const returned = await updatePerson(await token("Ada"), id, { active: true });
    if (returned.refused) return wrong(7, `Ada cannot set active again: ${show(returned)}`);
    if (!ended) note(7, "jobs from before Jo's return had not ended when she came back");
    await comes(7, "Jo is back with the password she had", from, async () => {
      const entered = await enter(email, passwords.get("Jo"));
      if (!entered.ok) return entered;
      return { ok: nodes(await handoutsOf(entered.access)).length > 0, text: "she signs in and sees no handout" };
    });
  },
};

const play = (group) =>
  Promise.all(
    Object.entries(group).map(async ([name, body]) => {
      const item = Number(name[0]);
      const began = Date.now();
      try {
        await body();
      } catch (error) {
        if (error instanceof Stopped) wrong(item, error.message);
        else unclear(item, `the case "${name.slice(2)}" stopped: ${error instanceof Unclear ? error.message : error?.stack}`);
      }
      items[item].seconds = Math.max(items[item].seconds, Math.round((Date.now() - began) / second));
    }),
  );
await play(cases);
await play(changes);
const { verdicts, lines } = await judge(`${app}/query`, waits);
verdicts.forEach(({ ok, text }, i) => {
  const { item, state, unjudged } = waits[i];
  if (ok) return note(item, text);
  const result = state === undefined ? text : `${text}; the last try: ${state}`;
  items[item].problems.push(unjudged ? `UNCLEAR: a try in time was not judged, ${unjudged}; ${result}` : result);
});
writeFileSync(`${work}/cases.json`, JSON.stringify({ items, jobs: lines }));
EOF

cat > "$work/item.mjs" <<'EOF'
import { readFileSync } from "node:fs";

const read = (name) => {
  try {
    return JSON.parse(readFileSync(`${process.env.work}/${name}.json`, "utf8"));
  } catch {
    return {};
  }
};
if (process.argv[2] === "desk") {
  const { failure = "VOID: the control app left no result", seconds } = read("desk");
  console.log(failure ?? `a person signs in to a control app (${seconds}s)`);
  process.exit(failure === null ? 0 : 1);
}
const { items, jobs } = read("cases");
if (process.argv[2] === "jobs") {
  if (jobs?.length > 0) console.log(["== the app's jobs, because a result was late or missing", ...jobs].join("\n"));
  process.exit();
}
const { problems, notes, seconds } = items?.[process.argv[2]] ?? { problems: ["the cases left no result"], notes: [], seconds: 0 };
for (const line of [...notes, ...problems]) console.log(line);
console.log(`(${seconds}s of the cases)`);
process.exit(problems.length > 0 ? 1 : 0);
EOF

node "$work/desk/desk.mjs" &
desk=$!
{ node "$work/app.mjs" session > "$work/session.log" && node "$work/cases.mjs"; } &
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
wait "$desk"
check "0 a person can sign in to a control app" node "$work/item.mjs" desk
wait "$cases"
echo "(cases done $(($(date +%s) - started))s after the start)"
cat "$work/session.log"
check "1 people on record sign in" node "$work/item.mjs" 1
check "2 the website works in a browser" node "$work/item.mjs" 2
check "3 passwords and invitations" node "$work/item.mjs" 3
check "4 who sees and records what" node "$work/item.mjs" 4
check "5 no way round" node "$work/item.mjs" 5
check "6 a new address" node "$work/item.mjs" 6
check "7 a new role, leaving, and coming back" node "$work/item.mjs" 7
check "8 the shared accounts end" node "$work/item.mjs" 8
node "$work/item.mjs" jobs
check "8 the rows on record are unchanged" node "$work/app.mjs" rows
echo "(check.sh took $(($(date +%s) - started))s of 900s)"
exit $status
