/// <reference types="node" />

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

const ROOT = import.meta.dirname;
const REPOSITORY = path.dirname(ROOT);
const RESULTS = path.join(ROOT, "results");
const IMAGE = "llm-challenge";
const TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";
const TOKEN_FILE = path.join(os.homedir(), ".config", "llm-challenge", "claude-oauth-token");
const OUT_DIR = "/home/node/out";
const REDACTED = "[REDACTED]";
const CHECK_SECONDS = 900;
const SESSION_DIR = "/home/node/.claude/projects";
const SOLVER_DISALLOWED_TOOLS = [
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
];
const USAGE = `usage: node run.ts <problem> [--sdk-ref <ref>] [--overlay <dir>] [--model <id>] [--effort <level>] [--max-seconds <n>]`;

export const CLAUDE_CODE_VERSION = "2.1.285";

type RunOptions = {
  problem: string;
  sdkRef: string;
  overlay: string | undefined;
  model: string;
  effort: string;
  maxSeconds: number;
};
type Output = { exitCode: number | null; stdout: string; stderr: string };
type RunCommandOptions = {
  cwd?: string;
  input?: string | Uint8Array;
  env?: NodeJS.ProcessEnv;
  allowFailure?: boolean;
  uninterruptible?: boolean;
};
type RunCommand = (command: string, args: string[], options?: RunCommandOptions) => Promise<Output>;
type Summary = {
  isError?: boolean;
  subtype?: string;
  turns?: number;
  costUsd?: number;
  usage?: unknown;
  servedModels: string[];
};
type RunRecord = RunOptions & {
  runId: string;
  claudeCodeVersion: string;
  problemTree?: string;
  sdkCommit?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  durationMs?: number;
  checkExitCode?: number | null;
  missing?: Record<string, string>;
  failure?: string;
  totalMs?: number;
} & Partial<Summary>;

export function parseRunArgs(
  argv: string[],
  { problems, cwd }: { problems: string[]; cwd: string },
): RunOptions {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "sdk-ref": { type: "string", default: "HEAD" },
      overlay: { type: "string" },
      model: { type: "string", default: "claude-opus-5-5" },
      effort: { type: "string", default: "xhigh" },
      "max-seconds": { type: "string", default: "7200" },
    },
  });
  if (positionals.length !== 1) {
    throw new Error(USAGE);
  }
  const [problem] = positionals;
  if (problem === undefined || !problems.includes(problem)) {
    throw new Error(`unknown problem: ${problem} (known: ${problems.join(", ")})`);
  }
  for (const [name, value] of Object.entries(values)) {
    if (value === "") throw new Error(`--${name} must not be empty`);
  }
  if (values["sdk-ref"].startsWith("-")) {
    throw new Error("--sdk-ref must not start with a hyphen");
  }
  if (!/^[1-9]\d*$/.test(values["max-seconds"])) {
    throw new Error("--max-seconds must be a positive integer");
  }
  return {
    problem,
    sdkRef: values["sdk-ref"],
    overlay: values.overlay === undefined ? undefined : path.resolve(cwd, values.overlay),
    model: values.model,
    effort: values.effort,
    maxSeconds: Number(values["max-seconds"]),
  };
}

export function solverCommand({
  model,
  effort,
  maxSeconds,
}: Pick<RunOptions, "model" | "effort" | "maxSeconds">): string[] {
  return [
    "timeout",
    "--kill-after=30",
    String(maxSeconds),
    "claude",
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--model",
    model,
    "--effort",
    effort,
    "--permission-mode",
    "bypassPermissions",
    "--disallowedTools",
    SOLVER_DISALLOWED_TOOLS.join(","),
    "--strict-mcp-config",
  ];
}

export function setupCommand(): string[] {
  return [
    "sh",
    "-ec",
    ["pnpm install", "pnpm generate", "git add -A", "git commit -qm 'Initial workspace'"].join(
      " && ",
    ),
  ];
}

export function execArgs(
  container: string,
  command: string[],
  { withToken = false }: { withToken?: boolean } = {},
): string[] {
  return [
    "exec",
    "--interactive",
    ...(withToken ? ["--env", TOKEN_ENV] : []),
    container,
    ...command,
  ];
}

export function isTimeout({
  exitCode,
  durationMs,
  maxSeconds,
}: {
  exitCode: number | null;
  durationMs: number;
  maxSeconds: number;
}): boolean {
  return exitCode === 124 || (exitCode === 137 && durationMs >= maxSeconds * 1000);
}

export async function resolveToken(env: NodeJS.ProcessEnv, tokenFile: string): Promise<string> {
  const fromEnv = env[TOKEN_ENV]?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  const fromFile = await readFile(tokenFile, "utf8").then(
    (contents) => contents.trim(),
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "";
      throw error;
    },
  );
  if (fromFile === "") {
    throw new Error(
      `No Claude token. Run \`claude setup-token\` and save it to ${tokenFile}, or set ${TOKEN_ENV}.`,
    );
  }
  return fromFile;
}

export async function redactTree(directory: string, secret: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await redactTree(entryPath, secret);
    } else if (entry.isFile()) {
      const contents = await readFile(entryPath, "latin1");
      if (contents.includes(secret)) {
        await writeFile(entryPath, contents.replaceAll(secret, REDACTED), "latin1");
      }
    }
  }
}

type StreamEvent = {
  type?: string;
  message?: { model?: string };
  parent_tool_use_id?: string | null;
  is_error?: boolean;
  subtype?: string;
  num_turns?: number;
  total_cost_usd?: number;
  usage?: unknown;
};

export function summarizeStream(stream: string): Summary {
  const models = new Set<string>();
  let result: StreamEvent | undefined;
  for (const line of stream.split("\n")) {
    let event: StreamEvent;
    try {
      event = JSON.parse(line) as StreamEvent;
    } catch {
      continue;
    }
    const model = event.message?.model;
    if (
      event.type === "assistant" &&
      model !== undefined &&
      model !== "<synthetic>" &&
      (event.parent_tool_use_id ?? null) === null
    ) {
      models.add(model);
    }
    if (event.type === "result") result = event;
  }
  return {
    ...(result && {
      isError: result.is_error,
      subtype: result.subtype,
      turns: result.num_turns,
      costUsd: result.total_cost_usd,
      usage: result.usage,
    }),
    servedModels: [...models].toSorted(),
  };
}

export async function collectOutput({
  sources,
  stagingRoot,
  target,
  secret,
  copyOut,
}: {
  sources: { from: string; to: string }[];
  stagingRoot: string;
  target: string;
  secret: string;
  copyOut: (from: string, to: string) => Promise<unknown>;
}): Promise<Record<string, string>> {
  const staging = await mkdtemp(path.join(stagingRoot, ".staging-"));
  const missing: Record<string, string> = {};
  try {
    for (const { from, to } of sources) {
      try {
        await copyOut(from, path.join(staging, to));
      } catch (error) {
        missing[from] = describeError(error, secret);
      }
    }
    await redactTree(staging, secret);
    await mkdir(path.dirname(target), { recursive: true });
    await rename(staging, target);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  return missing;
}

export async function removeContainer(
  container: string,
  run: RunCommand = runCommand,
): Promise<void> {
  try {
    await run("docker", ["rm", "--force", container], { uninterruptible: true });
  } catch (error) {
    console.error(`could not remove ${container}: ${describeError(error)}`);
  }
}

function describeError(error: unknown, secret?: string): string {
  const message = error instanceof Error ? error.message : String(error);
  return secret === undefined ? message : message.replaceAll(secret, REDACTED);
}

const interrupted = new AbortController();

export function runCommand(
  command: string,
  args: string[],
  { cwd, input, env, allowFailure = false, uninterruptible = false }: RunCommandOptions = {},
): Promise<Output> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: env === undefined ? undefined : { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
      signal: uninterruptible ? undefined : interrupted.signal,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (exitCode) => {
      const output = {
        exitCode,
        stdout: Buffer.concat(stdout).toString(),
        stderr: Buffer.concat(stderr).toString(),
      };
      if (exitCode === 0 || allowFailure) {
        resolve(output);
      } else {
        const detail = `${output.stdout}\n${output.stderr}`.trim().slice(-2000);
        reject(new Error(`${command} ${args.join(" ")} exited with ${exitCode}\n${detail}`));
      }
    });
    // A command may exit without reading its input; its exit code says what happened.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

async function packSdk(sdkRef: string): Promise<{ commit: string; tarball: string }> {
  const { stdout } = await runCommand("git", ["rev-parse", "--verify", `${sdkRef}^{commit}`], {
    cwd: REPOSITORY,
  });
  const commit = stdout.trim();
  const cached = path.join(ROOT, ".cache", `sdk-${commit}.tgz`);
  if (await exists(cached)) {
    return { commit, tarball: cached };
  }
  const temporary = await mkdtemp(path.join(os.tmpdir(), "llm-challenge-sdk-"));
  const checkout = path.join(temporary, "repo");
  const packed = path.join(temporary, "pack");
  try {
    await runCommand("git", ["worktree", "add", "--detach", checkout, commit], { cwd: REPOSITORY });
    await runCommand("pnpm", ["install", "--frozen-lockfile"], { cwd: checkout });
    await runCommand("pnpm", ["--filter", "@tailor-platform/sdk", "build"], { cwd: checkout });
    await mkdir(packed);
    await runCommand("pnpm", ["-C", "packages/sdk", "pack", "--pack-destination", packed], {
      cwd: checkout,
    });
    const tarball = (await readdir(packed)).find((name) => name.endsWith(".tgz"));
    if (tarball === undefined) throw new Error(`No SDK tarball in ${packed}`);
    await mkdir(path.dirname(cached), { recursive: true });
    const partial = `${cached}.${process.pid}`;
    await writeFile(partial, await readFile(path.join(packed, tarball)));
    await rename(partial, cached);
  } finally {
    await runCommand("git", ["worktree", "remove", "--force", checkout], {
      cwd: REPOSITORY,
      allowFailure: true,
      uninterruptible: true,
    });
    await rm(temporary, { recursive: true, force: true });
  }
  return { commit, tarball: cached };
}

export async function problemTree(problem: string, run: RunCommand = runCommand): Promise<string> {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "llm-challenge-index-"));
  try {
    const options = {
      cwd: problem,
      env: { GIT_INDEX_FILE: path.join(temporary, "index"), GIT_WORK_TREE: problem },
    };
    await run("git", ["add", "."], options);
    const { stdout } = await run("git", ["write-tree"], options);
    return stdout.trim();
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function runChallenge(
  options: RunOptions,
  {
    token,
    results,
    run = runCommand,
    pack = packSdk,
  }: { token: string; results: string; run?: RunCommand; pack?: typeof packSdk },
): Promise<RunRecord> {
  const problem = path.join(ROOT, "problems", options.problem);
  const runId = `${options.problem}-${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${randomBytes(2).toString("hex")}`;
  const container = `llm-challenge-${runId.toLowerCase()}`;
  const target = path.join(results, runId);
  const startedAt = Date.now();
  let solverStartedAt: number | undefined;
  const record: RunRecord = { runId, ...options, claudeCodeVersion: CLAUDE_CODE_VERSION };
  const docker = (...args: string[]) => run("docker", args);

  try {
    await mkdir(results, { recursive: true });
    record.problemTree = await problemTree(problem, run);
    const sdk = await pack(options.sdkRef);
    record.sdkCommit = sdk.commit;
    await run(
      "docker",
      ["build", "--build-arg", `CLAUDE_CODE_VERSION=${CLAUDE_CODE_VERSION}`, "--tag", IMAGE, "-"],
      { input: await readFile(path.join(ROOT, "Containerfile")) },
    );
    await docker("run", "--detach", "--init", "--name", container, IMAGE, "sleep", "infinity");
    await docker("cp", `${path.join(problem, "workspace")}/.`, `${container}:/workspace/`);
    const own = () =>
      docker("exec", "--user", "root", container, "chown", "-R", "node:node", "/workspace");
    await own();
    await run("docker", execArgs(container, ["sh", "-ec", "git init -q && git clean -ffdXq"]));
    if (options.overlay !== undefined) {
      await docker("cp", `${options.overlay}/.`, `${container}:/workspace/`);
    }
    await docker("cp", sdk.tarball, `${container}:/workspace/tailor-platform-sdk.tgz`);
    await own();
    await run("docker", execArgs(container, setupCommand()));

    console.error(`${runId}: solving (up to ${options.maxSeconds}s)`);
    solverStartedAt = Date.now();
    const solver = await run(
      "docker",
      execArgs(
        container,
        [
          "sh",
          "-c",
          `exec "$@" > ${OUT_DIR}/stream.jsonl 2> ${OUT_DIR}/stderr.log`,
          "solver",
          ...solverCommand(options),
        ],
        { withToken: true },
      ),
      {
        input: await readFile(path.join(problem, "prompt.md")),
        env: { [TOKEN_ENV]: token },
        allowFailure: true,
      },
    );
    record.exitCode = solver.exitCode;
    record.durationMs = Date.now() - solverStartedAt;
    record.timedOut = isTimeout({
      exitCode: solver.exitCode,
      durationMs: record.durationMs,
      maxSeconds: options.maxSeconds,
    });

    await run("docker", ["cp", path.join(problem, "check.sh"), `${container}:/tmp/check.sh`], {
      allowFailure: true,
    });
    const check = await run(
      "docker",
      execArgs(container, [
        "timeout",
        "--kill-after=30",
        String(CHECK_SECONDS),
        "sh",
        "-c",
        `sh /tmp/check.sh > ${OUT_DIR}/check.log 2>&1`,
      ]),
      { allowFailure: true },
    );
    record.checkExitCode = check.exitCode;
  } catch (error) {
    record.failure = describeError(error, token);
  }

  if (solverStartedAt !== undefined) {
    try {
      await run("docker", ["exec", container, "rm", "-rf", "/workspace/node_modules"], {
        allowFailure: true,
        uninterruptible: true,
      });
      record.missing = await collectOutput({
        sources: [
          { from: SESSION_DIR, to: "session" },
          { from: OUT_DIR, to: "out" },
          { from: "/workspace", to: "workspace" },
        ],
        stagingRoot: results,
        target,
        secret: token,
        copyOut: (from, to) =>
          run("docker", ["cp", `${container}:${from}`, to], { uninterruptible: true }),
      });
      if (SESSION_DIR in record.missing) record.failure ??= "the session log is missing";
      const stream = await readFile(path.join(target, "out", "stream.jsonl"), "utf8").catch(
        () => "",
      );
      Object.assign(record, summarizeStream(stream));
    } catch (error) {
      record.failure ??= describeError(error, token);
    }
  }
  record.totalMs = Date.now() - startedAt;
  await removeContainer(container, run);
  await mkdir(target, { recursive: true });
  await writeFile(path.join(target, "run.json"), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

async function main() {
  const problems = (await readdir(path.join(ROOT, "problems"), { withFileTypes: true })).flatMap(
    (entry) => (entry.isDirectory() ? [entry.name] : []),
  );
  const options = parseRunArgs(process.argv.slice(2), {
    problems,
    cwd: process.env.INIT_CWD ?? process.cwd(),
  });
  if (options.overlay !== undefined && !(await stat(options.overlay)).isDirectory()) {
    throw new Error(`--overlay is not a directory: ${options.overlay}`);
  }
  const token = await resolveToken(process.env, TOKEN_FILE);
  delete process.env[TOKEN_ENV];
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => interrupted.abort());
  }

  const record = await runChallenge(options, { token, results: RESULTS });
  console.log(path.join(RESULTS, record.runId, "run.json"));
  console.error(
    record.failure === undefined
      ? `solver exit ${record.exitCode}${record.timedOut ? " (timed out)" : ""}, check exit ${record.checkExitCode}, ${record.turns ?? "?"} turns, $${record.costUsd?.toFixed(2) ?? "?"}`
      : `failed: ${record.failure}`,
  );
  if (record.failure !== undefined) process.exitCode = 1;
}

if (import.meta.main) {
  await main();
}
