/// <reference types="node" />

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { listCalls, parseCallsArgs, renderCalls } from "#calls";

const SESSION = "5cb44616-203f-462e-a523-9ec35a569a61";
const at = (seconds: number) => new Date(Date.UTC(2026, 11, 3, 8, 0, seconds)).toISOString();

function toolUse(id: string, name: string, input: object) {
  return { type: "tool_use", id, name, input };
}

function toolResult(id: string, content: unknown, isError = false) {
  return { type: "tool_result", tool_use_id: id, content, is_error: isError };
}

async function results(
  t: TestContext,
  records: string[],
  toolResults: Record<string, string> = {},
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "llm-challenge-calls-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const project = path.join(dir, "session", "-workspace");
  await mkdir(path.join(project, SESSION, "subagents"), { recursive: true });
  await writeFile(path.join(project, `${SESSION}.jsonl`), records.join("\n"));
  await writeFile(
    path.join(project, SESSION, "subagents", "agent-1.jsonl"),
    JSON.stringify({
      type: "assistant",
      timestamp: at(0),
      message: { content: [toolUse("s", "Bash", { command: "subagent" })] },
    }),
  );
  if (Object.keys(toolResults).length > 0) {
    await mkdir(path.join(project, SESSION, "tool-results"));
    for (const [name, text] of Object.entries(toolResults)) {
      await writeFile(path.join(project, SESSION, "tool-results", name), text);
    }
  }
  return dir;
}

const record = (value: object) => JSON.stringify(value);

const SESSION_RECORDS = [
  record({ type: "last-prompt" }),
  record({ type: "queue-operation", timestamp: at(0) }),
  record({
    type: "assistant",
    timestamp: at(60),
    message: {
      content: [
        { type: "text", text: "Looking around" },
        toolUse("a", "Bash", { command: "git log\n  --oneline" }),
      ],
    },
  }),
  record({
    type: "user",
    timestamp: at(90),
    message: { content: [toolResult("a", "first line\nlast line")] },
  }),
  record({
    type: "assistant",
    timestamp: at(120),
    message: {
      content: [
        toolUse("b", "Read", { file_path: "/workspace/missing.ts" }),
        toolUse("c", "Bash", {
          command: "cat node_modules/@tailor-platform/sdk/docs/migration.md",
        }),
      ],
    },
  }),
  record({
    type: "user",
    timestamp: at(130),
    message: { content: [toolResult("b", [{ type: "text", text: "File does not exist." }], true)] },
  }),
  record({
    type: "user",
    timestamp: at(240),
    message: {
      content: [
        toolResult(
          "c",
          `<persisted-output>\nOutput too large. Full output saved to: /home/node/.claude/projects/-workspace/${SESSION}/tool-results/big.txt\n\nPreview (first 2KB):\n# Migrations`,
        ),
      ],
    },
  }),
  record({
    type: "assistant",
    timestamp: at(300),
    message: { content: [toolUse("d", "Bash", { command: "npx tailor deploy" })] },
  }),
  '{"type":"user","timestamp":"2026-12-03T08:05:30.000Z","message":{"content":[{"type":"tool_re',
];

test("lists each tool call of the main session in order", async (t) => {
  const dir = await results(t, SESSION_RECORDS, {
    "big.txt": "# Migrations\n...\nthe end of the page",
  });
  const { start, calls } = await listCalls(dir);
  assert.equal(start, Date.parse(at(0)));
  assert.deepEqual(
    calls.map(({ number, name, input, output, error, startedAt, endedAt }) => ({
      number,
      name,
      input,
      output,
      error,
      startedAt,
      endedAt,
    })),
    [
      {
        number: 1,
        name: "Bash",
        input: "git log --oneline",
        output: "first line last line",
        error: false,
        startedAt: Date.parse(at(60)),
        endedAt: Date.parse(at(90)),
      },
      {
        number: 2,
        name: "Read",
        input: "/workspace/missing.ts",
        output: "File does not exist.",
        error: true,
        startedAt: Date.parse(at(120)),
        endedAt: Date.parse(at(130)),
      },
      {
        number: 3,
        name: "Bash",
        input: "cat node_modules/@tailor-platform/sdk/docs/migration.md",
        output: "# Migrations ... the end of the page",
        error: false,
        startedAt: Date.parse(at(120)),
        endedAt: Date.parse(at(240)),
      },
      {
        number: 4,
        name: "Bash",
        input: "npx tailor deploy",
        output: undefined,
        error: false,
        startedAt: Date.parse(at(300)),
        endedAt: undefined,
      },
    ],
  );
});

test("falls back to the preview when a persisted output is missing", async (t) => {
  const dir = await results(t, SESSION_RECORDS);
  const { calls } = await listCalls(dir);
  assert.match(calls[2]?.output ?? "", /^<persisted-output> Output too large.*# Migrations$/);
});

test("reads a persisted output from its result text when the record holds several results", async (t) => {
  const saved = `/home/node/.claude/projects/-workspace/${SESSION}/tool-results/deploy.txt`;
  const dir = await results(
    t,
    [
      record({
        type: "assistant",
        timestamp: at(0),
        message: {
          content: [
            toolUse("a", "Bash", { command: "tailor deploy" }),
            toolUse("b", "Bash", { command: "tailor workspace list" }),
          ],
        },
      }),
      record({
        type: "user",
        timestamp: at(30),
        message: {
          content: [
            toolResult(
              "a",
              `<persisted-output>\nOutput too large (40KB). Full output saved to: ${saved}\n\nPreview (first 2KB):\nPlanning`,
            ),
            toolResult("b", "ws-1"),
          ],
        },
      }),
    ],
    { "deploy.txt": "Planning\n...\nDEPLOY FAILED" },
  );
  const { calls } = await listCalls(dir);
  assert.deepEqual(
    calls.map((call) => call.output),
    ["Planning ... DEPLOY FAILED", "ws-1"],
  );
});

test("reports an unreadable session or saved output instead of hiding it", async (t) => {
  const dir = await results(t, SESSION_RECORDS, { "big.txt": "the end of the page" });
  const saved = path.join(dir, "session", "-workspace", SESSION, "tool-results", "big.txt");
  await chmod(saved, 0);
  await assert.rejects(listCalls(dir), { code: "EACCES" });
  await chmod(saved, 0o644);
  const session = path.join(dir, "session");
  await chmod(session, 0);
  await assert.rejects(listCalls(dir), { code: "EACCES" });
  await chmod(session, 0o755);
});

test("renders one line per call and totals the selection", async (t) => {
  const dir = await results(t, SESSION_RECORDS, { "big.txt": "the end of the page" });
  const { start, calls } = await listCalls(dir);
  const lines = renderCalls(start, calls, parseCallsArgs([dir])).split("\n");
  assert.deepEqual(lines, [
    "#1    1.0m      Bash  git log --oneline  →  first line last line",
    "#2    2.0m  ERR Read  /workspace/missing.ts  →  File does not exist.",
    "#3    2.0m      Bash  cat node_modules/@tailor-platform/sdk/docs/migration.md  →  the end of the page",
    "#4    5.0m      Bash  npx tailor deploy  →  (no result)",
    "4 calls; #1 to #4 span 4.0m; the calls themselves take 2.5m",
  ]);
});

test("counts the time of parallel calls once", async (t) => {
  const dir = await results(t, [
    record({
      type: "assistant",
      timestamp: at(0),
      message: {
        content: [
          toolUse("a", "Bash", { command: "sleep 60" }),
          toolUse("b", "Bash", { command: "sleep 30" }),
          toolUse("c", "Bash", { command: "sleep 50" }),
        ],
      },
    }),
    record({ type: "user", timestamp: at(30), message: { content: [toolResult("b", "")] } }),
    record({ type: "user", timestamp: at(50), message: { content: [toolResult("c", "")] } }),
    record({ type: "user", timestamp: at(60), message: { content: [toolResult("a", "")] } }),
  ]);
  const { start, calls } = await listCalls(dir);
  assert.equal(
    renderCalls(start, calls, parseCallsArgs([dir]))
      .split("\n")
      .at(-1),
    "3 calls; #1 to #3 span 1.0m; the calls themselves take 1.0m",
  );
});

test("keeps the head of a long input and the tail of a long output", async (t) => {
  const command = `echo ${"x".repeat(200)} START`;
  const dir = await results(t, [
    record({ type: "user", timestamp: at(0) }),
    record({
      type: "assistant",
      timestamp: at(0),
      message: { content: [toolUse("a", "Bash", { command })] },
    }),
    record({
      type: "user",
      timestamp: at(6),
      message: { content: [toolResult("a", `BEGIN ${"y".repeat(200)} END`)] },
    }),
  ]);
  const { start, calls } = await listCalls(dir);
  const [line] = renderCalls(start, calls, parseCallsArgs([dir])).split("\n");
  assert.equal(line, `#1    0.0m      Bash  echo ${"x".repeat(95)}…  →  …${"y".repeat(96)} END`);
});

test("selects calls by --range and --grep", async (t) => {
  const dir = await results(t, SESSION_RECORDS, { "big.txt": "the end of the page" });
  const { start, calls } = await listCalls(dir);
  const render = (...argv: string[]) =>
    renderCalls(start, calls, parseCallsArgs([dir, ...argv])).split("\n");
  assert.deepEqual(
    render("--range", "2-3").map((line) => line.split(" ")[0]),
    ["#2", "#3", "2"],
  );
  assert.equal(
    render("--range", "2-3").at(-1),
    "2 calls; #2 to #3 span 2.0m; the calls themselves take 2.0m",
  );
  assert.deepEqual(
    render("--grep", "deploy|exist").map((line) => line.split(" ")[0]),
    ["#2", "#4", "2"],
  );
  assert.equal(
    render("--grep", "the end of the page").at(-1),
    "1 call; #3 to #3 span 2.0m; the calls themselves take 2.0m",
  );
  assert.equal(render("--grep", "nothing matches").at(-1), "0 calls");
});

test("reads only the main session log, and refuses zero or several", async (t) => {
  const dir = await results(t, SESSION_RECORDS);
  const { calls } = await listCalls(dir);
  assert.equal(
    calls.some((call) => call.input === "subagent"),
    false,
  );
  await writeFile(path.join(dir, "session", "run.json"), "{}");
  await writeFile(path.join(dir, "session", "-workspace", "notes.txt"), "");
  assert.equal((await listCalls(dir)).calls.length, calls.length);
  await writeFile(path.join(dir, "session", "-workspace", "other.jsonl"), "");
  await assert.rejects(listCalls(dir), /one session log/);
  await assert.rejects(listCalls(path.join(dir, "missing")), /one session log/);
});

test("rejects bad arguments", () => {
  assert.deepEqual(parseCallsArgs(["results/run"]), {
    results: "results/run",
    range: undefined,
    grep: undefined,
  });
  assert.deepEqual(parseCallsArgs(["results/run", "--range", "119-152"]).range, {
    from: 119,
    to: 152,
  });
  assert.throws(() => parseCallsArgs([]), /usage/);
  assert.throws(() => parseCallsArgs(["a", "b"]), /usage/);
  for (const range of ["119", "152-119", "0-3", "a-b", "1-2-3"]) {
    assert.throws(() => parseCallsArgs(["results/run", "--range", range]), /--range/);
  }
  assert.throws(() => parseCallsArgs(["results/run", "--grep", "("]), /--grep/);
});

test("reads a result without content as empty, and refuses a broken line before the last", async (t) => {
  const call = record({
    type: "assistant",
    timestamp: at(0),
    message: { content: [toolUse("a", "Agent", { prompt: "go" })] },
  });
  const empty = record({
    type: "user",
    timestamp: at(6),
    message: { content: [{ type: "tool_result", tool_use_id: "a" }] },
  });
  const { calls } = await listCalls(await results(t, [call, empty]));
  assert.deepEqual(
    calls.map(({ input, output }) => ({ input, output })),
    [{ input: '{"prompt":"go"}', output: "" }],
  );
  await assert.rejects(listCalls(await results(t, [call, "{broken", empty])), SyntaxError);
});

test("prints the calls of a results directory given relative to INIT_CWD", async (t) => {
  const dir = await results(t, SESSION_RECORDS, { "big.txt": "the end of the page" });
  const output = execFileSync(
    process.execPath,
    [path.join(import.meta.dirname, "calls.ts"), path.basename(dir), "--range", "4-4"],
    { encoding: "utf8", env: { ...process.env, INIT_CWD: path.dirname(dir) } },
  );
  assert.equal(
    output,
    "#4    5.0m      Bash  npx tailor deploy  →  (no result)\n1 call; #4 to #4 span 0.0m; the calls themselves take 0.0m\n",
  );
});
