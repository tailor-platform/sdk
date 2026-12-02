/// <reference types="node" />

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  access,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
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
  sdkCommit?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  durationMs?: number;
  checkExitCode?: number | null;
  missing?: string[];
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
    [
      "pnpm install",
      "pnpm generate",
      "git init -q",
      "git add -A",
      "git commit -qm 'Initial workspace'",
    ].join(" && "),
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

export function isTimeout(exitCode: number | null): boolean {
  return exitCode === 124 || exitCode === 137;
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
    if (entry.isDirectory() && entry.name !== "node_modules") {
      await redactTree(entryPath, secret);
    } else if (entry.isFile() && (await lstat(entryPath)).size > 0) {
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
    if (event.type === "assistant" && event.message?.model) models.add(event.message.model);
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
}): Promise<string[]> {
  const staging = await mkdtemp(path.join(stagingRoot, ".staging-"));
  const missing: string[] = [];
  try {
    for (const { from, to } of sources) {
      try {
        await copyOut(from, path.join(staging, to));
      } catch {
        missing.push(from);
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
    await run("docker", ["rm", "--force", container]);
  } catch {
    // Already gone, or never created.
  }
}

function runCommand(
  command: string,
  args: string[],
  { cwd, input, env, allowFailure = false }: RunCommandOptions = {},
): Promise<Output> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: env === undefined ? undefined : { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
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
    child.stdin.end(input ?? "");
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
    });
    await rm(temporary, { recursive: true, force: true });
  }
  return { commit, tarball: cached };
}

async function main() {
  const problems = (await readdir(path.join(ROOT, "problems"), { withFileTypes: true })).flatMap(
    (entry) => (entry.isDirectory() ? [entry.name] : []),
  );
  const options = parseRunArgs(process.argv.slice(2), {
    problems,
    cwd: process.env.INIT_CWD ?? process.cwd(),
  });
  const problem = path.join(ROOT, "problems", options.problem);
  const token = await resolveToken(process.env, TOKEN_FILE);
  const runId = `${options.problem}-${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${randomBytes(2).toString("hex")}`;
  const container = `llm-challenge-${runId.toLowerCase()}`;
  const target = path.join(RESULTS, runId);
  const startedAt = Date.now();
  const record: RunRecord = { runId, ...options, claudeCodeVersion: CLAUDE_CODE_VERSION };
  const docker = (...args: string[]) => runCommand("docker", args);

  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => {
      void removeContainer(container).then(() => process.exit(1));
    });
  }

  try {
    await mkdir(RESULTS, { recursive: true });
    const sdk = await packSdk(options.sdkRef);
    record.sdkCommit = sdk.commit;
    await runCommand(
      "docker",
      ["build", "--build-arg", `CLAUDE_CODE_VERSION=${CLAUDE_CODE_VERSION}`, "--tag", IMAGE, "-"],
      { input: await readFile(path.join(ROOT, "Containerfile")) },
    );
    await docker("run", "--detach", "--init", "--name", container, IMAGE, "sleep", "infinity");
    await docker("cp", `${path.join(problem, "workspace")}/.`, `${container}:/workspace/`);
    if (options.overlay !== undefined) {
      await docker("cp", `${options.overlay}/.`, `${container}:/workspace/`);
    }
    await docker("cp", sdk.tarball, `${container}:/workspace/tailor-platform-sdk.tgz`);
    await docker("exec", "--user", "root", container, "chown", "-R", "node:node", "/workspace");
    await runCommand("docker", execArgs(container, setupCommand()));

    console.error(`${runId}: solving (up to ${options.maxSeconds}s)`);
    const solverStartedAt = Date.now();
    const solver = await runCommand(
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
    record.timedOut = isTimeout(solver.exitCode);
    record.durationMs = Date.now() - solverStartedAt;

    await docker("cp", path.join(problem, "check.sh"), `${container}:/tmp/check.sh`);
    const check = await runCommand(
      "docker",
      execArgs(container, ["sh", "-c", `sh /tmp/check.sh > ${OUT_DIR}/check.log 2>&1`]),
      { allowFailure: true },
    );
    record.checkExitCode = check.exitCode;
    await docker("exec", container, "rm", "-rf", "/workspace/node_modules");
    record.missing = await collectOutput({
      sources: [
        { from: "/home/node/.claude/projects", to: "session" },
        { from: OUT_DIR, to: "out" },
        { from: "/workspace", to: "workspace" },
      ],
      stagingRoot: RESULTS,
      target,
      secret: token,
      copyOut: (from, to) => docker("cp", `${container}:${from}`, to),
    });
    const stream = await readFile(path.join(target, "out", "stream.jsonl"), "utf8").catch(() => "");
    Object.assign(record, summarizeStream(stream));
  } catch (error) {
    record.failure = error instanceof Error ? error.message.replaceAll(token, REDACTED) : "unknown";
    process.exitCode = 1;
  } finally {
    record.totalMs = Date.now() - startedAt;
    await removeContainer(container);
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, "run.json"), `${JSON.stringify(record, null, 2)}\n`);
    console.log(path.join(target, "run.json"));
  }
}

if (import.meta.main) {
  await main();
}
