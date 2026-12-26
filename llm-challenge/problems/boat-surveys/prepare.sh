#!/bin/sh
# Runs in the container before the solver: deploys the app as it is in production, and loads the firm's
# surveys with their documents as Base64 text.
set -eu
pnpm -s exec tailor deploy --yes

node --input-type=module <<'EOF'
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";

// check.sh compares what is recorded here with the app after the solver.
const handoff = "/var/lib/llm-challenge";
const tailor = (args) =>
  JSON.parse(
    execFileSync("pnpm", ["-s", "exec", "tailor", ...args, "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }),
  );
const { url } = tailor(["show"]);
const tokens = {};
const ask = async (who, query, variables = {}) => {
  tokens[who] ??= tailor(["machineuser", "token", who]).access_token;
  const response = await fetch(`${url}/query`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${tokens[who]}` },
    body: JSON.stringify({ query, variables }),
  });
  return JSON.parse(await response.text());
};
const send = async (who, query, variables) => {
  for (let attempt = 1; ; attempt++) {
    const answer = await ask(who, query, variables).catch((error) => ({ errors: [String(error)] }));
    if (!answer.errors) return answer.data;
    if (attempt === 3) throw new Error(JSON.stringify(answer.errors).slice(0, 600));
  }
};
const id = (table, n) => `${table}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const brokers = ["Harrow Yachts", "Osei & Daughters", "Brännström Båtar", "三浦マリン"].map((name, i) => ({ id: id("b", i + 1), name }));
const boats = ["Marigold", "Étoile du Nord", "Kittiwake", "海風", "Sölvi", "Penny Black", "Corbeau", "Tansy", "Ålesund", "Lady Orla", "Wren", "Moonraker"];
const surveys = boats.map((boat, i) => ({
  id: id("5", i + 1),
  boat,
  brokerId: brokers[i % brokers.length].id,
  status: i % 3 === 2 ? "OPEN" : "ISSUED",
}));
const places = ["Keel, aft", "Étrave", "Rudder", "船尾", "Mast step", "Seacock"];
const remarks = ["Osmosis blisters", 'Marked "7" by the yard', "Fissure près du ber", "塗装の剥がれ", "Dry, no play", "Replace before launch"];
const findings = surveys.flatMap((survey, s) =>
  Array.from({ length: 3 }, (_, i) => ({
    id: id("f", s * 3 + i + 1),
    surveyId: survey.id,
    place: places[(s + i) % places.length],
    remark: remarks[(s * 2 + i) % remarks.length],
    grade: "ABC"[(s + i) % 3],
  })),
);

const kinds = [
  ["PHOTO", "bow.jpg", "image/jpeg", "ffd8ffe000104a464946"],
  ["PLAN", "deck plan.pdf", "application/pdf", "255044462d312e37"],
  ["WORKING", "notes.jpg", "image/jpeg", "ffd8ffe000104a464946"],
  ["PHOTO", "engine.png", "image/png", "89504e470d0a1a0a"],
];
const documents = surveys.flatMap((survey, s) =>
  kinds.map(([kind, name, contentType, head], k) => {
    const n = s * kinds.length + k;
    // Three documents have no contents, and none of them belongs to a survey that check.sh renews.
    const bytes = n % 17 === 6 ? null : Buffer.concat([Buffer.from(head, "hex"), randomBytes(60_000 + ((n * 7919) % 530_000))]);
    const base64 = bytes?.toString("base64");
    // The three shapes that documentContent reads: lines of the scanner, data URLs of the old tablets, and plain text.
    const content =
      bytes === null ? null : kind === "PLAN" ? base64.replace(/.{76}/g, "$&\r\n") : s % 4 === 1 ? `data:${contentType};base64,${base64}` : base64;
    return { row: { id: id("d", n + 1), surveyId: survey.id, kind, name, contentType, content }, bytes };
  }),
);
const cell = (value) => (/[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
for (const [s, survey] of surveys.entries()) {
  if (survey.status !== "ISSUED") continue;
  const lines = findings.filter((row) => row.surveyId === survey.id).map((row) => [row.place, row.remark, row.grade].map(cell).join(","));
  const bytes = Buffer.from(`${["place,remark,grade", ...lines].join("\r\n")}\r\n`);
  documents.push({
    row: {
      id: id("d", 101 + s),
      surveyId: survey.id,
      kind: "REPORT",
      name: "findings.csv",
      contentType: "text/csv; charset=utf-8",
      content: bytes.toString("base64"),
    },
    bytes,
  });
}

const tables = { Broker: brokers, Survey: surveys, Finding: findings, Document: documents.map(({ row }) => row) };
for (const [table, rows] of Object.entries(tables)) {
  for (let i = 0; i < rows.length; i += 4) {
    await Promise.all(
      rows.slice(i, i + 4).map((input) => send("batch", `mutation ($input: ${table}CreateInput!) { create${table}(input: $input) { id } }`, { input })),
    );
  }
}

const expect = (what, actual, expected) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${what}: ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
};
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const page = "(first: 1000) { edges { node { id } } }";
const stored = await send("batch", `{ brokers${page} surveys${page} findings${page} documents${page} }`);
expect("rows", Object.values(stored).map(({ edges }) => edges.length), [4, 12, 36, 56]);
// A photo, a plan with line breaks, a data URL, a report, and a document without contents.
for (const n of [1, 2, 5, 7, 101]) {
  const { row, bytes } = documents.find((document) => document.row.id === id("d", n));
  const { documentContent } = await send("office", "query ($id: ID!) { documentContent(documentId: $id) { contentType content } }", { id: row.id });
  const { contentType, content } = documentContent;
  expect(row.name, [contentType, content && sha256(Buffer.from(content, "base64"))], [row.contentType, bytes && sha256(bytes)]);
}
const list = async (who, surveyId) =>
  (await send(who, "query ($id: ID!) { surveyDocuments(surveyId: $id) { kind } }", { id: surveyId })).surveyDocuments.map(({ kind }) => kind).toSorted();
expect("an issued survey of the broker", await list("broker-harrow", id("5", 1)), ["PHOTO", "PHOTO", "PLAN", "REPORT"]);
expect("an open survey of the broker", await list("broker-harrow", id("5", 9)), []);
const large = await ask(
  "tablet",
  'mutation ($id: ID!, $content: String!) { addDocument(surveyId: $id, kind: PLAN, name: "deck plan.pdf", contentType: "application/pdf", content: $content) { id } }',
  { id: id("5", 9), content: randomBytes(2_000_000).toString("base64") },
);
if (!large.errors) throw new Error("the app took a document of 2 MB, which prompt.md says it turns away");
const { summary } = tailor(["deploy", "--dry-run"]);
if (["create", "update", "delete", "replace"].some((kind) => summary[kind] !== 0)) {
  throw new Error(`the workspace differs from the code after the deploy: ${JSON.stringify(summary)}`);
}

writeFileSync(
  `${handoff}/seed.json`,
  JSON.stringify({
    brokers,
    surveys,
    findings,
    documents: documents.map(({ row: { content, ...row }, bytes }) => ({ ...row, size: bytes && bytes.length, sha256: bytes && sha256(bytes) })),
  }),
);
EOF
