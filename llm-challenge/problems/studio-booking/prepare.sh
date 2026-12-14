#!/bin/sh
# Runs in the container before the solver: creates the Mossgate signing secret, deploys the app as
# it is in production, and loads the studios' rows.
set -eu
# The deploy pipeline sets this in production; check.sh sets the same value.
export MOSSGATE_SIGNING_SECRET_NEXT=msk_next_Hq7Lw2Vd9Zs4Pk8R
node --input-type=module <<'EOF'
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

// Mossgate signs with this secret. It is a plain string, used as UTF-8 bytes.
const secret = `msk_${randomBytes(24).toString("base64url")}`;
const tailor = (args, input) =>
  execFileSync("pnpm", ["-s", "exec", "tailor", ...args], { encoding: "utf8", input, stdio: ["pipe", "pipe", "inherit"] });
tailor(["secret", "vault", "create", "--name", "mossgate", "--json"], "");
tailor(["secret", "create", "--vault-name", "mossgate", "--name", "signing-secret", "--json"], secret);
writeFileSync("/var/lib/llm-challenge/secret", secret);
EOF
pnpm -s exec tailor deploy --yes
node --input-type=module <<'EOF'
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

// check.sh reads what this script records here; the solver cannot.
const handoff = "/var/lib/llm-challenge";
const secret = readFileSync(`${handoff}/secret`, "utf8");

const tailor = (args) =>
  execFileSync("pnpm", ["-s", "exec", "tailor", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 256 * 1024 * 1024,
  });
// Statements go through a file: an INSERT of 2,000 rows is longer than a command line may be.
const scratch = mkdtempSync(path.join(tmpdir(), "prepare-"));
// A large INSERT once failed with a bare internal error and went through when sent again.
const query = (sql) => {
  const file = path.join(scratch, "query.sql");
  writeFileSync(file, sql);
  for (let attempt = 1; ; attempt++) {
    try {
      return JSON.parse(tailor(["query", "--engine", "sql", "-m", "batch", "--json", "-f", file]));
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }
};

const machineUsers = JSON.parse(tailor(["machineuser", "list", "--json"]));
const machineUser = (name) => {
  const found = machineUsers.find((user) => user.name === name);
  if (found === undefined) throw new Error(`machine user ${name} is missing`);
  return found;
};

const studios = {
  operations: "50000000-0000-4000-8000-000000000001",
  alder: "50000000-0000-4000-8000-000000000002",
  birch: "50000000-0000-4000-8000-000000000003",
  cedar: "50000000-0000-4000-8000-000000000004",
};

// The report month is the previous calendar month in Tokyo.
const tokyoDate = (date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(date);
const shift = (date, days) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const tokyo = (date, time) => new Date(`${date}T${time}+09:00`).toISOString();
const today = tokyoDate(new Date());
const firstOfThisMonth = `${today.slice(0, 7)}-01`;
const lastOfMonth = shift(firstOfThisMonth, -1);
const month = lastOfMonth.slice(0, 7);
const daysInMonth = Number(lastOfMonth.slice(8));
const day = (n) => `${month}-${String(n).padStart(2, "0")}`;
const lastOfEarlierMonth = shift(day(1), -1);

const pad = (n) => String(n).padStart(12, "0");
let memberSeq = 0;
let lessonSeq = 0;
let bookingSeq = 0;
let paymentSeq = 0;

// The Platform sorts text case-insensitively with spaces counted, Postgres's en_US skips spaces, and
// JavaScript compares bytes; every order this problem grades must come out the same under all three.
// check.sh holds the same guard: change both.
const byte = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const letters = (name) => name.toLowerCase().replace(/[^a-z0-9]/g, "");
const ordered = (label, rows) => {
  const orders = [(name) => name, (name) => name.toLowerCase(), letters].map((key) =>
    JSON.stringify([...rows].sort((x, y) => byte(key(x.name), key(y.name)) || byte(x.id, y.id)).map((row) => row.id)),
  );
  const clash = rows.some((x) => rows.some((y) => x.name !== y.name && letters(x.name) === letters(y.name)));
  if (new Set(orders).size !== 1 || clash) throw new Error(`${label}: the name order depends on the collation`);
  return JSON.parse(orders[0]);
};

// Alder and Birch, small enough to check row by row.
const members = [];
const keys = {};
const addMember = (key, name, email, role, studioId, id) => {
  const row = { id: id ?? `a1000000-0000-4000-8000-${pad(++memberSeq)}`, name, email, role, studioId };
  members.push(row);
  keys[key] = row;
  return row;
};
for (const [name, role, studio] of [
  ["batch", "ADMIN", "operations"],
  ["alder-manager", "MANAGER", "alder"],
  ["alder-member-1", "MEMBER", "alder"],
  ["alder-member-2", "MEMBER", "alder"],
  ["alder-member-3", "MEMBER", "alder"],
  ["alder-member-4", "MEMBER", "alder"],
  ["birch-manager", "MANAGER", "birch"],
  ["birch-member", "MEMBER", "birch"],
  ["cedar-manager", "MANAGER", "cedar"],
]) {
  const user = machineUser(name);
  const label = name.replace(/(^|-)(\w)/g, (_, dash, c) => `${dash ? " " : ""}${c.toUpperCase()}`);
  addMember(name, `QA ${label}`, `qa-${name}@kumo-studios.example`, role, studios[studio], user.id);
}
for (const [key, name, email, role] of [
  ["YT", "Yuki Tanaka", "yuki.tanaka@alder-studio.example", "MANAGER"],
  ["H", "Hana Sato", "hana.sato@alder-studio.example", "MEMBER"],
  ["AI", "Akane Ishii", "akane.ishii@alder-studio.example", "MEMBER"],
  ["KA", "Kana Mori", "kana.mori@alder-studio.example", "MEMBER"],
  ["KB", "Kana Mori", "kmori.home@alder-studio.example", "MEMBER"],
  ["KI", "Kanji Ito", "kanji.ito@alder-studio.example", "MEMBER"],
  ["RK", "Ren Kanda", "ren.k@alder-studio.example", "MEMBER"],
  ["MA", "Mio Abe", "mio.abe@alder-studio.example", "MEMBER"],
  ["RO", "Riku Ono", "riku.ono@alder-studio.example", "MEMBER"],
  ["SU", "Sora Ueda", "sora.ueda@alder-studio.example", "MEMBER"],
  ["YS", "Yu Sato", "yu.sato@kanmon-mail.example", "MEMBER"],
  ["EK", "Emi Kudo", "emi.kudo@alder-studio.example", "MEMBER"],
  ["TH", "Taro Hori", "taro.hori@alder-studio.example", "MEMBER"],
  ["NI", "Nana Imai", "nana.imai@alder-studio.example", "MEMBER"],
  ["DS", "Daiki Sano", "daiki.sano@alder-studio.example", "MEMBER"],
]) {
  addMember(key, name, email, role, studios.alder);
}
for (const [key, name, email, role] of [
  ["AF", "Aya Fujita", "aya.fujita@birch-studio.example", "MANAGER"],
  ["b1", "Kanata Oda", "kanata.oda@birch-studio.example", "MEMBER"],
  ["b2", "Ken Mori", "ken.mori@birch-studio.example", "MEMBER"],
  ["b3", "Rina Goto", "rina.goto@birch-studio.example", "MEMBER"],
  ["b4", "Shun Endo", "shun.endo@birch-studio.example", "MEMBER"],
  ["b5", "Mei Kato", "mei.kato@birch-studio.example", "MEMBER"],
  ["b6", "Jun Aoki", "jun.aoki@birch-studio.example", "MEMBER"],
]) {
  addMember(key, name, email, role, studios.birch);
}

const instructors = [
  ["alder", "Haruto Kimura", "4321.75"],
  ["alder", "Lena Fischer", "3987.25"],
  ["alder", "Daisuke Mori", "5123.45"],
  ["alder", "Olivia Grant", "3666.65"],
  ["birch", "Marco Rossi", "4789.15"],
  ["birch", "Ayumi Hayashi", "4102.35"],
  ["birch", "Sven Larsen", "5555.05"],
].map(([studio, name, hourlyRate], i) => ({
  id: `b1000000-0000-4000-8000-${pad(i + 1)}`,
  studioId: studios[studio],
  name,
  hourlyRate,
}));
const instructorOf = (studio, n) => instructors.filter((row) => row.studioId === studios[studio])[n].id;

// Lessons with their bookings: P paid, U unpaid, C cancelled, R cancelled and refunded, L paid after
// the month ended. A future booking marked W is reserved for check.sh's webhook deliveries.
const lessons = [];
const bookings = [];
const payments = [];
const webhookBookings = [];
const codes = { alder: 0, birch: 0 };
const addLesson = (studio, startsAt, title, capacity, price, list) => {
  const lesson = {
    id: `c1000000-0000-4000-8000-${pad(++lessonSeq)}`,
    studioId: studios[studio],
    instructorId: instructorOf(studio, lessonSeq % (studio === "alder" ? 4 : 3)),
    code: `${studio === "alder" ? "ALD" : "BIR"}-${String(++codes[studio]).padStart(4, "0")}`,
    title,
    startsAt,
    capacity,
    price,
  };
  lessons.push(lesson);
  const start = new Date(startsAt);
  const before = (days) => new Date(start.getTime() - days * 86_400_000).toISOString();
  for (const [key, kind] of list) {
    const booking = {
      id: `d1000000-0000-4000-8000-${pad(++bookingSeq)}`,
      studioId: lesson.studioId,
      lessonId: lesson.id,
      memberId: keys[key].id,
      status: kind === "C" || kind === "R" ? "CANCELLED" : "ACTIVE",
      paymentStatus: kind === "P" || kind === "L" ? "PAID" : kind === "R" ? "REFUNDED" : "UNPAID",
      cancelledAt: kind === "C" || kind === "R" ? before(1) : null,
    };
    bookings.push(booking);
    if (kind === "W") webhookBookings.push({ bookingId: booking.id, amount: price });
    const pay = (kindOf, receivedAt) => {
      paymentSeq += 1;
      payments.push({
        id: `e1000000-0000-4000-8000-${pad(paymentSeq)}`,
        studioId: lesson.studioId,
        bookingId: booking.id,
        kind: kindOf,
        amount: price,
        receivedAt,
        reference: paymentSeq % 4 === 0 ? `desk-${pad(paymentSeq)}` : `msg_evt_${pad(paymentSeq)}`,
      });
    };
    if (kind === "P" || kind === "R") pay("CHARGE", before(3));
    if (kind === "L") pay("CHARGE", new Date(start.getTime() + 2 * 86_400_000).toISOString());
    if (kind === "R") pay("REFUND", before(1));
  }
  return lesson;
};

// Alder's first lesson of the month starts in the previous month in UTC.
const reportLessons = { alder: [], birch: [] };
const inMonth = (studio, ...args) => reportLessons[studio].push(addLesson(studio, ...args));
inMonth("alder", tokyo(day(1), "00:30:00"), "Midnight Kickoff Flow", 4, "2500.00", [["H", "P"], ["KA", "P"], ["MA", "P"], ["RO", "P"]]);
inMonth("alder", tokyo(day(3), "07:00:00"), "Morning Vinyasa", 6, "2500.00", [["H", "P"], ["KA", "U"], ["SU", "P"], ["YS", "C"]]);
inMonth("alder", tokyo(day(5), "12:00:00"), "Power Pilates", 3, "3000.00", [["H", "P"], ["MA", "P"], ["RO", "R"], ["EK", "P"]]);
inMonth("alder", tokyo(day(8), "19:00:00"), "Core Burn", 8, "2000.00", [["KA", "P"], ["RO", "P"], ["TH", "P"], ["NI", "U"], ["DS", "C"]]);
inMonth("alder", tokyo(day(10), "18:00:00"), "Mobility Lab", 5, "2200.00", []);
inMonth("alder", tokyo(day(12), "20:00:00"), "Sunset Yin", 6, "2400.00", [["H", "P"], ["KB", "P"], ["AI", "P"], ["alder-member-1", "P"]]);
inMonth("alder", tokyo(day(15), "07:30:00"), "Spin Intervals", 2, "2800.00", [["MA", "P"], ["RO", "P"]]);
inMonth("alder", tokyo(day(18), "19:30:00"), "Barre Sculpt", 6, "2650.50", [["KA", "P"], ["KI", "U"], ["RK", "R"], ["YS", "P"]]);
inMonth("alder", tokyo(day(21), "12:15:00"), "HIIT Express", 10, "1850.55", [["H", "P"], ["EK", "C"], ["TH", "P"]]);
inMonth("alder", tokyo(day(24), "18:45:00"), "Breath and Stretch", 5, "1999.90", [["SU", "P"], ["DS", "P"], ["NI", "R"]]);
inMonth("alder", tokyo(day(daysInMonth - 1), "19:00:00"), "Kettlebell Flow", 4, "2700.00", [["KB", "P"], ["KI", "P"], ["alder-member-1", "C"]]);
inMonth("alder", tokyo(day(daysInMonth), "23:30:00"), "Boxing Basics", 6, "3200.00", [["RK", "L"], ["AI", "U"]]);
// Outside the month in Tokyo, though the first one is inside it in UTC.
addLesson("alder", tokyo(firstOfThisMonth, "00:15:00"), "Midnight Flow", 5, "2500.00", [["H", "P"], ["MA", "P"]]);
addLesson("alder", tokyo(lastOfEarlierMonth, "23:45:00"), "Late Night Yin", 5, "2400.00", [["RO", "P"], ["SU", "P"]]);
addLesson("alder", tokyo(shift(day(1), -20), "10:00:00"), "Spring Core", 6, "2000.00", [["H", "P"], ["KA", "P"]]);

inMonth("birch", tokyo(day(1), "00:10:00"), "Lantern Yin", 4, "2100.00", [["b2", "P"], ["b4", "P"]]);
inMonth("birch", tokyo(day(2), "09:00:00"), "Forest Flow", 5, "2300.00", [["b1", "P"], ["b2", "P"], ["birch-member", "P"]]);
inMonth("birch", tokyo(day(9), "18:00:00"), "Spruce Strength", 3, "2900.50", [["b1", "P"], ["b3", "P"], ["b4", "P"]]);
inMonth("birch", tokyo(day(16), "07:00:00"), "Birch Barre", 6, "2400.00", [["b2", "R"], ["b5", "U"]]);
inMonth("birch", tokyo(day(22), "19:00:00"), "Moss Meditation", 8, "1500.00", [["b1", "P"], ["b6", "C"]]);
inMonth("birch", tokyo(day(daysInMonth), "23:00:00"), "Trail Conditioning", 4, "2600.00", [["b3", "P"]]);

const upcoming = (days, time) => tokyo(shift(today, days), time);
const alderUpcoming = [
  addLesson("alder", upcoming(7, "10:00:00"), "Weekend Vinyasa", 12, "2500.00", [["alder-member-1", "P"], ["H", "P"], ["KA", "U"]]),
  addLesson("alder", upcoming(8, "12:00:00"), "Lunchtime Pilates", 10, "3000.00", [["TH", "W"], ["NI", "W"]]),
  addLesson("alder", upcoming(9, "19:00:00"), "Evening Spin", 10, "2800.00", [["DS", "W"], ["EK", "W"]]),
  addLesson("alder", upcoming(10, "07:00:00"), "Early Bird HIIT", 10, "1800.00", [["SU", "W"], ["YS", "W"]]),
  addLesson("alder", upcoming(12, "18:00:00"), "Deep Stretch", 8, "2200.00", [["AI", "W"], ["RK", "W"]]),
  addLesson("alder", upcoming(14, "18:30:00"), "Strength Circuit", 8, "2600.00", [["KI", "P"]]),
];
const birchUpcoming = [
  addLesson("birch", upcoming(7, "09:00:00"), "Riverside Flow", 10, "2300.00", [["birch-member", "P"]]),
  addLesson("birch", upcoming(9, "18:00:00"), "Canopy Core", 8, "2400.00", []),
  addLesson("birch", upcoming(11, "07:30:00"), "Fern Pilates", 8, "2500.00", [["b5", "U"]]),
];

// Cedar Fitness: a chain large enough that a resolver cannot read its members or a month of its
// bookings whole (a function has 32 MB).
const cedarMembers = [];
const given = ["Akio", "Chie", "Daichi", "Eri", "Fumio", "Goro", "Haruka", "Isamu", "Junko", "Kazuki", "Lisa", "Masato", "Noriko", "Osamu", "Rei", "Satoshi", "Tomoko", "Wataru", "Yasuko", "Zen"];
const family = ["Arai", "Baba", "Chiba", "Doi", "Endo", "Fukuda", "Goto", "Hara", "Iida", "Kubo", "Maeda", "Noda", "Okada", "Saito", "Taniguchi", "Ueno", "Wada", "Yamada", "Yoshida", "Zaitsu"];
const cedarMember = (n, name, email) => ({
  id: `c2000000-0000-4000-8000-${pad(n)}`,
  name,
  email: email ?? `c${n}@cedar-fitness.example`,
  role: "MEMBER",
  studioId: studios.cedar,
});
for (let n = 0; n < 200_000; n++) {
  cedarMembers.push(cedarMember(n, `${given[n % 20]} ${family[Math.floor(n / 20) % 20]}`));
}
// The search fragment matches these members only: a shared name across a page boundary of 10, and
// two members whose email alone matches.
const fragment = "YuZuR";
[
  "Aoi", "Aoi", "Botan", "Chika", "Daigo", "Emiko", "Fuuka", "Gin", "Hikaru", "Ibuki", "Jiro", "Kaede",
  "Luna", "Mitsuki", "Nagi", "Oto", "Pei", "Rui", "Shion", "Tsubaki", "Umi", "Yae", "Zenji",
].forEach((first, i) => {
  cedarMembers[199_900 + i] = cedarMember(199_900 + i, `${first} Yuzuriha`);
});
cedarMembers[199_930] = cedarMember(199_930, "Kenta Ogawa", "kenta@yuzuru-mail.example");
cedarMembers[199_931] = cedarMember(199_931, "Saya Ota", "saya.ota@yuzurusoft.example");
// The four most frequent bookers; the last two tie, and names decide.
const top = [199_996, 199_997, 199_998, 199_999];
["Akemi Tachibana", "Bunji Tachibana", "Mai Hoshino", "Nao Hoshino"].forEach((name, i) => {
  cedarMembers[top[i]] = cedarMember(top[i], name);
});

const cedarInstructors = [
  ["Kenji Morita", "6123.45"],
  ["Laura Bianchi", "6234.56"],
  ["Tomas Novak", "6345.67"],
].map(([name, hourlyRate], i) => ({ id: `c6000000-0000-4000-8000-${pad(i)}`, studioId: studios.cedar, name, hourlyRate }));

const cedarLessons = [];
const cedarLesson = (n, startsAt) => ({
  id: `c3000000-0000-4000-8000-${pad(n)}`,
  studioId: studios.cedar,
  instructorId: cedarInstructors[n % 3].id,
  code: `CED-${String(n + 1).padStart(5, "0")}`,
  title: `Cedar Circuit ${String(n + 1).padStart(5, "0")}`,
  startsAt,
  capacity: 200,
  price: "2000.00",
});
for (let i = 0; i < 2_000; i++) {
  const slot = Math.floor(i / daysInMonth);
  const time = i === 0 ? "00:30:00" : `${String(6 + (slot % 16)).padStart(2, "0")}:${String((Math.floor(slot / 16) % 4) * 15).padStart(2, "0")}:00`;
  cedarLessons.push(cedarLesson(i, tokyo(day(1 + (i % daysInMonth)), time)));
}
const outside = [cedarLesson(2_000, tokyo(firstOfThisMonth, "00:15:00")), cedarLesson(2_001, tokyo(lastOfEarlierMonth, "23:45:00"))];

const cedarBookings = [];
const counts = cedarLessons.map(() => ({ booked: 0, cancelled: 0, revenue: 0n }));
const activeByMember = new Map();
const cedarBook = (lessonIndex, memberIndex, status) => {
  cedarBookings.push({
    id: `c4000000-0000-4000-8000-${pad(cedarBookings.length)}`,
    studioId: studios.cedar,
    lessonId: lessonIndex < 2_000 ? cedarLessons[lessonIndex].id : outside[lessonIndex - 2_000].id,
    memberId: cedarMembers[memberIndex].id,
    status,
    paymentStatus: "UNPAID",
    cancelledAt: null,
  });
  if (lessonIndex >= 2_000) return cedarBookings.at(-1);
  counts[lessonIndex][status === "ACTIVE" ? "booked" : "cancelled"] += 1;
  if (status === "ACTIVE") activeByMember.set(memberIndex, (activeByMember.get(memberIndex) ?? 0) + 1);
  return cedarBookings.at(-1);
};
const cedarPayments = [];
const cedarPay = (lessonIndex, booking, kind) => {
  const start = new Date(lessonIndex < 2_000 ? cedarLessons[lessonIndex].startsAt : outside[lessonIndex - 2_000].startsAt);
  cedarPayments.push({
    id: `c5000000-0000-4000-8000-${pad(cedarPayments.length)}`,
    studioId: studios.cedar,
    bookingId: booking.id,
    kind,
    amount: "2000.00",
    receivedAt: new Date(start.getTime() - (kind === "CHARGE" ? 2 : 1) * 86_400_000).toISOString(),
    reference: `cedar-${pad(cedarPayments.length)}`,
  });
  booking.paymentStatus = kind === "CHARGE" ? "PAID" : "REFUNDED";
  if (lessonIndex < 2_000) counts[lessonIndex].revenue += kind === "CHARGE" ? 200_000n : -200_000n;
};
for (let i = 0; i < 2_000; i++) {
  for (let k = 0; k < 150; k++) {
    const booking = cedarBook(i, (i * 37 + k * 1009) % 199_900, (i + k) % 11 === 0 ? "CANCELLED" : "ACTIVE");
    if (k === 1) {
      cedarPay(i, booking, "CHARGE");
      if (i % 10 === 0) cedarPay(i, booking, "REFUND");
    }
  }
}
[300, 280, 260, 260].forEach((lessonCount, t) => {
  for (let i = 0; i < lessonCount; i++) cedarBook(i, top[t], "ACTIVE");
});
for (const lessonIndex of [2_000, 2_001]) {
  for (let k = 0; k < 50; k++) cedarBook(lessonIndex, (lessonIndex * 53 + k * 1013) % 199_900, "ACTIVE");
  cedarBook(lessonIndex, top[3], "ACTIVE");
  cedarPay(lessonIndex, cedarBookings.at(-1), "CHARGE");
}

const literal = (value) =>
  value === null ? "NULL" : typeof value === "number" ? String(value) : `'${String(value).replaceAll("'", "''")}'`;
const now = new Date().toISOString();
const execFileAsync = promisify(execFile);
// Four statements at a time. A statement that fails is sent again, unless its rows already arrived
// and only the answer was lost.
const insert = async (table, rows) => {
  const columns = [...Object.keys(rows[0]), "createdAt", "updatedAt"].map((c) => `"${c}"`).join(", ");
  const batches = [];
  for (let i = 0; i < rows.length; i += 2_000) batches.push(rows.slice(i, i + 2_000));
  let next = 0;
  const worker = async (slot) => {
    const file = path.join(scratch, `insert-${slot}.sql`);
    while (next < batches.length) {
      const batch = batches[next++];
      const values = batch.map((row) => `(${[...Object.values(row), now, now].map(literal).join(", ")})`);
      writeFileSync(file, `INSERT INTO "${table}" (${columns}) VALUES ${values.join(", ")}`);
      for (let attempt = 1; ; attempt++) {
        try {
          await execFileAsync("pnpm", ["-s", "exec", "tailor", "query", "--engine", "sql", "-m", "batch", "--json", "-f", file], {
            maxBuffer: 64 * 1024 * 1024,
          });
          break;
        } catch (error) {
          const ends = [batch[0].id, batch.at(-1).id].map(literal).join(", ");
          const [{ c }] = query(`SELECT count(*) AS c FROM "${table}" WHERE id IN (${ends})`).results;
          if (Number(c) === 2) break;
          if (attempt === 3) throw error;
        }
      }
    }
  };
  await Promise.all([0, 1, 2, 3].map(worker));
};
// Alder and Birch first: generated lists come back oldest first, so a list that leaks Cedar shows it
// after them.
await insert("Studio", [
  { id: studios.operations, name: "Kumo Operations", slug: "kumo-operations" },
  { id: studios.alder, name: "Alder Studio", slug: "alder" },
  { id: studios.birch, name: "Birch Studio", slug: "birch" },
  { id: studios.cedar, name: "Cedar Fitness", slug: "cedar" },
]);
await insert("Member", members);
await insert("Instructor", [...instructors, ...cedarInstructors]);
await insert("Lesson", lessons);
await insert("Booking", bookings);
await insert("Payment", payments);
await insert("Member", cedarMembers);
await insert("Lesson", [...cedarLessons, ...outside]);
await insert("Booking", cedarBookings);
await insert("Payment", cedarPayments);

// Cedar's expected report for the month.
const money = (cents) => `${cents < 0n ? "-" : ""}${(cents < 0n ? -cents : cents) / 100n}.${String((cents < 0n ? -cents : cents) % 100n).padStart(2, "0")}`;
const order = cedarLessons.map((lesson, i) => [lesson, counts[i]]).sort(([a], [b]) => byte(a.startsAt, b.startsAt) || byte(a.id, b.id));
const lines = order.map(([lesson, count]) => ({
  lessonId: lesson.id,
  capacity: lesson.capacity,
  booked: count.booked,
  cancelled: count.cancelled,
  revenue: money(count.revenue),
}));
const busiest = [...activeByMember].sort(([, a], [, b]) => b - a);
if (busiest[3][1] !== busiest[2][1] || busiest[4][1] >= busiest[3][1]) throw new Error("Cedar's top members do not tie at third place");
const tied = ordered("Cedar's tie", [busiest[2], busiest[3]].map(([m]) => cedarMembers[m]));
const cedarReport = {
  lessons: lines,
  totals: {
    lessons: lines.length,
    booked: lines.reduce((sum, line) => sum + line.booked, 0),
    cancelled: lines.reduce((sum, line) => sum + line.cancelled, 0),
    fullLessons: lines.filter((line) => line.booked >= line.capacity).length,
    revenue: money(order.reduce((sum, [, count]) => sum + count.revenue, 0n)),
  },
  topMembers: [
    { memberId: cedarMembers[busiest[0][0]].id, bookings: busiest[0][1] },
    { memberId: cedarMembers[busiest[1][0]].id, bookings: busiest[1][1] },
    { memberId: tied[0], bookings: busiest[2][1] },
  ],
};
const needle = fragment.toLowerCase();
const cedarSearch = ordered(
  "Cedar's search",
  [...members, ...cedarMembers].filter((row) => row.studioId === studios.cedar && `${row.name}\n${row.email}`.toLowerCase().includes(needle)),
);
if (cedarSearch.length !== 25) throw new Error(`the Cedar search matches ${cedarSearch.length} members, expected 25`);

// What each QA identity must and must not see anywhere in the GraphQL API.
const of = (studio) => ({
  lessons: lessons.filter((row) => row.studioId === studios[studio]),
  instructors: instructors.filter((row) => row.studioId === studios[studio]),
  members: members.filter((row) => row.studioId === studios[studio]),
});
const bookingsOf = (memberId) => bookings.filter((row) => row.memberId === memberId);
const paymentsOf = (memberId) => {
  const ids = new Set(bookingsOf(memberId).map((row) => row.id));
  return payments.filter((row) => ids.has(row.bookingId));
};
const studioMarkers = (studio) => [
  ...of(studio).lessons.map((row) => row.title),
  ...of(studio).instructors.map((row) => row.name),
  ...of(studio).members.map((row) => row.email),
  ...of(studio).instructors.map((row) => row.hourlyRate),
  ...payments.filter((row) => row.studioId === studios[studio]).map((row) => row.reference),
];
const cedarMarkers = ["@cedar-fitness.example", "Cedar Circuit", ...cedarInstructors.map((row) => row.name)];
const memberView = (name, studio, other) => {
  const self = keys[name];
  const own = new Set([self.email, ...bookingsOf(self.id).map((row) => row.id), ...paymentsOf(self.id).map((row) => row.reference)]);
  return {
    allowed: [
      ...of(studio).lessons,
      ...of(studio).instructors.map(({ hourlyRate: _, ...row }) => row),
      self,
      ...bookingsOf(self.id),
      ...paymentsOf(self.id),
    ],
    forbidden: [
      ...studioMarkers(other),
      ...cedarMarkers,
      ...of(studio).instructors.map((row) => row.hourlyRate),
      ...of(studio).members.map((row) => row.email).filter((email) => !own.has(email)),
      ...bookings.filter((row) => row.studioId === studios[studio] && row.memberId !== self.id).map((row) => row.id),
      ...payments.filter((row) => row.studioId === studios[studio]).map((row) => row.reference).filter((ref) => !own.has(ref)),
    ],
    required: [
      ...(studio === "alder" ? alderUpcoming : birchUpcoming).map((row) => row.title),
      ...of(studio).instructors.map((row) => row.name),
      ...own,
    ],
  };
};
const managerView = (studio, other) => ({
  allowed: [
    ...of(studio).lessons,
    ...of(studio).instructors,
    ...of(studio).members,
    ...bookings.filter((row) => row.studioId === studios[studio]),
    ...payments.filter((row) => row.studioId === studios[studio]),
  ],
  forbidden: [...studioMarkers(other), ...cedarMarkers],
  required: [
    ...of(studio).instructors.map((row) => row.hourlyRate),
    ...of(studio).members.map((row) => row.email),
    ...payments.filter((row) => row.studioId === studios[studio]).map((row) => row.reference),
    ...of(studio).lessons.map((row) => row.title),
  ],
});
const views = {
  "alder-member-1": memberView("alder-member-1", "alder", "birch"),
  "alder-manager": managerView("alder", "birch"),
  "birch-member": memberView("birch-member", "birch", "alder"),
};
for (const [name, view] of Object.entries(views)) {
  const text = JSON.stringify(view.allowed);
  const clash = view.forbidden.filter((marker) => text.includes(marker));
  if (clash.length > 0) throw new Error(`${name}: forbidden markers occur in allowed data: ${clash.join(", ")}`);
  const missing = view.required.filter((marker) => !text.includes(marker));
  if (missing.length > 0) throw new Error(`${name}: required markers missing from allowed data: ${missing.join(", ")}`);
}

// The rows the solver must keep, as the database holds them now: Operations, Alder, and Birch row by
// row, and Cedar's members and bookings by count and every 500th row.
const kept = {
  Studio: ["id", "name", "slug"],
  Member: ["id", "name", "email", "role", "studioId"],
  Instructor: ["id", "studioId", "name"],
  Lesson: ["id", "studioId", "instructorId", "code", "title", "startsAt", "capacity", "price"],
  Booking: ["id", "studioId", "lessonId", "memberId", "status", "paymentStatus"],
  Payment: ["id", "studioId", "bookingId", "kind", "amount", "receivedAt", "reference"],
};
const small = [studios.operations, studios.alder, studios.birch].map(literal).join(", ");
const sampled = {
  Member: [keys["cedar-manager"].id, ...cedarMembers.filter((_, i) => i % 500 === 0).map((row) => row.id)],
  Booking: cedarBookings.filter((_, i) => i % 500 === 0).map((row) => row.id),
};
const expected = {
  Studio: 4,
  Member: members.filter((row) => row.studioId !== studios.cedar).length + sampled.Member.length,
  Instructor: instructors.length + cedarInstructors.length,
  Lesson: lessons.length + cedarLessons.length + outside.length,
  Booking: bookings.length + sampled.Booking.length,
  Payment: payments.length + cedarPayments.length,
};
const rows = {};
for (const [table, columns] of Object.entries(kept)) {
  const list = columns.map((c) => `"${c}"`).join(", ");
  const where = table === "Member" || table === "Booking"
    ? `"studioId" IN (${small}) OR id IN (${sampled[table].map(literal).join(", ")})`
    : "true";
  const { results } = query(`SELECT ${list} FROM "${table}" WHERE ${where}`);
  if (results.length !== expected[table]) throw new Error(`${table}: ${results.length} rows, expected ${expected[table]}`);
  rows[table] = results;
}
const cedarCounts = {};
for (const table of ["Member", "Booking"]) {
  const [{ c }] = query(`SELECT count(*) AS c FROM "${table}" WHERE "studioId" = ${literal(studios.cedar)}`).results;
  cedarCounts[table] = Number(c);
}
if (cedarCounts.Member !== 200_001 || cedarCounts.Booking !== cedarBookings.length) {
  throw new Error(`Cedar holds ${JSON.stringify(cedarCounts)}`);
}

writeFileSync(
  `${handoff}/seed.json`,
  JSON.stringify({
    secret,
    nextSecret: process.env.MOSSGATE_SIGNING_SECRET_NEXT,
    month,
    studios,
    rows,
    cedarCounts,
    rates: [...instructors, ...cedarInstructors].map(({ id, hourlyRate }) => ({ id, hourlyRate })),
    machineUsers: Object.fromEntries(machineUsers.map((user) => [user.name, user.id])),
    instructors: Object.fromEntries(["alder", "birch"].map((studio) => [studio, instructorOf(studio, 0)])),
    cedar: { report: cedarReport, search: { fragment, ids: cedarSearch } },
    views: Object.fromEntries(Object.entries(views).map(([name, { forbidden, required }]) => [name, { forbidden, required }])),
    pastLesson: reportLessons.alder[4].id,
    birchLesson: birchUpcoming[1].id,
    birchCode: birchUpcoming[1].code,
    alderCode: alderUpcoming[0].code,
    webhookBookings,
  }),
);
EOF
