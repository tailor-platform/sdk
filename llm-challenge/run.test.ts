/// <reference types="node" />

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  CLAUDE_CODE_VERSION,
  collectOutput,
  execArgs,
  isTimeout,
  parseRunArgs,
  redactTree,
  removeContainer,
  resolveToken,
  setupCommand,
  solverCommand,
  summarizeStream,
} from "#run";

const problems = ["tool-library"];
const parse = (...argv: string[]) => parseRunArgs(argv, { problems, cwd: "/work" });

async function temporaryDirectory(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "llm-challenge-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("parses defaults", () => {
  assert.deepEqual(parse("tool-library"), {
    problem: "tool-library",
    sdkRef: "HEAD",
    overlay: undefined,
    model: "claude-opus-5-5",
    effort: "xhigh",
    maxSeconds: 7200,
  });
});

test("resolves --overlay from the caller's directory", () => {
  assert.equal(parse("tool-library", "--overlay", "agents").overlay, "/work/agents");
  assert.equal(parse("tool-library", "--overlay", "/abs").overlay, "/abs");
});

test("rejects unknown problems, unsafe refs, and bad numbers", () => {
  assert.throws(() => parse("nope"), /unknown problem/);
  assert.throws(() => parse("../tool-library"), /unknown problem/);
  assert.throws(() => parse("tool-library", "--sdk-ref=-x"), /--sdk-ref/);
  for (const value of ["0", "-1", "1.5", "abc"]) {
    assert.throws(() => parse("tool-library", `--max-seconds=${value}`), /--max-seconds/);
  }
  assert.throws(() => parse(), /usage/i);
});

test("pins the Claude Code version", () => {
  assert.match(CLAUDE_CODE_VERSION, /^\d+\.\d+\.\d+$/);
});

test("the solver keeps its session log and cannot reach the web or the account", () => {
  const command = solverCommand({ model: "m", effort: "e", maxSeconds: 9 });
  const text = command.join(" ");
  assert.equal(command[0], "timeout");
  assert.ok(command.includes("--strict-mcp-config"));
  assert.ok(!text.includes("--no-session-persistence"));
  assert.ok(text.includes("stream-json") && command.includes("--verbose"));
  for (const tool of [
    "WebSearch",
    "WebFetch",
    "RemoteTrigger",
    "CronCreate",
    "CronDelete",
    "CronList",
    "ScheduleWakeup",
    "SendMessage",
    "ListAgents",
    "Workflow",
  ]) {
    assert.ok(text.includes(tool), tool);
  }
});

test("only the solver receives the token, and only by name", () => {
  assert.deepEqual(execArgs("c", ["x"], { withToken: true }), [
    "exec",
    "--interactive",
    "--env",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "c",
    "x",
  ]);
  assert.deepEqual(execArgs("c", ["x"]), ["exec", "--interactive", "c", "x"]);
});

test("the setup builds, generates, and commits a baseline inside the container", () => {
  const script = setupCommand().join(" ");
  assert.ok(script.indexOf("pnpm install") < script.indexOf("pnpm generate"));
  assert.ok(script.indexOf("pnpm generate") < script.indexOf("git commit"));
});

test("treats the timeout and its kill as timeouts", () => {
  assert.deepEqual([0, 1, 124, 137].map(isTimeout), [false, false, true, true]);
});

test("prefers the environment token, then the file, and names both when missing", async (t) => {
  const dir = await temporaryDirectory(t);
  const file = path.join(dir, "token");
  await writeFile(file, " from-file\n");
  assert.equal(await resolveToken({ CLAUDE_CODE_OAUTH_TOKEN: " from-env " }, file), "from-env");
  assert.equal(await resolveToken({}, file), "from-file");
  await assert.rejects(resolveToken({}, path.join(dir, "missing")), /claude setup-token/);
});

test("redacts the token in text and binary files without following links", async (t) => {
  const dir = await temporaryDirectory(t);
  const outside = await mkdtemp(path.join(os.tmpdir(), "llm-challenge-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const secret = "sk-secret-token";
  await writeFile(path.join(outside, "host.txt"), secret);
  await mkdir(path.join(dir, "node_modules"), { recursive: true });
  await writeFile(path.join(dir, "log.jsonl"), `a ${secret} b ${secret}`);
  await writeFile(path.join(dir, "bytes"), Buffer.from([0xff, 0xfe, ...Buffer.from(secret), 0x00]));
  await writeFile(path.join(dir, "node_modules", "skip"), secret);
  await symlink(path.join(outside, "host.txt"), path.join(dir, "link"));

  await redactTree(dir, secret);

  assert.equal(await readFile(path.join(dir, "log.jsonl"), "utf8"), "a [REDACTED] b [REDACTED]");
  assert.deepEqual(
    [...(await readFile(path.join(dir, "bytes")))],
    [0xff, 0xfe, ...Buffer.from("[REDACTED]"), 0x00],
  );
  assert.equal(await readFile(path.join(outside, "host.txt"), "utf8"), secret);
});

test("summarizes the stream by its result event and the models that served it", () => {
  const lines = [
    { type: "system", subtype: "init", model: "claude-opus-5-5" },
    { type: "assistant", message: { model: "claude-opus-5-5" } },
    { type: "assistant", message: { model: "claude-haiku-5-5" } },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 12,
      total_cost_usd: 1.5,
      usage: { input_tokens: 1, output_tokens: 2 },
    },
  ].map((line) => JSON.stringify(line));
  assert.deepEqual(summarizeStream(`${lines.join("\n")}\nnot json\n`), {
    isError: false,
    subtype: "success",
    turns: 12,
    costUsd: 1.5,
    usage: { input_tokens: 1, output_tokens: 2 },
    servedModels: ["claude-haiku-5-5", "claude-opus-5-5"],
  });
  assert.deepEqual(summarizeStream(""), { servedModels: [] });
});

test("collects what exists, redacts it, and moves it into place", async (t) => {
  const dir = await temporaryDirectory(t);
  const target = path.join(dir, "results", "r1");
  const copies: string[] = [];
  const copyOut = async (from: string, to: string) => {
    copies.push(from);
    if (from === "/missing") throw new Error("no such path");
    await writeFile(to, "has secret-token here");
  };
  await collectOutput({
    sources: [
      { from: "/missing", to: "session" },
      { from: "/workspace", to: "workspace" },
    ],
    stagingRoot: dir,
    target,
    secret: "secret-token",
    copyOut,
  });
  assert.deepEqual(copies, ["/missing", "/workspace"]);
  assert.equal(await readFile(path.join(target, "workspace"), "utf8"), "has [REDACTED] here");
});

test("removing a container never throws", async () => {
  await removeContainer("c", async () => {
    throw new Error("gone");
  });
});
