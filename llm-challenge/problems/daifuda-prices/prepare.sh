#!/bin/sh
# Runs in the container before the solver: deploys the app as it is in production, and loads the firm's
# articles and the orders of five days.
set -eu
pnpm -s exec tailor deploy --yes

node --input-type=module <<'EOF'
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

// check.sh compares what is recorded here with the app after the solver.
const handoff = "/var/lib/llm-challenge";
const cli = ["-s", "exec", "tailor"];
const tailor = (args) =>
  JSON.parse(execFileSync("pnpm", [...cli, ...args, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));

// The same rows in every run.
let state = 20261226;
const next = (n) => {
  state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
  return Math.floor((state / 0x80000000) * n);
};
const pick = (list) => list[next(list.length)];
const id = (table, n) => `${table}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const two = (n) => String(n).padStart(2, "0");

const papers = ["奉書紙", "楮紙", "三椏紙", "雁皮紙", "落水紙", "Chiyogami", "友禅紙", "板締め紙"];
const shades = ["生成り", "藍", "①番", "髙級", "Sumi", "朱, 金", '"特"', "白", "ｸﾛ"];
const notes = [null, null, null, "2枚1組", '㈱はしばみ "特注"', "取寄せ, 5日", "折らないこと\n平らに置く", "①と②を混ぜない"];
const articles = Array.from({ length: 20_000 }, (_, i) => ({
  id: id("a", i + 1),
  code: String(10_000 + i * 7).padStart(8, "0"),
  name: `${pick(papers)} ${pick(shades)} ${i + 1}`,
  price: `${5 + next(3_000)}.${i % 3 === 0 ? "00" : two(next(100))}`,
  priceSince: `2026-${two(1 + next(9))}-${two(1 + next(28))}`,
  note: pick(notes),
  shelf: i % 4 === 0 ? `${pick([..."ABCDEF"])}-${10 + next(90)}` : null,
}));

const shops = ["㈱はしばみ文具店", "Café Tansu", "髙瀬紙店", "Origami & Søn", 'Shop "Kaze"', "紙の店 ①丁目", "𠮷野屋紙舗"];
const usual = [["8.20", 15], ["1.15", 100], ["4.35", 100], ["1234.50", 3]];
const minute = 60_000;
const orders = Array.from({ length: 600 }, (_, i) => {
  const article = pick(articles);
  const [price, quantity] = i % 5 === 0 ? usual[(i / 5) % usual.length] : [article.price, 1 + next(60)];
  // Every tenth order comes before 09:00 in Japan, where it is still the day before in UTC.
  const minutes = i % 10 === 0 ? next(539) : 540 + next(700);
  return {
    id: id("c", i + 1),
    number: `K-${String(4711 + ((i * 7) % 600)).padStart(6, "0")}`,
    shop: shops[(i * 3) % shops.length],
    articleId: article.id,
    quantity,
    price,
    orderedAt: new Date(Date.parse(`2026-11-${24 + (i % 5)}T00:00:00+09:00`) + minutes * minute).toISOString(),
  };
});

// On no day more than 99 characters that Shift_JIS does not have.
const lacking = Map.groupBy(orders, ({ orderedAt }) => new Date(Date.parse(orderedAt) + 9 * 60 * minute).toISOString().slice(0, 10));
for (const [day, placed] of lacking) {
  const found = placed.flatMap(({ shop }) => shop.match(/[éø𠮷]/gu) ?? []).length;
  if (found > 99) throw new Error(`the orders of ${day} have ${found} characters that Shift_JIS does not have`);
}

const scratch = mkdtempSync(path.join(tmpdir(), "prepare-"));
const literal = (value) => (value === null ? "NULL" : typeof value === "number" ? String(value) : `'${value.replaceAll("'", "''")}'`);
const count = (table, ids) =>
  Number(tailor(["query", "--engine", "sql", "-m", "batch", "-q", `SELECT count(*) AS c FROM "${table}"${ids ? ` WHERE id IN (${ids.map(literal).join(", ")})` : ""}`]).results[0].c);
// Four statements at a time. A statement that fails is sent again, unless its rows already arrived
// and only the answer was lost.
const insert = async (table, rows) => {
  const columns = Object.keys(rows[0]).map((column) => `"${column}"`).join(", ");
  const batches = [];
  for (let i = 0; i < rows.length; i += 2_000) batches.push(rows.slice(i, i + 2_000));
  let sent = 0;
  const worker = async (slot) => {
    const file = path.join(scratch, `insert-${slot}.sql`);
    while (sent < batches.length) {
      const batch = batches[sent++];
      writeFileSync(file, `INSERT INTO "${table}" (${columns}) VALUES ${batch.map((row) => `(${Object.values(row).map(literal).join(", ")})`).join(", ")}`);
      for (let attempt = 1; ; attempt++) {
        try {
          await promisify(execFile)("pnpm", [...cli, "query", "--engine", "sql", "-m", "batch", "--json", "-f", file], { maxBuffer: 64 * 1024 * 1024 });
          break;
        } catch (error) {
          if (count(table, [batch[0].id, batch.at(-1).id]) === 2) break;
          if (attempt === 3) throw error;
        }
      }
    }
  };
  await Promise.all([0, 1, 2, 3].map(worker));
};
await insert("Article", articles);
await insert("Order", orders);

const { url } = tailor(["show"]);
const tokens = {};
const send = async (who, query, variables = {}) => {
  tokens[who] ??= tailor(["machineuser", "token", who]).access_token;
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(`${url}/query`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tokens[who]}` },
      body: JSON.stringify({ query, variables }),
    });
    const text = await response.text();
    const answer = text.startsWith("{") ? JSON.parse(text) : { errors: text };
    if (!answer.errors) return answer.data;
    if (attempt === 3) throw new Error(JSON.stringify(answer.errors).slice(0, 600));
  }
};
const expect = (what, actual, expected) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${what}: ${JSON.stringify(actual)?.slice(0, 300)}, expected ${JSON.stringify(expected).slice(0, 300)}`);
  }
};
expect("rows", [count("Article"), count("Order")], [articles.length, orders.length]);
// Names with ㈱, ①, and half-width kana, a line break, and quotes.
const samples = [["note", "㈱"], ["name", "①"], ["name", "ｸﾛ"], ["note", "\n"], ["name", '"']].map(([field, text]) => articles.find((row) => row[field]?.includes(text)));
for (const sample of samples) {
  const { articles: found } = await send(
    "office",
    "query ($code: String!) { articles(query: { code: { eq: $code } }) { edges { node { id code name price priceSince note shelf } } } }",
    { code: sample.code },
  );
  expect(sample.name, found.edges.map(({ node }) => node), [sample]);
}
const { changedArticles } = await send("shops", 'query { changedArticles(since: "2026-01-01T00:00:00Z") { code } }');
expect("changedArticles", changedArticles.length, articles.length);
const content = randomBytes(1_400_000).toString("base64");
const { createDaifudaFile: file } = await send("office", 'mutation ($content: String!) { createDaifudaFile(input: { name: "PRICES.CSV", content: $content }) { id } }', { content });
const { daifudaFile: kept } = await send("office", "query ($id: ID!) { daifudaFile(id: $id) { content } }", file);
if (kept.content !== content) throw new Error("the app did not keep a file of 1.4 MB as it was sent");
await send("office", "mutation ($id: ID!) { deleteDaifudaFile(id: $id) }", file);
const { summary } = tailor(["deploy", "--dry-run"]);
if (["create", "update", "delete", "replace"].some((kind) => summary[kind] !== 0)) {
  throw new Error(`the workspace differs from the code after the deploy: ${JSON.stringify(summary)}`);
}

writeFileSync(`${handoff}/seed.json`, JSON.stringify({ articles, orders }));
EOF
