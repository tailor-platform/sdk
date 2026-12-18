import { getEventListeners } from "node:events";
import * as http2 from "node:http2";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { neverAnswers } from "#/cli/test-helpers/deadline-read";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { withCallSignal, withReadSignal } from "./call-signal";
import { initOperatorClient, registerAccessTokenSource } from "./client";
import type { AddressInfo } from "node:net";

describe("withCallSignal", () => {
  test("without a signal, binds the client itself and returns what the call returns", async () => {
    const client = mockOperatorClient({ listWorkspaces: { workspaces: [] } });

    await expect(
      withCallSignal(undefined, async (call) => {
        expect(call.bind(client)).toBe(client);
        return "done";
      }),
    ).resolves.toBe("done");
  });

  test("aborts a read in flight and rejects with the signal's reason", async () => {
    const controller = new AbortController();
    const sent = Promise.withResolvers<void>();
    const client = mockOperatorClient({
      listWorkspaces: (_request, options) => {
        sent.resolve();
        return neverAnswers(options?.signal);
      },
    });

    const call = withCallSignal(controller.signal, async (scope) =>
      scope.bind(client).listWorkspaces({}),
    );
    await sent.promise;
    controller.abort("stopped");

    await expect(call).rejects.toBe("stopped");
  });

  test("rejects without running when the signal aborts while the call starts", async () => {
    const controller = new AbortController();
    const client = mockOperatorClient({
      getWorkspace: (_request, options) => neverAnswers(options?.signal),
    });

    const call = withCallSignal(controller.signal, async (scope) =>
      scope.bind(client).getWorkspace({}),
    );
    controller.abort("stopped");

    await expect(call).rejects.toBe("stopped");
    expect(client.getWorkspace).not.toHaveBeenCalled();
  });

  test("rejects with the reason without running when the signal already aborted", async () => {
    let ran = false;

    await expect(
      withCallSignal(AbortSignal.abort("stopped"), async () => {
        ran = true;
      }),
    ).rejects.toBe("stopped");
    expect(ran).toBe(false);
  });

  test("keeps a change from being sent once the signal aborted", async () => {
    const controller = new AbortController();
    const client = mockOperatorClient({
      getWorkspace: {},
      createWorkspace: {},
    });

    const call = withCallSignal(controller.signal, async (scope) => {
      const bound = scope.bind(client);
      await bound.getWorkspace({});
      controller.abort("stopped");
      return await bound.createWorkspace({});
    });

    await expect(call).rejects.toBe("stopped");
    expect(client.createWorkspace).not.toHaveBeenCalled();
  });

  test("finishes a change already sent and what follows it, and returns", async () => {
    const controller = new AbortController();
    const client = mockOperatorClient({
      createWorkspace: async () => {
        controller.abort("stopped");
        return {};
      },
      getWorkspace: {},
      deleteWorkspace: {},
    });

    const call = withCallSignal(controller.signal, async (scope) => {
      const bound = scope.bind(client);
      await bound.createWorkspace({});
      await bound.getWorkspace({});
      await bound.deleteWorkspace({});
      return "created";
    });

    await expect(call).resolves.toBe("created");
    expect(client.deleteWorkspace).toHaveBeenCalledWith({}, undefined);
  });

  test("lets a read in flight when the first change is sent finish after an abort", async () => {
    const controller = new AbortController();
    const read = Promise.withResolvers<{ workspaces: [] }>();
    const client = mockOperatorClient({
      listWorkspaces: () => read.promise,
      createWorkspace: {},
    });

    const call = withCallSignal(controller.signal, async (scope) => {
      const bound = scope.bind(client);
      const listed = bound.listWorkspaces({});
      await bound.createWorkspace({});
      controller.abort("stopped");
      read.resolve({ workspaces: [] });
      return await listed;
    });

    await expect(call).resolves.toEqual({ workspaces: [] });
    expect(client.listWorkspaces.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
  });

  test("rejects with the reason when the call swallows its aborted read", async () => {
    const controller = new AbortController();
    const sent = Promise.withResolvers<void>();
    const client = mockOperatorClient({
      getWorkspace: (_request, options) => {
        sent.resolve();
        return neverAnswers(options?.signal);
      },
    });

    const call = withCallSignal(controller.signal, async (scope) => {
      await scope
        .bind(client)
        .getWorkspace({})
        .catch(() => undefined);
      return "partial";
    });
    await sent.promise;
    controller.abort("stopped");

    await expect(call).rejects.toBe("stopped");
  });

  test("leaves the requests of a bound client to the caller once the call settles", async () => {
    const controller = new AbortController();
    const client = mockOperatorClient({ getWorkspace: {} });

    const bound = await withCallSignal(controller.signal, async (scope) => scope.bind(client));
    controller.abort("stopped");

    await expect(bound.getWorkspace({})).resolves.toEqual({});
    expect(client.getWorkspace).toHaveBeenCalledWith({}, undefined);
  });

  test("passes a read's options on as they are when they carry the call's own signal", async () => {
    const { signal } = new AbortController();
    const client = mockOperatorClient({ getWorkspace: {} });
    const options = { signal, timeoutMs: 5 };

    await withCallSignal(signal, async (scope) => scope.bind(client).getWorkspace({}, options));

    expect(client.getWorkspace.mock.calls[0]?.[1]).toBe(options);
  });

  test("still lets the caller's own signal abort a read, keeping its other options", async () => {
    const own = new AbortController();
    const sent = Promise.withResolvers<void>();
    const client = mockOperatorClient({
      getWorkspace: (_request, options) => {
        sent.resolve();
        return neverAnswers(options?.signal);
      },
    });

    const call = withCallSignal(new AbortController().signal, async (scope) =>
      scope.bind(client).getWorkspace({}, { signal: own.signal, timeoutMs: 5 }),
    );
    await sent.promise;
    own.abort("own");

    await expect(call).rejects.toMatchObject({ cause: "own" });
    expect(client.getWorkspace.mock.calls[0]?.[1]?.timeoutMs).toBe(5);
  });

  test("aborts a read that carries the caller's own signal when the call's signal aborts", async () => {
    const controller = new AbortController();
    const sent = Promise.withResolvers<void>();
    const client = mockOperatorClient({
      getWorkspace: (_request, options) => {
        sent.resolve();
        return neverAnswers(options?.signal);
      },
    });

    const call = withCallSignal(controller.signal, async (scope) =>
      scope.bind(client).getWorkspace({}, { signal: new AbortController().signal }),
    );
    await sent.promise;
    controller.abort("stopped");

    await expect(call).rejects.toBe("stopped");
  });

  test("rejects with the call's own error when it fails after a change it sent and an abort", async () => {
    const controller = new AbortController();
    const failure = new Error("failed");
    const client = mockOperatorClient({
      createWorkspace: async () => {
        controller.abort("stopped");
        return {};
      },
    });

    const call = withCallSignal(controller.signal, async (scope) => {
      await scope.bind(client).createWorkspace({});
      throw failure;
    });

    await expect(call).rejects.toBe(failure);
  });

  test("hands back a streaming read as a stream", async () => {
    const client = mockOperatorClient({
      async *downloadFunctionRegistryScript() {
        yield { payload: { case: "chunk" as const, value: new Uint8Array([1]) } };
      },
    });

    const chunks = await withCallSignal(new AbortController().signal, async (scope) => {
      const received = [];
      for await (const chunk of scope.bind(client).downloadFunctionRegistryScript({})) {
        received.push(chunk);
      }
      return received;
    });

    expect(chunks).toHaveLength(1);
  });
});

describe("withReadSignal", () => {
  test("stops at a checkpoint once the signal aborted, though a change was sent", async () => {
    const controller = new AbortController();
    const client = mockOperatorClient({ createWorkspace: {} });

    const call = withReadSignal(controller.signal, async (scope) => {
      await scope.bind(client).createWorkspace({});
      controller.abort("stopped");
      scope.checkpoint();
    });

    await expect(call).rejects.toBe("stopped");
  });

  test("lets a read in flight after a checkpoint finish once a change was sent", async () => {
    const controller = new AbortController();
    const read = Promise.withResolvers<{ workspaces: [] }>();
    const client = mockOperatorClient({
      createWorkspace: {},
      listWorkspaces: () => read.promise,
    });

    const call = withReadSignal(controller.signal, async (scope) => {
      const bound = scope.bind(client);
      await bound.createWorkspace({});
      scope.checkpoint();
      const listed = bound.listWorkspaces({});
      controller.abort("stopped");
      read.resolve({ workspaces: [] });
      return await listed;
    });

    await expect(call).resolves.toEqual({ workspaces: [] });
  });

  test("keeps a change after a checkpoint from being sent once the signal aborted", async () => {
    const controller = new AbortController();
    const client = mockOperatorClient({ createWorkspace: {}, deleteWorkspace: {} });

    const call = withReadSignal(controller.signal, async (scope) => {
      const bound = scope.bind(client);
      await bound.createWorkspace({});
      scope.checkpoint();
      controller.abort("stopped");
      return await bound.deleteWorkspace({});
    });

    await expect(call).rejects.toBe("stopped");
    expect(client.deleteWorkspace).not.toHaveBeenCalled();
  });

  test("rejects a change with the signal's reason once it aborted, sending nothing", async () => {
    const controller = new AbortController();
    const client = mockOperatorClient({ createWorkspace: {} });

    const call = withReadSignal(controller.signal, async (scope) => {
      controller.abort("stopped");
      return await scope
        .bind(client)
        .createWorkspace({})
        .catch((error: unknown) => error);
    });

    await expect(call).resolves.toBe("stopped");
    expect(client.createWorkspace).not.toHaveBeenCalled();
  });
});

describe.each([
  ["withCallSignal", withCallSignal],
  ["withReadSignal", withReadSignal],
])("%s", (_name, run) => {
  test("leaves no abort listener on its signal once the call settles", async () => {
    const controller = new AbortController();

    await run(controller.signal, async () => "done");

    expect(getEventListeners(controller.signal, "abort")).toEqual([]);
  });
});

describe("changes through a client initOperatorClient builds", () => {
  const workspaceId = "11111111-2222-4333-8444-555555555555";
  let server: http2.Http2Server;
  let platformUrl = "";
  const sessions = new Set<http2.ServerHttp2Session>();
  const received: string[] = [];
  const arrivals = new Map<string, () => void>();
  const arrival = (method: string) =>
    new Promise<void>((resolve) => {
      arrivals.set(method, resolve);
    });

  beforeAll(async () => {
    server = http2.createServer((req, res) => {
      const method = req.url.split("/").at(-1) ?? "";
      received.push(method);
      arrivals.get(method)?.();
      req.on("data", () => {});
      req.on("end", () => {
        const delay = req.url.endsWith("/GetWorkspace") ? 150 : 0;
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/proto" });
          res.end();
        }, delay);
      });
    });
    server.on("session", (session) => sessions.add(session));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    platformUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    // Node 22's server.close() waits for the clients' idle sessions to close.
    for (const session of sessions) session.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function gatedClient(token: string) {
    received.length = 0;
    return await initOperatorClient(token, { platformUrl });
  }

  test("keeps a change from being sent when the signal aborts while its access token renews", async () => {
    const controller = new AbortController();
    registerAccessTokenSource("gate-renewing", {
      current: async () => {
        controller.abort("stopped");
        await new Promise((resolve) => setTimeout(resolve, 20));
        return "gate-renewing";
      },
      replaceRejected: async () => undefined,
    });
    const client = await gatedClient("gate-renewing");

    const call = withCallSignal(controller.signal, async (scope) =>
      scope.bind(client).deleteWorkspace({ workspaceId }),
    );

    await expect(call).rejects.toBe("stopped");
    expect(received).toEqual([]);
  });

  test("keeps a change from being sent when the signal aborts while it waits for a request slot", async () => {
    vi.stubEnv("TAILOR_APPLY_CONCURRENCY", "1");
    const controller = new AbortController();
    const client = await gatedClient("gate-slot");
    vi.unstubAllEnvs();

    const readArrived = arrival("GetWorkspace");

    const call = withCallSignal(controller.signal, async (scope) => {
      const bound = scope.bind(client);
      const read = bound.getWorkspace({ workspaceId }).catch(() => undefined);
      const change = bound.deleteWorkspace({ workspaceId });
      await readArrived;
      controller.abort("stopped");
      await read;
      return await change;
    });

    await expect(call).rejects.toBe("stopped");
    expect(received).toEqual(["GetWorkspace"]);
  });

  test("keeps a change after a checkpoint from being sent when the signal aborts while its token renews", async () => {
    const controller = new AbortController();
    let lookups = 0;
    registerAccessTokenSource("gate-checkpoint", {
      current: async () => {
        lookups += 1;
        if (lookups === 2) controller.abort("stopped");
        return "gate-checkpoint";
      },
      replaceRejected: async () => undefined,
    });
    const client = await gatedClient("gate-checkpoint");

    const call = withReadSignal(controller.signal, async (scope) => {
      const bound = scope.bind(client);
      await bound.createWorkspace({ workspaceName: "w", workspaceRegion: "us-west" });
      scope.checkpoint();
      return await bound.deleteWorkspace({ workspaceId });
    });

    await expect(call).rejects.toBe("stopped");
    expect(received).toEqual(["CreateWorkspace"]);
  });

  test("lets the enclosing call finish once a call inside it sent a change", async () => {
    const controller = new AbortController();
    const client = await gatedClient("gate-nested");

    const call = withCallSignal(controller.signal, async (outer) => {
      const bound = outer.bind(client);
      await withCallSignal(controller.signal, async (inner) =>
        inner.bind(bound).deleteWorkspace({ workspaceId }),
      );
      const read = bound.getWorkspace({ workspaceId });
      controller.abort("stopped");
      return await read;
    });

    await expect(call).resolves.toBeDefined();
    expect(received).toEqual(["DeleteWorkspace", "GetWorkspace"]);
  });
});
