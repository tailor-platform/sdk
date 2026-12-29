import * as fs from "node:fs";
import * as path from "node:path";
import { durationFromMs, timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { getErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { collectWarnings } from "#/cli/errors/warnings";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import {
  DEPLOY_LOCK_TOKEN,
  DEPLOY_LOCK_TTL_MS,
  deployLock,
  deployLockRpcs,
  heldDeployLock,
} from "#/cli/test-helpers/deploy-lock";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest } from "#/cli/test-helpers/platform-login";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { logger } from "#/cli/ui/logger";
import {
  currentDeployLock,
  type HeldDeployLock,
  stopDeployLocks,
  withDeployLock,
  type WithDeployLockOptions,
} from "./deploy-lock";
import {
  currentDeployLease,
  deadlineAfter,
  type DeployLease,
  writeLeaseDeadline,
} from "./deploy-lock-lease";

const workspaceId = "11111111-2222-4333-8444-555555555555";
const TTL_MS = DEPLOY_LOCK_TTL_MS;

const lockClient = () => mockOperatorClient(deployLockRpcs());

let client: ReturnType<typeof lockClient>;

const lock = <T>(
  run: (lock: HeldDeployLock) => Promise<T>,
  options: Partial<WithDeployLockOptions> = {},
): Promise<T> =>
  withDeployLock(
    { deps: fakeCliDeps({ client }), workspaceId, operation: "deploy", ...options },
    run,
  );

const settled = <T>(promise: Promise<T>) =>
  promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-24T10:03:00Z") });
  platformLoginForTest();
  vi.stubEnv("GITHUB_ACTIONS", undefined);
  client = lockClient();
  return () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  };
});

describe("taking the lock", () => {
  test("runs between one acquisition and its release", async () => {
    const deps = fakeCliDeps({ client });
    const steps: string[] = [];
    client.acquireDeployLock.mockImplementationOnce(async () => {
      steps.push("acquire");
      return { lock: deployLock(), token: DEPLOY_LOCK_TOKEN, ttl: durationFromMs(TTL_MS) };
    });
    client.releaseDeployLock.mockImplementationOnce(async () => {
      steps.push("release");
      return {};
    });

    await expect(
      lock(
        async () => {
          steps.push(`run with ${currentDeployLease()?.token}`);
          return "done";
        },
        { deps },
      ),
    ).resolves.toBe("done");

    const { timeoutMs } = client.acquireDeployLock.mock.calls[0]?.[1] ?? {};
    expect(deps.initOperatorClient.mock.calls).toEqual([
      [expect.any(String), undefined, { pingTimeoutMs: timeoutMs }],
    ]);

    expect(steps).toEqual(["acquire", `run with ${DEPLOY_LOCK_TOKEN}`, "release"]);
    expect(vi.getTimerCount()).toBe(0);
    expect(client.acquireDeployLock.mock.calls[0]?.[0]).toMatchObject({
      workspaceId,
      operation: "deploy",
      description: "",
      waiting: false,
    });
    expect(client.releaseDeployLock.mock.calls[0]?.[0]).toEqual({
      workspaceId,
      token: DEPLOY_LOCK_TOKEN,
    });
  });

  test("describes the lock with the URL of the GitHub Actions run", async () => {
    vi.stubEnv("GITHUB_ACTIONS", "true");
    vi.stubEnv("GITHUB_SERVER_URL", "https://github.com");
    vi.stubEnv("GITHUB_REPOSITORY", "example/app");
    vi.stubEnv("GITHUB_RUN_ID", "42");

    await lock(async () => {});

    expect(client.acquireDeployLock.mock.calls[0]?.[0]).toMatchObject({
      description: "https://github.com/example/app/actions/runs/42",
    });
  });

  test("keeps the token out of the log", async () => {
    using stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);

    await lock(async () => logger.info(`token: ${DEPLOY_LOCK_TOKEN}`));

    expect(stderr.mock.calls.join("")).not.toContain(DEPLOY_LOCK_TOKEN);
    expect(stderr.mock.calls.join("")).toContain("<redacted>");
  });

  test.each([
    { holder: {}, user: "alice@example.com" },
    { holder: { holderEmail: "" }, user: "user-id" },
  ])("fails without running and names the holder $user", async ({ holder, user }) => {
    client.acquireDeployLock.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 5);
      throw heldDeployLock(holder);
    });
    const run = vi.fn();

    await expect(lock(run)).rejects.toMatchObject({
      code: "DEPLOY_LOCK_HELD",
      message: `Workspace ${workspaceId} is locked by ${user} (tailor deploy, since 2026-12-24T10:02:13Z, expires 2026-12-24T10:05:40Z).`,
      context: {
        workspaceId,
        holder: {
          lockId: "lock-id",
          user,
          operation: "deploy",
          acquiredAt: "2026-12-24T10:02:13Z",
          expiresAt: "2026-12-24T10:05:40Z",
        },
      },
    });
    expect(run).not.toHaveBeenCalled();
    expect(client.acquireDeployLock).toHaveBeenCalledOnce();
    expect(client.releaseDeployLock).not.toHaveBeenCalled();
  });

  test("tells how to see the holder on the workspace and profile of the run", async () => {
    platformLoginForTest({ profiles: { staging: { workspaceId } } });
    client.acquireDeployLock.mockRejectedValueOnce(heldDeployLock());

    await expect(lock(vi.fn(), { profile: "staging" })).rejects.toMatchObject({
      next: {
        command: "tailor",
        args: ["workspace", "lock", "get", `--workspace-id=${workspaceId}`, "--profile=staging"],
      },
    });
  });

  test("shows what the holder wrote on one line without control characters", async () => {
    client.acquireDeployLock.mockRejectedValueOnce(
      heldDeployLock({
        operation: "de\u001b[2Jploy",
        description: "https://ci.example\n/run\u0007",
      }),
    );

    await expect(lock(vi.fn())).rejects.toMatchObject({
      message: expect.stringContaining("(tailor deploy, https://ci.example /run, since"),
    });
  });

  test("fails without a holder when the refusal does not carry one", async () => {
    client.acquireDeployLock.mockRejectedValueOnce(new ConnectError("held", Code.Aborted));

    await expect(lock(vi.fn())).rejects.toMatchObject({
      code: "DEPLOY_LOCK_HELD",
      message: `Workspace ${workspaceId} is locked by another run.`,
    });
  });

  test("reports a workspace that does not exist", async () => {
    client.acquireDeployLock.mockRejectedValueOnce(new ConnectError("missing", Code.NotFound));

    await expect(lock(vi.fn())).rejects.toMatchObject({ code: "WORKSPACE_NOT_FOUND" });
  });

  test("passes any other failure on", async () => {
    const denied = new ConnectError("denied", Code.PermissionDenied);
    client.acquireDeployLock.mockRejectedValueOnce(denied);

    await expect(lock(vi.fn())).rejects.toBe(denied);
  });

  test("waits up to the timeout with one request ID, reporting each holder once", async () => {
    client.acquireDeployLock
      .mockRejectedValueOnce(heldDeployLock())
      .mockRejectedValueOnce(heldDeployLock({ expiresAt: timestampFromDate(new Date()) }))
      .mockRejectedValueOnce(heldDeployLock({ lockId: "next", holderEmail: "bob@example.com" }));
    const onWaiting = vi.fn();

    const run = lock(async () => "done", { lockWaitTimeoutMs: 30_000, onWaiting });
    await vi.runAllTimersAsync();

    await expect(run).resolves.toBe("done");
    const requests = client.acquireDeployLock.mock.calls.map(([request]) => request);
    expect(requests.map(({ waiting }) => waiting)).toEqual([false, true, true, true]);
    expect(new Set(requests.map(({ requestId }) => requestId)).size).toBe(1);
    expect(onWaiting.mock.calls.map(([holder]) => holder.user)).toEqual([
      "alice@example.com",
      "bob@example.com",
    ]);
  });

  test.each([
    ...[Code.DeadlineExceeded, Code.Unavailable, Code.ResourceExhausted, Code.Internal].map(
      (code) => new ConnectError("no answer", code),
    ),
    Object.assign(new Error("connection closed"), { code: "ECONNRESET" }),
  ])("goes on waiting after an attempt that failed with %s", async (failure) => {
    client.acquireDeployLock.mockRejectedValueOnce(heldDeployLock()).mockRejectedValueOnce(failure);

    const run = lock(async () => "done", { lockWaitTimeoutMs: 30_000 });
    await vi.runAllTimersAsync();

    await expect(run).resolves.toBe("done");
    const ids = client.acquireDeployLock.mock.calls.map(([{ requestId }]) => requestId);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(1);
  });

  test("warns once each time the Platform stops answering during a wait", async () => {
    using _logger = silenceLogger("warn", "log", "debug");
    const down = new ConnectError("down", Code.Unavailable);
    client.acquireDeployLock
      .mockRejectedValueOnce(down)
      .mockRejectedValueOnce(down)
      .mockRejectedValueOnce(heldDeployLock())
      .mockRejectedValueOnce(down);

    const run = collectWarnings(() => lock(async () => "done", { lockWaitTimeoutMs: 89_600 }));
    await vi.runAllTimersAsync();

    await expect(run).resolves.toMatchObject({
      value: "done",
      warnings: [
        {
          type: "deployLockRequestFailed",
          message: `Could not ask for the deploy lock of workspace ${workspaceId}. Trying again for up to 90 seconds. Reason: ${down.message}`,
          context: { workspaceId, error: down.message },
        },
        { type: "deployLockRequestFailed" },
      ],
    });
    expect(logger.debug).toHaveBeenCalledExactlyOnceWith(
      `Could not ask for the deploy lock: ${down.message}`,
    );
  });

  test("fails with what the last attempt failed with once the timeout passed", async () => {
    const down = new ConnectError("down", Code.Unavailable);
    client.acquireDeployLock.mockRejectedValue(down);

    const run = settled(lock(vi.fn(), { lockWaitTimeoutMs: 3_000 }));
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(run).resolves.toEqual({ error: down });
    expect(getErrorDiagnostics(down).suggestion).toContain("ends by itself within about a minute");
    expect(client.acquireDeployLock).toHaveBeenCalledTimes(3);
  });

  test.each([Number.NaN, -1])("refuses to wait %d milliseconds", async (lockWaitTimeoutMs) => {
    await expect(lock(vi.fn(), { lockWaitTimeoutMs })).rejects.toMatchObject({
      code: "OPTIONS_INVALID",
      context: { issues: [expect.objectContaining({ path: ["lockWaitTimeout"] })] },
    });
    expect(client.acquireDeployLock).not.toHaveBeenCalled();
  });

  test("fails once the timeout passed, after a last attempt at its end", async () => {
    client.acquireDeployLock.mockRejectedValue(heldDeployLock());
    const started = Date.now();

    const run = settled(lock(vi.fn(), { lockWaitTimeoutMs: 3_000 }));
    const waited = run.then(() => Date.now() - started);
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(run).resolves.toMatchObject({ error: { code: "DEPLOY_LOCK_HELD" } });
    await expect(waited).resolves.toBe(3_000);
    expect(client.acquireDeployLock).toHaveBeenCalledTimes(3);
  });

  test.each([
    { attempt: "was refused", failure: () => heldDeployLock() },
    { attempt: "got no answer", failure: () => new ConnectError("down", Code.Unavailable) },
  ])("stops waiting when the signal aborts after an attempt $attempt", async ({ failure }) => {
    client.acquireDeployLock.mockRejectedValue(failure());
    const controller = new AbortController();

    const run = settled(
      lock(vi.fn(), { lockWaitTimeoutMs: 30_000, signal: controller.signal, onWaiting: vi.fn() }),
    );
    await vi.advanceTimersByTimeAsync(500);
    controller.abort("stopped");

    await expect(run).resolves.toEqual({ error: "stopped" });
    expect(client.acquireDeployLock).toHaveBeenCalledOnce();
  });

  test("fails with the signal's reason when it aborted before the lock was refused", async () => {
    const controller = new AbortController();
    client.acquireDeployLock.mockImplementationOnce(async () => {
      controller.abort("stopped");
      throw heldDeployLock();
    });

    await expect(lock(vi.fn(), { signal: controller.signal })).rejects.toBe("stopped");
  });

  test("releases a lock granted after the signal aborted", async () => {
    const controller = new AbortController();
    client.acquireDeployLock.mockImplementationOnce(async () => {
      controller.abort("stopped");
      return { lock: deployLock(), token: DEPLOY_LOCK_TOKEN, ttl: durationFromMs(TTL_MS) };
    });
    const run = vi.fn();

    await expect(lock(run, { signal: controller.signal })).rejects.toBe("stopped");
    expect(run).not.toHaveBeenCalled();
    expect(client.releaseDeployLock).toHaveBeenCalledOnce();
  });
});

describe("keeping the lock", () => {
  const runFor = (ms: number) => async (lock: HeldDeployLock) => {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      lock.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    return "done";
  };

  test("renews every third of the time the lock lives", async () => {
    const run = lock(runFor(65_000));
    await vi.advanceTimersByTimeAsync(65_000);

    await expect(run).resolves.toBe("done");
    expect(client.renewDeployLock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.renewDeployLock).toHaveBeenCalledTimes(3);
  });

  test("renews by the time the last renewal gave", async () => {
    client.renewDeployLock.mockResolvedValueOnce({ ttl: durationFromMs(30_000) });

    const run = lock(runFor(35_000));
    await vi.advanceTimersByTimeAsync(35_000);
    await run;

    expect(client.renewDeployLock).toHaveBeenCalledTimes(2);
  });

  test.each([
    { outcome: "granted", answer: async () => ({ ttl: durationFromMs(TTL_MS) }) },
    {
      outcome: "refused",
      answer: async () => {
        throw new ConnectError("down", Code.Unavailable);
      },
    },
  ])("stops renewing when the run ended before a renewal was $outcome", async ({ answer }) => {
    const answered = Promise.withResolvers<void>();
    client.renewDeployLock.mockImplementationOnce(async () => {
      await answered.promise;
      return await answer();
    });
    const run = lock(runFor(21_000));
    await vi.advanceTimersByTimeAsync(21_000);
    await run;

    answered.resolve();
    await vi.advanceTimersByTimeAsync(TTL_MS);

    expect(client.renewDeployLock).toHaveBeenCalledOnce();
  });

  test("goes on when renewals fail for less than the time the lock lives", async () => {
    const down = new ConnectError("down", Code.Unavailable);
    client.renewDeployLock.mockImplementation(async () => {
      if (Date.now() < Date.parse("2026-12-24T10:03:50Z")) throw down;
      return { ttl: durationFromMs(TTL_MS) };
    });

    const run = lock(runFor(100_000));
    await vi.advanceTimersByTimeAsync(100_000);

    await expect(run).resolves.toBe("done");
  });

  test("is lost once renewals failed for as long as the lock lives", async () => {
    client.renewDeployLock.mockRejectedValue(new ConnectError("down", Code.Unavailable));
    const started = Date.now();
    let stoppedAfter = 0;

    const run = settled(
      lock(async (lock) => {
        await runFor(100_000)(lock);
        stoppedAfter = Date.now() - started;
      }),
    );
    await vi.advanceTimersByTimeAsync(100_000);

    await expect(run).resolves.toMatchObject({ error: { code: "DEPLOY_LOCK_LOST" } });
    expect(stoppedAfter).toBe(TTL_MS);
    expect(client.releaseDeployLock).not.toHaveBeenCalled();
  });

  test("is lost when the wall clock passed its end while the monotonic clock stood still", async () => {
    const refused = await lock(async () => {
      vi.setSystemTime(Date.now() + TTL_MS);
      currentDeployLease()?.assertWritable();
    }).catch((error: unknown) => error);

    expect(refused).toMatchObject({ code: "DEPLOY_LOCK_LOST" });
  });

  test("reports what the run failed with after the lock was lost", async () => {
    client.renewDeployLock.mockRejectedValueOnce(new ConnectError("no match", Code.Aborted));

    const run = settled(
      lock(async (lock) => {
        await runFor(100_000)(lock);
        expect(() => currentDeployLease()?.assertWritable()).toThrow("Lost the deploy lock");
        throw new Error("tables stay in maintenance mode");
      }),
    );
    await vi.advanceTimersByTimeAsync(TTL_MS);

    await expect(run).resolves.toMatchObject({
      error: {
        code: "DEPLOY_LOCK_LOST",
        details: "tables stay in maintenance mode",
        context: { workspaceId, error: { message: "tables stay in maintenance mode" } },
      },
    });
    expect(client.renewDeployLock).toHaveBeenCalledOnce();
  });

  test("releases only after the writes in flight are answered, and renews until then", async () => {
    const run = lock(async () => {
      const answered = currentDeployLease()?.startWrite();
      setTimeout(() => answered?.(), 30_000);
    });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(client.releaseDeployLock).not.toHaveBeenCalled();
    expect(client.renewDeployLock).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(1_000);
    await run;
    expect(client.releaseDeployLock).toHaveBeenCalledOnce();
  });

  test("leaves the lock to run out when a write stays unanswered", async () => {
    const run = collectWarnings(() =>
      lock(async () => {
        currentDeployLease()?.startWrite();
      }),
    );
    await vi.advanceTimersByTimeAsync(TTL_MS);

    await expect(run).resolves.toMatchObject({ warnings: [{ type: "deployLockNotReleased" }] });
    expect(client.releaseDeployLock).not.toHaveBeenCalled();
    const renewals = client.renewDeployLock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(TTL_MS);
    expect(client.renewDeployLock).toHaveBeenCalledTimes(renewals);
  });

  test("warns when the release fails", async () => {
    client.releaseDeployLock.mockRejectedValueOnce(new ConnectError("down", Code.Unavailable));

    await expect(collectWarnings(() => lock(async () => "done"))).resolves.toMatchObject({
      value: "done",
      warnings: [
        {
          type: "deployLockNotReleased",
          suggestion: expect.stringContaining("within 60 seconds"),
          context: { workspaceId },
        },
      ],
    });
  });

  test("refuses writes once the run ended", async () => {
    const lease = await lock(async () => currentDeployLease());

    expect(() => lease?.assertWritable()).toThrow("after the deploy lock was released");
  });
});

describe("stopping", () => {
  test("refuses writes, waits for the run, and releases before it returns", async () => {
    const steps: string[] = [];
    client.releaseDeployLock.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      steps.push("released");
      return {};
    });
    const reason = new Error("interrupted");
    const started = Promise.withResolvers<void>();
    const run = settled(
      lock(async ({ signal }) => {
        currentDeployLease()?.startWrite()();
        started.resolve();
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
        expect(signal.reason).toBe(reason);
        expect(() => currentDeployLease()?.assertWritable()).toThrow(reason);
        steps.push("run settled");
        throw reason;
      }),
    );
    void run.then(() => steps.push("run returned"));
    await started.promise;

    const stopped = stopDeployLocks(reason).then(() => steps.push("stopped"));
    await vi.advanceTimersByTimeAsync(1_000);
    await stopped;

    expect(steps[0]).toBe("run settled");
    expect(steps[1]).toBe("released");
    expect(steps.slice(2).toSorted()).toEqual(["run returned", "stopped"]);
    await expect(run).resolves.toEqual({ error: reason });
    expect(client.releaseDeployLock).toHaveBeenCalledOnce();
  });

  test("does not wait for a run that wrote nothing", async () => {
    const started = Promise.withResolvers<DeployLease | undefined>();
    void lock(async () => {
      started.resolve(currentDeployLease());
      await new Promise(() => {});
    });
    const lease = await started.promise;
    const reason = new Error("interrupted");

    await stopDeployLocks(reason);

    expect(client.releaseDeployLock).toHaveBeenCalledOnce();
    expect(() => lease?.assertWritable()).toThrow(reason);
  });

  test("gives a run that wrote a limited time to settle", async () => {
    const started = Promise.withResolvers<void>();
    void lock(async () => {
      currentDeployLease()?.startWrite()();
      started.resolve();
      await new Promise(() => {});
    });
    await started.promise;

    const stopped = stopDeployLocks(new Error("interrupted"));
    await vi.advanceTimersByTimeAsync(5_900);
    expect(client.releaseDeployLock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    await stopped;

    expect(client.releaseDeployLock).toHaveBeenCalledOnce();
  });

  test("releases a lock granted while it stops", async () => {
    const granted = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    client.acquireDeployLock.mockImplementationOnce(async () => {
      asked.resolve();
      await granted.promise;
      return { lock: deployLock(), token: DEPLOY_LOCK_TOKEN, ttl: durationFromMs(TTL_MS) };
    });
    const body = vi.fn();
    const reason = new Error("interrupted");
    const run = settled(lock(body));
    await asked.promise;

    const stopped = stopDeployLocks(reason);
    granted.resolve();
    await stopped;

    expect(client.releaseDeployLock).toHaveBeenCalledOnce();
    await expect(run).resolves.toEqual({ error: reason });
    expect(body).not.toHaveBeenCalled();
  });
});

describe("sharing the lock", () => {
  test("is taken again by a run inside it only for another workspace", async () => {
    await lock(async (outer) => {
      await lock(async (inner) => expect(inner).toBe(outer));
      expect(client.acquireDeployLock).toHaveBeenCalledOnce();
      expect(client.releaseDeployLock).not.toHaveBeenCalled();
      await lock(async () => {}, { workspaceId: "99999999-2222-4333-8444-555555555555" });
    });

    expect(client.acquireDeployLock).toHaveBeenCalledTimes(2);
    expect(client.releaseDeployLock).toHaveBeenCalledTimes(2);
  });

  test("passes to a command through a file that follows the renewals and goes with the lock", async () => {
    let file = "";
    const deadline = () => JSON.parse(fs.readFileSync(file, "utf8")).wallMs - Date.now();

    const run = lock(async (lock) => {
      const value = lock.environment().TAILOR_DEPLOY_LOCK;
      expect(value).toMatch(`${workspaceId}:${DEPLOY_LOCK_TOKEN}:`);
      expect(lock.environment().TAILOR_DEPLOY_LOCK).toBe(value);
      file = value.slice(`${workspaceId}:${DEPLOY_LOCK_TOKEN}:`.length);
      expect(deadline()).toBe(TTL_MS);
      await new Promise((resolve) => setTimeout(resolve, 25_000));
      expect(deadline()).toBe(TTL_MS - 5_000);
    });
    await vi.advanceTimersByTimeAsync(25_000);
    await run;

    expect(fs.existsSync(file)).toBe(false);
  });

  test("is released although the file for the commands cannot be removed", async () => {
    let dir = "";

    await lock(async (lock) => {
      const { TAILOR_DEPLOY_LOCK } = lock.environment();
      dir = path.dirname(TAILOR_DEPLOY_LOCK.slice(`${workspaceId}:${DEPLOY_LOCK_TOKEN}:`.length));
      fs.chmodSync(dir, 0o500);
    });
    fs.chmodSync(dir, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });

    expect(client.releaseDeployLock).toHaveBeenCalledOnce();
  });

  test("is kept out of the log of a command that inherits it", async () => {
    using stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    vi.stubEnv("TAILOR_DEPLOY_LOCK", `${workspaceId}:PARENT-SECRET:/deadline.json`);

    await lock(async () => logger.info("token: PARENT-SECRET"));

    expect(stderr.mock.calls.join("")).toContain("<redacted>");
  });

  test("is not taken by a command that inherits it", async () => {
    const file = `${platformLoginForTest()}/deadline.json`;
    writeLeaseDeadline(file, deadlineAfter(TTL_MS));
    vi.stubEnv("TAILOR_DEPLOY_LOCK", `${workspaceId}:PARENT:${file}`);

    await lock(async (lock) => {
      expect(currentDeployLease()?.token).toBe("PARENT");
      expect(currentDeployLock()).toBe(lock);
      expect(lock.environment()).toEqual({
        TAILOR_DEPLOY_LOCK: `${workspaceId}:PARENT:${file}`,
      });
    });

    expect(client.acquireDeployLock).not.toHaveBeenCalled();
    expect(client.releaseDeployLock).not.toHaveBeenCalled();
    expect(fs.existsSync(file)).toBe(true);
  });

  test("is not given to another run of the process through the environment", async () => {
    await lock(async (lock) => {
      vi.stubEnv("TAILOR_DEPLOY_LOCK", lock.environment().TAILOR_DEPLOY_LOCK);
    });

    await lock(async () => {});

    expect(client.acquireDeployLock).toHaveBeenCalledTimes(2);
  });

  test("stops a command that inherits it like one that took it", async () => {
    const file = `${platformLoginForTest()}/deadline.json`;
    writeLeaseDeadline(file, deadlineAfter(TTL_MS));
    vi.stubEnv("TAILOR_DEPLOY_LOCK", `${workspaceId}:PARENT:${file}`);
    const steps: string[] = [];
    const started = Promise.withResolvers<DeployLease | undefined>();
    const run = settled(
      lock(async ({ signal }) => {
        const lease = currentDeployLease();
        lease?.startWrite()();
        started.resolve(lease);
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        steps.push("run settled");
      }),
    );
    const lease = await started.promise;
    const reason = new Error("interrupted");

    const stopped = stopDeployLocks(reason).then(() => steps.push("stopped"));
    await vi.advanceTimersByTimeAsync(1_000);
    await stopped;
    await run;

    expect(steps).toEqual(["run settled", "stopped"]);
    expect(() => lease?.assertWritable()).toThrow(reason);
  });

  test("reports the loss of an inherited lock", async () => {
    const file = `${platformLoginForTest()}/missing.json`;
    vi.stubEnv("TAILOR_DEPLOY_LOCK", `${workspaceId}:PARENT:${file}`);

    await expect(
      lock(async () => {
        try {
          currentDeployLease()?.assertWritable();
        } catch (error) {
          throw ConnectError.from(error);
        }
      }),
    ).rejects.toMatchObject({ code: "DEPLOY_LOCK_LOST" });
  });
});

describe("taking a lost lock back", () => {
  test("runs under a new lease with the run's request ID and releases it, and the loss stays", async () => {
    client.renewDeployLock.mockRejectedValueOnce(new ConnectError("no match", Code.Aborted));
    const seen: unknown[] = [];

    const run = settled(
      lock(async (lock) => {
        await new Promise((resolve) => lock.signal.addEventListener("abort", resolve));
        client.acquireDeployLock.mockResolvedValueOnce({
          lock: deployLock(),
          token: "AGAIN",
          ttl: durationFromMs(TTL_MS),
        });
        const taken = await lock.takeBack(async () => {
          currentDeployLease()?.assertWritable();
          seen.push(currentDeployLease()?.token);
          return "restored";
        });
        seen.push(taken);
        currentDeployLease()?.assertWritable();
        seen.push("still writable");
      }),
    );
    await vi.advanceTimersByTimeAsync(20_000);

    await expect(run).resolves.toMatchObject({ error: { code: "DEPLOY_LOCK_LOST" } });
    expect(seen).toEqual(["AGAIN", { taken: true, value: "restored" }]);
    const [first, second] = client.acquireDeployLock.mock.calls.map(([request]) => request);
    expect(second?.requestId).toBe(first?.requestId);
    expect(client.releaseDeployLock.mock.calls.map(([request]) => request.token)).toEqual([
      "AGAIN",
    ]);
  });

  test("does not happen once the run was stopped", async () => {
    client.renewDeployLock.mockRejectedValueOnce(new ConnectError("no match", Code.Aborted));
    const body = vi.fn();
    const taken = Promise.withResolvers<unknown>();

    void settled(
      lock(async (lock) => {
        await new Promise((resolve) => lock.signal.addEventListener("abort", resolve));
        await stopDeployLocks(new Error("interrupted"));
        taken.resolve(await lock.takeBack(body));
      }),
    );
    await vi.advanceTimersByTimeAsync(20_000);

    await expect(taken.promise).resolves.toMatchObject({ taken: false });
    expect(body).not.toHaveBeenCalled();
    expect(client.acquireDeployLock).toHaveBeenCalledOnce();
  });
});
