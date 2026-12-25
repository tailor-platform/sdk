import { spawn, spawnSync } from "node:child_process";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { create, toBinary } from "@bufbuild/protobuf";
import { durationFromMs } from "@bufbuild/protobuf/wkt";
import { AcquireDeployLockResponseSchema } from "@tailor-platform/tailor-proto/deploy_lock_pb";
import { describe, expect, onTestFinished, test } from "vitest";
import { startFakePlatform } from "#/cli/test-helpers/fake-platform";
import { tempPlatformConfigDirForTest } from "#/cli/test-helpers/platform-config-dir";
import { tsHookPreamble } from "#/cli/test-helpers/ts-hook-child";
import { untilInterrupted } from "./deploy-lock-command";

const ptyScript = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../test-helpers/pty-session.py",
);
const posix = process.platform !== "win32";
const hasPython = posix && spawnSync("python3", ["-V"]).status === 0;

const commandScript = (body: string) => `${tsHookPreamble()}
  const { runMain } = await import("@politty/zod");
  const { z } = await import("zod");
  const { defineAppCommand } = await import("#/cli/args/command");
  const { deployLockArgs } = await import("#/cli/args/args");
  const { defaultCliDeps, cliDeps } = await import("#/cli/platform/deps");
  const { untilInterrupted, withCommandDeployLock } = await import("#/cli/platform/deploy-lock-command");
  const { prompt } = await import("#/cli/ui/prompt");
  const { logger } = await import("#/cli/ui/logger");
  const { initCrashReporting } = await import("#/cli/crashreport/index");
  initCrashReporting();
  await runMain(
    defineAppCommand({
      name: "locked",
      gracefulShutdown: true,
      args: z.strictObject({ ...deployLockArgs }),
      run: (args) =>
        untilInterrupted(args, () =>
          withCommandDeployLock(args, { workspaceId: "ws", operation: "locked" }, async (lock) => {
            const client = await cliDeps(args).initOperatorClient("token");
            ${body}
          }),
        ),
    }),
    {
      deps: defaultCliDeps,
      cleanup: ({ error }) => {
        if (error) logger.error(error.message);
      },
    },
  );
`;

async function fakePlatform(answer?: (method: string) => Promise<void> | undefined) {
  const acquired = toBinary(
    AcquireDeployLockResponseSchema,
    create(AcquireDeployLockResponseSchema, { token: "TOKEN", ttl: durationFromMs(60_000) }),
  );
  const platform = await startFakePlatform({
    answer: (method) =>
      method === "AcquireDeployLock" ? Promise.resolve(acquired) : answer?.(method),
  });
  onTestFinished(platform.close);
  return platform;
}

const childEnv = (url: string) => ({
  ...process.env,
  NODE_NO_WARNINGS: "1",
  XDG_CONFIG_HOME: tempPlatformConfigDirForTest(),
  TAILOR_PLATFORM_URL: url,
  TAILOR_PLATFORM_TOKEN: "token",
});

type Ended = { code: number | null; signal: NodeJS.Signals | null; output: string };

function runCommand(
  url: string,
  body: string,
  onReady: (kill: (signal: NodeJS.Signals) => void, closeOutput: () => void) => void,
): Promise<Ended> {
  const child = spawn(process.execPath, ["--input-type=module", "-e", commandScript(body)], {
    env: childEnv(url),
    stdio: ["ignore", "pipe", "pipe"],
  });
  onTestFinished(() => void child.kill("SIGKILL"));
  let output = "";
  let ready = false;
  const read = (chunk: Buffer) => {
    output += chunk.toString();
    if (ready || !output.includes("READY")) return;
    ready = true;
    onReady(
      (signal) => child.kill(signal),
      () => {
        child.stdout.destroy();
        child.stderr.destroy();
      },
    );
  };
  child.stdout.on("data", read);
  child.stderr.on("data", read);
  return new Promise((resolve) =>
    child.once("close", (code, signal) => resolve({ code, signal, output })),
  );
}

async function runInTerminal(
  url: string,
  body: string,
  waitFor: string,
  input: string,
): Promise<Pick<Ended, "code" | "output">> {
  const { TAILOR_PLATFORM_URL, TAILOR_PLATFORM_TOKEN, ...env } = childEnv(url);
  const settings = `Object.assign(process.env, ${JSON.stringify({ TAILOR_PLATFORM_URL, TAILOR_PLATFORM_TOKEN })});`;
  const command = [process.execPath, "--input-type=module", "-e", settings + commandScript(body)];
  const child = spawn("python3", ["-I", ptyScript, waitFor, input, "30", ...command], {
    env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  let printed = "";
  child.stdout.on("data", (chunk: Buffer) => (printed += chunk.toString()));
  await new Promise((resolve) => child.once("close", resolve));
  const [code, ...output] = printed.split("\n");
  return { code: Number(code), output: output.join("\n") };
}

const waitForever = `console.log("READY"); await new Promise((r) => setTimeout(r, 60_000));`;
const writeOnce = `
  const write = client.createWorkspace({});
  setTimeout(() => console.log("READY"), 300);
  await write;
  await client.deleteWorkspace({});
`;

test.each([
  { how: "returned", finish: () => "done" },
  {
    how: "failed",
    finish: () => {
      throw new Error("other");
    },
  },
])("a command that $how after it was interrupted ends as interrupted", async ({ finish }) => {
  const controller = new AbortController();

  const ended = untilInterrupted({ $signal: controller.signal }, async () => {
    controller.abort();
    return finish();
  });

  await expect(ended).rejects.toThrow("Process interrupted");
});

test("a command interrupted before it started ends as interrupted", async () => {
  await expect(
    untilInterrupted({ $signal: AbortSignal.abort() }, () => new Promise(() => {})),
  ).rejects.toThrow("Process interrupted");
});

describe.skipIf(!posix)("an interrupted command", () => {
  test.each(["SIGTERM", "SIGHUP"] as const)(
    "releases the lock before it exits on %s",
    async (signal) => {
      const platform = await fakePlatform();

      const { code, output } = await runCommand(platform.url, waitForever, (kill) => kill(signal));

      expect(platform.received).toEqual(["AcquireDeployLock", "ReleaseDeployLock"]);
      expect(output).toContain("Process interrupted");
      expect(code).toBe(1);
    },
    60_000,
  );

  test("releases the lock only after the write in flight is answered, and sends no other", async () => {
    const answered = Promise.withResolvers<void>();
    const platform = await fakePlatform((method) =>
      method === "CreateWorkspace" ? answered.promise : undefined,
    );

    const ended = runCommand(platform.url, writeOnce, (kill) => {
      kill("SIGINT");
      setTimeout(() => {
        expect(platform.received).not.toContain("ReleaseDeployLock");
        answered.resolve();
      }, 1_500);
    });

    await expect(ended).resolves.toMatchObject({
      code: 1,
      output: expect.stringContaining("releasing the deploy lock"),
    });
    expect(platform.received).toEqual([
      "AcquireDeployLock",
      "CreateWorkspace",
      "ReleaseDeployLock",
    ]);
  }, 60_000);

  test("releases the lock although nothing reads its output any more", async () => {
    const platform = await fakePlatform((method) =>
      method === "CreateWorkspace" ? sleep(2_500) : undefined,
    );

    const { code } = await runCommand(platform.url, writeOnce, (kill, closeOutput) => {
      closeOutput();
      kill("SIGINT");
    });

    expect(platform.received).toEqual([
      "AcquireDeployLock",
      "CreateWorkspace",
      "ReleaseDeployLock",
    ]);
    expect(code).toBe(1);
  }, 60_000);

  test("exits at once on a second signal", async () => {
    const platform = await fakePlatform((method) =>
      method === "CreateWorkspace" ? new Promise(() => {}) : undefined,
    );

    const { code } = await runCommand(platform.url, writeOnce, (kill) => {
      kill("SIGINT");
      setTimeout(() => kill("SIGINT"), 300);
    });

    expect(code).toBe(1);
    expect(platform.received).not.toContain("ReleaseDeployLock");
  }, 60_000);
});

describe.skipIf(!hasPython)("in a terminal", () => {
  test("Ctrl-C at a prompt releases the lock and exits with 130", async () => {
    const platform = await fakePlatform();

    const { code, output } = await runInTerminal(
      platform.url,
      `await prompt.confirm({ message: "PROMPT>" });`,
      "PROMPT>",
      "03",
    );

    expect(code).toBe(130);
    expect(output).not.toContain("Process interrupted");
    expect(platform.received).toEqual(["AcquireDeployLock", "ReleaseDeployLock"]);
  }, 60_000);

  test("closing it releases the lock once the write in flight is answered", async () => {
    const platform = await fakePlatform((method) =>
      method === "CreateWorkspace" ? sleep(2_500) : undefined,
    );

    const { code } = await runInTerminal(platform.url, writeOnce, "READY", "close");

    expect(platform.received).toEqual([
      "AcquireDeployLock",
      "CreateWorkspace",
      "ReleaseDeployLock",
    ]);
    expect(code).toBe(1);
  }, 60_000);

  test("a failed read at a prompt releases the lock", async () => {
    const platform = await fakePlatform();

    await runInTerminal(
      platform.url,
      `
        setTimeout(() => process.stdin.destroy(new Error("read EIO")), 500);
        await prompt.confirm({ message: "PROMPT>" });
      `,
      "never printed",
      "",
    );

    expect(platform.received).toEqual(["AcquireDeployLock", "ReleaseDeployLock"]);
  }, 60_000);

  test("closing it at a prompt releases the lock", async () => {
    const platform = await fakePlatform();

    await runInTerminal(
      platform.url,
      `await prompt.confirm({ message: "PROMPT>" });`,
      "PROMPT>",
      "close",
    );

    expect(platform.received).toEqual(["AcquireDeployLock", "ReleaseDeployLock"]);
  }, 60_000);
});
