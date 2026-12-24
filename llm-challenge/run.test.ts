/// <reference types="node" />

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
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
  isTimeout,
  parseRunArgs,
  redactTree,
  removeContainer,
  resolveTailorCredentials,
  resolveToken,
  runChallenge,
  runCommand,
  runExitCode,
  setupCommand,
  snapshotProblem,
  solverCommand,
  summarizeStream,
  workspaceName,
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
    solution: undefined,
    model: "claude-opus-5-5",
    effort: "xhigh",
    maxSeconds: 7200,
  });
});

test("resolves --overlay and --solution from the caller's directory", () => {
  assert.equal(parse("tool-library", "--overlay", "agents").overlay, "/work/agents");
  assert.equal(parse("tool-library", "--overlay", "/abs").overlay, "/abs");
  assert.equal(parse("tool-library", "--solution", "answer").solution, "/work/answer");
  assert.equal(parse("tool-library", "--solution", "/abs").solution, "/abs");
});

test("rejects solver options with --solution, which runs no solver", () => {
  const solver = parse("tool-library", "--model", "m", "--effort", "e");
  assert.deepEqual([solver.model, solver.effort], ["m", "e"]);
  for (const option of ["--model=m", "--effort=e"]) {
    assert.throws(
      () => parse("tool-library", "--solution", "answer", option),
      /--model and --effort do not apply to --solution/,
    );
  }
});

test("rejects unknown problems, unsafe refs, and bad numbers", () => {
  assert.throws(() => parse("nope"), /unknown problem/);
  assert.throws(() => parse("../tool-library"), /unknown problem/);
  assert.throws(() => parse("tool-library", "--sdk-ref=-x"), /--sdk-ref/);
  for (const value of ["0", "-1", "1.5", "abc"]) {
    assert.throws(() => parse("tool-library", `--max-seconds=${value}`), /--max-seconds/);
  }
  for (const option of ["overlay", "solution", "sdk-ref", "model", "effort", "max-seconds"]) {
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

test("the checks that wait for executors carry the same jobs.mjs", async () => {
  const directory = path.join(import.meta.dirname, "problems");
  const copies = [];
  for (const problem of await readdir(directory)) {
    const check = await readFile(path.join(directory, problem, "check.sh"), "utf8");
    const copy = check.split(`cat > "$work/jobs.mjs" <<'EOF'\n`)[1]?.split("\nEOF\n")[0];
    if (copy !== undefined) copies.push(copy);
  }
  assert.ok(copies.length > 1);
  assert.equal(new Set(copies).size, 1);
});

test("exits 1 when a run fails, or when check.sh fails with --solution", () => {
  assert.equal(runExitCode({ solution: undefined, checkExitCode: 1 }), 0);
  assert.equal(runExitCode({ solution: undefined, checkExitCode: 0, failure: "x" }), 1);
  assert.equal(runExitCode({ solution: "/answer", checkExitCode: 0 }), 0);
  assert.equal(runExitCode({ solution: "/answer", checkExitCode: 1 }), 1);
  assert.equal(runExitCode({ solution: "/answer", checkExitCode: null }), 1);
  assert.equal(runExitCode({ solution: "/answer", failure: "x" }), 1);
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

test("reads the Tailor credentials from their file and names what is wrong", async (t) => {
  const dir = await temporaryDirectory(t);
  const file = path.join(dir, "tailor.json");
  const complete = {
    organizationId: " 6f9619ff-8b86-4d11-b42d-00c04fc964ff ",
    folderId: "0b30a2d7-5343-4e74-a4cd-d553c0313de7",
    clientId: "cpmu_1",
    clientSecret: "secret\n",
    machineUserId: "unused",
  };
  await writeFile(file, JSON.stringify(complete));
  assert.deepEqual(await resolveTailorCredentials(file), {
    organizationId: "6f9619ff-8b86-4d11-b42d-00c04fc964ff",
    folderId: "0b30a2d7-5343-4e74-a4cd-d553c0313de7",
    clientId: "cpmu_1",
    clientSecret: "secret",
  });

  await assert.rejects(resolveTailorCredentials(path.join(dir, "missing")), (error: Error) => {
    assert.match(error.message, /prepare\.sh/);
    assert.ok(error.message.includes(path.join(dir, "missing")));
    return true;
  });
  await writeFile(file, JSON.stringify({ ...complete, folderId: " ", clientSecret: 1 }));
  await assert.rejects(resolveTailorCredentials(file), /folderId, clientSecret/);
  await writeFile(file, JSON.stringify({ ...complete, organizationId: "org-1", folderId: "f" }));
  await assert.rejects(
    resolveTailorCredentials(file),
    /organizationId, folderId that are not UUIDs/,
  );
  await writeFile(file, "null");
  await assert.rejects(resolveTailorCredentials(file), /lacks organizationId, folderId/);
  await writeFile(file, "not json");
  await assert.rejects(resolveTailorCredentials(file), /tailor\.json is not JSON/);
  await assert.rejects(resolveTailorCredentials(dir), { code: "EISDIR" });
});

test("names a workspace after its run, within the Platform's rules", () => {
  assert.equal(workspaceName("3f2a", "tool-library"), "llmc-3f2a-tool-library");
  assert.equal(workspaceName("3f2a", "Big_Problem."), "llmc-3f2a-big-problem");
  const long = workspaceName("3f2a", `${"a".repeat(52)}-bbb`);
  assert.equal(long, `llmc-3f2a-${"a".repeat(52)}`);
  for (const name of [long, workspaceName("3f2a", "x".repeat(80))]) {
    assert.match(name, /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
  }
});

test("redacts every secret in text and binary files without following links", async (t) => {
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
  await writeFile(path.join(dir, "nested", "deep.txt"), `${secret} cpmu-secret`);
  await symlink(path.join(outside, "host.txt"), path.join(dir, "link"));

  await redactTree(dir, [secret, "cpmu-secret"]);

  assert.equal(await readFile(path.join(dir, "log.jsonl"), "utf8"), "a [REDACTED] b [REDACTED]");
  assert.deepEqual(
    [...(await readFile(path.join(dir, "bytes")))],
    [0xff, 0xfe, ...Buffer.from("[REDACTED]"), 0x00],
  );
  assert.equal(await readFile(path.join(outside, "host.txt"), "utf8"), secret);
  assert.equal(
    await readFile(path.join(dir, "nested", "deep.txt"), "utf8"),
    "[REDACTED] [REDACTED]",
  );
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

test("names the version of a problem by its Git tree and checks that tree out, without touching the index, and refuses a nested repository", async (t) => {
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
  const snapshot = async () => snapshotProblem(problem, await temporaryDirectory(t));
  await mkdir(problem, { recursive: true });
  await writeFile(path.join(repository, "outside"), "outside");
  await writeFile(path.join(repository, ".gitignore"), "root-ignored\n");
  await writeFile(path.join(problem, ".gitignore"), "ignored\n");
  await writeFile(path.join(problem, "prompt.md"), "prompt");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "initial");
  const committed = git("rev-parse", "HEAD:problems/p");

  assert.equal(await snapshot(), committed);

  await writeFile(path.join(problem, "ignored"), "x");
  assert.equal(await snapshot(), committed);
  await writeFile(path.join(problem, "root-ignored"), "x");
  assert.notEqual(await snapshot(), committed);

  await writeFile(path.join(problem, "prompt.md"), "edited");
  await writeFile(path.join(problem, "new.md"), "new");
  const before = git("status", "--porcelain");
  const into = await temporaryDirectory(t);
  const edited = await snapshotProblem(problem, into);
  assert.equal(git("status", "--porcelain"), before);
  assert.equal(git("show", `${edited}:prompt.md`), "edited");
  assert.equal(git("show", `${edited}:new.md`), "new");
  assert.deepEqual((await readdir(into)).toSorted(), [
    ".gitignore",
    "new.md",
    "prompt.md",
    "root-ignored",
  ]);
  assert.equal(await readFile(path.join(into, "prompt.md"), "utf8"), "edited");

  for (const name of ["workspace", "tools"]) {
    const nested = path.join(problem, name);
    await mkdir(nested);
    git("-C", nested, "init", "-q");
    git("-C", nested, "commit", "-q", "--allow-empty", "-m", "nested");
  }
  await assert.rejects(
    snapshot(),
    new Error(
      `These directories in ${problem} are Git repositories, which would reach the run empty: tools, workspace. Move their .git out of the problem.`,
    ),
  );
});

test("removes the temporary index, also when Git fails", async () => {
  for (const failing of [false, true]) {
    let index = "";
    const tree = snapshotProblem("/problem", "/snapshot", async (_, __, options) => {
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
    secrets: ["secret-token"],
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
      secrets: ["secret-token"],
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
const options = parse("tool-library", "--max-seconds", "60");
const PROMPT = "the prompt in the snapshot";
const tailor = {
  organizationId: "org-1",
  folderId: "folder-1",
  clientId: "cpmu_1",
  clientSecret: "cpmu-secret",
};
const created = {
  id: "ws-1",
  name: "llmc-0000-tool-library",
  region: "asia-northeast",
  organizationId: "org-1",
  folderId: "folder-1",
  createdAt: "2026-12-03T00:00:00.000Z",
  updatedAt: "2026-12-03T00:00:00.000Z",
};

async function challenge(
  t: TestContext,
  {
    fail = () => false,
    reject = () => undefined,
    session = true,
    with: runOptions = options,
    withTailor,
    created: createOutput = { exitCode: 0, stdout: `${JSON.stringify(created)}\n`, stderr: "" },
    deleted: deleteOutput = { exitCode: 0, stdout: "", stderr: "" },
    solverExitCode = 0,
    solverMs = 0,
    pack = async () => ({ commit: "abc", tarball: "/sdk.tgz" }),
    token = secret,
    overlay = true,
    before = () => {},
  }: {
    token?: string;
    overlay?: boolean;
    before?: (line: string, args: string[]) => Promise<void> | void;
    fail?: (line: string) => boolean;
    reject?: (line: string) => Error | undefined;
    pack?: () => Promise<{ commit: string; tarball: string }>;
    session?: boolean;
    with?: typeof options;
    withTailor?: typeof tailor;
    created?: { exitCode: number; stdout: string; stderr: string };
    deleted?: { exitCode: number; stdout: string; stderr: string };
    solverExitCode?: number;
    solverMs?: number;
  },
) {
  const results = path.join(await temporaryDirectory(t), "results");
  const steps: {
    line: string;
    env: NodeJS.ProcessEnv | undefined;
    envNames: string[];
    secretsSent: string[];
    input: string;
    cwd: string | undefined;
    uninterruptible: boolean;
  }[] = [];
  let snapshot = "";
  const withOverlay = overlay
    ? { ...runOptions, overlay: await temporaryDirectory(t) }
    : runOptions;
  const record = await runChallenge(withOverlay, {
    token,
    tailor: withTailor,
    results,
    pack,
    run: async (command, args, { cwd, env, input, allowFailure, uninterruptible = false } = {}) => {
      const line = [command, ...args]
        .join(" ")
        .replaceAll(/llm-challenge-tool-library-\S+?(?=[: ]|$)/g, "C")
        .replaceAll(/llmc-[0-9a-f]{4}-/g, "llmc-XXXX-")
        .replaceAll(/(?<=^|[ =])\/\S*\/llm-challenge-snapshot-[^/\s]+/g, "SNAPSHOT")
        .replaceAll(import.meta.dirname, "ROOT")
        .replaceAll(/\S+\/\.staging-[^/]+/g, "STAGING");
      steps.push({
        line,
        env,
        envNames: Object.keys(env ?? {}),
        secretsSent: [secret, tailor.clientSecret].filter((value) =>
          JSON.stringify(env ?? {}).includes(value),
        ),
        input: String(input ?? ""),
        cwd,
        uninterruptible,
      });
      await before(line, args);
      const rejection = reject(line);
      if (rejection !== undefined) throw rejection;
      if (fail(line)) {
        if (allowFailure) return { exitCode: 1, stdout: "", stderr: "" };
        throw new Error(
          `failed with ${secret}${withTailor ? ` and ${withTailor.clientSecret}` : ""}`,
        );
      }
      const output = line.includes(" tailor workspace create ")
        ? createOutput
        : line.includes(" tailor workspace delete ")
          ? deleteOutput
          : undefined;
      if (output !== undefined) {
        if (output.exitCode !== 0 && !allowFailure) throw new Error(`${line} failed`);
        return output;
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
      const prefix = /^--prefix=(.+)\/problem\/$/.exec(args.at(-1) ?? "")?.[1];
      if (command === "git" && prefix !== undefined) {
        snapshot = prefix;
        t.after(() => rm(prefix, { recursive: true, force: true }).catch(() => {}));
        await mkdir(path.join(prefix, "problem"));
        await writeFile(path.join(prefix, "problem", "prompt.md"), PROMPT);
      }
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
  return { record, steps, lines: steps.map(({ line }) => line), directory, snapshot };
}

test("runs the problem, sends the token to the solver alone, and removes the container", async (t) => {
  const { record, steps, lines, directory, snapshot } = await challenge(t, {});

  const chown = "docker exec --user root C chown -R node:node /workspace";
  assert.deepEqual(lines, [
    "git add .",
    "git ls-files --stage -z",
    "git write-tree",
    "git checkout-index --all --prefix=SNAPSHOT/problem/",
    `docker build --build-arg CLAUDE_CODE_VERSION=${CLAUDE_CODE_VERSION} --tag llm-challenge -`,
    "docker run --detach --init --name C llm-challenge sleep infinity",
    "docker cp SNAPSHOT/problem/workspace/. C:/workspace/",
    chown,
    "docker exec --interactive C sh -ec git init -q && git clean -ffdXq",
    "docker cp SNAPSHOT/overlay/. C:/workspace/",
    "docker cp /sdk.tgz C:/workspace/tailor-platform-sdk.tgz",
    chown,
    `docker exec --interactive C ${setupCommand().join(" ")}`,
    'docker exec --interactive --env CLAUDE_CODE_OAUTH_TOKEN C sh -c exec "$@" > /home/node/out/stream.jsonl 2> /home/node/out/stderr.log solver ' +
      solverCommand(options).join(" "),
    "docker cp SNAPSHOT/problem/check.sh C:/tmp/check.sh",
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
    [problem, problem, problem, problem],
  );
  assert.match(steps.find(({ line }) => line.startsWith("docker build"))!.input, /^FROM node:/);
  assert.deepEqual(
    steps.map(({ uninterruptible }) => uninterruptible),
    lines.map((_, index) => index >= lines.length - 5),
  );

  const withToken = steps.filter(({ secretsSent }) => secretsSent.length > 0);
  assert.equal(withToken.length, 1);
  assert.match(withToken[0]!.line, / claude -p /);
  assert.deepEqual(withToken[0]!.envNames, ["CLAUDE_CODE_OAUTH_TOKEN"]);
  assert.equal(withToken[0]!.input, PROMPT);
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
  await assert.rejects(access(snapshot), { code: "ENOENT" });
});

test("keeps a paid run's log when the solver, the check, or the cleanup fails", async (t) => {
  for (const pattern of [/ claude -p /, /check\.sh/, /rm -rf/]) {
    const { record, directory } = await challenge(t, { fail: (line) => pattern.test(line) });
    assert.equal(record.failure, undefined);
    assert.deepEqual(await readdir(path.join(directory, "session")), ["s.jsonl"]);
  }
});

test("copies no overlay when none is given", async (t) => {
  const { lines } = await challenge(t, { overlay: false });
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

test("records the problem's version before packing, stops when Git cannot name it, and removes the snapshot", async (t) => {
  const packing = await challenge(t, {
    pack: async () => {
      throw new Error("no SDK");
    },
  });
  assert.equal(packing.record.problemTree, "tree-id");
  assert.equal(packing.record.failure, "no SDK");
  await assert.rejects(access(packing.snapshot), { code: "ENOENT" });

  const git = await challenge(t, { fail: (line) => line === "git write-tree" });
  assert.equal(git.record.problemTree, undefined);
  assert.equal(git.record.failure, "failed with [REDACTED]");
  assert.ok(git.lines.every((line) => !line.includes("docker build")));

  let prefix = "";
  const checkout = await challenge(t, {
    fail: (line) => line.startsWith("git checkout-index "),
    before: (line, args) => {
      if (line.startsWith("git checkout-index ")) prefix = args.at(-1)!;
    },
  });
  assert.equal(checkout.record.failure, "failed with [REDACTED]");
  assert.match(prefix, /^--prefix=.+\/problem\/$/);
  await assert.rejects(access(path.dirname(prefix.slice("--prefix=".length))), {
    code: "ENOENT",
  });
});

test("fails a run whose session log is missing", async (t) => {
  const { record } = await challenge(t, { session: false });
  assert.match(record.failure ?? "", /session log/);
});

const ID = "TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID";
const SECRET = "TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET";
const WORKSPACE = "TAILOR_PLATFORM_WORKSPACE_ID";
const tailorCli = `docker exec --interactive --env ${ID} --env ${SECRET} C timeout --kill-after=30 300 pnpm exec tailor`;
const login = `${tailorCli} login --machine-user`;
const deleteWorkspace = `${tailorCli} workspace delete --workspace-id ws-1 --yes --json`;
const hidePrepare =
  "docker exec --user root C sh -c rm -f /tmp/prepare.sh && chown -R root:root /var/lib/llm-challenge";
const giveBack = "docker exec --user root C chown -R node:node /var/lib/llm-challenge";

test("deploys a problem with prepare.sh to a workspace of its own, and deletes it", async (t) => {
  const { record, steps, lines } = await challenge(t, { withTailor: tailor });

  const chown = "docker exec --user root C chown -R node:node /workspace";
  const withWorkspace = `--env ${ID} --env ${SECRET} --env ${WORKSPACE}`;
  assert.deepEqual(lines, [
    "git add .",
    "git ls-files --stage -z",
    "git write-tree",
    "git checkout-index --all --prefix=SNAPSHOT/problem/",
    `docker build --build-arg CLAUDE_CODE_VERSION=${CLAUDE_CODE_VERSION} --tag llm-challenge -`,
    "docker run --detach --init --name C llm-challenge sleep infinity",
    "docker cp SNAPSHOT/problem/workspace/. C:/workspace/",
    chown,
    "docker exec --interactive C sh -ec git init -q && git clean -ffdXq",
    "docker cp SNAPSHOT/overlay/. C:/workspace/",
    "docker cp /sdk.tgz C:/workspace/tailor-platform-sdk.tgz",
    chown,
    "docker exec --interactive C sh -ec pnpm install && pnpm generate",
    login,
    `${tailorCli} workspace prune --folder-id folder-1 --name .* --older-than 1d --limit 0 --yes --json`,
    `${tailorCli} workspace create --name llmc-XXXX-tool-library --region asia-northeast --organization-id org-1 --folder-id folder-1 --json`,
    "docker exec --user root C install -d -o node -g node -m 700 /var/lib/llm-challenge",
    "docker cp SNAPSHOT/problem/prepare.sh C:/tmp/prepare.sh",
    `docker exec --interactive ${withWorkspace} C timeout --kill-after=30 1800 sh /tmp/prepare.sh`,
    hidePrepare,
    "docker exec --interactive C sh -ec git add -A && git commit -qm 'Initial workspace'",
    `docker exec --interactive --env CLAUDE_CODE_OAUTH_TOKEN ${withWorkspace} C sh -c exec "$@" > /home/node/out/stream.jsonl 2> /home/node/out/stderr.log solver ` +
      solverCommand(options).join(" "),
    "docker cp SNAPSHOT/problem/check.sh C:/tmp/check.sh",
    giveBack,
    login,
    `docker exec --interactive ${withWorkspace} C timeout --kill-after=30 900 sh -c sh /tmp/check.sh > /home/node/out/check.log 2>&1`,
    login,
    deleteWorkspace,
    "docker exec C rm -rf /workspace/node_modules",
    "docker cp C:/home/node/.claude/projects STAGING/session",
    "docker cp C:/home/node/out STAGING/out",
    "docker cp C:/workspace STAGING/workspace",
    "docker rm --force C",
  ]);
  assert.deepEqual(
    steps.flatMap(({ line, uninterruptible }) => (uninterruptible ? [line] : [])),
    [login, deleteWorkspace, ...lines.slice(-5)],
  );

  const solver = steps.find(({ line }) => line.includes(" claude -p "))!;
  assert.deepEqual(solver.secretsSent, [secret, tailor.clientSecret]);
  assert.deepEqual(solver.env, {
    CLAUDE_CODE_OAUTH_TOKEN: secret,
    [ID]: "cpmu_1",
    [SECRET]: "cpmu-secret",
    [WORKSPACE]: "ws-1",
  });
  assert.deepEqual(steps.find(({ line }) => line === login)!.env, {
    [ID]: "cpmu_1",
    [SECRET]: "cpmu-secret",
  });
  for (const step of steps.filter(({ line }) => !line.includes(" claude -p "))) {
    assert.ok(!step.secretsSent.includes(secret), step.line);
    assert.equal(
      step.secretsSent.length > 0,
      step.line.includes(`--env ${SECRET}`),
      `the secret goes with its name: ${step.line}`,
    );
  }
  assert.ok(lines.every((line) => !line.includes(secret) && !line.includes(tailor.clientSecret)));

  assert.equal(record.failure, undefined);
  assert.equal(record.workspaceId, "ws-1");
  assert.equal(record.workspaceDeleted, true);
  assert.equal(record.warnings, undefined);
});

test("lays a solution over the prepared workspace in place of the solver, runs its solve.sh, and checks it", async (t) => {
  const solveLine = `docker exec --interactive --env ${ID} --env ${SECRET} --env ${WORKSPACE} C timeout --kill-after=30 60 sh -c sh /tmp/solve.sh > /home/node/out/solve.log 2>&1`;
  const cases: { name: string; files: string[]; fails: boolean; exitCode?: number }[] = [
    { name: "solve.sh", files: ["solve.sh", "src/a.ts"], fails: false, exitCode: 0 },
    { name: "failing solve.sh", files: ["solve.sh"], fails: true, exitCode: 1 },
    { name: "empty directory", files: [], fails: false, exitCode: undefined },
  ];
  for (const { name, files, fails, exitCode } of cases) {
    const solution = await temporaryDirectory(t);
    for (const file of files) {
      await mkdir(path.dirname(path.join(solution, file)), { recursive: true });
      await writeFile(path.join(solution, file), "");
    }
    const { record, steps, lines, directory } = await challenge(t, {
      with: { ...options, solution },
      withTailor: tailor,
      token: "",
      session: false,
      fail: (line) => fails && line === solveLine,
    });

    const committed = lines.indexOf(
      "docker exec --interactive C sh -ec git add -A && git commit -qm 'Initial workspace'",
    );
    const checked = lines.indexOf("docker cp SNAPSHOT/problem/check.sh C:/tmp/check.sh");
    assert.deepEqual(
      lines.slice(committed + 1, checked),
      [
        "docker cp SNAPSHOT/solution/. C:/workspace/",
        "docker exec --user root C chown -R node:node /workspace",
        ...(files.includes("solve.sh")
          ? ["docker exec --interactive C mv /workspace/solve.sh /tmp/solve.sh", solveLine]
          : []),
      ],
      name,
    );
    assert.ok(
      lines.some((line) => line.includes("sh /tmp/check.sh >")),
      name,
    );
    assert.ok(
      lines.every((line) => !line.includes(" claude -p ") && !line.includes("/.claude/")),
      name,
    );
    assert.ok(
      steps.every(({ envNames }) => !envNames.includes("CLAUDE_CODE_OAUTH_TOKEN")),
      name,
    );
    if (exitCode !== undefined) {
      assert.deepEqual(steps.find(({ line }) => line === solveLine)!.env, {
        [ID]: "cpmu_1",
        [SECRET]: "cpmu-secret",
        [WORKSPACE]: "ws-1",
      });
    }
    assert.equal(record.failure, undefined, name);
    assert.equal(record.solution, solution, name);
    assert.equal(record.exitCode, exitCode, name);
    assert.equal(
      await readFile(path.join(directory, "out", "stream.jsonl"), "utf8"),
      JSON.stringify({ type: "result", num_turns: 3 }),
      name,
    );
    assert.deepEqual((await readdir(directory)).toSorted(), ["out", "run.json", "workspace"], name);
  }
});

test("lays the overlay and the solution as they were when the run started, also through a link", async (t) => {
  const answers = await temporaryDirectory(t);
  const solution = path.join(answers, "v1");
  await mkdir(solution);
  await writeFile(path.join(solution, "a.ts"), "");
  await symlink("a.ts", path.join(solution, "link.ts"));
  const current = path.join(answers, "current");
  await symlink("v1", current);
  const overlay = await temporaryDirectory(t);
  let overlaid: string[] | undefined;
  let laid = "";
  const { record, lines } = await challenge(t, {
    with: { ...options, solution: current, overlay },
    overlay: false,
    token: "",
    session: false,
    before: async (line, args) => {
      if (line.startsWith("docker build ")) {
        await writeFile(path.join(solution, "solve.sh"), "");
        await writeFile(path.join(overlay, "late.md"), "");
      }
      if (line === "docker cp SNAPSHOT/overlay/. C:/workspace/") overlaid = await readdir(args[1]!);
      if (line === "docker cp SNAPSHOT/solution/. C:/workspace/") {
        laid = await readlink(path.join(args[1]!, "link.ts"));
      }
    },
  });
  assert.equal(record.failure, undefined);
  assert.deepEqual(overlaid, []);
  assert.equal(laid, "a.ts");
  assert.ok(lines.every((line) => !line.includes("solve.sh")));
  assert.equal(record.solution, current);
});

test("warns instead of failing when the snapshot cannot be removed", async (t) => {
  const solution = await temporaryDirectory(t);
  const locked = path.join(solution, "locked");
  await mkdir(locked);
  await writeFile(path.join(locked, "a.ts"), "");
  await chmod(locked, 0o555);
  let result;
  try {
    result = await challenge(t, { with: { ...options, solution }, token: "", session: false });
  } finally {
    await chmod(locked, 0o755);
  }
  const { record, snapshot } = result;
  t.after(async () => {
    await chmod(path.join(snapshot, "solution", "locked"), 0o755);
    await rm(snapshot, { recursive: true, force: true });
  });
  assert.equal(record.failure, undefined);
  assert.match(record.warnings?.join("\n") ?? "", /^could not remove the snapshot /m);
});

test("deletes the workspace when prepare.sh fails, when hiding it fails, or when interrupted", async (t) => {
  const cases: {
    name: string;
    fail?: RegExp;
    interrupt?: RegExp;
    failure: RegExp;
    ran: RegExp[];
    skipped: RegExp[];
  }[] = [
    {
      name: "prepare",
      fail: /^docker exec .* sh \/tmp\/prepare\.sh$/,
      failure: /^failed with \[REDACTED\] and \[REDACTED\]$/,
      ran: [],
      skipped: [/ claude -p /, /git commit/, /^docker cp C:/],
    },
    {
      name: "hiding prepare.sh",
      fail: /rm -f \/tmp\/prepare\.sh && chown/,
      failure: /^failed with \[REDACTED\] and \[REDACTED\]$/,
      ran: [/sh \/tmp\/prepare\.sh$/],
      skipped: [/ claude -p /, /git commit/, /^docker cp C:/],
    },
    {
      name: "interrupted solver",
      interrupt: / claude -p /,
      failure: /^The operation was aborted$/,
      ran: [/^docker cp C:/],
      skipped: [/check\.sh/],
    },
  ];
  for (const { name, fail, interrupt, failure, ran, skipped } of cases) {
    const { record, lines } = await challenge(t, {
      withTailor: tailor,
      fail: (line) => fail?.test(line) ?? false,
      reject: (line) =>
        interrupt?.test(line)
          ? new DOMException("The operation was aborted", "AbortError")
          : undefined,
    });
    assert.match(record.failure ?? "", failure, name);
    assert.equal(record.workspaceDeleted, true, name);
    assert.equal(lines.at(-1), "docker rm --force C", name);
    assert.ok(lines.includes(deleteWorkspace), name);
    assert.equal(lines[lines.indexOf(deleteWorkspace) - 1], login, name);
    for (const pattern of ran) {
      assert.ok(
        lines.some((line) => pattern.test(line)),
        `${name}: ${pattern}`,
      );
    }
    for (const pattern of skipped) {
      assert.ok(
        lines.every((line) => !pattern.test(line)),
        `${name}: ${pattern}`,
      );
    }
  }
});

test("deletes a workspace that the create command reports although it fails", async (t) => {
  const reported = await challenge(t, {
    withTailor: tailor,
    created: { exitCode: 1, stdout: `${JSON.stringify(created)}\n`, stderr: "" },
  });
  assert.equal(reported.record.workspaceId, "ws-1");
  assert.equal(reported.record.workspaceDeleted, true);
  assert.match(reported.record.failure ?? "", /workspace create/);
  assert.ok(reported.lines.every((line) => !line.includes("prepare.sh")));

  const unreported = await challenge(t, {
    withTailor: tailor,
    created: { exitCode: 1, stdout: "", stderr: '{"error":{"code":"RPC_PERMISSION_DENIED"}}\n' },
  });
  assert.equal(unreported.record.workspaceId, undefined);
  assert.equal(unreported.record.workspaceDeleted, undefined);
  assert.match(unreported.record.failure ?? "", /RPC_PERMISSION_DENIED/);
  assert.ok(unreported.lines.every((line) => !line.includes("workspace delete")));
});

test("warns instead of failing when the prune, copying check.sh, a later login, the hand-back, or the delete fails", async (t) => {
  const prune = await challenge(t, {
    withTailor: tailor,
    fail: (line) => line.includes(" workspace prune "),
  });
  assert.equal(prune.record.failure, undefined);
  assert.match(prune.record.warnings?.join("\n") ?? "", /prune/);
  assert.ok(prune.lines.some((line) => line.includes(" claude -p ")));

  let logins = 0;
  const checkLogin = await challenge(t, {
    withTailor: tailor,
    fail: (line) => line === login && ++logins === 2,
  });
  assert.equal(checkLogin.record.failure, undefined);
  assert.match(checkLogin.record.warnings?.join("\n") ?? "", /log in before the check/);
  assert.ok(checkLogin.lines.some((line) => line.includes("/tmp/check.sh >")));

  const copyCheck = await challenge(t, {
    withTailor: tailor,
    fail: (line) => line === "docker cp SNAPSHOT/problem/check.sh C:/tmp/check.sh",
  });
  assert.equal(copyCheck.record.failure, undefined);
  assert.match(copyCheck.record.warnings?.join("\n") ?? "", /could not copy check\.sh/);

  const handBack = await challenge(t, { withTailor: tailor, fail: (line) => line === giveBack });
  assert.equal(handBack.record.failure, undefined);
  assert.match(
    handBack.record.warnings?.join("\n") ?? "",
    /could not give \/var\/lib\/llm-challenge back/,
  );
  assert.ok(handBack.lines.some((line) => line.includes("/tmp/check.sh >")));

  const failed = await challenge(t, {
    withTailor: tailor,
    deleted: { exitCode: 1, stdout: "", stderr: '{"error":{"code":"RPC_UNAVAILABLE"}}\n' },
  });
  assert.equal(failed.record.failure, undefined);
  assert.equal(failed.record.workspaceDeleted, false);
  assert.equal(failed.record.warnings?.length, 1);
  assert.match(failed.record.warnings?.[0] ?? "", /ws-1.*RPC_UNAVAILABLE/s);

  const thrown = await challenge(t, {
    withTailor: tailor,
    reject: (line) => (line === deleteWorkspace ? new Error("spawn docker ENOENT") : undefined),
  });
  assert.equal(thrown.record.failure, undefined);
  assert.equal(thrown.record.workspaceDeleted, false);
  assert.match(thrown.record.warnings?.join("\n") ?? "", /ws-1.*ENOENT/);

  const gone = await challenge(t, {
    withTailor: tailor,
    deleted: { exitCode: 1, stdout: "", stderr: '{"error":{"code":"WORKSPACE_NOT_FOUND"}}\n' },
  });
  assert.equal(gone.record.workspaceDeleted, true);
  assert.equal(gone.record.warnings, undefined);
});
