/// <reference types="node" />

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import {
  CLAUDE_CODE_VERSION,
  collectOutput,
  execArgs,
  isTimeout,
  parseRunArgs,
  problemTree,
  redactTree,
  removeContainer,
  resolveToken,
  runChallenge,
  runCommand,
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
  for (const option of ["overlay", "sdk-ref", "model", "effort", "max-seconds"]) {
    assert.throws(() => parse("tool-library", `--${option}=`), /must not be empty/);
  }
  assert.throws(() => parse(), /usage/i);
});

test("pins what the container runs", async () => {
  assert.match(CLAUDE_CODE_VERSION, /^\d+\.\d+\.\d+$/);
  const containerfile = await readFile(path.join(import.meta.dirname, "Containerfile"), "utf8");
  assert.match(containerfile, /^FROM node:\S+@sha256:[0-9a-f]{64}$/m);
  assert.match(
    containerfile,
    /pnpm@\d+\.\d+\.\d+ "@anthropic-ai\/claude-code@\$\{CLAUDE_CODE_VERSION\}"/,
  );
  assert.match(containerfile, /^ARG CLAUDE_CODE_VERSION$/m);
  assert.match(
    containerfile,
    /^ENV DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1$/m,
  );
});

test("the solver keeps its session log and has no web or account tools", () => {
  assert.deepEqual(solverCommand({ model: "m", effort: "e", maxSeconds: 9 }), [
    "timeout",
    "--kill-after=30",
    "9",
    "claude",
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    "m",
    "--effort",
    "e",
    "--permission-mode",
    "bypassPermissions",
    "--disallowedTools",
    "WebSearch,WebFetch,RemoteTrigger,CronCreate,CronDelete,CronList,ScheduleWakeup,SendMessage,ListAgents,Workflow",
    "--strict-mcp-config",
  ]);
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

test("the setup installs, generates, and commits a baseline", () => {
  assert.deepEqual(setupCommand(), [
    "sh",
    "-ec",
    "pnpm install && pnpm generate && git add -A && git commit -qm 'Initial workspace'",
  ]);
});

test("tells a timeout from another kill", () => {
  assert.equal(isTimeout({ exitCode: 124, durationMs: 1, maxSeconds: 60 }), true);
  assert.equal(isTimeout({ exitCode: 137, durationMs: 60_000, maxSeconds: 60 }), true);
  assert.equal(isTimeout({ exitCode: 137, durationMs: 59_999, maxSeconds: 60 }), false);
  assert.equal(isTimeout({ exitCode: 0, durationMs: 60_000, maxSeconds: 60 }), false);
});

test("prefers the environment token, then the file, and names both when missing", async (t) => {
  const dir = await temporaryDirectory(t);
  const file = path.join(dir, "token");
  await writeFile(file, " from-file\n");
  assert.equal(await resolveToken({ CLAUDE_CODE_OAUTH_TOKEN: " from-env " }, file), "from-env");
  assert.equal(await resolveToken({}, file), "from-file");
  await assert.rejects(resolveToken({}, path.join(dir, "missing")), /claude setup-token/);
  await assert.rejects(resolveToken({}, dir), { code: "EISDIR" });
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
  await writeFile(path.join(dir, "node_modules", "dep"), secret);
  await mkdir(path.join(dir, "nested"));
  await writeFile(path.join(dir, "nested", "deep.txt"), secret);
  await symlink(path.join(outside, "host.txt"), path.join(dir, "link"));

  await redactTree(dir, secret);

  assert.equal(await readFile(path.join(dir, "log.jsonl"), "utf8"), "a [REDACTED] b [REDACTED]");
  assert.deepEqual(
    [...(await readFile(path.join(dir, "bytes")))],
    [0xff, 0xfe, ...Buffer.from("[REDACTED]"), 0x00],
  );
  assert.equal(await readFile(path.join(outside, "host.txt"), "utf8"), secret);
  assert.equal(await readFile(path.join(dir, "nested", "deep.txt"), "utf8"), "[REDACTED]");
  assert.equal(await readFile(path.join(dir, "node_modules", "dep"), "utf8"), "[REDACTED]");
});

test("survives a command that does not read its input", async () => {
  const input = "x".repeat(10_000_000);
  const { exitCode } = await runCommand("sh", ["-c", "exec 0<&-; exit 3"], {
    input,
    allowFailure: true,
  });
  assert.equal(exitCode, 3);
  assert.equal((await runCommand("cat", [], { input: "text" })).stdout, "text");
});

test("names the version of a problem by its Git tree, without touching the index", async (t) => {
  const repository = await temporaryDirectory(t);
  const problem = path.join(repository, "problems", "p");
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith("GIT_")) continue;
    delete process.env[name];
    t.after(() => {
      process.env[name] = value;
    });
  }
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: repository, encoding: "utf8" },
    ).trim();
  await mkdir(problem, { recursive: true });
  await writeFile(path.join(repository, "outside"), "outside");
  await writeFile(path.join(repository, ".gitignore"), "root-ignored\n");
  await writeFile(path.join(problem, ".gitignore"), "ignored\n");
  await writeFile(path.join(problem, "prompt.md"), "prompt");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "initial");
  const committed = git("rev-parse", "HEAD:problems/p");

  assert.equal(await problemTree(problem), committed);

  await writeFile(path.join(problem, "ignored"), "x");
  assert.equal(await problemTree(problem), committed);
  await writeFile(path.join(problem, "root-ignored"), "x");
  assert.notEqual(await problemTree(problem), committed);

  await writeFile(path.join(problem, "prompt.md"), "edited");
  await writeFile(path.join(problem, "new.md"), "new");
  const before = git("status", "--porcelain");
  const edited = await problemTree(problem);
  assert.equal(git("status", "--porcelain"), before);
  assert.equal(git("show", `${edited}:prompt.md`), "edited");
  assert.equal(git("show", `${edited}:new.md`), "new");
});

test("removes the temporary index, also when Git fails", async () => {
  for (const failing of [false, true]) {
    let index = "";
    const tree = problemTree("/problem", async (_, __, options) => {
      index = options?.env?.GIT_INDEX_FILE ?? "";
      await access(path.dirname(index));
      if (failing) throw new Error("git failed");
      return { exitCode: 0, stdout: "", stderr: "" };
    });
    if (failing) await assert.rejects(tree, /git failed/);
    else await tree;
    assert.notEqual(index, "");
    await assert.rejects(access(path.dirname(index)), { code: "ENOENT" });
  }
});

test("summarizes the stream by its result event and the models that served it", () => {
  const lines = [
    { type: "system", subtype: "init", model: "claude-opus-5-5" },
    { type: "assistant", message: { model: "claude-opus-5-5" } },
    { type: "assistant", message: { model: "claude-sonnet-5-5" }, parent_tool_use_id: null },
    { type: "assistant", message: { model: "claude-haiku-5-5" }, parent_tool_use_id: "t1" },
    { type: "assistant", message: { model: "<synthetic>" } },
    { type: "user", message: { model: "not-a-server" } },
    { type: "assistant", message: {} },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 12,
      total_cost_usd: 1.5,
      usage: { input_tokens: 1, output_tokens: 2 },
    },
    { type: "system", subtype: "after" },
  ].map((line) => JSON.stringify(line));
  assert.deepEqual(summarizeStream(`${lines.join("\n")}\nnot json\n`), {
    isError: false,
    subtype: "success",
    turns: 12,
    costUsd: 1.5,
    usage: { input_tokens: 1, output_tokens: 2 },
    servedModels: ["claude-opus-5-5", "claude-sonnet-5-5"],
  });
  assert.deepEqual(summarizeStream(""), { servedModels: [] });
});

test("collects what exists, redacts it, and moves it into place", async (t) => {
  const dir = await temporaryDirectory(t);
  const target = path.join(dir, "results", "r1");
  const copies: string[] = [];
  const copyOut = async (from: string, to: string) => {
    copies.push(from);
    if (from === "/missing") throw new Error("no such path: secret-token");
    await writeFile(to, "has secret-token here");
  };
  const missing = await collectOutput({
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
  assert.deepEqual(missing, { "/missing": "no such path: [REDACTED]" });
  assert.equal(await readFile(path.join(target, "workspace"), "utf8"), "has [REDACTED] here");
});

test("leaves nothing staged when the result cannot be placed", async (t) => {
  const dir = await temporaryDirectory(t);
  await writeFile(path.join(dir, "occupied"), "");
  await assert.rejects(
    collectOutput({
      sources: [],
      stagingRoot: dir,
      target: path.join(dir, "occupied", "r1"),
      secret: "secret-token",
      copyOut: async () => {},
    }),
  );
  assert.deepEqual(await readdir(dir), ["occupied"]);
});

test("removes a container by name, and never throws", async () => {
  const calls: unknown[] = [];
  await removeContainer("c", async (command, args, options) => {
    calls.push([command, ...args, options]);
    throw new Error("gone");
  });
  assert.deepEqual(calls, [["docker", "rm", "--force", "c", { uninterruptible: true }]]);
});

const secret = "sk-secret-token";
const options = parse("tool-library", "--overlay", "/overlay", "--max-seconds", "60");

async function challenge(
  t: TestContext,
  {
    fail = () => false,
    session = true,
    with: runOptions = options,
    solverExitCode = 0,
    solverMs = 0,
    pack = async () => ({ commit: "abc", tarball: "/sdk.tgz" }),
  }: {
    fail?: (line: string) => boolean;
    pack?: () => Promise<{ commit: string; tarball: string }>;
    session?: boolean;
    with?: typeof options;
    solverExitCode?: number;
    solverMs?: number;
  },
) {
  const results = path.join(await temporaryDirectory(t), "results");
  const steps: {
    line: string;
    tokenSent: boolean;
    input: string;
    cwd: string | undefined;
    uninterruptible: boolean;
  }[] = [];
  const record = await runChallenge(runOptions, {
    token: secret,
    results,
    pack,
    run: async (command, args, { cwd, env, input, allowFailure, uninterruptible = false } = {}) => {
      const line = [command, ...args]
        .join(" ")
        .replaceAll(/llm-challenge-tool-library-\S+?(?=[: ]|$)/g, "C")
        .replaceAll(import.meta.dirname, "ROOT")
        .replaceAll(/\S+\/\.staging-[^/]+/g, "STAGING");
      steps.push({
        line,
        tokenSent: JSON.stringify(env ?? {}).includes(secret),
        input: String(input ?? ""),
        cwd,
        uninterruptible,
      });
      if (fail(line)) {
        if (allowFailure) return { exitCode: 1, stdout: "", stderr: "" };
        throw new Error(`failed with ${secret}`);
      }
      const from = /^docker cp C:(\S+) /.exec(line)?.[1];
      const to = args.at(-1)!;
      if (from === "/home/node/.claude/projects") {
        if (!session) throw new Error("no session");
        await mkdir(to);
        await writeFile(path.join(to, "s.jsonl"), secret);
      }
      if (from === "/home/node/out") {
        await mkdir(to);
        await writeFile(
          path.join(to, "stream.jsonl"),
          JSON.stringify({ type: "result", num_turns: 3 }),
        );
      }
      if (from === "/workspace") await mkdir(to);
      if (line === "git write-tree") return { exitCode: 0, stdout: "tree-id\n", stderr: "" };
      if (line.includes(" claude -p ")) {
        await setTimeout(solverMs);
        return { exitCode: solverExitCode, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const directory = path.join(results, record.runId);
  const saved = JSON.parse(await readFile(path.join(directory, "run.json"), "utf8")) as unknown;
  assert.deepEqual(saved, JSON.parse(JSON.stringify(record)));
  assert.equal(steps.at(-1)?.line, "docker rm --force C");
  return { record, steps, lines: steps.map(({ line }) => line), directory };
}

test("runs the problem, sends the token to the solver alone, and removes the container", async (t) => {
  const { record, steps, lines, directory } = await challenge(t, {});

  const chown = "docker exec --user root C chown -R node:node /workspace";
  assert.deepEqual(lines, [
    "git add .",
    "git write-tree",
    `docker build --build-arg CLAUDE_CODE_VERSION=${CLAUDE_CODE_VERSION} --tag llm-challenge -`,
    "docker run --detach --init --name C llm-challenge sleep infinity",
    "docker cp ROOT/problems/tool-library/workspace/. C:/workspace/",
    chown,
    "docker exec --interactive C sh -ec git init -q && git clean -ffdXq",
    "docker cp /overlay/. C:/workspace/",
    "docker cp /sdk.tgz C:/workspace/tailor-platform-sdk.tgz",
    chown,
    `docker exec --interactive C ${setupCommand().join(" ")}`,
    'docker exec --interactive --env CLAUDE_CODE_OAUTH_TOKEN C sh -c exec "$@" > /home/node/out/stream.jsonl 2> /home/node/out/stderr.log solver ' +
      solverCommand(options).join(" "),
    "docker cp ROOT/problems/tool-library/check.sh C:/tmp/check.sh",
    "docker exec --interactive C timeout --kill-after=30 900 sh -c sh /tmp/check.sh > /home/node/out/check.log 2>&1",
    "docker exec C rm -rf /workspace/node_modules",
    "docker cp C:/home/node/.claude/projects STAGING/session",
    "docker cp C:/home/node/out STAGING/out",
    "docker cp C:/workspace STAGING/workspace",
    "docker rm --force C",
  ]);
  const problem = path.join(import.meta.dirname, "problems", "tool-library");
  assert.deepEqual(
    steps.filter(({ line }) => line.startsWith("git ")).map(({ cwd }) => cwd),
    [problem, problem],
  );
  assert.match(steps.find(({ line }) => line.startsWith("docker build"))!.input, /^FROM node:/);
  assert.deepEqual(
    steps.map(({ uninterruptible }) => uninterruptible),
    lines.map((_, index) => index >= lines.length - 5),
  );

  const withToken = steps.filter(({ tokenSent }) => tokenSent);
  assert.equal(withToken.length, 1);
  assert.match(withToken[0]!.line, / claude -p /);
  assert.match(withToken[0]!.input, /Tool Shed/);
  assert.ok(lines.every((line) => !line.includes(secret)));

  assert.equal(record.failure, undefined);
  assert.equal(record.sdkCommit, "abc");
  assert.equal(record.problemTree, "tree-id");
  assert.equal(record.turns, 3);
  assert.deepEqual([record.exitCode, record.checkExitCode, record.timedOut], [0, 0, false]);
  assert.ok(record.durationMs! >= 0 && record.totalMs! >= record.durationMs!);
  assert.deepEqual((await readdir(directory)).toSorted(), [
    "out",
    "run.json",
    "session",
    "workspace",
  ]);
  assert.equal(await readFile(path.join(directory, "session", "s.jsonl"), "utf8"), "[REDACTED]");
});

test("keeps a paid run's log when the solver, the check, or the cleanup fails", async (t) => {
  for (const pattern of [/ claude -p /, /check\.sh/, /rm -rf/]) {
    const { record, directory } = await challenge(t, { fail: (line) => pattern.test(line) });
    assert.equal(record.failure, undefined);
    assert.deepEqual(await readdir(path.join(directory, "session")), ["s.jsonl"]);
  }
});

test("copies no overlay when none is given", async (t) => {
  const { lines } = await challenge(t, { with: { ...options, overlay: undefined } });
  assert.ok(lines.every((line) => !line.includes("undefined") && !line.includes("/overlay")));
});

test("records a kill at the time limit as a timeout", async (t) => {
  const { record } = await challenge(t, {
    with: { ...options, maxSeconds: 1 },
    solverExitCode: 137,
    solverMs: 1100,
  });
  assert.equal(record.timedOut, true);
});

test("records a failed setup without starting the solver", async (t) => {
  const { record, lines } = await challenge(t, { fail: (line) => line.includes("pnpm install") });
  assert.equal(record.failure, "failed with [REDACTED]");
  assert.ok(lines.every((line) => !line.includes("claude -p") && !line.includes("docker cp C:")));
});

test("records the problem's version before packing, and stops when Git cannot name it", async (t) => {
  const packing = await challenge(t, {
    pack: async () => {
      throw new Error("no SDK");
    },
  });
  assert.equal(packing.record.problemTree, "tree-id");
  assert.equal(packing.record.failure, "no SDK");

  const git = await challenge(t, { fail: (line) => line === "git write-tree" });
  assert.equal(git.record.problemTree, undefined);
  assert.equal(git.record.failure, "failed with [REDACTED]");
  assert.ok(git.lines.every((line) => !line.includes("docker build")));
});

test("fails a run whose session log is missing", async (t) => {
  const { record } = await challenge(t, { session: false });
  assert.match(record.failure ?? "", /session log/);
});
