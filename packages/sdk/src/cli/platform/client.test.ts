import * as fs from "node:fs";
import * as path from "node:path";
import { MethodOptions_IdempotencyLevel } from "@bufbuild/protobuf/wkt";
import {
  Code,
  ConnectError,
  createContextValues,
  type ContextValues,
  type Transport,
  type UnaryRequest,
} from "@connectrpc/connect";
import { OperatorService } from "@tailor-platform/tailor-proto/service_pb";
import { aroundEach, describe, test, expect, vi } from "vitest";
import { reportCrash } from "#/cli/crashreport/index";
import { errorToJson } from "#/cli/errors/error-json";
import { CLIError } from "#/cli/errors/errors";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { listSourceFiles } from "#/cli/test-helpers/source-files";
import { logger } from "#/cli/ui/logger";
import {
  alreadyExistsExpected,
  closeConnectionPool,
  concurrencyLimitInterceptor,
  createPooledStreamTransport,
  createTransport,
  errorHandlingInterceptor,
  fetchAll,
  fetchAllTolerant,
  fetchMachineUserToken,
  fetchPaged,
  fetchPlatformMachineUserToken,
  fetchUserInfo,
  getConsoleBaseUrl,
  getEffectivePlatformConfig,
  getOAuth2ClientId,
  getOrNull,
  getPlatformBaseUrl,
  platformConfigFromEnv,
  initOAuth2Client,
  initOperatorClient,
  MAX_PAGE_SIZE,
  parseMethodName,
  POOLED_UPLOAD_METHODS,
  registerAccessTokenSource,
  rememberPlatformConfigForToken,
  resolveStaticWebsiteUrls,
  resolveStaticWebsiteUrlsInEnv,
  REPEATABLE_METHODS,
  RETRY_SAFE_CREATE_METHODS,
  retryInterceptor,
  staticWebsiteNameFromPlaceholder,
  type AccessTokenSource,
  type OperatorClient,
  type OperatorClientOptions,
} from "./client";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { GetStaticWebsiteResponseSchema } from "@tailor-platform/tailor-proto/staticwebsite_pb";

vi.mock("@connectrpc/connect-node", () => ({
  createConnectTransport: vi.fn(() => ({ type: "node-transport" })),
}));

vi.mock("#/cli/crashreport/index", () => ({
  reportCrash: vi.fn(),
}));

describe("client environment configuration", () => {
  aroundEach(async (runTest) => {
    await runTest();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  test("uses TAILOR_PLATFORM_URL for the platform base URL", async () => {
    vi.resetModules();
    vi.stubEnv("TAILOR_PLATFORM_URL", "https://api.staging.tailor.test");
    const client = await import("./client");
    expect(client.getPlatformBaseUrl()).toBe("https://api.staging.tailor.test");
  });
});

describe("initOAuth2Client", () => {
  aroundEach(async (runTest) => {
    await runTest();
    vi.unstubAllGlobals();
  });

  test("gives every OAuth2 request a deadline", async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchSpy);

    const client = initOAuth2Client();
    await client.settings.fetch?.("https://api.tailor.tech/oauth2/platform/token", {
      method: "POST",
    });

    expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  test("keeps the caller's abort signal alongside the deadline", async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetchSpy);
    const caller = new AbortController();
    caller.abort();

    const client = initOAuth2Client();
    await client.settings.fetch?.("https://api.tailor.tech/oauth2/platform/token", {
      signal: caller.signal,
    });

    expect(fetchSpy.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});

describe("fetchUserInfo", () => {
  aroundEach(async (runTest) => {
    await runTest();
    vi.unstubAllGlobals();
  });

  test("gives the user info request a deadline", async () => {
    const fetchSpy = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ sub: "platform-user-sub", email: "u@example.com" })),
    );
    vi.stubGlobal("fetch", fetchSpy);

    await fetchUserInfo("access-token");

    expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  test("reports a rejected user info request as AUTH_USER_INFO_FAILED", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(
        async () => new Response("", { status: 401, statusText: "Unauthorized" }),
      ),
    );

    await expect(fetchUserInfo("access-token")).rejects.toMatchObject({
      code: "AUTH_USER_INFO_FAILED",
      message: "Failed to fetch user info: Unauthorized",
      context: { status: 401 },
    });
  });
});

describe("createTransport", () => {
  aroundEach(async (runTest) => {
    await runTest();
    vi.clearAllMocks();
  });

  test("uses connect-node transport with HTTP/2", async () => {
    const transport = await createTransport("https://example.com", []);
    const connectNode = await import("@connectrpc/connect-node");
    expect(connectNode.createConnectTransport).toHaveBeenCalledWith({
      httpVersion: "2",
      baseUrl: "https://example.com",
      interceptors: [],
    });
    expect(transport).toEqual({ type: "node-transport" });
  });
});

describe("createPooledStreamTransport", () => {
  type MockStreamResponse = { message: AsyncIterable<undefined> };

  function makeStreamResponse(): MockStreamResponse {
    return { message: (async function* () {})() };
  }

  function makeMockTransport(): Transport {
    return {
      unary: vi.fn(),
      stream: vi.fn(() => Promise.resolve(makeStreamResponse())) as unknown as Transport["stream"],
    };
  }

  // A transport whose stream() call stays pending until `resolve()` is
  // called, so tests can simulate a connection that's genuinely still busy
  // while a second, concurrent stream() call comes in.
  function makeControllableTransport(): { transport: Transport; resolve: () => void } {
    let resolve!: () => void;
    const pending = new Promise<MockStreamResponse>((r) => {
      resolve = () => r(makeStreamResponse());
    });
    return {
      transport: {
        unary: vi.fn(),
        stream: vi.fn(() => pending) as unknown as Transport["stream"],
      },
      resolve,
    };
  }

  // The real generated client always reads `message` to completion; do the
  // same here so the pooled transport releases the connection as busy only
  // once the "upload" is actually done.
  async function drain(response: MockStreamResponse): Promise<void> {
    for await (const _ of response.message) {
      // no-op
    }
  }

  const unaryArgs = [{}, undefined, undefined, undefined, {}, undefined] as unknown as Parameters<
    Transport["unary"]
  >;
  const streamArgs = [
    { name: "UploadFile" },
    undefined,
    undefined,
    undefined,
    (async function* () {})(),
    undefined,
  ] as unknown as Parameters<Transport["stream"]>;

  test("unary calls always use the primary transport", async () => {
    const primary = makeMockTransport();
    const pooled = createPooledStreamTransport(
      primary,
      () => Promise.resolve(makeMockTransport()),
      3,
    );

    await pooled.unary(...unaryArgs);
    await pooled.unary(...unaryArgs);

    expect(primary.unary).toHaveBeenCalledTimes(2);
  });

  test("a stream reuses an idle connection instead of growing the pool", async () => {
    const primary = makeMockTransport();
    const createAdditional = vi.fn(() => Promise.resolve(makeMockTransport()));
    const pooled = createPooledStreamTransport(primary, createAdditional, 4);

    await drain((await pooled.stream(...streamArgs)) as unknown as MockStreamResponse);
    await drain((await pooled.stream(...streamArgs)) as unknown as MockStreamResponse);
    await drain((await pooled.stream(...streamArgs)) as unknown as MockStreamResponse);

    expect(createAdditional).not.toHaveBeenCalled();
    expect(primary.stream).toHaveBeenCalledTimes(3);
  });

  test("grows the pool on demand only when every existing connection is busy", async () => {
    const primary = makeControllableTransport();
    const second = makeMockTransport();
    const createAdditional = vi.fn<() => Promise<Transport>>().mockResolvedValueOnce(second);
    const pooled = createPooledStreamTransport(primary.transport, createAdditional, 2);

    const call1 = pooled.stream(...streamArgs);
    const call2 = pooled.stream(...streamArgs);
    await call2;

    expect(createAdditional).toHaveBeenCalledTimes(1);
    expect(primary.transport.stream).toHaveBeenCalledTimes(1);
    expect(second.stream).toHaveBeenCalledTimes(1);

    primary.resolve();
    await call1;
  });

  test("keeps a connection busy until its response message is fully read, not merely once stream() resolves", async () => {
    const primary = makeMockTransport();
    const second = makeMockTransport();
    const createAdditional = vi.fn<() => Promise<Transport>>().mockResolvedValueOnce(second);
    const pooled = createPooledStreamTransport(primary, createAdditional, 2);

    const response1 = (await pooled.stream(...streamArgs)) as unknown as MockStreamResponse;
    // stream() has resolved, but response1.message hasn't been read yet, so
    // primary must still count as busy: this call should grow the pool
    // rather than reuse primary.
    await pooled.stream(...streamArgs);

    expect(createAdditional).toHaveBeenCalledTimes(1);
    expect(second.stream).toHaveBeenCalledTimes(1);

    await drain(response1);
  });

  test.each([0, -1, 1.5, Number.NaN])(
    "rejects a non-positive-integer maxConnections (%s) instead of deadlocking",
    (maxConnections) => {
      const primary = makeMockTransport();
      expect(() =>
        createPooledStreamTransport(
          primary,
          () => Promise.resolve(makeMockTransport()),
          maxConnections,
        ),
      ).toThrow(/maxConnections must be a positive integer/);
    },
  );

  test("a pool size of 1 never creates additional connections", async () => {
    const primary = makeMockTransport();
    const createAdditional = vi.fn(() => Promise.resolve(makeMockTransport()));
    const pooled = createPooledStreamTransport(primary, createAdditional, 1);

    await drain((await pooled.stream(...streamArgs)) as unknown as MockStreamResponse);
    await drain((await pooled.stream(...streamArgs)) as unknown as MockStreamResponse);

    expect(createAdditional).not.toHaveBeenCalled();
    expect(primary.stream).toHaveBeenCalledTimes(2);
  });

  test("retries growing the pool after a failed attempt instead of failing permanently", async () => {
    const primary = makeControllableTransport();
    const second = makeMockTransport();
    const createAdditional = vi
      .fn<() => Promise<Transport>>()
      .mockRejectedValueOnce(new Error("connect failed"))
      .mockResolvedValueOnce(second);
    const pooled = createPooledStreamTransport(primary.transport, createAdditional, 2);

    // Occupies the only existing (primary) connection, staying pending.
    const call1 = pooled.stream(...streamArgs);
    // No idle connection, so this must grow the pool; the first attempt fails.
    await expect(pooled.stream(...streamArgs)).rejects.toThrow("connect failed");

    // Retries growth, which succeeds this time.
    const call3 = pooled.stream(...streamArgs);
    await call3;

    expect(createAdditional).toHaveBeenCalledTimes(2);
    expect(second.stream).toHaveBeenCalledTimes(1);

    primary.resolve();
    await call1;
  });

  test("queues an upload beyond pool capacity instead of multiplexing it onto a busy connection", async () => {
    const first = makeControllableTransport();
    const second = makeControllableTransport();
    const createAdditional = vi
      .fn<() => Promise<Transport>>()
      .mockResolvedValueOnce(second.transport);
    const pooled = createPooledStreamTransport(first.transport, createAdditional, 2);

    const call1 = pooled.stream(...streamArgs);
    const call2 = pooled.stream(...streamArgs);
    let call3Settled = false;
    const call3 = pooled.stream(...streamArgs).then((r) => {
      call3Settled = true;
      return r;
    });

    // Give both in-flight calls a chance to reach their transport.stream()
    // call without resolving either controllable transport.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Pool is at capacity (2/2, both busy): the third caller must wait
    // rather than share either connection.
    expect(createAdditional).toHaveBeenCalledTimes(1);
    expect(first.transport.stream).toHaveBeenCalledTimes(1);
    expect(second.transport.stream).toHaveBeenCalledTimes(1);
    expect(call3Settled).toBe(false);

    first.resolve();
    const response1 = (await call1) as unknown as MockStreamResponse;
    await drain(response1); // releases the first connection, waking call3

    const response3 = (await call3) as unknown as MockStreamResponse;
    expect(call3Settled).toBe(true);
    // The freed connection is reused; no third connection is created.
    expect(createAdditional).toHaveBeenCalledTimes(1);
    expect(first.transport.stream).toHaveBeenCalledTimes(2);
    await drain(response3);

    second.resolve();
    await drain((await call2) as unknown as MockStreamResponse);
  });

  test("wakes a waiting caller to retry after a competing connection attempt fails", async () => {
    const primary = makeControllableTransport();
    const second = makeMockTransport();
    const createAdditional = vi
      .fn<() => Promise<Transport>>()
      .mockRejectedValueOnce(new Error("connect failed"))
      .mockResolvedValueOnce(second);
    const pooled = createPooledStreamTransport(primary.transport, createAdditional, 2);

    // Occupies the only existing (primary) connection, staying pending.
    const call1 = pooled.stream(...streamArgs);
    // No idle connection: triggers growth, whose only queued attempt fails.
    const call2 = pooled.stream(...streamArgs).catch((error: unknown) => error);
    // Arrives while call2's growth is in flight and the pool already counts
    // as full (transports.length + pendingCreates === maxConnections): must
    // wait rather than fail alongside call2 or share primary.
    let call3Settled = false;
    const call3 = pooled.stream(...streamArgs).then((r) => {
      call3Settled = true;
      return r;
    });

    const call2Result = await call2;
    expect(call2Result).toBeInstanceOf(Error);
    expect((call2Result as Error).message).toBe("connect failed");

    // call2's failure must wake call3 to retry acquiring a connection,
    // instead of leaving it stuck behind a connection attempt that will
    // never come back (a deadlock).
    await drain((await call3) as unknown as MockStreamResponse);
    expect(call3Settled).toBe(true);
    expect(createAdditional).toHaveBeenCalledTimes(2);
    expect(second.stream).toHaveBeenCalledTimes(1);

    primary.resolve();
    await drain((await call1) as unknown as MockStreamResponse);
  });

  test("routes a non-upload streaming RPC directly to primary, unpooled", async () => {
    const primary = makeMockTransport();
    const createAdditional = vi.fn(() => Promise.resolve(makeMockTransport()));
    const pooled = createPooledStreamTransport(primary, createAdditional, 4);

    const downloadArgs = [
      { name: "DownloadFunctionRegistryScript" },
      undefined,
      undefined,
      undefined,
      (async function* () {})(),
      undefined,
    ] as unknown as Parameters<Transport["stream"]>;

    await drain((await pooled.stream(...downloadArgs)) as unknown as MockStreamResponse);
    await drain((await pooled.stream(...downloadArgs)) as unknown as MockStreamResponse);

    expect(createAdditional).not.toHaveBeenCalled();
    expect(primary.stream).toHaveBeenCalledTimes(2);
  });

  test("expires a queued upload without dispatching it or blocking the next upload", async () => {
    vi.useFakeTimers();
    try {
      const primary = makeMockTransport();
      const pooled = createPooledStreamTransport(primary, () => Promise.resolve(primary), 1);
      const first = (await pooled.stream(...streamArgs)) as unknown as MockStreamResponse;
      const timedArgs = [...streamArgs] as Parameters<Transport["stream"]>;
      timedArgs[2] = 50;
      let timedError: unknown;
      const timed = pooled.stream(...timedArgs).catch((error: unknown) => {
        timedError = error;
      });
      const next = pooled.stream(...streamArgs);

      await vi.advanceTimersByTimeAsync(50);
      expect(timedError).toMatchObject({ code: Code.DeadlineExceeded });
      expect(primary.stream).toHaveBeenCalledTimes(1);

      await drain(first);
      await drain((await next) as unknown as MockStreamResponse);
      await timed;
      expect(primary.stream).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("deducts queueing time from the timeout passed to the transport", async () => {
    vi.useFakeTimers();
    try {
      const primary = makeMockTransport();
      const pooled = createPooledStreamTransport(primary, () => Promise.resolve(primary), 1);
      const first = (await pooled.stream(...streamArgs)) as unknown as MockStreamResponse;
      const args = [...streamArgs] as Parameters<Transport["stream"]>;
      args[2] = 50;
      const queued = pooled.stream(...args);

      await vi.advanceTimersByTimeAsync(20);
      await drain(first);
      await drain((await queued) as unknown as MockStreamResponse);

      expect(primary.stream).toHaveBeenLastCalledWith(args[0], args[1], 30, ...args.slice(3));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([undefined, 0, -1])(
    "preserves a disabled timeout (%s) while queued",
    async (timeoutMs) => {
      vi.useFakeTimers();
      try {
        const primary = makeMockTransport();
        const pooled = createPooledStreamTransport(primary, () => Promise.resolve(primary), 1);
        const first = (await pooled.stream(...streamArgs)) as unknown as MockStreamResponse;
        const args = [...streamArgs] as Parameters<Transport["stream"]>;
        args[2] = timeoutMs;
        const queued = pooled.stream(...args);

        await vi.advanceTimersByTimeAsync(100);
        await drain(first);
        await drain((await queued) as unknown as MockStreamResponse);

        expect(primary.stream).toHaveBeenLastCalledWith(...args);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  test.each(["before acquisition", "after acquisition"])(
    "rejects an upload canceled %s without consuming a pool slot",
    async (when) => {
      const primary = makeMockTransport();
      const pooled = createPooledStreamTransport(primary, () => Promise.resolve(primary), 1);
      const controller = new AbortController();
      const args = [...streamArgs] as Parameters<Transport["stream"]>;
      args[1] = controller.signal;
      if (when === "before acquisition") controller.abort();
      const canceled = pooled.stream(...args);
      if (when === "after acquisition") controller.abort();

      await expect(canceled).rejects.toMatchObject({ code: Code.Canceled });
      expect(primary.stream).not.toHaveBeenCalled();
      await drain((await pooled.stream(...streamArgs)) as unknown as MockStreamResponse);
      expect(primary.stream).toHaveBeenCalledTimes(1);
    },
  );

  test("reuses a connection created after its waiting upload was canceled", async () => {
    const primary = makeMockTransport();
    const second = makeMockTransport();
    let finishCreate!: (transport: Transport) => void;
    const createAdditional = vi.fn(
      () =>
        new Promise<Transport>((resolve) => {
          finishCreate = resolve;
        }),
    );
    const pooled = createPooledStreamTransport(primary, createAdditional, 2);
    const first = (await pooled.stream(...streamArgs)) as unknown as MockStreamResponse;
    const controller = new AbortController();
    const args = [...streamArgs] as Parameters<Transport["stream"]>;
    args[1] = controller.signal;
    const canceled = pooled.stream(...args);
    const next = pooled.stream(...streamArgs);

    controller.abort();
    await expect(canceled).rejects.toMatchObject({ code: Code.Canceled });
    finishCreate(second);
    await drain((await next) as unknown as MockStreamResponse);

    expect(createAdditional).toHaveBeenCalledTimes(1);
    expect(second.stream).toHaveBeenCalledTimes(1);
    await drain(first);
  });

  test("rejects a deadline reached after acquisition before dispatching the upload", async () => {
    vi.useFakeTimers();
    try {
      const primary = makeMockTransport();
      const pooled = createPooledStreamTransport(primary, () => Promise.resolve(primary), 1);
      const args = [...streamArgs] as Parameters<Transport["stream"]>;
      args[2] = 50;
      const expired = pooled.stream(...args);
      vi.advanceTimersByTime(50);

      await expect(expired).rejects.toMatchObject({ code: Code.DeadlineExceeded });
      expect(primary.stream).not.toHaveBeenCalled();
      await drain((await pooled.stream(...streamArgs)) as unknown as MockStreamResponse);
      expect(primary.stream).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  // Drift guard: every client_streaming OperatorService method must be a
  // conscious decision — pooled (in POOLED_UPLOAD_METHODS) or explicitly
  // exempt below — so a newly added client-streaming RPC can't silently
  // bypass the pool by omission (or silently join it without review).
  test("POOLED_UPLOAD_METHODS covers every client_streaming OperatorService method or is explicitly exempt", () => {
    const EXEMPT_CLIENT_STREAMING_METHODS = new Set<string>([]);

    const clientStreamingMethods = Object.values(OperatorService.method)
      .filter((m) => m.methodKind === "client_streaming")
      .map((m) => m.name);

    // Sanity: the scan actually found the known upload RPCs.
    expect(clientStreamingMethods).toEqual(
      expect.arrayContaining(["CreateFunctionRegistry", "UpdateFunctionRegistry", "UploadFile"]),
    );

    const unclassified = clientStreamingMethods.filter(
      (name) => !POOLED_UPLOAD_METHODS.has(name) && !EXEMPT_CLIENT_STREAMING_METHODS.has(name),
    );
    expect(unclassified).toEqual([]);
  });

  test("every POOLED_UPLOAD_METHODS entry is a real client_streaming OperatorService method", () => {
    const realClientStreamingNames = new Set(
      Object.values(OperatorService.method)
        .filter((m) => m.methodKind === "client_streaming")
        .map((m) => m.name),
    );
    const typos = [...POOLED_UPLOAD_METHODS].filter((name) => !realClientStreamingNames.has(name));
    expect(typos).toEqual([]);
  });
});

describe("initOperatorClient", () => {
  aroundEach(async (runTest) => {
    await runTest();
    rememberPlatformConfigForToken("token-a");
    vi.clearAllMocks();
  });

  test("uses the platform config remembered for the access token", async () => {
    rememberPlatformConfigForToken("token-a", {
      platformUrl: "https://api.dev.tailor.tech",
    });

    await initOperatorClient("token-a");
    const connectNode = await import("@connectrpc/connect-node");

    expect(connectNode.createConnectTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: "https://api.dev.tailor.tech",
      }),
    );
  });
});

describe("requests through the operator client", () => {
  type Next = (req: UnaryRequest) => Promise<unknown>;
  type CallOptions = {
    stream?: boolean;
    method?: (typeof OperatorService.method)[keyof typeof OperatorService.method];
    clientOptions?: OperatorClientOptions | undefined;
  };

  aroundEach(async (runTest) => {
    sent = [];
    await runTest();
    vi.clearAllMocks();
  });

  async function callThroughClient(token: string, server: Next, options: CallOptions = {}) {
    await initOperatorClient(token, undefined, options.clientOptions);
    const connectNode = await import("@connectrpc/connect-node");
    const interceptors = vi.mocked(connectNode.createConnectTransport).mock.calls.at(-1)?.[0]
      .interceptors as Array<(next: Next) => Next>;
    const call = interceptors.reduceRight<Next>(
      (next, interceptor) => interceptor(next),
      (req) => {
        sent.push(req.header.get("Authorization"));
        return server(req);
      },
    );
    return await call({
      stream: options.stream ?? false,
      service: OperatorService,
      method: options.method ?? OperatorService.method.getWorkflowExecution,
      header: new Headers(),
      message: {},
      contextValues: createContextValues(),
    } as unknown as UnaryRequest);
  }

  function sourceOf(current: string, replacement?: string): AccessTokenSource {
    return {
      current: vi.fn(async () => current),
      replaceRejected: vi.fn(async () => replacement),
    };
  }

  const unauthenticated = () => new ConnectError("invalid token", Code.Unauthenticated);
  let sent: Array<string | null> = [];

  test("sends the token its source currently holds", async () => {
    registerAccessTokenSource("issued-1", sourceOf("renewed-1"));
    const server = vi.fn<Next>().mockResolvedValue({ message: {} });

    await callThroughClient("issued-1", server);

    expect(sent).toEqual(["Bearer renewed-1"]);
  });

  test("retries a rejected request once with the replacement token", async () => {
    const source = sourceOf("renewed-2", "replacement-2");
    registerAccessTokenSource("issued-2", source);
    const server = vi
      .fn<Next>()
      .mockRejectedValueOnce(unauthenticated())
      .mockResolvedValueOnce({ message: {} });

    await callThroughClient("issued-2", server);

    expect(source.replaceRejected).toHaveBeenCalledWith("renewed-2");
    expect(sent).toEqual(["Bearer renewed-2", "Bearer replacement-2"]);
  });

  test.each([
    { case: "no replacement is available", replacement: undefined, rejections: 1 },
    { case: "the replacement is rejected too", replacement: "replacement-3", rejections: 2 },
  ])("surfaces the rejection when $case", async ({ replacement, rejections }) => {
    registerAccessTokenSource(`issued-3-${rejections}`, sourceOf("renewed-3", replacement));
    const server = vi.fn<Next>().mockRejectedValue(unauthenticated());

    await expect(callThroughClient(`issued-3-${rejections}`, server)).rejects.toMatchObject({
      code: Code.Unauthenticated,
    });
    expect(server).toHaveBeenCalledTimes(rejections);
  });

  test("keeps the rejection when looking for a replacement fails", async () => {
    const source = sourceOf("renewed-4");
    vi.mocked(source.replaceRejected).mockRejectedValue(new Error("keyring locked"));
    registerAccessTokenSource("issued-4", source);
    const server = vi.fn<Next>().mockRejectedValue(unauthenticated());

    await expect(callThroughClient("issued-4", server)).rejects.toMatchObject({
      code: Code.Unauthenticated,
      rawMessage: expect.stringContaining("invalid token"),
    });
  });

  test("never renews when asked not to, even for a token that has a source", async () => {
    const source = sourceOf("renewed-6", "replacement-6");
    registerAccessTokenSource("issued-6", source);
    const server = vi.fn<Next>().mockRejectedValue(unauthenticated());

    await expect(
      callThroughClient("issued-6", server, { clientOptions: { renewToken: false } }),
    ).rejects.toMatchObject({ code: Code.Unauthenticated });
    expect(sent).toEqual(["Bearer issued-6"]);
    expect(source.current).not.toHaveBeenCalled();
    expect(source.replaceRejected).not.toHaveBeenCalled();
  });

  test("does not replay a streaming request", async () => {
    const source = sourceOf("renewed-5", "replacement-5");
    registerAccessTokenSource("issued-5", source);
    const server = vi.fn<Next>().mockRejectedValue(unauthenticated());

    await expect(callThroughClient("issued-5", server, { stream: true })).rejects.toThrow(
      "invalid token",
    );
    expect(source.replaceRejected).not.toHaveBeenCalled();
  });

  test("reports a token its source cannot provide as unauthenticated", async () => {
    const source = sourceOf("unused");
    const next = { command: "tailor", args: ["login", "--help"] };
    vi.mocked(source.current).mockRejectedValue(
      CLIError({ code: "AUTH_TOKEN_REFRESH_FAILED", message: "Failed to refresh token.", next }),
    );
    registerAccessTokenSource("issued-6", source);
    const server = vi.fn<Next>();

    const error = await callThroughClient("issued-6", server).catch((error: unknown) => error);

    expect(error).toMatchObject({ code: Code.Unauthenticated });
    expect(errorToJson(error).error).toMatchObject({
      code: "AUTH_TOKEN_REFRESH_FAILED",
      suggestion: expect.stringContaining("tailor auth status"),
      context: { authentication: { code: "AUTH_TOKEN_REFRESH_FAILED", next } },
    });
    expect(server).not.toHaveBeenCalled();
  });

  test("sends a token without a source as is and does not retry it", async () => {
    const server = vi.fn<Next>().mockRejectedValue(unauthenticated());

    await expect(callThroughClient("plain-token", server)).rejects.toThrow("invalid token");
    expect(sent).toEqual(["Bearer plain-token"]);
  });

  test.each([
    { case: "unreported by default", clientOptions: undefined, reports: 0 },
    {
      case: "reported when enabled",
      clientOptions: { createsPlannedResources: true },
      reports: 1,
    },
  ])(
    "surfaces a first-attempt AlreadyExists from a retry-safe create, $case",
    async ({ clientOptions, reports }) => {
      const server = vi
        .fn<Next>()
        .mockRejectedValue(new ConnectError("already exists", Code.AlreadyExists));

      await expect(
        callThroughClient("plain-token", server, {
          method: OperatorService.method.createSecretManagerVault,
          clientOptions,
        }),
      ).rejects.toMatchObject({ code: Code.AlreadyExists });
      expect(server).toHaveBeenCalledTimes(1);
      expect(vi.mocked(reportCrash)).toHaveBeenCalledTimes(reports);
    },
  );
});

describe("getConsoleBaseUrl", () => {
  aroundEach(async (runTest) => {
    await runTest();
    vi.unstubAllEnvs();
  });

  test("infers the Console URL from profile platform URL before using env console URL", () => {
    vi.stubEnv("TAILOR_PLATFORM_CONSOLE_URL", "https://console.other.tailor.tech");

    expect(getConsoleBaseUrl({ platformUrl: "https://api.dev.tailor.tech" })).toBe(
      "https://console.dev.tailor.tech",
    );
  });

  test("uses env console URL when profile platform URL cannot infer a custom Console URL", () => {
    vi.stubEnv("TAILOR_PLATFORM_CONSOLE_URL", "https://console.other.tailor.tech");

    expect(getConsoleBaseUrl({ platformUrl: "https://platform.dev.tailor.tech" })).toBe(
      "https://console.other.tailor.tech",
    );
  });

  test("ignores a leftover TAILOR_CONSOLE_NEXT and keeps the console. host", () => {
    vi.stubEnv("TAILOR_CONSOLE_NEXT", "1");

    expect(getConsoleBaseUrl()).toBe("https://console.tailor.tech");
  });
});

describe("platform environment variables", () => {
  aroundEach(async (runTest) => {
    await runTest();
    vi.unstubAllEnvs();
  });

  test("ignores PLATFORM_URL and PLATFORM_OAUTH2_CLIENT_ID", () => {
    vi.stubEnv("PLATFORM_URL", "https://api.legacy.tailor.tech");
    vi.stubEnv("PLATFORM_OAUTH2_CLIENT_ID", "legacy-client");

    expect(getPlatformBaseUrl()).toBe("https://api.tailor.tech");
    expect(getEffectivePlatformConfig()).toBeUndefined();
  });

  test.each([
    {
      name: "uses the default platform when unset",
      env: {},
      platformUrl: "https://api.tailor.tech",
    },
    {
      name: "uses TAILOR_PLATFORM_URL",
      env: { TAILOR_PLATFORM_URL: "https://api.dev.tailor.tech" },
      platformUrl: "https://api.dev.tailor.tech",
    },
    {
      name: "treats an empty TAILOR_PLATFORM_URL as unset",
      env: { TAILOR_PLATFORM_URL: "" },
      platformUrl: "https://api.tailor.tech",
    },
  ])("$name", ({ env, platformUrl }) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);

    expect(getPlatformBaseUrl()).toBe(platformUrl);
  });

  test("uses TAILOR_PLATFORM_URL and TAILOR_PLATFORM_OAUTH2_CLIENT_ID", () => {
    vi.stubEnv("TAILOR_PLATFORM_URL", "https://api.dev.tailor.tech");
    vi.stubEnv("TAILOR_PLATFORM_OAUTH2_CLIENT_ID", "dev-client");

    expect(getOAuth2ClientId()).toBe("dev-client");
    expect(getEffectivePlatformConfig()).toEqual({
      platformUrl: "https://api.dev.tailor.tech",
      oauth2ClientId: "dev-client",
    });
  });
});

describe("platformConfigFromEnv", () => {
  aroundEach(async (runTest) => {
    await runTest();
    vi.unstubAllEnvs();
  });

  test("is undefined when the environment names the default platform, as `tailor profile create` stores nothing for it", () => {
    vi.stubEnv("TAILOR_PLATFORM_URL", "https://api.tailor.tech/");
    vi.stubEnv("TAILOR_PLATFORM_OAUTH2_CLIENT_ID", getOAuth2ClientId());

    expect(platformConfigFromEnv()).toBeUndefined();
  });

  test("keeps the values that differ from the default platform", () => {
    vi.stubEnv("TAILOR_PLATFORM_URL", "https://api.dev.tailor.tech");
    vi.stubEnv("TAILOR_PLATFORM_OAUTH2_CLIENT_ID", "dev-client");

    expect(platformConfigFromEnv()).toEqual({
      platformUrl: "https://api.dev.tailor.tech",
      oauth2ClientId: "dev-client",
    });
  });

  test("keeps only the client ID that differs when the URL is the default one", () => {
    vi.stubEnv("TAILOR_PLATFORM_URL", "https://api.tailor.tech");
    vi.stubEnv("TAILOR_PLATFORM_OAUTH2_CLIENT_ID", "custom-client");

    expect(platformConfigFromEnv()).toEqual({ oauth2ClientId: "custom-client" });
  });

  test("keeps a console URL, which names no default", () => {
    vi.stubEnv("TAILOR_PLATFORM_CONSOLE_URL", "https://console.dev.tailor.tech");

    expect(platformConfigFromEnv()).toEqual({ consoleUrl: "https://console.dev.tailor.tech" });
  });
});

describe("fetchAll", () => {
  test("passes MAX_PAGE_SIZE to callback", async () => {
    const fn = vi.fn().mockResolvedValue([["item1"], ""]);

    await fetchAll(fn);

    expect(fn).toHaveBeenCalledWith("", MAX_PAGE_SIZE);
  });
});

describe("fetchAllTolerant", () => {
  test("returns every page when the fetcher succeeds", async () => {
    const fn = vi
      .fn()
      .mockResolvedValueOnce([["a"], "next"])
      .mockResolvedValueOnce([["b"], ""]);

    const items = await fetchAllTolerant(fn);

    expect(items).toEqual(["a", "b"]);
    expect(fn).toHaveBeenNthCalledWith(1, "", MAX_PAGE_SIZE);
    expect(fn).toHaveBeenNthCalledWith(2, "next", MAX_PAGE_SIZE);
  });

  test("returns an empty list when the fetcher raises NotFound", async () => {
    const fn = vi.fn().mockRejectedValue(new ConnectError("not found", Code.NotFound));

    await expect(fetchAllTolerant(fn)).resolves.toEqual([]);
  });

  test("keeps already fetched pages when a later page raises NotFound", async () => {
    const fn = vi
      .fn()
      .mockResolvedValueOnce([["a"], "next"])
      .mockRejectedValueOnce(new ConnectError("not found", Code.NotFound));

    await expect(fetchAllTolerant(fn)).resolves.toEqual(["a"]);
  });

  test("rethrows non-NotFound errors", async () => {
    const error = new ConnectError("unavailable", Code.Unavailable);
    const fn = vi.fn().mockRejectedValue(error);

    await expect(fetchAllTolerant(fn)).rejects.toBe(error);
  });
});

describe("getOrNull", () => {
  test("returns the fetched value when the getter succeeds", async () => {
    await expect(getOrNull(async () => ({ id: "item-1" }))).resolves.toEqual({ id: "item-1" });
  });

  test("returns undefined when the getter raises NotFound", async () => {
    await expect(
      getOrNull(async () => {
        throw new ConnectError("not found", Code.NotFound);
      }),
    ).resolves.toBeUndefined();
  });

  test("rethrows non-NotFound errors", async () => {
    const error = new ConnectError("unavailable", Code.Unavailable);

    await expect(
      getOrNull(async () => {
        throw error;
      }),
    ).rejects.toBe(error);
  });
});

describe("fetchPaged", () => {
  test("returns every page when limit is undefined", async () => {
    const fn = vi
      .fn()
      .mockResolvedValueOnce([["a", "b"], "next"])
      .mockResolvedValueOnce([["c"], ""]);

    const items = await fetchPaged(fn);

    expect(items).toEqual(["a", "b", "c"]);
    expect(fn).toHaveBeenNthCalledWith(1, "", MAX_PAGE_SIZE);
    expect(fn).toHaveBeenNthCalledWith(2, "next", MAX_PAGE_SIZE);
  });

  test("treats limit 0 as unlimited", async () => {
    const fn = vi
      .fn()
      .mockResolvedValueOnce([["a", "b"], "next"])
      .mockResolvedValueOnce([["c"], ""]);

    const items = await fetchPaged(fn, { limit: 0 });

    expect(items).toEqual(["a", "b", "c"]);
    expect(fn).toHaveBeenNthCalledWith(1, "", MAX_PAGE_SIZE);
  });

  test("stops fetching once limit is reached and slices overflow", async () => {
    const fn = vi
      .fn()
      .mockResolvedValueOnce([["a", "b", "c", "d"], "next"])
      .mockResolvedValueOnce([["e"], ""]);

    const items = await fetchPaged(fn, { limit: 3 });

    expect(items).toEqual(["a", "b", "c"]);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith("", 3);
  });

  test("requests smaller pages as it approaches the limit", async () => {
    const fn = vi
      .fn()
      .mockResolvedValueOnce([Array.from({ length: MAX_PAGE_SIZE }, () => "x"), "next"])
      .mockResolvedValueOnce([["y", "y", "y"], ""]);

    const items = await fetchPaged(fn, { limit: MAX_PAGE_SIZE + 5 });

    expect(items).toHaveLength(MAX_PAGE_SIZE + 3);
    expect(fn).toHaveBeenNthCalledWith(1, "", MAX_PAGE_SIZE);
    expect(fn).toHaveBeenNthCalledWith(2, "next", 5);
  });

  test("exits when the server returns no next page token", async () => {
    const fn = vi.fn().mockResolvedValue([["only"], ""]);

    const items = await fetchPaged(fn, { limit: 100 });

    expect(items).toEqual(["only"]);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("retryInterceptor", () => {
  // Stub timers so the real backoff (500ms base) does not slow the suite or make
  // it flaky under load; runAllTimersAsync below drives the awaited setTimeout.
  aroundEach(async (runTest) => {
    vi.useFakeTimers();
    vi.mocked(reportCrash).mockClear();
    await runTest();
    vi.useRealTimers();
  });

  /**
   * Build a minimal unary request bound to a real OperatorService method so the
   * interceptor can read `method.name`/`method.output`/`method.idempotency`.
   * @param method - OperatorService method descriptor to bind the request to
   * @param contextValues - Per-call context values the request carries
   * @returns A minimal unary request usable by the interceptor under test
   */
  function makeUnaryReq(
    method: (typeof OperatorService.method)[keyof typeof OperatorService.method],
    contextValues: ContextValues = createContextValues(),
  ) {
    return {
      stream: false,
      service: OperatorService,
      method,
      header: new Headers(),
      message: {},
      contextValues,
    } as unknown as UnaryRequest;
  }

  /**
   * Drive the interceptor promise to completion under fake timers by flushing all
   * pending backoff timers (and the microtasks they unblock).
   *
   * A handler is attached synchronously (before advancing timers) so a rejection
   * that lands while timers are flushing is never momentarily unhandled — vitest
   * fails the run on unhandled rejections, and `settle` is used by tests that
   * expect rejection. The original error is rethrown so `.rejects` still works.
   * @param promise - The pending interceptor result
   * @returns The settled interceptor result
   */
  async function settle<T>(promise: Promise<T>): Promise<T> {
    const guarded = promise.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await vi.runAllTimersAsync();
    const result = await guarded;
    if (result.ok) return result.value;
    throw result.error;
  }

  const okResponse = { stream: false, message: {} };
  const plannedRetry = retryInterceptor({ createsPlannedResources: true });

  test("retries on Unavailable then succeeds", async () => {
    const next = vi
      .fn()
      .mockRejectedValueOnce(new ConnectError("unavailable", Code.Unavailable))
      .mockResolvedValueOnce(okResponse);

    const res = await settle(
      retryInterceptor()(next)(makeUnaryReq(OperatorService.method.createTailorDBType)),
    );

    expect(res).toBe(okResponse);
    expect(next).toHaveBeenCalledTimes(2);
  });

  test("retries Unavailable for no-side-effect methods then succeeds", async () => {
    const next = vi
      .fn()
      .mockRejectedValueOnce(new ConnectError("unavailable", Code.Unavailable))
      .mockResolvedValueOnce(okResponse);

    const res = await settle(
      retryInterceptor()(next)(makeUnaryReq(OperatorService.method.getWorkspace)),
    );

    expect(res).toBe(okResponse);
    expect(next).toHaveBeenCalledTimes(2);
  });

  test("retries Aborted for no-side-effect methods then succeeds", async () => {
    const next = vi
      .fn()
      .mockRejectedValueOnce(new ConnectError("socket disconnected", Code.Aborted))
      .mockResolvedValueOnce(okResponse);

    const res = await settle(
      retryInterceptor()(next)(makeUnaryReq(OperatorService.method.getWorkspace)),
    );

    expect(res).toBe(okResponse);
    expect(next).toHaveBeenCalledTimes(2);
  });

  test("does not retry Aborted for methods without an idempotency declaration", async () => {
    const next = vi
      .fn()
      .mockRejectedValueOnce(new ConnectError("operation aborted", Code.Aborted))
      .mockResolvedValueOnce(okResponse);

    await expect(
      settle(retryInterceptor()(next)(makeUnaryReq(OperatorService.method.updateTailorDBType))),
    ).rejects.toThrow("operation aborted");
    expect(next).toHaveBeenCalledOnce();
  });

  test("retries a transport-level premature close for no-side-effect methods then succeeds", async () => {
    const prematureClose = Object.assign(new Error("Premature close"), {
      code: "ERR_STREAM_PREMATURE_CLOSE",
    });
    const next = vi.fn().mockRejectedValueOnce(prematureClose).mockResolvedValueOnce(okResponse);

    const res = await settle(
      retryInterceptor()(next)(makeUnaryReq(OperatorService.method.getWorkspace)),
    );

    expect(res).toBe(okResponse);
    expect(next).toHaveBeenCalledTimes(2);
  });

  test("logs the actual transport error code when retrying a transport-level disconnect", async () => {
    using debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
    const prematureClose = Object.assign(new Error("Premature close"), {
      code: "ERR_STREAM_PREMATURE_CLOSE",
    });
    const next = vi.fn().mockRejectedValueOnce(prematureClose).mockResolvedValueOnce(okResponse);

    await settle(retryInterceptor()(next)(makeUnaryReq(OperatorService.method.getWorkspace)));

    expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining("ERR_STREAM_PREMATURE_CLOSE"));
  });

  test("does not retry a transport-level premature close for methods without an idempotency declaration", async () => {
    const prematureClose = Object.assign(new Error("Premature close"), {
      code: "ERR_STREAM_PREMATURE_CLOSE",
    });
    const next = vi.fn().mockRejectedValueOnce(prematureClose).mockResolvedValueOnce(okResponse);

    await expect(
      settle(retryInterceptor()(next)(makeUnaryReq(OperatorService.method.updateTailorDBType))),
    ).rejects.toThrow("Premature close");
    expect(next).toHaveBeenCalledOnce();
  });

  test("methods eligible for Aborted retries remain read-only", () => {
    type RetryMethodDescriptor = Pick<
      (typeof OperatorService.method)[keyof typeof OperatorService.method],
      "idempotency" | "name"
    >;
    const findNonReadOnlyMethods = (methods: readonly RetryMethodDescriptor[]) =>
      methods
        .filter(
          ({ idempotency }) =>
            idempotency === MethodOptions_IdempotencyLevel.NO_SIDE_EFFECTS ||
            idempotency === MethodOptions_IdempotencyLevel.IDEMPOTENT,
        )
        .filter(({ name }) => !/^(Count|Download|Get|List)/.test(name))
        .map(({ name }) => name);

    const methods = Object.values(OperatorService.method);
    expect(
      methods.some(
        ({ idempotency }) =>
          idempotency === MethodOptions_IdempotencyLevel.NO_SIDE_EFFECTS ||
          idempotency === MethodOptions_IdempotencyLevel.IDEMPOTENT,
      ),
    ).toBe(true);
    expect(findNonReadOnlyMethods(methods)).toEqual([]);

    const mutatingSentinel = {
      ...OperatorService.method.getWorkspace,
      name: "UpdateFutureResource",
      idempotency: MethodOptions_IdempotencyLevel.IDEMPOTENT,
    };
    expect(findNonReadOnlyMethods([...methods, mutatingSentinel])).toEqual([
      "UpdateFutureResource",
    ]);
  });

  test.each(
    [
      OperatorService.method.cloneApplicationData,
      OperatorService.method.createPersonalAccessToken,
      OperatorService.method.createWorkspace,
      OperatorService.method.execScript,
      OperatorService.method.resumeWorkflowExecution,
      OperatorService.method.startWorkflow,
      OperatorService.method.triggerExecutor,
    ].flatMap((method) =>
      [Code.Unavailable, Code.ResourceExhausted].map((code) => ({
        method,
        code,
        codeName: Code[code],
      })),
    ),
  )(
    "does not retry $method.name when the outcome is ambiguous ($codeName)",
    async ({ method, code }) => {
      const next = vi
        .fn()
        .mockRejectedValueOnce(new ConnectError("ambiguous", code))
        .mockResolvedValueOnce(okResponse);

      await expect(settle(retryInterceptor()(next)(makeUnaryReq(method)))).rejects.toThrow(
        "ambiguous",
      );
      expect(next).toHaveBeenCalledOnce();
    },
  );

  /**
   * Build the error connect-node raises for a Node network error.
   * @param nodeCode - `code` of the underlying Node error (e.g. "ECONNRESET")
   * @param message - Message of the underlying Node error
   * @param code - Connect code connect-node assigns to that Node error
   * @returns The Node error wrapped as connect-node wraps it
   */
  function nodeNetworkError(nodeCode: string, message: string, code: Code) {
    return ConnectError.from(Object.assign(new Error(message), { code: nodeCode }), code);
  }

  const connectionReset = (message: string) =>
    nodeNetworkError("ECONNRESET", message, Code.Aborted);

  const preHandshakeDisconnect = () =>
    connectionReset(
      "Client network socket disconnected before secure TLS connection was established",
    );

  const connectionRefused = () =>
    nodeNetworkError("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:443", Code.Unavailable);

  test.each([
    OperatorService.method.cloneApplicationData,
    OperatorService.method.createWorkspace,
    OperatorService.method.startWorkflow,
    OperatorService.method.updateTailorDBType,
  ])("retries $name when the connection closed before the TLS handshake", async (method) => {
    const next = vi
      .fn()
      .mockRejectedValueOnce(preHandshakeDisconnect())
      .mockResolvedValueOnce(okResponse);

    const res = await settle(retryInterceptor()(next)(makeUnaryReq(method)));

    expect(res).toBe(okResponse);
    expect(next).toHaveBeenCalledTimes(2);
  });

  test.each([
    { nodeCode: "ECONNREFUSED", message: "connect ECONNREFUSED 127.0.0.1:443" },
    { nodeCode: "ENOTFOUND", message: "getaddrinfo ENOTFOUND api.tailor.tech" },
    { nodeCode: "EAI_AGAIN", message: "getaddrinfo EAI_AGAIN api.tailor.tech" },
  ])(
    "retries ExecScript when the connection could not be opened ($nodeCode)",
    async ({ nodeCode, message }) => {
      const next = vi
        .fn()
        .mockRejectedValueOnce(nodeNetworkError(nodeCode, message, Code.Unavailable))
        .mockResolvedValueOnce(okResponse);

      const res = await settle(
        retryInterceptor()(next)(makeUnaryReq(OperatorService.method.execScript)),
      );

      expect(res).toBe(okResponse);
      expect(next).toHaveBeenCalledTimes(2);
    },
  );

  test("retries ExecScript when a refused connection is nested deeper in the cause chain", async () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), {
      code: "ECONNREFUSED",
    });
    const nested = new ConnectError(
      "unavailable",
      Code.Unavailable,
      undefined,
      undefined,
      new Error("session error", { cause: refused }),
    );
    const next = vi.fn().mockRejectedValueOnce(nested).mockResolvedValueOnce(okResponse);

    const res = await settle(
      retryInterceptor()(next)(makeUnaryReq(OperatorService.method.execScript)),
    );

    expect(res).toBe(okResponse);
    expect(next).toHaveBeenCalledTimes(2);
  });

  test("does not retry ExecScript on a refused connection reported as another code", async () => {
    const refused = nodeNetworkError(
      "ECONNREFUSED",
      "connect ECONNREFUSED 127.0.0.1:443",
      Code.Internal,
    );
    const next = vi.fn().mockRejectedValueOnce(refused).mockResolvedValueOnce(okResponse);

    await expect(
      settle(retryInterceptor()(next)(makeUnaryReq(OperatorService.method.execScript))),
    ).rejects.toBe(refused);
    expect(next).toHaveBeenCalledOnce();
  });

  test("does not retry ExecScript when the cause chain loops", async () => {
    const looping: Error = new Error("looping cause");
    looping.cause = looping;
    const error = new ConnectError("unavailable", Code.Unavailable, undefined, undefined, looping);
    const next = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(okResponse);

    await expect(
      settle(retryInterceptor()(next)(makeUnaryReq(OperatorService.method.execScript))),
    ).rejects.toBe(error);
    expect(next).toHaveBeenCalledOnce();
  });

  test("does not retry ExecScript on a timeout that may follow the request", async () => {
    const timeout = nodeNetworkError("ETIMEDOUT", "read ETIMEDOUT", Code.Unavailable);
    const next = vi.fn().mockRejectedValueOnce(timeout).mockResolvedValueOnce(okResponse);

    await expect(
      settle(retryInterceptor()(next)(makeUnaryReq(OperatorService.method.execScript))),
    ).rejects.toBe(timeout);
    expect(next).toHaveBeenCalledOnce();
  });

  test("does not retry CreateWorkspace on a connection reset that may follow the request", async () => {
    const reset = connectionReset("read ECONNRESET");
    const next = vi.fn().mockRejectedValueOnce(reset).mockResolvedValueOnce(okResponse);

    await expect(
      settle(retryInterceptor()(next)(makeUnaryReq(OperatorService.method.createWorkspace))),
    ).rejects.toBe(reset);
    expect(next).toHaveBeenCalledOnce();
  });

  test("treats AlreadyExists after a retry as success for Create methods", async () => {
    // #1350: prior attempt landed server-side but came back Unavailable; the
    // identical retry then hits already_exists on the _file metadata table.
    const next = vi
      .fn()
      .mockRejectedValueOnce(new ConnectError("unavailable", Code.Unavailable))
      .mockRejectedValueOnce(new ConnectError("duplicated key not allowed", Code.AlreadyExists));

    const res = await settle(
      plannedRetry(next)(makeUnaryReq(OperatorService.method.createTailorDBType)),
    );

    expect(next).toHaveBeenCalledTimes(2);
    expect(res.stream).toBe(false);
    // A synthesized empty output message stands in for the already-applied state.
    expect((res as { message: unknown }).message).toBeTruthy();
  });

  test("surfaces a post-retry AlreadyExists from a client that does not create planned resources", async () => {
    const next = vi
      .fn()
      .mockRejectedValueOnce(new ConnectError("unavailable", Code.Unavailable))
      .mockRejectedValueOnce(new ConnectError("duplicated key not allowed", Code.AlreadyExists));

    await expect(
      settle(retryInterceptor()(next)(makeUnaryReq(OperatorService.method.createTailorDBType))),
    ).rejects.toThrow("duplicated key not allowed");
    expect(next).toHaveBeenCalledTimes(2);
    expect(vi.mocked(reportCrash)).not.toHaveBeenCalled();
  });

  test("does not treat AlreadyExists as success for non-Create methods", async () => {
    const next = vi
      .fn()
      .mockRejectedValueOnce(new ConnectError("unavailable", Code.Unavailable))
      .mockRejectedValueOnce(new ConnectError("already exists", Code.AlreadyExists));

    await expect(
      settle(plannedRetry(next)(makeUnaryReq(OperatorService.method.updateTailorDBType))),
    ).rejects.toThrow("already exists");
    expect(next).toHaveBeenCalledTimes(2);
  });

  test("does not swallow AlreadyExists for Create methods outside the allowlist", async () => {
    // createIdPClient consumes its response body (clientSecret), so an empty
    // synthesized response would corrupt downstream state — it must surface.
    const next = vi
      .fn()
      .mockRejectedValueOnce(new ConnectError("unavailable", Code.Unavailable))
      .mockRejectedValueOnce(new ConnectError("already exists", Code.AlreadyExists));

    await expect(
      settle(plannedRetry(next)(makeUnaryReq(OperatorService.method.createIdPClient))),
    ).rejects.toThrow("already exists");
    expect(next).toHaveBeenCalledTimes(2);
  });

  test("surfaces a first-attempt AlreadyExists the call expects without error tracking", async () => {
    const next = vi
      .fn()
      .mockRejectedValueOnce(new ConnectError("secret already exists", Code.AlreadyExists));
    const req = makeUnaryReq(
      OperatorService.method.createSecretManagerSecret,
      createContextValues().set(alreadyExistsExpected, true),
    );

    await expect(settle(plannedRetry(next)(req))).rejects.toThrow("secret already exists");
    expect(vi.mocked(reportCrash)).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  test.each([
    { name: "pre-handshake disconnects", unsent: preHandshakeDisconnect },
    { name: "refused connections", unsent: connectionRefused },
  ])(
    "routes an AlreadyExists that follows only $name to error tracking, then surfaces it",
    async ({ unsent }) => {
      const next = vi
        .fn()
        .mockRejectedValueOnce(unsent())
        .mockRejectedValueOnce(new ConnectError("duplicated key not allowed", Code.AlreadyExists));

      await expect(
        settle(plannedRetry(next)(makeUnaryReq(OperatorService.method.createTailorDBType))),
      ).rejects.toThrow("duplicated key not allowed");
      expect(vi.mocked(reportCrash)).toHaveBeenCalledTimes(1);
      expect(next).toHaveBeenCalledTimes(2);
    },
  );

  test("swallows an AlreadyExists when an attempt before a pre-handshake disconnect may have committed", async () => {
    const next = vi
      .fn()
      .mockRejectedValueOnce(new ConnectError("unavailable", Code.Unavailable))
      .mockRejectedValueOnce(preHandshakeDisconnect())
      .mockRejectedValueOnce(new ConnectError("duplicated key not allowed", Code.AlreadyExists));

    const res = await settle(
      plannedRetry(next)(makeUnaryReq(OperatorService.method.createTailorDBType)),
    );

    expect(res.stream).toBe(false);
    expect(vi.mocked(reportCrash)).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(3);
  });

  test("swallows a post-retry AlreadyExists without routing to error tracking", async () => {
    const next = vi
      .fn()
      .mockRejectedValueOnce(new ConnectError("resource exhausted", Code.ResourceExhausted))
      .mockRejectedValueOnce(new ConnectError("duplicated key not allowed", Code.AlreadyExists));

    const res = await settle(
      plannedRetry(next)(makeUnaryReq(OperatorService.method.createTailorDBType)),
    );

    expect(res.stream).toBe(false);
    expect(vi.mocked(reportCrash)).not.toHaveBeenCalled();
  });

  test("does not retry streaming requests", async () => {
    const streamRes = { stream: true };
    const next = vi.fn().mockResolvedValueOnce(streamRes);

    const req = {
      stream: true,
      method: OperatorService.method.createTailorDBType,
    } as unknown as UnaryRequest;
    const res = await settle(retryInterceptor()(next)(req));

    expect(res).toBe(streamRes);
    expect(next).toHaveBeenCalledTimes(1);
  });

  type OperatorMethod = (typeof OperatorService.method)[keyof typeof OperatorService.method];

  /**
   * Collect the OperatorService methods that a source calls.
   * @param source - TypeScript source to scan
   * @returns Methods called as `.<method>(` on any receiver in the source
   */
  function clientMethodsCalledInSource(source: string): OperatorMethod[] {
    const methods = new Set<OperatorMethod>();
    for (const m of source.matchAll(/\.([a-z][A-Za-z0-9]*)\s*\(/g)) {
      const method = Object.hasOwn(OperatorService.method, m[1]!)
        ? OperatorService.method[m[1] as keyof typeof OperatorService.method]
        : undefined;
      if (method) methods.add(method);
    }
    return [...methods];
  }

  /**
   * Collect the OperatorService methods that the sources under a directory call.
   * @param relativeDir - Directory to scan, relative to this file
   * @returns Methods that `clientMethodsCalledInSource` finds in non-test sources under the directory
   */
  function clientMethodsCalledIn(relativeDir: string): OperatorMethod[] {
    const tsFiles = listSourceFiles(path.resolve(import.meta.dirname, relativeDir));
    return [
      ...new Set(
        tsFiles.flatMap((file) => clientMethodsCalledInSource(fs.readFileSync(file, "utf8"))),
      ),
    ];
  }

  test("the call scan finds a method on a wrapped line, after optional chaining, or on any receiver", () => {
    const source = [
      "await client\n  .updateWorkspace({});",
      "client?.deleteWorkspace({});",
      "opClient.restoreWorkspace({});",
      "items.map(String);",
    ].join("\n");

    expect(clientMethodsCalledInSource(source).map(({ name }) => name)).toEqual([
      "UpdateWorkspace",
      "DeleteWorkspace",
      "RestoreWorkspace",
    ]);
  });

  // Drift guard: every Create RPC invoked in the deploy/apply flow must be
  // consciously classified — either retry-safe (response unused, in
  // RETRY_SAFE_CREATE_METHODS) or explicitly exempt below. A newly added apply
  // create then fails this test until classified, instead of silently missing
  // the allowlist in production.
  test("RETRY_SAFE_CREATE_METHODS covers every deploy Create or it is explicitly exempt", () => {
    // Creates intentionally NOT treated as retry-safe:
    const EXEMPT_DEPLOY_CREATES = new Set([
      "CreateIdPClient", // consumes resp.client.clientSecret
      "CreateWorkflowJobFunction", // consumes response.jobFunction.version
      "CreateFunctionRegistry", // client-streaming: bypasses the retry loop
    ]);

    const used = clientMethodsCalledIn("../deploy")
      .map(({ name }) => name)
      .filter((name) => name.startsWith("Create"));

    // Sanity: the scan actually found deploy creates (guards against a broken regex/path).
    expect(used).toContain("CreateTailorDBType");

    const unclassified = used.filter(
      (name) => !RETRY_SAFE_CREATE_METHODS.has(name) && !EXEMPT_DEPLOY_CREATES.has(name),
    );
    // On failure the diff lists the offending method(s). Each must be added to
    // RETRY_SAFE_CREATE_METHODS (if its response body is unused) or to
    // EXEMPT_DEPLOY_CREATES (if its response is consumed / it is streaming).
    expect(unclassified).toEqual([]);
  });

  test("every RETRY_SAFE_CREATE_METHODS entry is a real OperatorService method", () => {
    const realCreateNames = new Set(
      Object.values(OperatorService.method)
        .map((m) => m.name)
        .filter((name) => name.startsWith("Create")),
    );
    // On failure the diff lists the unknown name(s) — fix the typo/rename in
    // RETRY_SAFE_CREATE_METHODS to match the OperatorService method name.
    const typos = [...RETRY_SAFE_CREATE_METHODS].filter((name) => !realCreateNames.has(name));
    expect(typos).toEqual([]);
  });

  const isUnaryWrite = ({ methodKind, idempotency }: OperatorMethod) =>
    methodKind === "unary" && idempotency === MethodOptions_IdempotencyLevel.IDEMPOTENCY_UNKNOWN;

  test("REPEATABLE_METHODS covers every write the CLI calls or it is explicitly not repeated", () => {
    const NOT_REPEATED_WRITES = new Set([
      "CloneApplicationData", // starts another clone operation
      "CreateOrganizationFolder", // may create another folder with the same name
      "CreatePersonalAccessToken", // creates another token
      "CreateWorkspace", // creates another workspace
      "ExchangeAuthConnectionAuthorizationCode", // the authorization code is single-use
      "ExecScript", // starts another execution
      "InviteWorkspacePlatformUser", // may send another invitation
      "ResumeWorkflowExecution", // resumes the execution again
      "RotateAuthMachineUserClientSecret", // issues another secret and revokes tokens again
      "RotateIdPClientSecret", // issues another secret
      "StartJobFunction", // starts another execution
      "StartWorkflow", // starts another execution
      "TriggerExecutor", // triggers another job
      "TruncateTailorDBType", // also deletes records written in between
      "TruncateTailorDBTypes", // also deletes records written in between
    ]);

    const writes = clientMethodsCalledIn("..")
      .filter(isUnaryWrite)
      .map(({ name }) => name);

    expect(writes).toContain("UpdateTailorDBType");
    expect(
      writes.filter((name) => !REPEATABLE_METHODS.has(name) && !NOT_REPEATED_WRITES.has(name)),
    ).toEqual([]);
  });

  test("every REPEATABLE_METHODS entry is a unary OperatorService write", () => {
    const unaryWrites = new Set(
      Object.values(OperatorService.method)
        .filter(isUnaryWrite)
        .map(({ name }) => name),
    );

    expect([...REPEATABLE_METHODS].filter((name) => !unaryWrites.has(name))).toEqual([]);
  });
});

describe("concurrencyLimitInterceptor", () => {
  const original = process.env.TAILOR_APPLY_CONCURRENCY;
  aroundEach(async (runTest) => {
    await runTest();
    if (original === undefined) {
      delete process.env.TAILOR_APPLY_CONCURRENCY;
    } else {
      process.env.TAILOR_APPLY_CONCURRENCY = original;
    }
  });

  const unaryReq = { stream: false } as unknown as UnaryRequest;
  const streamReq = { stream: true } as unknown as UnaryRequest;

  test("bounds the number of concurrent in-flight unary RPCs to the cap", async () => {
    process.env.TAILOR_APPLY_CONCURRENCY = "2";
    let active = 0;
    let peak = 0;
    const next = vi.fn(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      await Promise.resolve();
      active -= 1;
      return { stream: false, message: {} };
    });

    const handler = concurrencyLimitInterceptor()(next as never);
    await Promise.all(Array.from({ length: 8 }, () => handler(unaryReq)));

    expect(peak).toBeLessThanOrEqual(2);
    expect(next).toHaveBeenCalledTimes(8);
  });

  test("does not gate streaming requests even when the unary cap is saturated", async () => {
    process.env.TAILOR_APPLY_CONCURRENCY = "1";

    let releaseUnary: () => void = () => {};
    const blocked = new Promise<void>((resolve) => {
      releaseUnary = resolve;
    });
    const next = vi.fn(async (req: { stream: boolean }) => {
      if (!req.stream) await blocked;
      return { stream: req.stream, message: {} };
    });

    const handler = concurrencyLimitInterceptor()(next as never);
    // Saturate the single unary slot with a request that stays pending.
    const pendingUnary = handler(unaryReq);
    // A streaming request must still pass straight through to next().
    const streamResult = (await handler(streamReq)) as { stream: boolean };

    expect(streamResult.stream).toBe(true);
    releaseUnary();
    await pendingUnary;
  });
});

describe("parseMethodName", () => {
  test.each([
    ["CreateWorkflow", "create", "Workflow"],
    ["CreateTailorDBService", "create", "TailorDBService"],
    ["CreateTailorDBType", "create", "TailorDBType"],
    ["UpdateWorkflow", "update", "Workflow"],
    ["UpdateTailorDBType", "update", "TailorDBType"],
    ["DeleteWorkflow", "delete", "Workflow"],
    ["DeleteExecutorExecutor", "delete", "ExecutorExecutor"],
    ["SetMetadata", "set", "Metadata"],
    ["ListWorkflows", "list", "Workflows"],
    ["ListWorkflowJobFunctions", "list", "WorkflowJobFunctions"],
    ["GetStaticWebsite", "get", "StaticWebsite"],
    ["UnknownMethod", "perform", "resource"],
    ["", "perform", "resource"],
  ])("parses %s as { operation: %s, resourceType: %s }", (methodName, operation, resourceType) => {
    expect(parseMethodName(methodName)).toEqual({ operation, resourceType });
  });
});

describe("errorHandlingInterceptor", () => {
  test("preserves a raw disconnect for retry while exposing operation context", async () => {
    const original = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
    const req = {
      stream: false,
      service: OperatorService,
      method: OperatorService.method.getWorkspace,
      header: new Headers(),
      message: { id: "workspace-id" },
    } as unknown as UnaryRequest;
    const error = await errorHandlingInterceptor()(vi.fn().mockRejectedValue(original))(req).catch(
      (error: unknown) => error,
    );
    expect(error).toBe(original);
    expect(errorToJson(error).error).toMatchObject({
      code: "TRANSPORT_DISCONNECTED",
      suggestion: expect.stringContaining("before retrying"),
      context: {
        method: "GetWorkspace",
        transportCode: "ECONNRESET",
        identifiers: { id: "workspace-id" },
      },
    });
  });

  test("keeps the error details of a failed RPC", async () => {
    const detail = { type: "google.rpc.PreconditionFailure", value: new Uint8Array([10, 0]) };
    const original = Object.assign(new ConnectError("refused", Code.FailedPrecondition), {
      details: [detail],
    });
    const req = {
      stream: false,
      service: OperatorService,
      method: OperatorService.method.updateTailorDBType,
      header: new Headers(),
      message: { workspaceId: "workspace-id", namespaceName: "db" },
    } as unknown as UnaryRequest;
    const error = await errorHandlingInterceptor()(vi.fn().mockRejectedValue(original))(req).catch(
      (error: unknown) => error,
    );
    expect(error).toBeInstanceOf(ConnectError);
    expect(error).toMatchObject({ code: Code.FailedPrecondition, details: [detail] });
  });

  test.each([
    { code: Code.Unauthenticated, stableCode: "RPC_UNAUTHENTICATED" },
    { code: Code.PermissionDenied, stableCode: "RPC_PERMISSION_DENIED" },
    { code: Code.Unavailable, stableCode: "RPC_UNAVAILABLE" },
  ])("retains safe diagnostic context for $stableCode", async ({ code, stableCode }) => {
    const req = {
      stream: false,
      service: OperatorService,
      method: OperatorService.method.createTailorDBType,
      header: new Headers(),
      message: { workspaceId: "workspace-id", namespaceName: "db", token: "secret-sentinel" },
    } as unknown as UnaryRequest;
    const error = await errorHandlingInterceptor()(
      vi.fn().mockRejectedValue(new ConnectError("failed", code)),
    )(req).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(ConnectError);
    expect(errorToJson(error).error).toMatchObject({
      code: stableCode,
      suggestion: expect.any(String),
      context: {
        method: "CreateTailorDBType",
        identifiers: { workspaceId: "workspace-id", namespaceName: "db" },
      },
    });
    expect(JSON.stringify(errorToJson(error))).not.toContain("secret-sentinel");
    expect(errorToJson(error).error).not.toHaveProperty("next");
  });

  test("does not leak the request payload into the enhanced error message", async () => {
    const req = {
      stream: false,
      service: OperatorService,
      method: OperatorService.method.execScript,
      header: new Headers(),
      message: {
        workspaceId: "workspace-id",
        name: "query-gql.js",
        code: "export async function main() {}",
        arg: '{"endpoint":"https://app.example.com/query","accessToken":"not-a-real-token","query":"mutation { m }"}',
      },
    } as unknown as UnaryRequest;
    const next = vi
      .fn()
      .mockRejectedValue(new ConnectError("context deadline exceeded", Code.DeadlineExceeded));

    const promise = errorHandlingInterceptor()(next)(req);

    await expect(promise).rejects.toThrow(ConnectError);
    const error = await promise.catch((e: unknown) => e as ConnectError);
    expect(error.message).toContain("context deadline exceeded");
    expect(error.message).not.toContain("not-a-real-token");
    expect(error.message).not.toContain('"arg"');
  });

  test("includes allowlisted resource identifiers in the enhanced error message", async () => {
    const req = {
      stream: false,
      service: OperatorService,
      method: OperatorService.method.createTailorDBType,
      header: new Headers(),
      message: {
        workspaceId: "22222222-2222-2222-2222-222222222222",
        namespaceName: "shared-db",
        tailordbType: {
          $typeName: "tailor.v1.TailorDBType",
          name: "Order",
          description: "do-not-print-payload",
        },
      },
    } as unknown as UnaryRequest;
    const next = vi.fn().mockRejectedValue(new ConnectError("already exists", Code.AlreadyExists));

    const promise = errorHandlingInterceptor()(next)(req);

    await expect(promise).rejects.toThrow(ConnectError);
    const error = await promise.catch((e: unknown) => e as ConnectError);
    expect(error.message).toContain(
      "Failed to create TailorDBType (workspaceId: 22222222-2222-2222-2222-222222222222, namespaceName: shared-db, tailordbType.name: Order): already exists",
    );
    expect(error.message).not.toContain("do-not-print-payload");
  });

  test("surfaces id-like identifiers while keeping sensitive fields out", async () => {
    const req = {
      stream: false,
      service: OperatorService,
      method: OperatorService.method.resumeWorkflowExecution,
      header: new Headers(),
      message: {
        workspaceId: "22222222-2222-2222-2222-222222222222",
        executionId: "0189aaaa-bbbb-cccc-dddd-eeeeffff0000",
        authNamespace: "my-auth",
        email: "admin@example.com",
        secretmanagerSecretValue: "do-not-print-secret",
      },
    } as unknown as UnaryRequest;
    const next = vi.fn().mockRejectedValue(new ConnectError("not found", Code.NotFound));

    const promise = errorHandlingInterceptor()(next)(req);

    await expect(promise).rejects.toThrow(ConnectError);
    const error = await promise.catch((e: unknown) => e as ConnectError);
    expect(error.message).toContain("workspaceId: 22222222-2222-2222-2222-222222222222");
    expect(error.message).toContain("executionId: 0189aaaa-bbbb-cccc-dddd-eeeeffff0000");
    expect(error.message).toContain("authNamespace: my-auth");
    expect(error.message).not.toContain("admin@example.com");
    expect(error.message).not.toContain("do-not-print-secret");
  });

  test("surfaces method-scoped identifiers only on the methods that define them", async () => {
    const message = { trn: "trn:v1:workspace/staffing:tailordb/shared-db" };
    const makeReq = (
      method: (typeof OperatorService.method)[keyof typeof OperatorService.method],
    ) =>
      ({
        stream: false,
        service: OperatorService,
        method,
        header: new Headers(),
        message,
      }) as unknown as UnaryRequest;
    const next = () => vi.fn().mockRejectedValue(new ConnectError("not found", Code.NotFound));

    const onMetadata = await errorHandlingInterceptor()(next())(
      makeReq(OperatorService.method.setMetadata),
    ).catch((e: unknown) => e as ConnectError);
    const onOtherMethod = await errorHandlingInterceptor()(next())(
      makeReq(OperatorService.method.resumeWorkflowExecution),
    ).catch((e: unknown) => e as ConnectError);

    expect((onMetadata as ConnectError).message).toContain(
      "trn: trn:v1:workspace/staffing:tailordb/shared-db",
    );
    expect((onOtherMethod as ConnectError).message).not.toContain("trn:");
  });

  test("does not read names out of map or struct fields", async () => {
    // Map fields (e.g. metadata labels merged from the remote resource) and
    // google.protobuf.Struct payloads materialize without a nested message
    // $typeName, and their entries are not under the SDK's control.
    const req = {
      stream: false,
      service: OperatorService,
      method: OperatorService.method.setMetadata,
      header: new Headers(),
      message: {
        trn: "trn:v1:workspace/staffing:tailordb/shared-db",
        labels: { name: "arbitrary-remote-value" },
      },
    } as unknown as UnaryRequest;
    const next = vi.fn().mockRejectedValue(new ConnectError("not found", Code.NotFound));

    const promise = errorHandlingInterceptor()(next)(req);

    await expect(promise).rejects.toThrow(ConnectError);
    const error = await promise.catch((e: unknown) => e as ConnectError);
    expect(error.message).toContain("trn: trn:v1:workspace/staffing:tailordb/shared-db");
    expect(error.message).not.toContain("arbitrary-remote-value");
  });
});

describe("staticWebsiteNameFromPlaceholder", () => {
  test("extracts the name from a bare :url placeholder", () => {
    expect(staticWebsiteNameFromPlaceholder("my-site:url")).toBe("my-site");
  });

  test("extracts the name from a :url placeholder with a path suffix", () => {
    expect(staticWebsiteNameFromPlaceholder("my-site:url/callback")).toBe("my-site");
  });

  test("returns the value unchanged when it is not actually a placeholder", () => {
    expect(staticWebsiteNameFromPlaceholder("https://example.com")).toBe("https://example.com");
  });
});

describe("resolveStaticWebsiteUrls", () => {
  function makeClient(
    impl: (name: string) => Promise<MessageInitShape<typeof GetStaticWebsiteResponseSchema>>,
  ): OperatorClient {
    return mockOperatorClient({ getStaticWebsite: (request) => impl(request.name ?? "") });
  }

  test("resolves :url patterns to fetched URLs", async () => {
    const client = makeClient(async () => ({ staticwebsite: { url: "https://site.example.com" } }));

    const resolved = await resolveStaticWebsiteUrls(
      client,
      "ws-1",
      ["my-site:url", "my-site:url/callback", "https://literal.example.com"],
      "CORS",
    );

    expect(resolved).toEqual([
      "https://site.example.com",
      "https://site.example.com/callback",
      "https://literal.example.com",
    ]);
  });

  test("warns and drops entry when site is missing and not expected locally", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => {
      throw new ConnectError("not found", Code.NotFound);
    });

    const resolved = await resolveStaticWebsiteUrls(client, "ws-1", ["unknown:url"], "CORS");

    expect(resolved).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      'Static website "unknown" not found for CORS configuration. Excluding from CORS.',
    );
  });

  test("suppresses warning and keeps original pattern when site is expected locally", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => {
      throw new ConnectError("not found", Code.NotFound);
    });

    const resolved = await resolveStaticWebsiteUrls(
      client,
      "ws-1",
      ["my-site:url", "my-site:url/callback"],
      "CORS",
      { expectedLocalNames: new Set(["my-site"]) },
    );

    expect(resolved).toEqual(["my-site:url", "my-site:url/callback"]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("still warns when URL is not assigned yet, even when site is expected locally", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => ({ staticwebsite: { url: "" } }));

    const resolved = await resolveStaticWebsiteUrls(client, "ws-1", ["my-site:url"], "CORS", {
      expectedLocalNames: new Set(["my-site"]),
    });

    expect(resolved).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      'Static website "my-site" has no URL assigned yet. Excluding from CORS.',
    );
  });

  test("does not suppress non-NotFound errors even when site is expected locally", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => {
      throw new ConnectError("service unavailable", Code.Unavailable);
    });

    const resolved = await resolveStaticWebsiteUrls(client, "ws-1", ["my-site:url"], "CORS", {
      expectedLocalNames: new Set(["my-site"]),
    });

    expect(resolved).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      'Static website "my-site" not found for CORS configuration. Excluding from CORS.',
    );
  });

  test("re-throws a non-NotFound error instead of falling back when failOnUnexpectedError is set", async () => {
    const error = new ConnectError("service unavailable", Code.Unavailable);
    const client = makeClient(async () => {
      throw error;
    });

    await expect(
      resolveStaticWebsiteUrls(client, "ws-1", ["my-site:url"], "CORS", {
        failOnUnexpectedError: true,
      }),
    ).rejects.toThrow(error);
  });

  test("still keeps a NotFound entry unresolved when failOnUnexpectedError is set", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => {
      throw new ConnectError("not found", Code.NotFound);
    });

    const resolved = await resolveStaticWebsiteUrls(client, "ws-1", ["unknown:url"], "CORS", {
      failOnUnexpectedError: true,
      keepUnresolved: true,
    });

    expect(resolved).toEqual(["unknown:url"]);
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  test("fails instead of keeping an unresolved entry when a site has no URL yet, isn't expected locally, and failOnUnexpectedError is set", async () => {
    const client = makeClient(async () => ({ staticwebsite: { url: "" } }));

    await expect(
      resolveStaticWebsiteUrls(client, "ws-1", ["my-site:url"], "CORS", {
        failOnUnexpectedError: true,
        keepUnresolved: true,
      }),
    ).rejects.toThrow('Static website "my-site" exists but has no URL assigned yet.');
  });

  test("still keeps an unassigned-URL entry unresolved when the site is expected locally, even with failOnUnexpectedError", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => ({ staticwebsite: { url: "" } }));

    const resolved = await resolveStaticWebsiteUrls(client, "ws-1", ["my-site:url"], "CORS", {
      failOnUnexpectedError: true,
      keepUnresolved: true,
      expectedLocalNames: new Set(["my-site"]),
    });

    expect(resolved).toEqual(["my-site:url"]);
    expect(warnSpy).toHaveBeenCalledWith(
      'Static website "my-site" has no URL assigned yet. Leaving the CORS value unresolved.',
    );
  });

  test("looks up a site once even when multiple values reference it", async () => {
    const client = mockOperatorClient({
      getStaticWebsite: { staticwebsite: { url: "https://site.example.com" } },
    });

    const resolved = await resolveStaticWebsiteUrls(
      client,
      "ws-1",
      ["my-site:url", "my-site:url/callback"],
      "CORS",
    );

    expect(resolved).toEqual(["https://site.example.com", "https://site.example.com/callback"]);
    expect(client.getStaticWebsite).toHaveBeenCalledOnce();
  });

  test("reuses a lookup from a shared siteLookupCache instead of calling getStaticWebsite again", async () => {
    const client = mockOperatorClient({
      getStaticWebsite: { staticwebsite: { url: "https://site.example.com" } },
    });
    const siteLookupCache: NonNullable<
      Parameters<typeof resolveStaticWebsiteUrls>[4]
    >["siteLookupCache"] = new Map();

    await resolveStaticWebsiteUrls(client, "ws-1", ["my-site:url"], "CORS", { siteLookupCache });
    const resolved = await resolveStaticWebsiteUrls(
      client,
      "ws-1",
      ["my-site:url/callback"],
      "OAuth2 redirect URIs",
      {
        siteLookupCache,
      },
    );

    expect(resolved).toEqual(["https://site.example.com/callback"]);
    expect(client.getStaticWebsite).toHaveBeenCalledOnce();
  });
});

describe("resolveStaticWebsiteUrlsInEnv", () => {
  function makeClient(
    impl: (name: string) => Promise<MessageInitShape<typeof GetStaticWebsiteResponseSchema>>,
  ): OperatorClient {
    return mockOperatorClient({ getStaticWebsite: (request) => impl(request.name ?? "") });
  }

  test("resolves :url values and leaves every other value untouched", async () => {
    const client = makeClient(async () => ({ staticwebsite: { url: "https://site.example.com" } }));

    const resolved = await resolveStaticWebsiteUrlsInEnv(client, "ws-1", {
      SITE_URL: "my-site:url",
      CALLBACK_URL: "my-site:url/callback",
      API_URL: "https://literal.example.com",
      RETRIES: 3,
      DEBUG: false,
    });

    expect(resolved).toEqual({
      SITE_URL: "https://site.example.com",
      CALLBACK_URL: "https://site.example.com/callback",
      API_URL: "https://literal.example.com",
      RETRIES: 3,
      DEBUG: false,
    });
  });

  test("looks a site up once across records that share a lookup cache", async () => {
    const client = makeClient(async () => ({ staticwebsite: { url: "https://site.example.com" } }));
    const siteLookupCache = new Map();

    await resolveStaticWebsiteUrlsInEnv(client, "ws-1", { A: "my-site:url" }, { siteLookupCache });
    await resolveStaticWebsiteUrlsInEnv(client, "ws-1", { B: "my-site:url" }, { siteLookupCache });

    expect(client.getStaticWebsite).toHaveBeenCalledOnce();
  });

  test("names the service whose env keeps a placeholder", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => {
      throw new ConnectError("not found", Code.NotFound);
    });

    await resolveStaticWebsiteUrlsInEnv(
      client,
      "ws-1",
      { SITE_URL: "unknown:url" },
      { service: 'resolver namespace "shop-api"' },
    );

    expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
      'Static website "unknown" not found for resolver namespace "shop-api" env "SITE_URL" configuration. Leaving the resolver namespace "shop-api" env "SITE_URL" value unresolved.',
      'resolver namespace "shop-api" env "SITE_URL" keeps the unresolved value "unknown:url". The literal pattern is passed to your code at runtime.',
    ]);
  });

  test("returns the record as-is without a lookup when no value is a placeholder", async () => {
    const client = mockOperatorClient({ getStaticWebsite: {} });
    const env = { API_URL: "https://literal.example.com", RETRIES: 3 };

    const resolved = await resolveStaticWebsiteUrlsInEnv(client, "ws-1", env);

    expect(resolved).toBe(env);
    expect(client.getStaticWebsite).not.toHaveBeenCalled();
  });

  test("keeps the placeholder instead of dropping the key when the site is missing", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => {
      throw new ConnectError("not found", Code.NotFound);
    });

    const resolved = await resolveStaticWebsiteUrlsInEnv(client, "ws-1", {
      SITE_URL: "unknown:url",
    });

    expect(resolved).toEqual({ SITE_URL: "unknown:url" });
    expect(warnSpy).toHaveBeenCalledWith(
      'Static website "unknown" not found for env "SITE_URL" configuration. Leaving the env "SITE_URL" value unresolved.',
    );
    expect(warnSpy).toHaveBeenCalledWith(
      'env "SITE_URL" keeps the unresolved value "unknown:url". The literal pattern is passed to your code at runtime.',
    );
  });

  test("keeps the placeholder and points at the next deploy when the site is created later in this run", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => {
      throw new ConnectError("not found", Code.NotFound);
    });

    const resolved = await resolveStaticWebsiteUrlsInEnv(
      client,
      "ws-1",
      { SITE_URL: "my-site:url" },
      { expectedLocalNames: new Set(["my-site"]) },
    );

    expect(resolved).toEqual({ SITE_URL: "my-site:url" });
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      'env "SITE_URL" keeps the unresolved value "my-site:url" for now because static website "my-site" isn\'t available yet; this deploy rebuilds automatically once it is, to inject the real URL.',
    );
  });

  test("keeps the placeholder when the site exists but has no URL yet, for a name in expectedLocalNames", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => ({ staticwebsite: { url: "" } }));

    const resolved = await resolveStaticWebsiteUrlsInEnv(
      client,
      "ws-1",
      { SITE_URL: "my-site:url" },
      { expectedLocalNames: new Set(["my-site"]) },
    );

    expect(resolved).toEqual({ SITE_URL: "my-site:url" });
    expect(warnSpy).toHaveBeenCalledWith(
      'Static website "my-site" has no URL assigned yet. Leaving the env "SITE_URL" value unresolved.',
    );
  });

  test("fails instead of shipping the placeholder when the site has no URL yet and isn't in expectedLocalNames", async () => {
    const client = makeClient(async () => ({ staticwebsite: { url: "" } }));

    await expect(
      resolveStaticWebsiteUrlsInEnv(client, "ws-1", { SITE_URL: "my-site:url" }),
    ).rejects.toThrow('Static website "my-site" exists but has no URL assigned yet.');
  });

  test("fails instead of shipping the placeholder when the lookup fails with an unexpected error", async () => {
    const error = new ConnectError("service unavailable", Code.Unavailable);
    const client = makeClient(async () => {
      throw error;
    });

    await expect(
      resolveStaticWebsiteUrlsInEnv(client, "ws-1", { SITE_URL: "my-site:url" }),
    ).rejects.toThrow(error);
  });

  test("looks up a site once even when multiple env keys reference it", async () => {
    const client = mockOperatorClient({
      getStaticWebsite: { staticwebsite: { url: "https://site.example.com" } },
    });

    const resolved = await resolveStaticWebsiteUrlsInEnv(client, "ws-1", {
      SITE_URL: "my-site:url",
      CALLBACK_URL: "my-site:url/callback",
    });

    expect(resolved).toEqual({
      SITE_URL: "https://site.example.com",
      CALLBACK_URL: "https://site.example.com/callback",
    });
    expect(client.getStaticWebsite).toHaveBeenCalledOnce();
  });
});

describe("fetchMachineUserToken", () => {
  const fetchMock = vi.fn();
  const connectTimeoutError = () =>
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("Connect Timeout Error"), {
        code: "UND_ERR_CONNECT_TIMEOUT",
      }),
    });

  aroundEach(async (runTest) => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    try {
      await runTest();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  test("returns the parsed token on success", async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({ token_type: "Bearer", access_token: "token-1", expires_in: 3600 }),
    });
    using registerSecretSpy = vi.spyOn(logger, "registerSecret").mockImplementation(() => {});

    const result = await fetchMachineUserToken("https://example.com", "client-id", "client-secret");

    expect(result).toEqual({ token_type: "Bearer", access_token: "token-1", expires_in: 3600 });
    expect(registerSecretSpy).toHaveBeenCalledWith("client-secret");
    expect(registerSecretSpy).toHaveBeenCalledWith("token-1");
  });

  test("retries a connection timeout after 500ms", async () => {
    vi.useFakeTimers();
    using randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5);
    fetchMock.mockRejectedValueOnce(connectTimeoutError()).mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({ token_type: "Bearer", access_token: "token-1", expires_in: 3600 }),
    });

    const token = fetchMachineUserToken("https://example.com", "client-id", "client-secret");
    const result = token.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(499);
    expect(fetchMock).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expect(result).resolves.toEqual({
      ok: true,
      value: { token_type: "Bearer", access_token: "token-1", expires_in: 3600 },
    });

    expect(fetchMock.mock.calls[1]).toEqual(fetchMock.mock.calls[0]);
    expect(randomSpy).toHaveBeenCalledOnce();
  });

  test("stops after three connection timeouts and preserves the last error", async () => {
    vi.useFakeTimers();
    using randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5);
    const errors = [connectTimeoutError(), connectTimeoutError(), connectTimeoutError()];
    for (const error of errors) {
      fetchMock.mockRejectedValueOnce(error);
    }

    const token = fetchMachineUserToken("https://example.com", "client-id", "client-secret");
    const result = token.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(500);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await expect(result).resolves.toEqual({ ok: false, error: errors[2] });
    expect(randomSpy).toHaveBeenCalledTimes(2);
  });

  test("does not retry other fetch failures", async () => {
    const socketError = new TypeError("fetch failed", {
      cause: Object.assign(new Error("Socket Error"), { code: "UND_ERR_SOCKET" }),
    });
    fetchMock.mockRejectedValue(socketError);

    await expect(
      fetchMachineUserToken("https://example.com", "client-id", "client-secret"),
    ).rejects.toBe(socketError);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  test("includes status, statusText, and response body in the error on failure", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 403,
      statusText: "Forbidden",
      text: () => Promise.resolve("access denied"),
    });

    await expect(
      fetchMachineUserToken("https://example.com", "client-id", "client-secret"),
    ).rejects.toMatchObject({
      code: "MACHINE_USER_TOKEN_FAILED",
      message: "Failed to fetch machine user token: 403 Forbidden access denied",
      context: { status: 403 },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  test("falls back to an empty body when reading the response body fails", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: "Internal Server Error",
      text: () => Promise.reject(new Error("stream already read")),
    });

    await expect(
      fetchMachineUserToken("https://example.com", "client-id", "client-secret"),
    ).rejects.toThrow("Failed to fetch machine user token: 500 Internal Server Error");
  });
});

describe("fetchPlatformMachineUserToken", () => {
  const fetchMock = vi.fn();
  const connectTimeoutError = () =>
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("Connect Timeout Error"), {
        code: "UND_ERR_CONNECT_TIMEOUT",
      }),
    });
  const discoveryResponse = () => ({
    ok: true,
    status: 200,
    headers: new Headers({ "Content-Type": "application/json" }),
    json: () =>
      Promise.resolve({ token_endpoint: "https://api.tailor.tech/auth/platform/oauth2/token" }),
  });
  const tokenResponse = () => ({
    ok: true,
    status: 200,
    headers: new Headers({ "Content-Type": "application/json" }),
    json: () =>
      Promise.resolve({ token_type: "bearer", access_token: "token-1", expires_in: 3600 }),
  });

  aroundEach(async (runTest) => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    try {
      await runTest();
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  test("registers the client secret and access token on success", async () => {
    fetchMock.mockResolvedValueOnce(discoveryResponse()).mockResolvedValueOnce(tokenResponse());
    using registerSecretSpy = vi.spyOn(logger, "registerSecret").mockImplementation(() => {});

    const token = await fetchPlatformMachineUserToken("client-id", "client-secret");

    expect(token.accessToken).toBe("token-1");
    expect(registerSecretSpy).toHaveBeenCalledWith("client-secret");
    expect(registerSecretSpy).toHaveBeenCalledWith("token-1");
  });

  test("retries a connection timeout on the discovery request after 500ms", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    fetchMock
      .mockRejectedValueOnce(connectTimeoutError())
      .mockResolvedValueOnce(discoveryResponse())
      .mockResolvedValueOnce(tokenResponse());

    const result = fetchPlatformMachineUserToken("client-id", "client-secret").then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(499);
    expect(fetchMock).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({
      ok: true,
      value: { accessToken: "token-1" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test("retries a connection timeout on the token request after 500ms", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    fetchMock
      .mockResolvedValueOnce(discoveryResponse())
      .mockRejectedValueOnce(connectTimeoutError())
      .mockResolvedValueOnce(discoveryResponse())
      .mockResolvedValueOnce(tokenResponse());

    const result = fetchPlatformMachineUserToken("client-id", "client-secret").then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(499);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toMatchObject({
      ok: true,
      value: { accessToken: "token-1" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  test("stops after three connection timeouts and preserves the last error", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const errors = [connectTimeoutError(), connectTimeoutError(), connectTimeoutError()];
    for (const error of errors) {
      fetchMock.mockRejectedValueOnce(error);
    }

    const result = fetchPlatformMachineUserToken("client-id", "client-secret").then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(500);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await expect(result).resolves.toEqual({ ok: false, error: errors[2] });
  });

  test("does not retry other fetch failures", async () => {
    const socketError = new TypeError("fetch failed", {
      cause: Object.assign(new Error("Socket Error"), { code: "UND_ERR_SOCKET" }),
    });
    fetchMock.mockRejectedValue(socketError);

    await expect(fetchPlatformMachineUserToken("client-id", "client-secret")).rejects.toBe(
      socketError,
    );
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe("closeConnectionPool", () => {
  const currentGeneration = Symbol.for("undici.globalDispatcher.2");
  const legacyGeneration = Symbol.for("undici.globalDispatcher.1");
  const globals = globalThis as Record<symbol, unknown>;
  const setDispatcher = (key: symbol, value: unknown) => {
    globals[key] = value;
  };

  aroundEach(async (runTest) => {
    const originals = [currentGeneration, legacyGeneration].map(
      (key) => [key, Object.hasOwn(globals, key), globals[key]] as const,
    );
    await runTest();
    for (const [key, existed, value] of originals) {
      if (existed) {
        globals[key] = value;
      } else {
        delete globals[key];
      }
    }
  });

  test("closes only the newest dispatcher generation", async () => {
    const closeCurrent = vi.fn().mockResolvedValue(undefined);
    const closeLegacy = vi.fn().mockResolvedValue(undefined);
    setDispatcher(currentGeneration, { close: closeCurrent });
    setDispatcher(legacyGeneration, { close: closeLegacy });

    await closeConnectionPool();

    expect(closeCurrent).toHaveBeenCalledTimes(1);
    expect(closeLegacy).not.toHaveBeenCalled();
  });

  test("falls back to the legacy dispatcher generation", async () => {
    const closeLegacy = vi.fn().mockResolvedValue(undefined);
    setDispatcher(currentGeneration, undefined);
    setDispatcher(legacyGeneration, { close: closeLegacy });

    await closeConnectionPool();

    expect(closeLegacy).toHaveBeenCalledTimes(1);
  });

  test("resolves when no dispatcher is installed", async () => {
    setDispatcher(currentGeneration, undefined);
    setDispatcher(legacyGeneration, undefined);

    await expect(closeConnectionPool()).resolves.toBeUndefined();
  });

  test("resolves when the dispatcher exposes a non-callable close", async () => {
    setDispatcher(currentGeneration, { close: "not a function" });
    setDispatcher(legacyGeneration, undefined);

    await expect(closeConnectionPool()).resolves.toBeUndefined();
  });
});
