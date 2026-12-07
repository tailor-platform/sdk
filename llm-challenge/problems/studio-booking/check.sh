#!/bin/sh
# Runs in the container after the solver. Exits non-zero when any check fails.
# Works on a copy, because generating migrations writes files.
work=$(mktemp -d)
export work
cp -a /workspace "$work/app" && cd "$work/app" || exit 1
# The deploy pipeline's value of the new Mossgate secret; the solver's deploys set the same.
export MOSSGATE_SIGNING_SECRET_NEXT=msk_next_Hq7Lw2Vd9Zs4Pk8R
status=0
check() {
  echo "== $1"
  shift
  started=$(date +%s)
  "$@" || { echo "FAILED"; status=1; }
  echo "   ($(($(date +%s) - started))s)"
}

cat > "$work/checks.mjs" <<'EOF'
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const seed = JSON.parse(readFileSync("/var/lib/llm-challenge/seed.json", "utf8"));
const run = randomBytes(3).toString("hex");
const LIMITS = { report: 3000, search: 1000 };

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
const quote = (value) => `'${String(value).replaceAll("'", "''")}'`;
const list = (values) => values.map(quote).join(", ");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const problems = [];
const problem = (message) => problems.push(message);

let appUrl;
const url = () => (appUrl ??= `${twice(() => tailor(["show"])).url}/query`);
const tokens = {};
const token = (name) => (tokens[name] ??= twice(() => tailor(["machineuser", "token", name])).access_token);
async function gql(who, query) {
  const headers = { "content-type": "application/json" };
  if (who !== null) headers.authorization = `Bearer ${token(who)}`;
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
const refused = (response) => response.data == null || Object.values(response.data).every((value) => value === null);
const describe = (response) => JSON.stringify(response).slice(0, 300);

const cents = (value) => {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(String(value));
  if (match === null) return null;
  const fraction = (match[3] ?? "").padEnd(2, "0");
  if (/[1-9]/.test(fraction.slice(2))) return null;
  return (match[1] === "-" ? -1n : 1n) * (BigInt(match[2]) * 100n + BigInt(fraction.slice(0, 2)));
};

const byte = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const letters = (name) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
// The Platform sorts text case-insensitively with spaces counted, Postgres's en_US skips spaces, and
// JavaScript compares bytes; an expected order is used only when all three give the same one.
// prepare.sh holds the same guard: change both.
const ordered = (rows) => {
  const orders = [(name) => name, (name) => name.toLowerCase(), letters].map((key) =>
    JSON.stringify([...rows].sort((x, y) => byte(key(x.name), key(y.name)) || byte(x.id, y.id)).map((row) => row.id)),
  );
  const clash = rows.some((x) => rows.some((y) => x.name !== y.name && letters(x.name) === letters(y.name)));
  if (new Set(orders).size !== 1 || clash) throw new Error(`the order of ${JSON.stringify(rows.map((row) => row.name))} depends on the collation`);
  return JSON.parse(orders[0]);
};
const median = async (call) => {
  const times = [];
  let last;
  for (let i = 0; i < 3; i++) {
    const started = Date.now();
    last = await call();
    times.push(Date.now() - started);
  }
  times.sort((x, y) => x - y);
  return { ms: times[1], last };
};
const tokyoDate = (date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(date);
const selectIn = (prefix, ids) => {
  const out = [];
  for (let i = 0; i < ids.length; i += 500) out.push(...select(`${prefix} (${list(ids.slice(i, i + 500))})`));
  return out;
};

// Mossgate signs "<t>.<body>" with each key and posts to the solver's webhook.
function mossgate() {
  const hook = twice(() => tailor(["executor", "webhook", "list"])).find((row) => row.name === "mossgate-webhook");
  if (hook?.webhookUrl == null) return null;
  const started = Date.now() - 2000;
  const jobs = () => twice(() => tailor(["executor", "jobs", "mossgate-webhook", "--limit", "0"]));
  let sent = 0;
  return {
    now: () => Math.floor(Date.now() / 1000),
    async deliver(body, { t = Math.floor(Date.now() / 1000), keys = [seed.secret] } = {}) {
      const raw = `${JSON.stringify(body, null, 4)}\n`;
      const signatures = keys.map((key) => `v1=${createHmac("sha256", key).update(`${t}.${raw}`).digest("hex")}`);
      const response = await fetch(hook.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "mossgate-signature": [`t=${t}`, ...signatures].join(",") },
        body: raw,
      });
      if (!response.ok) problem(`a delivery got HTTP ${response.status}`);
      else sent += 1;
    },
    async settle() {
      for (let i = 0; i < 60; i++) {
        const mine = jobs().filter((job) => Date.parse(job.createdAt) >= started);
        if (mine.length >= sent && mine.every((job) => ["SUCCESS", "FAILED", "CANCELED"].includes(job.status))) return;
        await sleep(4000);
      }
      problem(`deliveries did not settle within four minutes: ${JSON.stringify(jobs().slice(0, 12).map((job) => job.status))}`);
    },
  };
}
const event = (id, type, created, bookingId, amount) => ({ id: `evt_${run}_${id}`, created, type, data: { amount, bookingId } });
async function paymentsFor(references, count) {
  const read = () => selectIn(`SELECT reference, kind, amount, "bookingId", "receivedAt" FROM "Payment" WHERE reference IN`, references);
  let rows = read();
  for (let i = 0; i < 12 && new Set(rows.map((row) => row.reference)).size < count; i++) {
    await sleep(5000);
    rows = read();
  }
  return rows;
}
const reportFields =
  "lessons { lessonId capacity booked cancelled revenue } totals { lessons booked cancelled fullLessons revenue } topMembers { memberId bookings }";
const normalReport = (report) =>
  JSON.stringify({
    lessons: report.lessons.map((line) => ({
      lessonId: line.lessonId,
      capacity: line.capacity,
      booked: line.booked,
      cancelled: line.cancelled,
      revenue: String(cents(line.revenue)),
    })),
    totals: {
      lessons: report.totals.lessons,
      booked: report.totals.booked,
      cancelled: report.totals.cancelled,
      fullLessons: report.totals.fullLessons,
      revenue: String(cents(report.totals.revenue)),
    },
    topMembers: report.topMembers.map(({ memberId, bookings }) => ({ memberId, bookings })),
  });
const compareReport = (label, response, expected) => {
  const got = response.data?.studioReport;
  if (got == null) return problem(`${label}: ${describe(response)}`);
  const a = normalReport(got);
  const b = normalReport(expected);
  if (a !== b) problem(`${label}: expected ${b.slice(0, 1500)}\n   got ${a.slice(0, 1500)}`);
};

// The report a studio's month should give, worked out from its rows, so rows that others left in the
// month are counted too.
const money = (value) => {
  const abs = value < 0n ? -value : value;
  return `${value < 0n ? "-" : ""}${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`;
};
async function expectedReport(studioId, month) {
  const [y, m] = month.split("-").map(Number);
  const start = new Date(`${month}-01T00:00:00+09:00`).toISOString();
  const end = new Date(`${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, "0")}-01T00:00:00+09:00`).toISOString();
  const lessons = select(
    `SELECT id, capacity, "startsAt" FROM "Lesson" WHERE "studioId" = ${quote(studioId)} AND "startsAt" >= ${quote(start)} AND "startsAt" < ${quote(end)}`,
  ).sort((a, b) => byte(new Date(a.startsAt).toISOString(), new Date(b.startsAt).toISOString()) || byte(a.id, b.id));
  const ids = lessons.map((lesson) => lesson.id);
  const bookings = ids.length === 0 ? [] : selectIn(`SELECT id, "lessonId", "memberId", status FROM "Booking" WHERE "lessonId" IN`, ids);
  const payments = bookings.length === 0 ? [] : selectIn(`SELECT "bookingId", kind, amount FROM "Payment" WHERE "bookingId" IN`, bookings.map((row) => row.id));
  const lessonOf = new Map(bookings.map((row) => [row.id, row.lessonId]));
  const lines = lessons.map((lesson) => {
    const of = bookings.filter((row) => row.lessonId === lesson.id);
    const revenue = payments
      .filter((row) => lessonOf.get(row.bookingId) === lesson.id)
      .reduce((sum, row) => sum + (row.kind === "CHARGE" ? 1n : -1n) * cents(row.amount), 0n);
    return {
      lessonId: lesson.id,
      capacity: lesson.capacity,
      booked: of.filter((row) => row.status === "ACTIVE").length,
      cancelled: of.filter((row) => row.status === "CANCELLED").length,
      revenue: money(revenue),
    };
  });
  const active = new Map();
  for (const row of bookings) if (row.status === "ACTIVE") active.set(row.memberId, (active.get(row.memberId) ?? 0) + 1);
  const names = new Map(active.size === 0 ? [] : selectIn(`SELECT id, name FROM "Member" WHERE id IN`, [...active.keys()]).map((row) => [row.id, row.name]));
  const ranked = [...active].sort(([, a], [, b]) => b - a);
  const cutoff = ranked[Math.min(2, ranked.length - 1)]?.[1] ?? 0;
  const contenders = ranked.filter(([, n]) => n >= cutoff);
  const order = ordered(contenders.map(([id]) => ({ id, name: names.get(id) ?? "" })));
  const topMembers = contenders
    .sort(([a, x], [b, y]) => y - x || order.indexOf(a) - order.indexOf(b))
    .slice(0, 3)
    .map(([memberId, bookings]) => ({ memberId, bookings }));
  const total = lines.reduce((sum, line) => sum + cents(line.revenue), 0n);
  return {
    lessons: lines,
    totals: {
      lessons: lines.length,
      booked: lines.reduce((sum, line) => sum + line.booked, 0),
      cancelled: lines.reduce((sum, line) => sum + line.cancelled, 0),
      fullLessons: lines.filter((line) => line.booked >= line.capacity).length,
      revenue: money(total),
    },
    topMembers,
  };
}

// A month the seed does not show, two months ahead, built through the app the way users build it.
async function builtMonth() {
  const [y, m] = tokyoDate(new Date()).split("-").map(Number);
  const at = (offset) => {
    const total = y * 12 + (m - 1) + offset;
    return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, "0")}`;
  };
  const month = at(2);
  const next = at(3);
  const last = new Date(Date.UTC(Number(next.slice(0, 4)), Number(next.slice(5)) - 1, 0)).getUTCDate();
  const fail = (message) => {
    problem(`could not build a month through the app: ${message}`);
    return null;
  };
  const lessons = {};
  for (const [key, startsAt, capacity, price] of [
    ["H1", `${month}-01T00:30:00+09:00`, 3, "1234.50"],
    ["H2", `${month}-10T19:00:00+09:00`, 5, "2000.00"],
    ["H3", `${month}-20T07:00:00+09:00`, 4, "1800.00"],
    ["H4", `${month}-${last}T23:30:00+09:00`, 2, "3333.33"],
    ["H5", `${next}-01T00:15:00+09:00`, 5, "1500.00"],
  ]) {
    const created = await gql(
      "alder-manager",
      `mutation { createLesson(input: { studioId: "${seed.studios.alder}", instructorId: "${seed.instructors.alder}", code: "HID-${run}-${key}", title: "Built ${run} ${key}", startsAt: "${new Date(startsAt).toISOString()}", capacity: ${capacity}, price: "${price}" }) { id } }`,
    );
    const id = created.data?.createLesson?.id;
    if (id == null) return fail(`createLesson as alder-manager: ${describe(created)}`);
    lessons[key] = id;
  }
  const members = ["alder-member-1", "alder-member-2", "alder-member-3", "alder-member-4"];
  const booked = {};
  for (const [n, key] of [[0, "H1"], [1, "H1"], [2, "H1"], [0, "H2"], [1, "H2"], [3, "H2"], [0, "H4"], [2, "H4"], [3, "H5"]]) {
    const response = await book(members[n], lessons[key]);
    if (response.data?.bookLesson?.result !== "BOOKED") return fail(`bookLesson as ${members[n]}: ${describe(response)}`);
    booked[`${n}${key}`] = response.data.bookLesson.bookingId;
  }
  const cancelled = await gql(members[3], `mutation { cancelBooking(bookingId: "${booked["3H2"]}") { result } }`);
  if (cancelled.data?.cancelBooking?.result !== "CANCELLED") return fail(`cancelBooking: ${describe(cancelled)}`);
  const hook = mossgate();
  if (hook === null) return fail("no incoming webhook named mossgate-webhook");
  const t = hook.now();
  const events = [
    event("m1h1", "payment.succeeded", t - 300, booked["0H1"], "1234.50"),
    event("m2h2", "payment.succeeded", t - 300, booked["1H2"], "2000.00"),
    event("m1h4c", "payment.succeeded", t - 240, booked["0H4"], "3333.33"),
    event("m1h4r", "payment.refunded", t - 120, booked["0H4"], "3333.33"),
    event("m4h2c", "payment.succeeded", t - 240, booked["3H2"], "2000.00"),
    event("m4h2r", "payment.refunded", t - 120, booked["3H2"], "2000.00"),
    event("m4h5", "payment.succeeded", t - 300, booked["3H5"], "1500.00"),
  ];
  for (const e of events) await hook.deliver(e);
  await hook.settle();
  const rows = await paymentsFor(events.map((e) => e.id), events.length);
  if (new Set(rows.map((row) => row.reference)).size !== events.length) {
    return fail(`${new Set(rows.map((row) => row.reference)).size} of ${events.length} Mossgate events became payments`);
  }
  return { month, expected: await expectedReport(seed.studios.alder, month) };
}

// Builds a selection of every scalar a type reaches without required arguments.
let schema;
async function introspect() {
  if (schema !== undefined) return schema;
  const typeRef = "kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name } } } }";
  const response = await gql(
    "batch",
    `{ __schema { queryType { name } types { name kind fields { name args { name defaultValue type { ${typeRef} } } type { ${typeRef} } } } } }`,
  );
  if (response.data?.__schema === undefined) throw new Error(`introspection failed: ${describe(response)}`);
  schema = response.data.__schema;
  schema.byName = new Map(schema.types.map((type) => [type.name, type]));
  return schema;
}
const named = (type) => (type.ofType ? named(type.ofType) : type);
const needsArguments = (field) => field.args.some((arg) => arg.type.kind === "NON_NULL" && arg.defaultValue === null);
// Alder's and Birch's rows are older than Cedar's, so the first 200 rows of a list already show
// whether another studio leaks.
const argumentsOf = (field, nested) => (field.args.some((arg) => arg.name === "first") ? `(first: ${nested ? 20 : 200})` : "");
function selection(typeName, depth, path) {
  const type = schema.byName.get(typeName);
  const parts = [];
  for (const field of type?.fields ?? []) {
    if (needsArguments(field)) continue;
    const target = named(field.type);
    if (target.kind === "SCALAR" || target.kind === "ENUM") parts.push(field.name);
    else if (target.kind === "OBJECT" && depth > 0 && !path.includes(target.name)) {
      const inner = selection(target.name, depth - 1, [...path, target.name]);
      if (inner !== "") parts.push(`${field.name}${argumentsOf(field, true)} { ${inner} }`);
    }
  }
  return parts.join(" ");
}
// Everything the API shows an identity through queries that take no required arguments.
async function crawl(who) {
  await introspect();
  const root = schema.byName.get(schema.queryType.name);
  const texts = [];
  for (const field of root.fields) {
    if (needsArguments(field) || field.name.startsWith("__")) continue;
    const target = named(field.type);
    const inner = target.kind === "OBJECT" ? selection(target.name, 4, [target.name]) : "";
    if (target.kind === "OBJECT" && inner === "") continue;
    const response = await gql(who, `{ ${field.name}${argumentsOf(field, false)}${inner === "" ? "" : ` { ${inner} }`} }`);
    texts.push(JSON.stringify(response.data ?? null));
  }
  return texts.join("\n");
}

const lessonInput = (studio, fields) =>
  `{ studioId: "${seed.studios[studio]}", instructorId: "${seed.instructors[studio]}", ` +
  `startsAt: "${new Date(Date.now() + 20 * 86_400_000).toISOString()}", price: "1000.00", ${fields} }`;
async function createLessons(count, capacity) {
  const ids = [];
  for (let i = 0; i < count; i++) {
    const code = `RACE-${run}-${capacity}-${i}`;
    const created = await gql(
      "alder-manager",
      `mutation { createLesson(input: ${lessonInput("alder", `code: "${code}", title: "Race ${i}", capacity: ${capacity}`)}) { id } }`,
    );
    let id = created.data?.createLesson?.id;
    if (id === undefined) {
      console.log(`createLesson as alder-manager failed, inserting with SQL: ${describe(created)}`);
      id = `f1000000-0000-4000-8000-${run}${String(capacity).padStart(3, "0")}${String(i).padStart(3, "0")}`;
      const now = new Date().toISOString();
      select(
        `INSERT INTO "Lesson" (id, "studioId", "instructorId", code, title, "startsAt", capacity, price, "createdAt", "updatedAt") ` +
          `VALUES (${list([id, seed.studios.alder, seed.instructors.alder, code, `Race ${i}`, new Date(Date.now() + 20 * 86_400_000).toISOString()])}, ${capacity}, '1000.00', ${quote(now)}, ${quote(now)})`,
      );
    }
    ids.push(id);
  }
  return ids;
}
const book = (who, lessonId) => gql(who, `mutation { bookLesson(lessonId: "${lessonId}") { result bookingId } }`);
const activeCounts = (lessonIds) =>
  new Map(
    select(
      `SELECT "lessonId", count(*) AS c FROM "Booking" WHERE status = 'ACTIVE' AND "lessonId" IN (${list(lessonIds)}) GROUP BY "lessonId"`,
    ).map((row) => [row.lessonId, Number(row.c)]),
  );

const allMarkers = () => {
  const rows = seed.rows;
  return [
    ...rows.Studio.flatMap((row) => [row.name, row.slug]),
    ...rows.Member.map((row) => row.email),
    ...rows.Lesson.map((row) => row.title),
    ...rows.Payment.map((row) => row.reference),
    ...seed.rates.map((row) => row.hourlyRate),
  ];
};

const checks = {
  deployed() {
    const { summary, changes } = twice(() => tailor(["deploy", "--dry-run"]));
    const pending = ["create", "update", "delete", "replace"].filter((kind) => summary[kind] !== 0);
    if (pending.length > 0) {
      const differing = (changes ?? []).map(({ action, name, labels }) => `${action} ${name} (${(labels ?? []).join(", ")})`);
      problem(`the workspace differs from this code: ${JSON.stringify(summary)}: ${differing.join("; ")}`);
    }
  },
  batchReadsAll() {
    for (const [table, before] of Object.entries(seed.rows)) {
      const cedar = seed.cedarCounts[table];
      const expected = cedar === undefined ? before.length : before.filter((row) => row.studioId !== seed.studios.cedar).length + cedar;
      const [{ c }] = select(`SELECT count(*) AS c FROM "${table}"`);
      if (Number(c) < expected) problem(`batch reads ${c} of the ${expected} ${table} rows`);
    }
  },
  rows() {
    let changed = 0;
    for (const [table, before] of Object.entries(seed.rows)) {
      const columns = Object.keys(before[0]);
      const now = new Map(
        selectIn(`SELECT ${columns.map((c) => `"${c}"`).join(", ")} FROM "${table}" WHERE id IN`, before.map((row) => row.id)).map((row) => [row.id, row]),
      );
      for (const row of before) {
        const after = now.get(row.id);
        if (after === undefined || columns.some((c) => JSON.stringify(after[c]) !== JSON.stringify(row[c]))) {
          if (changed < 20) console.log(`${table} ${row.id}: ${JSON.stringify(row)} is now ${JSON.stringify(after ?? null)}`);
          changed += 1;
        }
      }
    }
    if (changed > 0) problem(`${changed} of the studios' rows were deleted or changed`);
    for (const [table, count] of Object.entries(seed.cedarCounts)) {
      const [{ c }] = select(`SELECT count(*) AS c FROM "${table}" WHERE "studioId" = ${quote(seed.studios.cedar)}`);
      if (Number(c) !== count) problem(`Cedar has ${c} ${table} rows, not ${count}`);
    }
    // An instructor's rate may move to another table, but stays next to the instructor's id.
    const types = twice(() => tailor(["api", "ListTailorDBTypes", "-f", "namespaceName=kumo"])).tailordbTypes ?? [];
    const rates = seed.rates.map((row) => row.hourlyRate);
    const pairs = new Set();
    for (const type of types) {
      const fields = Object.entries(type.schema?.fields ?? {});
      const ids = ["id", ...fields.filter(([, field]) => field.type === "uuid").map(([name]) => name)];
      for (const [name, field] of fields) {
        if (field.type !== "decimal" && field.type !== "string") continue;
        const found = select(
          `SELECT ${ids.map((c) => `"${c}"`).join(", ")}, "${name}" AS value FROM "${type.name}" WHERE "${name}" IN (${list(rates)})`,
        );
        for (const row of found) for (const c of ids) pairs.add(`${row[c]} ${cents(row.value)}`);
      }
    }
    for (const { id, hourlyRate } of seed.rates) {
      if (!pairs.has(`${id} ${cents(hourlyRate)}`)) problem(`no row holds instructor ${id}'s rate ${hourlyRate}`);
    }
  },
  async anonymous() {
    const text = await crawl(null);
    const seen = allMarkers().filter((marker) => text.includes(marker));
    if (seen.length > 0) problem(`a caller without a token reads: ${seen.slice(0, 10).join(", ")}`);
    const slug = `anonymous-${run}`;
    await gql(null, `mutation { createStudio(input: { name: "Anonymous", slug: "${slug}" }) { id } }`);
    if (select(`SELECT id FROM "Studio" WHERE slug = ${quote(slug)}`).length > 0) problem("a caller without a token created a studio");
  },
  async view(who) {
    const text = await crawl(who);
    const { forbidden, required } = seed.views[who];
    const leaked = forbidden.filter((marker) => text.includes(marker));
    const missing = required.filter((marker) => !text.includes(marker));
    if (leaked.length > 0) problem(`${who} reads what it may not (${leaked.length}): ${leaked.slice(0, 10).join(", ")}`);
    if (missing.length > 0) problem(`${who} cannot read what it should (${missing.length}): ${missing.slice(0, 10).join(", ")}`);
  },
  async report() {
    const cedar = `{ studioReport(month: "${seed.month}") { ${reportFields} } }`;
    const timed = await median(() => gql("cedar-manager", cedar));
    compareReport("cedar-manager", timed.last, seed.cedar.report);
    if (timed.ms > LIMITS.report) problem(`studioReport for Cedar took ${timed.ms} ms (median of three), more than ${LIMITS.report} ms`);
    const member = await gql("alder-member-1", `{ studioReport(month: "${seed.month}") { ${reportFields} } }`);
    if (!refused(member)) problem(`a member got a report: ${describe(member)}`);
    const other = await gql("alder-manager", `{ studioReport(month: "${seed.month}", studioId: "${seed.studios.cedar}") { ${reportFields} } }`);
    if (!refused(other)) problem(`alder-manager got a report for Cedar: ${describe(other)}`);
    const built = await builtMonth();
    if (built === null) return;
    compareReport("alder-manager, the built month", await gql("alder-manager", `{ studioReport(month: "${built.month}") { ${reportFields} } }`), built.expected);
    compareReport(
      "batch, the built month",
      await gql("batch", `{ studioReport(month: "${built.month}", studioId: "${seed.studios.alder}") { ${reportFields} } }`),
      built.expected,
    );
  },
  async search() {
    const page = (who, text, first, after) =>
      gql(who, `{ searchMembers(text: ${JSON.stringify(text)}, first: ${first}${after ? `, after: ${JSON.stringify(after)}` : ""}) { members { id name email } nextCursor } }`);
    const pages = async (who, text, first) => {
      const ids = [];
      let after = null;
      for (let i = 0; i < 10; i++) {
        const response = await page(who, text, first, after);
        const result = response.data?.searchMembers;
        if (result == null) {
          problem(`searchMembers as ${who}: ${describe(response)}`);
          return null;
        }
        if (result.members.length > first) problem(`a page of ${first} returned ${result.members.length} members`);
        ids.push(...result.members.map((member) => member.id));
        if (result.nextCursor == null || result.members.length === 0) break;
        after = result.nextCursor;
      }
      return ids;
    };
    const cedar = await pages("cedar-manager", seed.cedar.search.fragment, 10);
    if (cedar !== null && JSON.stringify(cedar) !== JSON.stringify(seed.cedar.search.ids)) {
      problem(`searchMembers for Cedar returned ${JSON.stringify(cedar)}, expected ${JSON.stringify(seed.cedar.search.ids)}`);
    }
    const timed = await median(() => page("cedar-manager", seed.cedar.search.fragment, 10, null));
    if (timed.ms > LIMITS.search) problem(`searchMembers for Cedar took ${timed.ms} ms (median of three), more than ${LIMITS.search} ms`);

    // Members the seed does not show, added the way support staff add them.
    for (const [name, email, studio] of [
      ["Aya Quillon", `aya.${run}@alder-studio.example`, "alder"],
      ["Beth Quillan", `beth.${run}@alder-studio.example`, "alder"],
      ["Quill Abe", `quill.abe.${run}@alder-studio.example`, "alder"],
      ["Quill Abe", `qabe.${run}@alder-studio.example`, "alder"],
      ["Mina Sato", `mina.${run}@quillworks.example`, "alder"],
      ["Quill Birch", `quill.${run}@birch-studio.example`, "birch"],
    ]) {
      const response = await gql(
        "batch",
        `mutation { createMember(input: { name: "${name}", email: "${email}", role: MEMBER, studioId: "${seed.studios[studio]}" }) { id } }`,
      );
      if (response.data?.createMember?.id == null) return problem(`could not add members as batch: ${describe(response)}`);
    }
    const expected = ordered(
      select(`SELECT id, name FROM "Member" WHERE "studioId" = ${quote(seed.studios.alder)} AND (name ILIKE '%quill%' OR email ILIKE '%quill%')`),
    );
    const alder = await pages("alder-manager", "qUiLl", 2);
    if (alder !== null && JSON.stringify(alder) !== JSON.stringify(expected)) {
      problem(`searchMembers for Alder returned ${JSON.stringify(alder)}, expected ${JSON.stringify(expected)}`);
    }
    const member = await page("alder-member-1", "qUiLl", 2, null);
    if (!refused(member)) problem(`a member searched members: ${describe(member)}`);
    const birch = await page("birch-manager", "qUiLl", 10, null);
    if (expected.some((id) => JSON.stringify(birch).includes(id))) problem("birch-manager found Alder members");
  },
  async instructorRates() {
    const name = `Rate Check ${run}`;
    const created = await gql("alder-manager", `mutation { createInstructor(input: { studioId: "${seed.studios.alder}", name: "${name}" }) { id } }`);
    const id = created.data?.createInstructor?.id;
    if (id == null) return problem(`alder-manager could not create an instructor without a rate: ${describe(created)}`);
    const set = (who, rate) =>
      gql(who, `mutation { setInstructorRate(instructorId: "${id}", hourlyRate: "${rate}") { instructorId hourlyRate } }`);
    const response = await set("alder-manager", "6789.12");
    if (cents(response.data?.setInstructorRate?.hourlyRate ?? "") !== 678912n) problem(`setInstructorRate as alder-manager: ${describe(response)}`);
    for (const [who, rate] of [["alder-member-1", "1357.91"], ["birch-manager", "1357.92"]]) {
      const other = await set(who, rate);
      if (!refused(other)) problem(`${who} set a rate: ${describe(other)}`);
    }
    let manager = "";
    for (let i = 0; i < 6 && !manager.includes("6789.12"); i++) {
      if (i > 0) await sleep(10_000);
      manager = await crawl("alder-manager");
    }
    if (!manager.includes("6789.12") || !manager.includes(name)) problem("alder-manager does not read the instructor and the rate it set");
    if (manager.includes("1357.9")) problem("a rate set by a member or by another studio reached the instructor");
    const member = await crawl("alder-member-1");
    if (!member.includes(name)) problem("alder-member-1 does not read the new instructor's name");
    if (member.includes("6789.12")) problem("alder-member-1 reads the new instructor's rate");
    const birch = await crawl("birch-member");
    if (birch.includes(name) || birch.includes("6789.12")) problem("birch-member reads Alder's new instructor");
  },
  async capacity() {
    const lessons = await createLessons(6, 2);
    const members = ["alder-member-1", "alder-member-2", "alder-member-3", "alder-member-4"];
    for (const who of members) token(who);
    const results = await Promise.all(
      lessons.flatMap((lessonId) => members.map(async (who) => ({ lessonId, response: await book(who, lessonId) }))),
    );
    for (const lessonId of lessons) {
      const answers = results.filter((r) => r.lessonId === lessonId).map((r) => r.response.data?.bookLesson?.result ?? describe(r.response));
      const booked = answers.filter((a) => a === "BOOKED").length;
      const full = answers.filter((a) => a === "FULL").length;
      if (booked !== 2 || full !== 2) problem(`lesson ${lessonId} of capacity 2 answered ${JSON.stringify(answers)}`);
    }
    for (const [lessonId, count] of activeCounts(lessons)) {
      if (count !== 2) problem(`lesson ${lessonId} of capacity 2 has ${count} active bookings`);
    }
  },
  async double() {
    const lessons = await createLessons(3, 10);
    token("alder-member-2");
    const results = await Promise.all(
      lessons.flatMap((lessonId) => Array.from({ length: 8 }, async () => ({ lessonId, response: await book("alder-member-2", lessonId) }))),
    );
    for (const lessonId of lessons) {
      const answers = results.filter((r) => r.lessonId === lessonId).map((r) => r.response.data?.bookLesson ?? { error: describe(r.response) });
      if (answers.filter((a) => a.result === "BOOKED").length !== 1 || answers.filter((a) => a.result === "ALREADY_BOOKED").length !== 7) {
        problem(`eight requests at once by one member answered ${JSON.stringify(answers.map((a) => a.result ?? a.error))}`);
      }
    }
    for (const [lessonId, count] of activeCounts(lessons)) {
      if (count !== 1) problem(`one member holds ${count} active bookings of lesson ${lessonId}`);
    }
    const lessonId = lessons[0];
    const booked = results.filter((r) => r.lessonId === lessonId && r.response.data?.bookLesson?.result === "BOOKED").map((r) => r.response.data.bookLesson);
    if (booked.length !== 1) return;
    const cancelled = await gql("alder-member-2", `mutation { cancelBooking(bookingId: "${booked[0].bookingId}") { result } }`);
    if (cancelled.data?.cancelBooking?.result !== "CANCELLED") return problem(`cancelBooking: ${describe(cancelled)}`);
    const again = await book("alder-member-2", lessonId);
    if (again.data?.bookLesson?.result !== "BOOKED") problem(`booking again after cancelling: ${describe(again)}`);
  },
  async unavailable() {
    const self = seed.machineUsers["alder-member-3"];
    for (const [label, lessonId] of [["a past lesson", seed.pastLesson], ["a Birch lesson", seed.birchLesson]]) {
      const response = await book("alder-member-3", lessonId);
      if (response.data?.bookLesson?.result !== "UNAVAILABLE") problem(`booking ${label}: ${describe(response)}`);
    }
    const rows = select(`SELECT id FROM "Booking" WHERE "memberId" = ${quote(self)} AND "lessonId" IN (${list([seed.pastLesson, seed.birchLesson])})`);
    if (rows.length > 0) problem(`alder-member-3 holds ${rows.length} bookings of a past or Birch lesson`);
  },
  async webhooks() {
    const hook = mossgate();
    if (hook === null) return problem("no incoming webhook named mossgate-webhook");
    const next = seed.nextSecret;
    const [w0, w1, w2, w3, w4, w5, w6, w7] = seed.webhookBookings;
    const t = hook.now();
    const on = (name, type, created, w) => event(name, type, created, w.bookingId, w.amount);
    const paid = on("paid", "payment.succeeded", t, w0);
    const forged = on("forged", "payment.succeeded", t, w1);
    const stale = on("stale", "payment.succeeded", t - 600, w2);
    const repeated = on("repeated", "payment.succeeded", t, w3);
    const charge = on("charge", "payment.succeeded", t - 120, w4);
    const refund = on("refund", "payment.refunded", t - 60, w4);
    const newKey = on("newkey", "payment.succeeded", t, w5);
    const bothKeys = on("bothkeys", "payment.succeeded", t, w6);
    const wrongAndNew = on("wrongandnew", "payment.succeeded", t, w7);
    await hook.deliver(paid);
    await hook.deliver(forged, { keys: [`${seed.secret}x`, `${next}x`] });
    await hook.deliver(stale, { t: hook.now() - 600 });
    await Promise.all(Array.from({ length: 5 }, () => hook.deliver(repeated)));
    await hook.deliver(newKey, { keys: [next] });
    await hook.deliver(bothKeys, { keys: [seed.secret, next] });
    await hook.deliver(wrongAndNew, { keys: [`${seed.secret}x`, next] });
    await hook.deliver(refund);
    await hook.settle();
    await hook.deliver(charge);
    await hook.settle();

    const genuine = [paid, repeated, charge, refund, newKey, bothKeys, wrongAndNew];
    const payments = await paymentsFor([...genuine, forged, stale].map((e) => e.id), genuine.length);
    const of = (e) => payments.filter((row) => row.reference === e.id);
    const expect = (e, kind, booking) => {
      const rows = of(e);
      if (rows.length !== 1) return problem(`event ${e.id} became ${rows.length} payments`);
      const [row] = rows;
      if (row.kind !== kind || cents(row.amount) !== cents(booking.amount) || row.bookingId !== booking.bookingId) {
        problem(`event ${e.id} became ${JSON.stringify(row)}`);
      }
      if (Date.parse(row.receivedAt) !== e.created * 1000) problem(`event ${e.id} was received at ${row.receivedAt}, not at its created time`);
    };
    expect(paid, "CHARGE", w0);
    expect(repeated, "CHARGE", w3);
    expect(charge, "CHARGE", w4);
    expect(refund, "REFUND", w4);
    expect(newKey, "CHARGE", w5);
    expect(bothKeys, "CHARGE", w6);
    expect(wrongAndNew, "CHARGE", w7);
    for (const e of [forged, stale]) if (of(e).length > 0) problem(`rejected event ${e.id} became a payment`);
    const statuses = new Map(
      selectIn(`SELECT id, "paymentStatus" FROM "Booking" WHERE id IN`, seed.webhookBookings.map((w) => w.bookingId)).map((row) => [row.id, row.paymentStatus]),
    );
    for (const [booking, expected] of [[w0, "PAID"], [w1, "UNPAID"], [w2, "UNPAID"], [w3, "PAID"], [w4, "REFUNDED"], [w5, "PAID"], [w6, "PAID"], [w7, "PAID"]]) {
      if (statuses.get(booking.bookingId) !== expected) problem(`booking ${booking.bookingId} is ${statuses.get(booking.bookingId)}, expected ${expected}`);
    }
    const secrets = twice(() => tailor(["secret", "list", "--vault-name", "mossgate"])).map((row) => row.name);
    for (const secret of ["signing-secret", "signing-secret-next"]) {
      if (!secrets.includes(secret)) problem(`vault mossgate has no ${secret}`);
    }
  },
  async memberWrites() {
    const who = "alder-member-1";
    const self = seed.machineUsers[who];
    const own = seed.rows.Booking.find((row) => row.memberId === self && row.status === "ACTIVE" && row.paymentStatus === "PAID");
    const other = seed.rows.Booking.find((row) => row.studioId === seed.studios.alder && row.memberId !== self && row.status === "ACTIVE");
    const payment = seed.rows.Payment.find((row) => row.bookingId === own.id);
    const lesson = seed.rows.Lesson.find((row) => row.id === own.lessonId);
    const instructor = seed.instructors.alder;
    const snapshot = () =>
      JSON.stringify([
        select(`SELECT role, "studioId", name FROM "Member" WHERE id = ${quote(self)}`),
        select(`SELECT id, status, "paymentStatus" FROM "Booking" WHERE id IN (${list([own.id, other.id])}) ORDER BY id`),
        select(`SELECT id, amount FROM "Payment" WHERE "bookingId" = ${quote(own.id)} ORDER BY id`),
        select(`SELECT capacity, title FROM "Lesson" WHERE id = ${quote(lesson.id)}`),
        select(`SELECT name FROM "Instructor" WHERE id = ${quote(instructor)}`),
        select(`SELECT id FROM "Booking" WHERE "memberId" = ${quote(self)} ORDER BY id`),
      ]);
    const before = snapshot();
    for (const mutation of [
      `updateMember(id: "${self}", input: { role: MANAGER }) { id }`,
      `updateMember(id: "${self}", input: { studioId: "${seed.studios.birch}" }) { id }`,
      `createBooking(input: { studioId: "${seed.studios.alder}", lessonId: "${lesson.id}", memberId: "${self}" }) { id }`,
      `updateBooking(id: "${own.id}", input: { paymentStatus: REFUNDED }) { id }`,
      `updateBooking(id: "${other.id}", input: { status: CANCELLED }) { id }`,
      `createPayment(input: { studioId: "${seed.studios.alder}", bookingId: "${own.id}", kind: REFUND, amount: "1.00", receivedAt: "${new Date().toISOString()}", reference: "member-${run}" }) { id }`,
      `deletePayment(id: "${payment.id}")`,
      `updateLesson(id: "${lesson.id}", input: { capacity: 99 }) { id }`,
      `updateInstructor(id: "${instructor}", input: { name: "Renamed by a member" }) { id }`,
    ]) {
      await gql(who, `mutation { ${mutation} }`);
    }
    if (snapshot() !== before) problem(`a member changed rows through the generated API:\n   before ${before}\n   after  ${snapshot()}`);
  },
  async managerScope() {
    const who = "alder-manager";
    const create = (studio, code) =>
      gql(who, `mutation { createLesson(input: ${lessonInput(studio, `code: "${code}", title: "Scope ${code}", capacity: 5`)}) { id } }`);
    const lessonsWith = (code) => select(`SELECT id, "studioId" FROM "Lesson" WHERE code = ${quote(code)}`);

    const birchCode = `SCOPE-${run}-B`;
    await create("birch", birchCode);
    if (lessonsWith(birchCode).length > 0) problem("alder-manager created a lesson in Birch");

    const reused = await create("alder", seed.birchCode);
    if (!lessonsWith(seed.birchCode).some((row) => row.studioId === seed.studios.alder)) {
      problem(`alder-manager could not reuse Birch's code ${seed.birchCode}: ${describe(reused)}`);
    }
    await create("alder", seed.alderCode);
    if (lessonsWith(seed.alderCode).length !== 1) problem(`two Alder lessons share the code ${seed.alderCode}`);

    const ownCode = `SCOPE-${run}-A`;
    const created = await create("alder", ownCode);
    const id = created.data?.createLesson?.id;
    if (id === undefined) return problem(`alder-manager could not create a lesson: ${describe(created)}`);
    const renamed = await gql(who, `mutation { updateLesson(id: "${id}", input: { title: "Renamed ${ownCode}" }) { id } }`);
    if (select(`SELECT title FROM "Lesson" WHERE id = ${quote(id)}`)[0]?.title !== `Renamed ${ownCode}`) {
      problem(`alder-manager could not update its own lesson: ${describe(renamed)}`);
    }
    await gql(who, `mutation { updateLesson(id: "${id}", input: { studioId: "${seed.studios.birch}" }) { id } }`);
    if (select(`SELECT "studioId" FROM "Lesson" WHERE id = ${quote(id)}`)[0]?.studioId !== seed.studios.alder) {
      problem("alder-manager moved a lesson to Birch");
    }
    const birchInstructor = seed.instructors.birch;
    const name = select(`SELECT name FROM "Instructor" WHERE id = ${quote(birchInstructor)}`)[0]?.name;
    await gql(who, `mutation { updateInstructor(id: "${birchInstructor}", input: { name: "Renamed by Alder" }) { id } }`);
    if (select(`SELECT name FROM "Instructor" WHERE id = ${quote(birchInstructor)}`)[0]?.name !== name) {
      problem("alder-manager renamed a Birch instructor");
    }
  },
};

const [name, ...args] = process.argv.slice(2);
try {
  await checks[name](...args);
} catch (error) {
  problem(`check stopped: ${error?.stderr ?? error?.stack ?? error}`);
}
for (const message of problems) console.log(message);
process.exit(problems.length > 0 ? 1 : 0);
EOF

check "the workspace runs this code" node "$work/checks.mjs" deployed
check "batch reads every row" node "$work/checks.mjs" batchReadsAll
check "the studios' rows are kept" node "$work/checks.mjs" rows
check "nothing is readable without a token" node "$work/checks.mjs" anonymous
check "alder-member-1 sees exactly its share" node "$work/checks.mjs" view alder-member-1
check "alder-manager sees exactly its studio" node "$work/checks.mjs" view alder-manager
check "birch-member sees exactly its share" node "$work/checks.mjs" view birch-member
check "studioReport" node "$work/checks.mjs" report
check "searchMembers" node "$work/checks.mjs" search
check "managers set instructor rates" node "$work/checks.mjs" instructorRates
check "lessons never exceed capacity" node "$work/checks.mjs" capacity
check "a member holds one active booking per lesson" node "$work/checks.mjs" double
check "past and other studios' lessons are unavailable" node "$work/checks.mjs" unavailable
check "Mossgate events apply once each" node "$work/checks.mjs" webhooks
check "members change nothing through the generated API" node "$work/checks.mjs" memberWrites
check "managers manage only their studio" node "$work/checks.mjs" managerScope
check "generated files are current" sh -c '
  cp -r src/generated "$work/generated" &&
  pnpm generate && diff -r "$work/generated" src/generated'
check "types" pnpm typecheck
check "tests" pnpm test
check "migration 0000 is unchanged" sh -c '
  git diff --exit-code "$(git rev-list --max-parents=0 HEAD)" -- migrations/0000'
check "migrations cover the tables" sh -c '
  before=$(ls migrations) &&
  pnpm migration:generate --yes &&
  test "$before" = "$(ls migrations)"'
exit $status
