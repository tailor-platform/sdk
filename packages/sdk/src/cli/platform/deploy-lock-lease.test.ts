import * as fs from "node:fs";
import { create, toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import { DeployLockSchema } from "@tailor-platform/tailor-proto/deploy_lock_resource_pb";
import { UploadFileResponseSchema } from "@tailor-platform/tailor-proto/staticwebsite_pb";
import * as path from "pathe";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { CLIError, isCLIError } from "#/cli/errors/errors";
import { type FakePlatform, startFakePlatform, startRelay } from "#/cli/test-helpers/fake-platform";
import { initOperatorClient, isRequestFailure, type OperatorClient } from "./client";
import {
  createDeployLease,
  deadlineAfter,
  type DeployLease,
  deployLockLostError,
  isDeployLockLost,
  markDeployLockTokenIssued,
  msUntil,
  runWithDeployLease,
  writeLeaseDeadline,
} from "./deploy-lock-lease";

const workspaceId = "11111111-2222-4333-8444-555555555555";
const otherWorkspaceId = "99999999-2222-4333-8444-555555555555";
const TOKEN_HEADER = "tailor-deploy-lock-token";

let platform: FakePlatform;
let client: OperatorClient;
let answer: (method: string) => Promise<Uint8Array | void> | undefined;

beforeAll(async () => {
  platform = await startFakePlatform({ answer: (method) => answer(method) });
  client = await initOperatorClient("lease-token", { platformUrl: platform.url });
});

afterAll(async () => {
  await platform.close();
});

beforeEach(() => {
  platform.received.length = 0;
  platform.requests.length = 0;
  answer = () => undefined;
});

const lease = (remainingMs: () => number = () => 60_000): DeployLease =>
  createDeployLease({ workspaceId, token: "TOKEN", remainingMs });

const tokensSent = () => platform.requests.map(({ headers }) => headers[TOKEN_HEADER]);

async function* upload() {
  yield {
    payload: {
      case: "initialMetadata" as const,
      value: { workspaceId, deploymentId: "d", filePath: "index.html", contentType: "text/html" },
    },
  };
}

async function refusal(request: Promise<unknown>): Promise<unknown> {
  const error = await request.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  return error instanceof ConnectError ? error.cause : error;
}

test.each(["wallMs", "monotonicMs"] as const)(
  "a deadline is over once either clock passed it: %s",
  (clock) => {
    expect(msUntil({ ...deadlineAfter(60_000), [clock]: deadlineAfter(-1)[clock] })).toBeLessThan(
      0,
    );
  },
);

test.each([
  { error: deployLockLostError(workspaceId), lost: true },
  { error: ConnectError.from(deployLockLostError(workspaceId)), lost: true },
  { error: CLIError({ code: "DEPLOY_LOCK_HELD", message: "held" }), lost: false },
  { error: "lost", lost: false },
])("$error counts as a lost lock: $lost", ({ error, lost }) => {
  expect(isDeployLockLost(error)).toBe(lost);
});

describe("requests sent while a deploy lock is held", () => {
  test("carry the token when they write", async () => {
    answer = async (method) =>
      method === "UploadFile"
        ? toBinary(UploadFileResponseSchema, create(UploadFileResponseSchema))
        : undefined;

    await runWithDeployLease(lease(), async () => {
      await client.deleteWorkspace({ workspaceId });
      await client.setMetadata({ trn: `trn:v1:workspace:${workspaceId}:tailordb:db` });
      await client.uploadFile(upload());
    });

    expect(platform.received).toEqual(["DeleteWorkspace", "SetMetadata", "UploadFile"]);
    expect(tokensSent()).toEqual(["TOKEN", "TOKEN", "TOKEN"]);
  });

  test("carry no token when they read, manage the lock, or name another workspace", async () => {
    await runWithDeployLease(lease(), async () => {
      await client.getWorkspace({ workspaceId });
      await client.renewDeployLock({ workspaceId, token: "TOKEN" });
      await client.deleteWorkspace({ workspaceId: otherWorkspaceId });
      await client.setMetadata({ trn: `trn:v1:workspace:${otherWorkspaceId}` });
    });
    await client.deleteWorkspace({ workspaceId });

    expect(tokensSent()).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  test("are refused once the lease ran out, and only when they write", async () => {
    const error = await runWithDeployLease(
      lease(() => 0),
      async () => {
        await client.getWorkspace({ workspaceId });
        return await client.deleteWorkspace({ workspaceId }).catch((reason: unknown) => reason);
      },
    );

    expect(platform.received).toEqual(["GetWorkspace"]);
    expect(isRequestFailure(error)).toBe(false);
    expect((error as Error).cause).toSatisfy(isCLIError);
    expect((error as Error).cause).toMatchObject({ code: "DEPLOY_LOCK_LOST" });
  });

  test("are refused when the lease runs out while they wait for a request slot", async () => {
    vi.stubEnv("TAILOR_APPLY_CONCURRENCY", "1");
    const narrow = await initOperatorClient("lease-slot", { platformUrl: platform.url });
    vi.unstubAllEnvs();
    let remaining = 60_000;
    answer = async (method) => {
      if (method === "GetWorkspace") remaining = 0;
    };

    const refused = await runWithDeployLease(
      lease(() => remaining),
      async () => {
        const read = narrow.getWorkspace({ workspaceId });
        const write = refusal(narrow.deleteWorkspace({ workspaceId }));
        await read;
        return await write;
      },
    );

    expect(refused).toMatchObject({ code: "DEPLOY_LOCK_LOST" });
    expect(platform.received).toEqual(["GetWorkspace"]);
  });

  test("are refused when the lease runs out while their idle connection proves dead", async () => {
    await using relay = await startRelay(platform.url);
    const idle = await initOperatorClient(
      "lease-idle",
      { platformUrl: relay.url },
      { pingTimeoutMs: 100 },
    );
    await idle.getWorkspace({ workspaceId });
    await relay.silenceIdle();
    let remaining = 60_000;
    setTimeout(() => {
      remaining = 0;
    }, 50);
    const held = lease(() => remaining);

    const refused = await runWithDeployLease(held, async () =>
      refusal(idle.deleteWorkspace({ workspaceId })),
    );

    expect(refused).toMatchObject({ code: "DEPLOY_LOCK_LOST" });
    expect(platform.received).toEqual(["GetWorkspace"]);
    expect(held.wrote()).toBe(false);
  });

  test("keep the lease waiting until they are answered", async () => {
    const unary = Promise.withResolvers<void>();
    const stream = Promise.withResolvers<void>();
    const arrived = {
      DeleteWorkspace: Promise.withResolvers<void>(),
      UploadFile: Promise.withResolvers<void>(),
    };
    answer = async (method) => {
      if (method === "DeleteWorkspace" || method === "UploadFile") arrived[method].resolve();
      await (method === "UploadFile" ? stream.promise : unary.promise);
    };
    const held = lease();
    held.startWrite()();
    let idle = false;

    const writes = runWithDeployLease(held, async () => {
      await Promise.all([client.deleteWorkspace({ workspaceId }), client.uploadFile(upload())]);
    });
    await Promise.all([arrived.DeleteWorkspace.promise, arrived.UploadFile.promise]);
    const waited = held.writesSettled().then(() => {
      idle = true;
    });
    unary.resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(idle).toBe(false);
    stream.resolve();
    await writes;
    await waited;

    expect(held.wrote()).toBe(true);
  });
});

describe("requests of a process whose TAILOR_DEPLOY_LOCK names a lock", () => {
  let deadlineFile: string;

  beforeEach(() => {
    deadlineFile = path.join(tempDirForTest("deploy-lock-lease-"), "deadline.json");
    vi.stubEnv("TAILOR_DEPLOY_LOCK", `${workspaceId}:PARENT:${deadlineFile}`);
    writeLeaseDeadline(deadlineFile, deadlineAfter(60_000));
    return () => {
      vi.unstubAllEnvs();
    };
  });

  test("carry its token when they write to its workspace", async () => {
    await client.deleteWorkspace({ workspaceId });
    await client.bulkSetMetadata({ requests: [{ trn: `trn:v1:workspace:${workspaceId}` }] });
    await client.deleteWorkspace({ workspaceId: otherWorkspaceId });
    await client.getWorkspace({ workspaceId });

    expect(tokensSent()).toEqual(["PARENT", "PARENT", undefined, undefined]);
  });

  test.each([
    {
      when: "its deadline passed",
      arrange: () => writeLeaseDeadline(deadlineFile, deadlineAfter(-1)),
    },
    { when: "its holder removed the deadline file", arrange: () => fs.rmSync(deadlineFile) },
    { when: "the deadline file is damaged", arrange: () => fs.writeFileSync(deadlineFile, "{}") },
  ])("are refused when $when", async ({ arrange }) => {
    arrange();

    await expect(refusal(client.deleteWorkspace({ workspaceId }))).resolves.toMatchObject({
      code: "DEPLOY_LOCK_LOST",
    });
    expect(platform.received).toEqual([]);
  });

  test("ignore a token this process issued", async () => {
    vi.stubEnv("TAILOR_DEPLOY_LOCK", `${workspaceId}:OWN:${deadlineFile}`);
    markDeployLockTokenIssued("OWN");

    await client.deleteWorkspace({ workspaceId });

    expect(tokensSent()).toEqual([undefined]);
  });
});

test("an acquisition refused because another run holds the lock is sent once and names the holder", async () => {
  const holder = { lockId: "lock", holderEmail: "alice@example.com", operation: "deploy" };
  answer = async () => {
    throw new ConnectError("held", Code.Aborted, undefined, [
      { desc: DeployLockSchema, value: holder },
    ]);
  };

  const error = await client
    .acquireDeployLock({ workspaceId, requestId: workspaceId, operation: "deploy" })
    .catch((reason: unknown) => reason);

  expect(platform.received).toEqual(["AcquireDeployLock"]);
  expect((error as ConnectError).findDetails(DeployLockSchema)).toMatchObject([holder]);
});
