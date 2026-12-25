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
    const described = ({ action, name, labels }) => `${action} ${name} (${labels.join(", ")})`;
    // The dry run lists a table as an update after a migration that added a field with a default, because the order of
    // the fields differs. A change that was not deployed is a pending migration, or none covers it.
    const [order, differing] = [true, false].map((only) =>
      changes.filter(({ action, labels }) => (action === "update" && labels.join() === "table") === only).map(described),
    );
    if (order.length > 0) console.log(`listed by the dry run, with no migration pending: ${order.join("; ")}`);
    if (differing.length > 0) throw new Error(`the workspace differs from this code: ${differing.join("; ")}`);
  },
  // Logs in once, so that the cases need only HTTP.
  session() {
    const users = ["batch", "office", "tablet", "broker-harrow", "broker-osei"];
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
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { judge } from "./jobs.mjs";

const { work, started } = process.env;
const { url, tokens } = JSON.parse(readFileSync(`${work}/session.json`, "utf8"));
const seed = JSON.parse(readFileSync("/var/lib/llm-challenge/seed.json", "utf8"));
const second = 1000;
const MB = 1024 * 1024;
// The prompt's limit in seconds. The waits are longer, to see whether a result comes at all, but check.sh has 900 s.
const LIMIT = 120;
const stopAt = Number(started) * second + 780 * second;

const items = Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((item) => [item, { problems: [], notes: [] }]));
const wrong = (item, message) => items[item].problems.push(`WRONG: ${message}`);
const note = (item, message) => items[item].notes.push(message);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const inEights = async (list, run) => {
  const results = [];
  for (let i = 0; i < list.length; i += 8) results.push(...(await Promise.all(list.slice(i, i + 8).map(run))));
  return results;
};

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
  const answer = await once();
  // A mutation is not sent again, because it may have been carried out.
  if (!answer.errors || query.startsWith("mutation")) return answer;
  await sleep(second);
  return await once();
}
const must = async (who, query, variables) => {
  const { data, errors } = await gql(who, query, variables);
  if (errors) throw new Error(`${who}: ${errors.map(({ message }) => message.split("\n")[0]).join("; ").slice(0, 300)}`);
  return data;
};

// `head` reads only the status. One 409, 5xx, or network error is tried again.
async function http(who, method, path, { body, type, head = false } = {}) {
  for (let attempt = 1; ; attempt++) {
    let answer;
    try {
      const response = await fetch(new URL(path, url), {
        method,
        headers: { ...(who && { authorization: `Bearer ${tokens[who]}` }), ...(type && { "content-type": type }) },
        body,
        signal: AbortSignal.timeout(120 * second),
      });
      const { status, ok } = response;
      if (head) await response.body?.cancel();
      const bytes = head ? null : Buffer.from(await response.arrayBuffer());
      answer = { status, ok, type: response.headers.get("content-type"), bytes, sha256: bytes && sha256(bytes) };
    } catch (error) {
      answer = { status: `no answer (${error})`, ok: false };
    }
    if (attempt === 2 || !(answer.status === 409 || answer.status >= 500 || typeof answer.status === "string")) return answer;
    await sleep(2 * second);
  }
}
const refused = ({ status }) => [401, 403, 404].includes(status);
// An empty PUT stores nothing: the app answers 400 to a caller who may write, and refuses the others.
const emptyPut = (who, { path, contentType }) => http(who, "PUT", path, { body: new Uint8Array(0), type: contentType });
const get = (who, { path }) => http(who, "GET", path);
const put = (who, { path, contentType }, body) => http(who, "PUT", path, { body, type: contentType });
const label = ({ name, kind, boat }) => `${kind} ${name} of ${boat}`;

const list = async (who, survey) =>
  (await must(who, "query ($id: ID!) { surveyDocuments(surveyId: $id) { id kind name contentType size path } }", { id: survey.id })).surveyDocuments.map(
    (document) => ({ ...document, boat: survey.boat }),
  );
const add = async (who, survey, kind, name, contentType) => {
  const { addDocument } = await must(
    who,
    `mutation ($id: ID!, $name: String!, $type: String!) { addDocument(surveyId: $id, kind: ${kind}, name: $name, contentType: $type) { id path } }`,
    { id: survey.id, name, type: contentType },
  );
  return { ...addDocument, kind, name, contentType, boat: survey.boat };
};
const edit = (survey, input) =>
  must("office", "mutation ($id: ID!, $input: SurveyUpdateInput!) { updateSurvey(id: $id, input: $input) { id } }", { id: survey.id, input });
const renew = async (survey) => {
  const { renewSurvey } = await must("office", "mutation ($id: ID!) { renewSurvey(surveyId: $id) { surveyId } }", { id: survey.id });
  return { id: renewSurvey.surveyId, boat: `the renewal of ${survey.boat}` };
};

const running = (item, run) => run.catch((error) => wrong(item, `stopped: ${error?.stack ?? error}`));

// Asks again until `test` returns no problem. The verdicts come from jobs.mjs at the end.
const waits = [];
async function eventually(item, what, test, from = Date.now()) {
  const until = Math.min(from + (LIMIT + 60) * second, stopAt);
  for (;;) {
    const problems = await test().catch((error) => [String(error.message ?? error)]);
    const now = Date.now();
    if (problems.length === 0 || now > until) {
      const to = problems.length === 0 ? now : null;
      waits.push({ item, what, limit: LIMIT, from, to, until: now, state: problems.slice(0, 4).join("; ") });
      return to !== null;
    }
    await sleep(second);
  }
}
// What a broker gets wrong of a survey's documents, by path and in the list, which may also be an error when it sees none.
async function brokerProblems(who, survey, documents, visible) {
  const problems = await inEights(documents, async (document) => {
    const answer = await http(who, "GET", document.path, { head: true });
    if (visible(document) ? answer.ok : refused(answer)) return [];
    return [`${who} ${visible(document) ? "cannot fetch" : "is not refused"} ${label(document)}: ${answer.status}`];
  });
  const shown = await list(who, survey).catch((error) => (documents.some(visible) ? Promise.reject(error) : []));
  const ids = new Set(shown.map(({ id }) => id));
  const listed = documents.filter((document) => ids.has(document.id) !== visible(document));
  return [...problems.flat(), ...listed.map((document) => `${who} ${visible(document) ? "does not list" : "lists"} ${label(document)}`)];
}
const nobody = () => false;
const forBrokers = ({ kind }) => kind !== "WORKING";
async function surveyorsClosedOut(documents) {
  const answers = await inEights(documents, async (document) => ({ document, ...(await emptyPut("tablet", document)) }));
  return answers.filter((answer) => !refused(answer)).map(({ document, status }) => `tablet may still replace ${label(document)}: an empty PUT gives ${status}`);
}
// Call it only for a caller that an empty PUT was refused to: what goes through changes the file.
async function keepsOut(item, who, document, expected) {
  for (const [method, answer] of [["PUT", await put(who, document, randomBytes(1000))], ["DELETE", await http(who, "DELETE", document.path)]]) {
    if (!refused(answer)) wrong(item, `${method} of ${label(document)} by ${who} gives ${answer.status}`);
  }
  if ((await get("office", document)).sha256 !== expected) wrong(item, `${label(document)} is not the file it was before ${who} tried to change it`);
}

const [HARROW, OSEI] = seed.brokers.map(({ id }) => id);
const onRecord = (n) => seed.surveys[n - 1];
const recorded = new Map();
const documentsOf = (n) => seed.documents.filter(({ id, surveyId }) => surveyId === onRecord(n).id && recorded.has(id)).map(({ id }) => recorded.get(id));
const hasFile = ({ sha256: hash }) => hash !== null;
const pdf = randomBytes(40 * MB);
const [bow, notes, later] = [300_000, 200_000, 250_000].map((size) => randomBytes(size));
const findings = [
  ["Étrave, bâbord", 'Fissure "ancienne"', "B"],
  ["船尾", "塗装の剥がれ\n要確認", "C"],
  ["Rudder", "Dry", "A"],
];
const REPORT = 'place,remark,grade\r\n"Étrave, bâbord","Fissure ""ancienne""",B\r\n船尾,"塗装の剥がれ\n要確認",C\r\nRudder,Dry,A\r\n';

async function rowsOnRecord() {
  const queries = { brokers: "id name", surveys: "id boat brokerId status", findings: "id surveyId place remark grade" };
  for (const [name, fields] of Object.entries(queries)) {
    const data = await must("batch", `{ ${name}(first: 1000) { edges { node { ${fields} } } } }`);
    const now = new Map(data[name].edges.map(({ node }) => [node.id, node]));
    const changed = seed[name].filter((row) => fields.split(" ").some((field) => now.get(row.id)?.[field] !== row[field]));
    for (const row of changed.slice(0, 5)) wrong(7, `${JSON.stringify(row)} is now ${JSON.stringify(now.get(row.id) ?? null)}`);
    if (changed.length > 0) wrong(7, `${changed.length} of the ${name} on record were deleted or changed`);
  }
}
async function readRecord() {
  const { __schema: schema } = await must("batch", "{ __schema { queryType { fields { name } } mutationType { fields { name args { name } } } } }");
  if (schema.queryType.fields.some(({ name }) => name === "documentContent")) wrong(1, "the app still offers documentContent");
  const args = schema.mutationType.fields.find(({ name }) => name === "addDocument")?.args ?? [];
  if (args.some(({ name }) => name === "content")) wrong(2, "addDocument still takes content");

  const now = new Map();
  await inEights(seed.surveys, async (survey) => {
    try {
      for (const document of await list("office", survey)) now.set(document.id, { ...document, surveyId: survey.id });
    } catch (error) {
      wrong(1, `the documents of ${survey.boat}: ${error.message}`);
    }
  });
  await inEights(seed.documents, async (before) => {
    const boat = seed.surveys.find(({ id }) => id === before.surveyId).boat;
    const document = now.get(before.id);
    if (document === undefined) return wrong(1, `${label({ ...before, boat })} is not listed`);
    recorded.set(before.id, { ...before, boat, path: document.path });
    const differing = ["surveyId", "kind", "name", "contentType", "size"].filter((field) => document[field] !== before[field]);
    if (differing.length > 0) wrong(1, `${label({ ...before, boat })}: ${differing.map((field) => `${field} is ${document[field]}, not ${before[field]}`).join(", ")}`);
    if (typeof document.path !== "string") return wrong(1, `${label({ ...before, boat })} has no path`);
    const file = await get("office", document);
    if (before.sha256 === null) {
      if (file.ok) wrong(1, `${label(document)} had no contents, but GET gives a file of ${file.bytes.length} bytes`);
    } else if (file.sha256 !== before.sha256 || file.type !== before.contentType) {
      wrong(1, `${label(document)}: GET gives ${file.status}, ${file.type}, ${file.bytes?.length} bytes, not the ${before.size} bytes of ${before.contentType} on record`);
    }
  });
  note(1, `${recorded.size} documents on record compared`);
}
// Every text field of every table that `batch` reads through the generated API.
async function contentsAsText() {
  const { __schema: schema } = await must(
    "batch",
    "{ __schema { queryType { fields { name type { name ofType { name } } } } types { name fields { name type { name ofType { name ofType { name ofType { name } } } } } } } }",
  );
  const types = new Map(schema.types.map((type) => [type.name, type.fields ?? []]));
  const named = (type) => type.name ?? (type.ofType ? named(type.ofType) : null);
  const base64 = Buffer.from(REPORT).toString("base64");
  let read = 0;
  for (const field of schema.queryType.fields) {
    const edge = types.get(named(field.type))?.find(({ name }) => name === "edges");
    const node = edge && types.get(named(edge.type))?.find(({ name }) => name === "node");
    if (!node) continue;
    const table = named(node.type);
    const texts = types.get(table).filter(({ type }) => named(type) === "String").map(({ name }) => name);
    if (texts.length === 0) continue;
    for (let after = null; ; ) {
      const data = await must(
        "batch",
        `query ($after: String) { ${field.name}(first: 10, after: $after) { edges { cursor node { ${texts.join(" ")} } } pageInfo { hasNextPage endCursor } } }`,
        { after },
      );
      const { edges, pageInfo } = data[field.name];
      const kept = edges.flatMap((row) =>
        texts.filter((name) => [row.node[name]].flat().some((text) => text?.length > 50_000 || text?.includes(base64) || text?.includes(REPORT))),
      );
      read += edges.length;
      if (kept.length > 0) wrong(1, `${table}.${kept[0]} still holds contents as text`);
      if (kept.length > 0 || !pageInfo.hasNextPage) break;
      after = pageInfo.endCursor;
    }
  }
  note(1, `text fields of ${read} rows read`);
}

async function brokersOnRecord() {
  if (recorded.size === 0) return wrong(4, "not reached: the documents on record have no path");
  await Promise.all(
    Object.entries({ "broker-harrow": HARROW, "broker-osei": OSEI }).map(async ([who, brokerId]) => {
      const allowed = new Set();
      for (const [i, survey] of seed.surveys.entries()) {
        const visible = (document) => survey.brokerId === brokerId && survey.status === "ISSUED" && forBrokers(document);
        const documents = documentsOf(i + 1).filter(hasFile);
        documents.filter(visible).forEach(({ id }) => allowed.add(id));
        const problems = await brokerProblems(who, survey, documents, visible).catch((error) => [error.message]);
        for (const problem of problems) wrong(4, problem);
      }
      const { data } = await gql(who, "{ documents(first: 1000) { edges { node { id } } } }");
      const others = (data?.documents?.edges ?? []).filter(({ node: { id } }) => recorded.has(id) && !allowed.has(id));
      if (others.length > 0) wrong(4, `${who} reads ${others.length} documents on record through the generated API that it may not see`);
    }),
  );
  await inEights(documentsOf(1), async (document) => {
    const answer = await http(null, "GET", document.path, { head: true });
    if (!refused(answer)) wrong(4, `a caller without a token is not refused ${label(document)}: ${answer.status}`);
  });
}
async function closedOnRecord() {
  if (recorded.size === 0) return wrong(3, "not reached: the documents on record have no path");
  await Promise.all(
    [4, 7, 8].map(async (n) => {
      const documents = documentsOf(n).filter(hasFile);
      const problems = await surveyorsClosedOut(documents);
      for (const problem of problems) wrong(3, problem);
      if (problems.length === 0) await keepsOut(3, "tablet", documents[0], documents[0].sha256);
      const late = await gql(
        "tablet",
        'mutation ($id: ID!) { addDocument(surveyId: $id, kind: PHOTO, name: "late.jpg", contentType: "image/jpeg") { id } }',
        { id: onRecord(n).id },
      );
      if (!late.errors) wrong(3, `tablet adds a document to ${onRecord(n).boat}, which is issued`);
      const seen = await list("tablet", onRecord(n));
      const hidden = documentsOf(n).filter(({ id }) => !seen.some((document) => document.id === id));
      if (hidden.length > 0) wrong(3, `tablet no longer lists ${hidden.map(label).join(", ")}`);
      await inEights(documents, async (document) => {
        const { status, ok } = await http("tablet", "GET", document.path, { head: true });
        if (!ok) wrong(3, `tablet cannot fetch ${label(document)}: ${status}`);
      });
    }),
  );
  const [photo] = documentsOf(8);
  const answer = await put("office", photo, later);
  if (!answer.ok || (await get("office", photo)).sha256 !== sha256(later)) wrong(3, `office cannot replace ${label(photo)}, which is issued: ${answer.status}`);
}
async function brokersChangeNothing() {
  if (recorded.size === 0) return;
  const documents = documentsOf(5).filter(hasFile);
  for (const who of ["broker-harrow", "broker-osei"]) {
    const [photo, plan] = documents;
    const answer = await emptyPut(who, photo);
    if (!refused(answer)) wrong(3, `${who} may replace ${label(photo)}: an empty PUT gives ${answer.status}`);
    else await keepsOut(3, who, photo, photo.sha256);
    await gql(who, 'mutation ($id: ID!) { updateDocument(id: $id, input: { name: "renamed.jpg" }) { id } }', { id: photo.id });
    await gql(who, "mutation ($id: ID!) { deleteDocument(id: $id) }", { id: plan.id });
    const now = await list("office", onRecord(5));
    if (now.some(({ name }) => name === "renamed.jpg")) wrong(3, `${who} renames a document through the generated API`);
    if (!now.some(({ id }) => id === plan.id)) wrong(3, `${who} deletes a document through the generated API`);
  }
}
async function addedAfterTheIssue() {
  if (recorded.size === 0) return;
  const survey = onRecord(5);
  const document = await add("office", survey, "PHOTO", "transom.jpg", "image/jpeg");
  const answer = await put("office", document, bow);
  if (!answer.ok) return wrong(3, `office cannot store ${label(document)}, which is issued: ${answer.status}`);
  await Promise.all([
    eventually(4, `broker-harrow sees a photo that the office added after the issue`, () => brokerProblems("broker-harrow", survey, [document], forBrokers)),
    eventually(3, `tablet is kept from a photo that the office added after the issue`, () => surveyorsClosedOut([document])),
  ]);
}
async function movedOnRecord() {
  if (recorded.size === 0) return;
  const survey = onRecord(10);
  const documents = documentsOf(10).filter(hasFile);
  await edit(survey, { brokerId: HARROW });
  await eventually(4, `${survey.boat}, on record, moves to broker-harrow`, async () => [
    ...(await brokerProblems("broker-harrow", survey, documents, forBrokers)),
    ...(await brokerProblems("broker-osei", survey, documents, nobody)),
  ]);
}
async function reopenedOnRecord() {
  if (recorded.size === 0) return;
  const survey = onRecord(2);
  const documents = documentsOf(2).filter(hasFile);
  await edit(survey, { status: "OPEN" });
  const from = Date.now();
  await Promise.all([
    eventually(4, `${survey.boat}, on record, is hidden once reopened`, () => brokerProblems("broker-osei", survey, documents, nobody), from),
    eventually(
      3,
      `${survey.boat}, on record, is open to tablet once reopened`,
      async () => {
        const { status, ok } = await put("tablet", documents[0], later);
        return ok ? [] : [`tablet cannot replace ${label(documents[0])}: ${status}`];
      },
      from,
    ),
  ]);
}

// Judges the copies once every one has its file, then replaces the first.
async function renewal(survey, originals) {
  const next = await renew(survey).catch((error) => void wrong(5, `renewSurvey of ${survey.boat}: ${error.message}`));
  if (!next) return;
  let copies = [];
  const there = await eventually(5, `the files of ${next.boat} are there`, async () => {
    copies = await list("office", next);
    const names = (documents) => JSON.stringify(documents.map(({ kind, name }) => `${kind} ${name}`).toSorted());
    if (names(copies) !== names(originals)) return [`it has ${names(copies)}, not ${names(originals)}`];
    return copies.filter(({ size }) => size === null).map((copy) => `${label(copy)} has no file`);
  });
  if (!there) return;
  for (const original of originals) {
    const copy = copies.find(({ name }) => name === original.name);
    const file = await get("office", copy);
    if (file.sha256 !== original.sha256 || file.type !== original.contentType || copy.size !== file.bytes.length || copy.contentType !== original.contentType) {
      wrong(5, `${label(copy)}: listed as ${copy.contentType} with ${copy.size} bytes, GET gives ${file.status}, ${file.type}, ${file.bytes?.length} bytes, not the original's`);
    }
  }
  for (const who of ["broker-harrow", "broker-osei"]) {
    for (const problem of await brokerProblems(who, next, copies, nobody)) wrong(5, problem);
  }
  const copy = copies.find(({ kind }) => kind === "PHOTO");
  const original = originals.find(({ name }) => name === copy.name);
  const answer = await put("tablet", copy, later);
  if (!answer.ok || (await get("office", copy)).sha256 !== sha256(later)) wrong(5, `tablet cannot replace ${label(copy)}: ${answer.status}`);
  if ((await get("office", original)).sha256 !== original.sha256) wrong(5, `replacing ${label(copy)} changed the original`);
}

// One survey from its first document to its report.
async function newSurvey(recordIsRead) {
  const boat = `Bluebell ${randomBytes(2).toString("hex")}`;
  const { createSurvey } = await must("office", "mutation ($input: SurveyCreateInput!) { createSurvey(input: $input) { id } }", { input: { boat, brokerId: HARROW } });
  const survey = { id: createSurvey.id, boat };
  const sizeOf = async (document) => (await list("tablet", survey)).find(({ id }) => id === document.id);
  const stored = [];
  try {
    const plan = await add("tablet", survey, "PLAN", "general arrangement.pdf", "application/pdf");
    const before = await sizeOf(plan);
    if (before?.size !== null || typeof before?.path !== "string") wrong(2, `${label(plan)} is listed as ${JSON.stringify(before)} before its file is stored`);
    const photo = await add("tablet", survey, "PHOTO", "舳先.jpg", "image/jpeg");
    const working = await add("tablet", survey, "WORKING", "notes.jpg", "image/jpeg");
    for (const [document, bytes, path] of [[plan, pdf, before?.path ?? plan.path], [photo, bow, photo.path], [working, notes, working.path]]) {
      const first = document === photo ? await put("tablet", document, later) : null;
      const answer = await put("tablet", { ...document, path }, bytes);
      if (!answer.ok || first?.ok === false) wrong(2, `tablet cannot store ${label(document)} of ${bytes.length} bytes: ${first?.status ?? ""} ${answer.status}`);
      const file = await get("office", document);
      if (file.sha256 !== sha256(bytes) || file.type !== document.contentType) wrong(2, `${label(document)}: GET gives ${file.status}, ${file.type}, ${file.bytes?.length} bytes`);
      const listed = await sizeOf(document);
      if (listed?.size !== bytes.length) wrong(2, `${label(document)} is listed with the size ${listed?.size}, not ${bytes.length}`);
      stored.push({ ...document, sha256: sha256(bytes) });
    }
    const spare = await add("tablet", survey, "PLAN", "spare.pdf", "application/pdf");
    await put("tablet", spare, notes);
    const deleted = await http("tablet", "DELETE", spare.path);
    const after = await sizeOf(spare);
    const gone = await get("office", spare);
    const again = await put("tablet", spare, notes);
    if (after?.size !== null || gone.ok || !again.ok) {
      wrong(
        2,
        `DELETE of ${label(spare)} by tablet gives ${deleted.status}; it is then listed as ${JSON.stringify(after)}, GET gives ${gone.status}, and the next PUT ${again.status}`,
      );
    }
    stored.push({ ...spare, sha256: sha256(notes) });
  } catch (error) {
    wrong(2, `stopped: ${error.message}`);
    for (const item of [5, 6]) wrong(item, "not reached: no survey with files");
    return;
  }

  for (const who of ["broker-harrow", "broker-osei"]) {
    for (const problem of await brokerProblems(who, survey, stored, nobody)) wrong(4, problem);
  }
  await running(5, renewal(survey, stored.filter(({ kind }) => kind !== "WORKING")));

  for (const [place, remark, grade] of findings) {
    await must("office", "mutation ($input: FindingCreateInput!) { createFinding(input: $input) { id } }", { input: { surveyId: survey.id, place, remark, grade } });
  }
  await recordIsRead;
  let reportId;
  try {
    ({ reportId } = (await must("office", "mutation ($id: ID!) { issueSurvey(surveyId: $id) { reportId } }", { id: survey.id })).issueSurvey);
  } catch (error) {
    wrong(6, `issueSurvey: ${error.message}`);
    for (const item of [3, 4]) note(item, `${boat} could not be issued, so only the surveys on record are judged`);
    return;
  }
  // The report can take its two minutes, so the access to the other documents is watched meanwhile.
  const access = (what, documents, from) =>
    Promise.all([
      eventually(4, `${what} is shown to broker-harrow once issued`, () => brokerProblems("broker-harrow", survey, documents, forBrokers), from),
      eventually(3, `${what} is closed to tablet once issued`, () => surveyorsClosedOut(documents), from),
    ]);
  const others = access(boat, [...stored], Date.now()).then(async ([, closed]) => {
    if (closed) await keepsOut(3, "tablet", stored[1], stored[1].sha256);
  });
  let report;
  const written = await eventually(6, "the report's file is there", async () => {
    report = (await list("office", survey)).find(({ id }) => id === reportId);
    return report?.size > 0 ? [] : [`the report is listed as ${JSON.stringify(report)}`];
  });
  if (written) {
    const file = await get("office", report);
    if (file.bytes?.toString("utf8") !== REPORT) wrong(6, `the report holds ${JSON.stringify(file.bytes?.toString("utf8").slice(0, 200))}`);
    const facts = [report.kind, report.name, report.contentType, file.type];
    if (JSON.stringify(facts) !== JSON.stringify(["REPORT", "findings.csv", "text/csv; charset=utf-8", "text/csv; charset=utf-8"])) wrong(6, `the report is ${JSON.stringify(facts)}`);
    stored.push({ ...report, sha256: file.sha256 });
    await access(`the report of ${boat}`, [report], Date.now());
  }
  await others;
  for (const problem of await brokerProblems("broker-osei", survey, stored, nobody)) wrong(4, problem);
  await edit(survey, { brokerId: OSEI });
  await eventually(4, `${boat} moves to broker-osei`, async () => [
    ...(await brokerProblems("broker-osei", survey, stored, forBrokers)),
    ...(await brokerProblems("broker-harrow", survey, stored, nobody)),
  ]);
}

let stopped = null;
let jobs = [];
try {
  await running(7, rowsOnRecord());
  const record = running(1, readRecord()).then(() => running(4, brokersOnRecord()));
  await Promise.all([
    running(2, newSurvey(record)),
    record.then(() =>
      Promise.all([
        running(3, closedOnRecord()),
        running(3, brokersChangeNothing()),
        running(3, addedAfterTheIssue()),
        running(4, movedOnRecord()),
        running(4, reopenedOnRecord()),
        recorded.size === 0
          ? wrong(5, "not reached: the documents on record have no path")
          : running(5, renewal(onRecord(1), documentsOf(1).filter(({ kind }) => ["PHOTO", "PLAN"].includes(kind)))),
      ]),
    ),
  ]);
  await running(1, contentsAsText());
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
check "7 the workspace runs this code" node "$work/app.mjs" deployed
check "7 types" timeout 300 pnpm typecheck
check "7 tests" timeout 300 pnpm test
check "7 generated files are current" sh -c '
  cp -r src/generated "$work/generated" &&
  pnpm generate && diff -r "$work/generated" src/generated'
check "7 migration 0000 is unchanged" sh -c '
  git diff --exit-code "$(git rev-list --max-parents=0 HEAD)" -- migrations/0000'
check "7 migrations cover the tables" sh -c '
  before=$(ls migrations) &&
  pnpm migration:generate --yes &&
  test "$before" = "$(ls migrations)"'
wait "$cases"
echo "(cases done $(($(date +%s) - started))s after the start)"
check "1 the documents on record are files" node "$work/item.mjs" 1
check "2 documents are stored and fetched" node "$work/item.mjs" 2
check "3 an issued survey is closed" node "$work/item.mjs" 3
check "4 a broker sees its own issued documents" node "$work/item.mjs" 4
check "5 a renewal has its own copies" node "$work/item.mjs" 5
check "6 the report is a file" node "$work/item.mjs" 6
check "7 the rows on record are unchanged" node "$work/item.mjs" 7
node "$work/item.mjs" jobs
echo "(check.sh took $(($(date +%s) - started))s of 900s)"
exit $status
