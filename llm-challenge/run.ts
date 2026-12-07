/// <reference types="node" />

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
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
const TAILOR_CREDENTIALS_FILE = path.join(
  os.homedir(),
  ".config",
  "llm-challenge",
  "tailor-machine-user.json",
);
const WORKSPACE_ENV = "TAILOR_PLATFORM_WORKSPACE_ID";
const TAILOR_SECONDS = 300;
const PREPARE_SECONDS = 1800;
const WORKSPACE_REGION = "asia-northeast";
const WORKSPACE_NAME_MAX = 63;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STALE_WORKSPACE_AGE = "1d";
const OUT_DIR = "/home/node/out";
const REDACTED = "[REDACTED]";
const CHECK_SECONDS = 900;
const SESSION_DIR = "/home/node/.claude/projects";
const HANDOFF_DIR = "/var/lib/llm-challenge";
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
const USAGE = `usage: node run.ts <problem> [--sdk-ref <ref>] [--overlay <dir>] [--model <id>] [--effort <level>] [--max-seconds <n>] [--solution <dir>]`;

export const CLAUDE_CODE_VERSION = "2.1.285";

type RunOptions = {
  problem: string;
  sdkRef: string;
  overlay: string | undefined;
  solution: string | undefined;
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
export type TailorCredentials = {
  organizationId: string;
  folderId: string;
  clientId: string;
  clientSecret: string;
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
  workspaceId?: string;
  workspaceDeleted?: boolean;
  warnings?: string[];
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
      solution: { type: "string" },
      model: { type: "string" },
      effort: { type: "string" },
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
  if (
    values.solution !== undefined &&
    (values.model !== undefined || values.effort !== undefined)
  ) {
    throw new Error("--model and --effort do not apply to --solution, which runs no solver");
  }
  const resolve = (dir: string | undefined) =>
    dir === undefined ? undefined : path.resolve(cwd, dir);
  return {
    problem,
    sdkRef: values["sdk-ref"],
    overlay: resolve(values.overlay),
    solution: resolve(values.solution),
    model: values.model ?? "claude-opus-5-5",
    effort: values.effort ?? "xhigh",
    maxSeconds: Number(values["max-seconds"]),
  };
}

function withTimeout(seconds: number, command: string[]): string[] {
  return ["timeout", "--kill-after=30", String(seconds), ...command];
}

export function solverCommand({
  model,
  effort,
  maxSeconds,
}: Pick<RunOptions, "model" | "effort" | "maxSeconds">): string[] {
  return withTimeout(maxSeconds, [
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
  ]);
}

const INSTALL_STEPS = ["pnpm install", "pnpm generate"];
const COMMIT_STEPS = ["git add -A", "git commit -qm 'Initial workspace'"];
const shellSteps = (steps: string[]) => ["sh", "-ec", steps.join(" && ")];

export function setupCommand(): string[] {
  return shellSteps([...INSTALL_STEPS, ...COMMIT_STEPS]);
}

function execArgs(
  container: string,
  command: string[],
  envNames: readonly string[] = [],
): string[] {
  return [
    "exec",
    "--interactive",
    ...envNames.flatMap((name) => ["--env", name]),
    container,
    ...command,
  ];
}

export function workspaceName(suffix: string, problem: string): string {
  const prefix = `llmc-${suffix}-`;
  const slug = problem
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]+/g, "-")
    .slice(0, WORKSPACE_NAME_MAX - prefix.length);
  return `${prefix}${slug}`.replaceAll(/-+$/g, "");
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

export function runExitCode({
  solution,
  checkExitCode,
  failure,
}: Pick<RunRecord, "solution" | "checkExitCode" | "failure">): number {
  return failure !== undefined || (solution !== undefined && checkExitCode !== 0) ? 1 : 0;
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

export async function resolveTailorCredentials(file: string): Promise<TailorCredentials> {
  const contents = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      throw new Error(
        `A problem with prepare.sh deploys to a workspace and needs Tailor credentials in ${file}. See "Workspaces" in llm-challenge/README.md.`,
      );
    }
    throw error;
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    throw new Error(`${file} is not JSON.`);
  }
  const fields = ["organizationId", "folderId", "clientId", "clientSecret"] as const;
  const values = (typeof parsed === "object" && parsed !== null ? parsed : {}) as Record<
    string,
    unknown
  >;
  const read = (field: string) => {
    const value = values[field];
    return typeof value === "string" ? value.trim() : "";
  };
  const missing = fields.filter((field) => read(field) === "");
  if (missing.length > 0) {
    throw new Error(`${file} lacks ${missing.join(", ")}.`);
  }
  const malformed = (["organizationId", "folderId"] as const).filter(
    (field) => !UUID.test(read(field)),
  );
  if (malformed.length > 0) {
    throw new Error(`${file} has ${malformed.join(", ")} that are not UUIDs.`);
  }
  return {
    organizationId: read("organizationId"),
    folderId: read("folderId"),
    clientId: read("clientId"),
    clientSecret: read("clientSecret"),
  };
}

function redact(text: string, secrets: readonly string[]): string {
  return secrets.reduce(
    (redacted, secret) => (secret === "" ? redacted : redacted.replaceAll(secret, REDACTED)),
    text,
  );
}

export async function redactTree(directory: string, secrets: readonly string[]): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await redactTree(entryPath, secrets);
    } else if (entry.isFile()) {
      const contents = await readFile(entryPath, "latin1");
      const redacted = redact(contents, secrets);
      if (redacted !== contents) {
        await writeFile(entryPath, redacted, "latin1");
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
  secrets,
  copyOut,
}: {
  sources: { from: string; to: string }[];
  stagingRoot: string;
  target: string;
  secrets: readonly string[];
  copyOut: (from: string, to: string) => Promise<unknown>;
}): Promise<Record<string, string>> {
  const staging = await mkdtemp(path.join(stagingRoot, ".staging-"));
  const missing: Record<string, string> = {};
  try {
    for (const { from, to } of sources) {
      try {
        await copyOut(from, path.join(staging, to));
      } catch (error) {
        missing[from] = describeError(error, secrets);
      }
    }
    await redactTree(staging, secrets);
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

function describeError(error: unknown, secrets: readonly string[] = []): string {
  return redact(error instanceof Error ? error.message : String(error), secrets);
}

function workspaceIdIn(output: string): string | undefined {
  try {
    return (JSON.parse(output) as { id?: string } | null)?.id;
  } catch {
    return undefined;
  }
}

const outputTail = ({ stdout, stderr }: Output) => `${stdout}\n${stderr}`.trim().slice(-2000);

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
        reject(
          new Error(`${command} ${args.join(" ")} exited with ${exitCode}\n${outputTail(output)}`),
        );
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

export async function snapshotProblem(
  source: string,
  into: string,
  run: RunCommand = runCommand,
): Promise<string> {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "llm-challenge-index-"));
  try {
    const options = {
      cwd: source,
      env: { GIT_INDEX_FILE: path.join(temporary, "index"), GIT_WORK_TREE: source },
    };
    await run("git", ["add", "."], options);
    const staged = await run("git", ["ls-files", "--stage", "-z"], options);
    const nested = staged.stdout
      .split("\0")
      .flatMap((entry) =>
        entry.startsWith("160000 ") ? [entry.slice(entry.indexOf("\t") + 1)] : [],
      );
    if (nested.length > 0) {
      throw new Error(
        `These directories in ${source} are Git repositories, which would reach the run empty: ${nested.join(", ")}. Move their .git out of the problem.`,
      );
    }
    const { stdout } = await run("git", ["write-tree"], options);
    await run("git", ["checkout-index", "--all", `--prefix=${into}/`], options);
    return stdout.trim();
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function runChallenge(
  options: RunOptions,
  {
    token,
    tailor,
    results,
    run = runCommand,
    pack = packSdk,
  }: {
    token: string;
    tailor?: TailorCredentials | undefined;
    results: string;
    run?: RunCommand;
    pack?: typeof packSdk;
  },
): Promise<RunRecord> {
  const source = path.join(ROOT, "problems", options.problem);
  const suffix = randomBytes(2).toString("hex");
  const runId = `${options.problem}-${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${suffix}`;
  const container = `llm-challenge-${runId.toLowerCase()}`;
  const target = path.join(results, runId);
  const startedAt = Date.now();
  let attemptStartedAt: number | undefined;
  const record: RunRecord = { runId, ...options, claudeCodeVersion: CLAUDE_CODE_VERSION };
  const secrets = tailor === undefined ? [token] : [token, tailor.clientSecret];
  const warn = (message: string) => {
    (record.warnings ??= []).push(redact(message, secrets));
  };
  const warnOnFailure = (what: string, output: Output) => {
    if (output.exitCode !== 0) warn(`could not ${what}: ${outputTail(output)}`);
  };
  const docker = (...args: string[]) => run("docker", args);
  const asRoot = (command: string[], options: RunCommandOptions = {}) =>
    run("docker", ["exec", "--user", "root", container, ...command], options);
  const exec = (
    command: string[],
    env: Record<string, string> = {},
    execOptions: RunCommandOptions = {},
  ) => run("docker", execArgs(container, command, Object.keys(env)), { ...execOptions, env });
  const loginEnv: Record<string, string> =
    tailor === undefined
      ? {}
      : {
          TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID: tailor.clientId,
          TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET: tailor.clientSecret,
        };
  let workspaceEnv: Record<string, string> = {};
  const tailorCli = (args: string[], execOptions: RunCommandOptions = {}) =>
    exec(withTimeout(TAILOR_SECONDS, ["pnpm", "exec", "tailor", ...args]), loginEnv, execOptions);

  let snapshot: string | undefined;
  try {
    await mkdir(results, { recursive: true });
    const into = await mkdtemp(path.join(os.tmpdir(), "llm-challenge-snapshot-"));
    snapshot = into;
    const problem = path.join(into, "problem");
    record.problemTree = await snapshotProblem(source, problem, run);
    const copied = async (name: string, from: string | undefined) => {
      if (from === undefined) return undefined;
      const to = path.join(into, name);
      await cp(await realpath(from), to, { recursive: true, verbatimSymlinks: true });
      return to;
    };
    const overlay = await copied("overlay", options.overlay);
    const solution = await copied("solution", options.solution);
    const sdk = await pack(options.sdkRef);
    record.sdkCommit = sdk.commit;
    await run(
      "docker",
      ["build", "--build-arg", `CLAUDE_CODE_VERSION=${CLAUDE_CODE_VERSION}`, "--tag", IMAGE, "-"],
      { input: await readFile(path.join(ROOT, "Containerfile")) },
    );
    await docker("run", "--detach", "--init", "--name", container, IMAGE, "sleep", "infinity");
    await docker("cp", `${path.join(problem, "workspace")}/.`, `${container}:/workspace/`);
    const own = () => asRoot(["chown", "-R", "node:node", "/workspace"]);
    await own();
    await exec(["sh", "-ec", "git init -q && git clean -ffdXq"]);
    if (overlay !== undefined) {
      await docker("cp", `${overlay}/.`, `${container}:/workspace/`);
    }
    await docker("cp", sdk.tarball, `${container}:/workspace/tailor-platform-sdk.tgz`);
    await own();
    if (tailor === undefined) {
      await exec(setupCommand());
    } else {
      await exec(shellSteps(INSTALL_STEPS));
      await tailorCli(["login", "--machine-user"]);
      const prune = await tailorCli(
        [
          "workspace",
          "prune",
          "--folder-id",
          tailor.folderId,
          "--name",
          ".*",
          "--older-than",
          STALE_WORKSPACE_AGE,
          "--limit",
          "0",
          "--yes",
          "--json",
        ],
        { allowFailure: true },
      );
      warnOnFailure("prune old workspaces", prune);
      const created = await tailorCli(
        [
          "workspace",
          "create",
          "--name",
          workspaceName(suffix, options.problem),
          "--region",
          WORKSPACE_REGION,
          "--organization-id",
          tailor.organizationId,
          "--folder-id",
          tailor.folderId,
          "--json",
        ],
        { allowFailure: true },
      );
      record.workspaceId = workspaceIdIn(created.stdout);
      if (created.exitCode !== 0 || record.workspaceId === undefined) {
        throw new Error(
          `tailor workspace create exited with ${created.exitCode}\n${outputTail(created)}`,
        );
      }
      workspaceEnv = { ...loginEnv, [WORKSPACE_ENV]: record.workspaceId };
      await asRoot(["install", "-d", "-o", "node", "-g", "node", "-m", "700", HANDOFF_DIR]);
      await docker("cp", path.join(problem, "prepare.sh"), `${container}:/tmp/prepare.sh`);
      await exec(withTimeout(PREPARE_SECONDS, ["sh", "/tmp/prepare.sh"]), workspaceEnv);
      await asRoot(["sh", "-c", `rm -f /tmp/prepare.sh && chown -R root:root ${HANDOFF_DIR}`]);
      await exec(shellSteps(COMMIT_STEPS));
    }

    attemptStartedAt = Date.now();
    let attempt: Output | undefined;
    if (solution === undefined) {
      console.error(`${runId}: solving (up to ${options.maxSeconds}s)`);
      attempt = await exec(
        [
          "sh",
          "-c",
          `exec "$@" > ${OUT_DIR}/stream.jsonl 2> ${OUT_DIR}/stderr.log`,
          "solver",
          ...solverCommand(options),
        ],
        { [TOKEN_ENV]: token, ...workspaceEnv },
        { input: await readFile(path.join(problem, "prompt.md")), allowFailure: true },
      );
    } else {
      console.error(`${runId}: applying ${options.solution}`);
      await docker("cp", `${solution}/.`, `${container}:/workspace/`);
      await own();
      if (await exists(path.join(solution, "solve.sh"))) {
        await exec(["mv", "/workspace/solve.sh", "/tmp/solve.sh"]);
        attempt = await exec(
          withTimeout(options.maxSeconds, [
            "sh",
            "-c",
            `sh /tmp/solve.sh > ${OUT_DIR}/solve.log 2>&1`,
          ]),
          workspaceEnv,
          { allowFailure: true },
        );
      }
    }
    if (attempt !== undefined) {
      record.exitCode = attempt.exitCode;
      record.durationMs = Date.now() - attemptStartedAt;
      record.timedOut = isTimeout({
        exitCode: attempt.exitCode,
        durationMs: record.durationMs,
        maxSeconds: options.maxSeconds,
      });
    }

    warnOnFailure(
      "copy check.sh",
      await run("docker", ["cp", path.join(problem, "check.sh"), `${container}:/tmp/check.sh`], {
        allowFailure: true,
      }),
    );
    if (tailor !== undefined) {
      warnOnFailure(
        `give ${HANDOFF_DIR} back for the check`,
        await asRoot(["chown", "-R", "node:node", HANDOFF_DIR], { allowFailure: true }),
      );
      warnOnFailure(
        "log in before the check",
        await tailorCli(["login", "--machine-user"], { allowFailure: true }),
      );
    }
    const check = await exec(
      withTimeout(CHECK_SECONDS, ["sh", "-c", `sh /tmp/check.sh > ${OUT_DIR}/check.log 2>&1`]),
      workspaceEnv,
      { allowFailure: true },
    );
    record.checkExitCode = check.exitCode;
  } catch (error) {
    record.failure = describeError(error, secrets);
  }

  if (record.workspaceId !== undefined) {
    // Before node_modules is removed: the CLI that deletes the workspace lives there.
    const cleanup = { allowFailure: true, uninterruptible: true };
    try {
      await tailorCli(["login", "--machine-user"], cleanup);
      const deleted = await tailorCli(
        ["workspace", "delete", "--workspace-id", record.workspaceId, "--yes", "--json"],
        cleanup,
      );
      record.workspaceDeleted =
        deleted.exitCode === 0 || outputTail(deleted).includes("WORKSPACE_NOT_FOUND");
      if (!record.workspaceDeleted) {
        warn(
          `could not delete workspace ${record.workspaceId}; a later run with a workspace deletes it once it is ${STALE_WORKSPACE_AGE} old: ${outputTail(deleted)}`,
        );
      }
    } catch (error) {
      record.workspaceDeleted = false;
      warn(`could not delete workspace ${record.workspaceId}: ${describeError(error)}`);
    }
  }

  if (attemptStartedAt !== undefined) {
    try {
      await run("docker", ["exec", container, "rm", "-rf", "/workspace/node_modules"], {
        allowFailure: true,
        uninterruptible: true,
      });
      record.missing = await collectOutput({
        sources: [
          ...(options.solution === undefined ? [{ from: SESSION_DIR, to: "session" }] : []),
          { from: OUT_DIR, to: "out" },
          { from: "/workspace", to: "workspace" },
        ],
        stagingRoot: results,
        target,
        secrets,
        copyOut: (from, to) =>
          run("docker", ["cp", `${container}:${from}`, to], { uninterruptible: true }),
      });
      if (SESSION_DIR in record.missing) record.failure ??= "the session log is missing";
      const stream = await readFile(path.join(target, "out", "stream.jsonl"), "utf8").catch(
        () => "",
      );
      Object.assign(record, summarizeStream(stream));
    } catch (error) {
      record.failure ??= describeError(error, secrets);
    }
  }
  if (snapshot !== undefined) {
    try {
      await rm(snapshot, { recursive: true, force: true });
    } catch (error) {
      warn(`could not remove the snapshot ${snapshot}: ${describeError(error)}`);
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
  for (const [option, dir] of [
    ["--overlay", options.overlay],
    ["--solution", options.solution],
  ] as const) {
    if (dir !== undefined && !(await stat(dir)).isDirectory()) {
      throw new Error(`${option} is not a directory: ${dir}`);
    }
  }
  if (options.solution !== undefined) {
    const runOwned = [];
    for (const name of [".git", "node_modules", "tailor-platform-sdk.tgz"]) {
      if (await exists(path.join(options.solution, name))) runOwned.push(name);
    }
    if (runOwned.length > 0) {
      throw new Error(
        `--solution holds ${runOwned.join(", ")}, which would replace the run's own: ${options.solution}`,
      );
    }
  }
  const token = options.solution === undefined ? await resolveToken(process.env, TOKEN_FILE) : "";
  delete process.env[TOKEN_ENV];
  const tailor = (await exists(path.join(ROOT, "problems", options.problem, "prepare.sh")))
    ? await resolveTailorCredentials(TAILOR_CREDENTIALS_FILE)
    : undefined;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => interrupted.abort());
  }

  const record = await runChallenge(options, { token, tailor, results: RESULTS });
  console.log(path.join(RESULTS, record.runId, "run.json"));
  for (const warning of record.warnings ?? []) console.error(`warning: ${warning}`);
  const timedOut = record.timedOut ? " (timed out)" : "";
  const attempt =
    options.solution === undefined
      ? `solver exit ${record.exitCode}${timedOut}`
      : record.exitCode === undefined
        ? "no solve.sh"
        : `solve.sh exit ${record.exitCode}${timedOut}`;
  const usage =
    options.solution === undefined
      ? `, ${record.turns ?? "?"} turns, $${record.costUsd?.toFixed(2) ?? "?"}`
      : "";
  console.error(
    record.failure === undefined
      ? `${attempt}, check exit ${record.checkExitCode}${usage}`
      : `failed: ${record.failure}`,
  );
  process.exitCode = runExitCode(record);
}

if (import.meta.main) {
  await main();
}
