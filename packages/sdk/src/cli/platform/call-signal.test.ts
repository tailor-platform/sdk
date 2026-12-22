import { getEventListeners } from "node:events";
import * as http2 from "node:http2";
import {
  createContextKey,
  createContextValues,
  type CallOptions,
  type ContextKey,
} from "@connectrpc/connect";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { neverAnswers } from "#/cli/test-helpers/deadline-read";
import { mockOperatorClient, withSendGate } from "#/cli/test-helpers/operator-client";
import { logger } from "#/cli/ui/logger";
import { markGated, withCallSignal, withReadSignal } from "./call-signal";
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
  test("stops before a step once the signal aborted, though a change was sent", async () => {
    const controller = new AbortController();
    const client = mockOperatorClient({ createWorkspace: {} });
    const run = vi.fn(async () => {});

    const call = withReadSignal(controller.signal, async (scope) => {
      await scope.bind(client).createWorkspace({});
      controller.abort("stopped");
      await scope.step(run);
    });

    await expect(call).rejects.toBe("stopped");
    expect(run).not.toHaveBeenCalled();
  });

  test("lets a read in flight in a step finish once a change was sent", async () => {
    const controller = new AbortController();
    const read = Promise.withResolvers<{ workspaces: [] }>();
    const client = mockOperatorClient({
      createWorkspace: {},
      listWorkspaces: () => read.promise,
    });

    const call = withReadSignal(controller.signal, async (scope) => {
      const bound = scope.bind(client);
      await bound.createWorkspace({});
      return await scope.step(async () => {
        const listed = bound.listWorkspaces({});
        controller.abort("stopped");
        read.resolve({ workspaces: [] });
        return await listed;
      });
    });

    await expect(call).resolves.toEqual({ workspaces: [] });
  });

  test("keeps a step's change from being sent once the signal aborted, and sends the call's changes after the step", async () => {
    const controller = new AbortController();
    const client = mockOperatorClient({
      createWorkspace: {},
      deleteWorkspace: {},
      updateWorkspace: {},
    });

    const call = withReadSignal(controller.signal, async (scope) => {
      const bound = scope.bind(client);
      await bound.createWorkspace({});
      const step = scope.step(async () => {
        controller.abort("stopped");
        return await bound.deleteWorkspace({});
      });
      await expect(step).rejects.toBe("stopped");
      return await bound.updateWorkspace({});
    });

    await expect(call).resolves.toEqual({});
    expect(client.deleteWorkspace).not.toHaveBeenCalled();
  });

  test("sends the call's changes after a step that sent one, though the signal aborted", async () => {
    const controller = new AbortController();
    const client = mockOperatorClient({ createWorkspace: {}, deleteWorkspace: {} });

    const call = withReadSignal(controller.signal, async (scope) => {
      const bound = scope.bind(client);
      await scope.step(() => bound.createWorkspace({}));
      controller.abort("stopped");
      return await bound.deleteWorkspace({});
    });

    await expect(call).resolves.toEqual({});
  });

  test("keeps the change of a step inside another from being sent once the signal aborted, when the outer step sent none", async () => {
    const controller = new AbortController();
    const client = mockOperatorClient({ createWorkspace: {}, deleteWorkspace: {} });

    const call = withReadSignal(controller.signal, async (scope) => {
      const bound = scope.bind(client);
      await bound.createWorkspace({});
      return await scope.step(async () => {
        await scope.step(async () => {});
        controller.abort("stopped");
        return await bound.deleteWorkspace({});
      });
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

describe("changes through a client that checks them as they are sent", () => {
  const sendGateById: ContextKey<(() => void) | undefined> = {
    id: Symbol.for("@tailor-platform/sdk/send-gate"),
    defaultValue: undefined,
  };
  const resendGateById: ContextKey<(() => AbortSignal) | undefined> = {
    id: Symbol.for("@tailor-platform/sdk/resend-gate"),
    defaultValue: undefined,
  };

  function finishUnlessCutOff(options: CallOptions | undefined, release: Promise<void>) {
    return new Promise<object>((resolve, reject) => {
      if (options?.signal?.aborted) reject(new Error("cut off"));
      options?.signal?.addEventListener("abort", () => reject(new Error("cut off")));
      void release.then(() => resolve({}));
    });
  }

  test.each([
    { when: "before", abortFirst: true, settled: { rejected: "stopped" } },
    { when: "after", abortFirst: false, settled: { resolved: {} } },
  ])(
    "checks a change through a client another copy of the SDK built right before it is sent, when the signal aborts $when",
    async ({ abortFirst, settled }) => {
      const controller = new AbortController();
      const client = mockOperatorClient({
        deleteWorkspace: async (_request, options) => {
          if (abortFirst) controller.abort("stopped");
          const gate = options?.contextValues?.get(sendGateById);
          gate?.();
          controller.abort("stopped");
          return {};
        },
      });
      Object.defineProperty(client, Symbol.for("@tailor-platform/sdk/gated-client"), {
        value: true,
      });

      const call = withCallSignal(controller.signal, async (scope) =>
        scope.bind(client).deleteWorkspace({}),
      );

      await expect(
        call.then(
          (resolved) => ({ resolved }),
          (rejected: unknown) => ({ rejected }),
        ),
      ).resolves.toEqual(settled);
    },
  );

  test("passes on the options of the change it checks", async () => {
    const own = createContextKey("none");
    const client = mockOperatorClient({ deleteWorkspace: {} });

    await withCallSignal(new AbortController().signal, async (scope) =>
      scope
        .bind(withSendGate(client))
        .deleteWorkspace(
          {},
          { timeoutMs: 1234, contextValues: createContextValues().set(own, "given") },
        ),
    );

    const options = client.deleteWorkspace.mock.calls[0]?.[1];
    expect({
      timeoutMs: options?.timeoutMs,
      own: options?.contextValues?.get(own),
    }).toEqual({ timeoutMs: 1234, own: "given" });
  });

  /**
   * Send a change as a client from `initOperatorClient()` of any copy of the SDK does: check it.
   * @param options - Options of the change
   * @returns The change's response
   */
  function sendOnce(options: CallOptions | undefined) {
    const send = options?.contextValues?.get(sendGateById);
    send?.();
    return {};
  }

  /**
   * Send a change as a client from `initOperatorClient()` of any copy of the SDK does when its
   * attempts never reach the Platform: check it, then for each retry prepare it, wait, and check it
   * again.
   * @param options - Options of the change
   * @param beforeRetries - Each runs after an attempt fails and before the next one is checked
   * @returns The change's response
   */
  async function sendAgain(
    options: CallOptions | undefined,
    ...beforeRetries: Array<() => unknown>
  ) {
    const send = options?.contextValues?.get(sendGateById);
    const resend = options?.contextValues?.get(resendGateById);
    send?.();
    for (const beforeRetry of beforeRetries) {
      resend?.();
      await beforeRetry();
      send?.();
    }
    return {};
  }

  test.each([
    { when: "before its retry is prepared", abortBeforeResend: true },
    { when: "while its retry waits", abortBeforeResend: false },
  ])(
    "refuses to send again a first change that never reached the Platform, aborting the call's reads, when the signal aborts $when",
    async ({ abortBeforeResend }) => {
      const controller = new AbortController();
      const release = Promise.withResolvers<void>();
      const client = markGated(
        mockOperatorClient({
          getWorkspace: (_request, options) => finishUnlessCutOff(options, release.promise),
          deleteWorkspace: async (_request, options) => {
            const send = options?.contextValues?.get(sendGateById);
            const resend = options?.contextValues?.get(resendGateById);
            send?.();
            if (abortBeforeResend) controller.abort("stopped");
            const stop = resend?.();
            controller.abort("stopped");
            expect(stop?.aborted).toBe(true);
            send?.();
            return {};
          },
        }),
      );
      let read: Promise<unknown> = Promise.resolve();

      const call = withCallSignal(controller.signal, async (scope) => {
        const bound = scope.bind(client);
        read = bound.getWorkspace({}).catch((error: unknown) => error);
        return await bound.deleteWorkspace({});
      });

      await expect(call).rejects.toBe("stopped");
      release.resolve();
      await expect(read).resolves.toBe("stopped");
    },
  );

  test("sends again a change that never reached the Platform after the call sent another, though the signal aborted", async () => {
    const controller = new AbortController();
    const client = markGated(
      mockOperatorClient({
        createWorkspace: async (_request, options) => sendOnce(options),
        deleteWorkspace: async (_request, options) =>
          await sendAgain(options, () => controller.abort("stopped")),
      }),
    );

    const call = withCallSignal(controller.signal, async (scope) => {
      const bound = scope.bind(client);
      await bound.createWorkspace({});
      return await bound.deleteWorkspace({});
    });

    await expect(call).resolves.toEqual({});
  });

  test("sends again a first change that never reached the Platform once the call sent another between its attempts, though the signal aborted", async () => {
    const controller = new AbortController();
    const firstRetry = Promise.withResolvers<void>();
    const secondRetry = Promise.withResolvers<void>();
    const secondRetryWaits = Promise.withResolvers<void>();
    const client = markGated(
      mockOperatorClient({
        createWorkspace: async (_request, options) => sendOnce(options),
        deleteWorkspace: async (_request, options) =>
          await sendAgain(
            options,
            () => firstRetry.promise,
            () => {
              secondRetryWaits.resolve();
              return secondRetry.promise;
            },
          ),
      }),
    );

    const call = withCallSignal(controller.signal, async (scope) => {
      const bound = scope.bind(client);
      const first = bound.deleteWorkspace({});
      await bound.createWorkspace({});
      firstRetry.resolve();
      await secondRetryWaits.promise;
      controller.abort("stopped");
      secondRetry.resolve();
      return await first;
    });

    await expect(call).resolves.toEqual({});
  });

  test.each([
    { first: "the call's first change", inStep: false, read: "stopped", changes: 0 },
    { first: "a step's first change after the call sent one", inStep: true, read: {}, changes: 1 },
  ])(
    "stops later changes once it refused to send $first again, settling a read in flight as $read",
    async ({ inStep, read: readSettled, changes }) => {
      const controller = new AbortController();
      const retry = Promise.withResolvers<void>();
      const client = markGated(
        mockOperatorClient({
          createWorkspace: async (_request, options) => sendOnce(options),
          deleteWorkspace: async (_request, options) =>
            await sendAgain(options, () => retry.promise),
          getWorkspace: (_request, options) => finishUnlessCutOff(options, retry.promise),
        }),
      );
      let read: Promise<unknown> = Promise.resolve();

      const call = withReadSignal(controller.signal, async (scope) => {
        const bound = scope.bind(client);
        if (inStep) await bound.createWorkspace({});
        const run = async () => {
          const first = bound.deleteWorkspace({}).catch(() => undefined);
          read = bound.getWorkspace({}).catch((error: unknown) => error);
          controller.abort("stopped");
          retry.resolve();
          await first;
          await bound.createWorkspace({});
        };
        await (inStep ? scope.step(run) : run());
      });

      await expect(call).rejects.toBe("stopped");
      await expect(read).resolves.toEqual(readSettled);
      expect(client.createWorkspace).toHaveBeenCalledTimes(changes);
    },
  );

  test("sends again a change of the call during a later step, though the signal aborts during the step", async () => {
    const controller = new AbortController();
    const retry = Promise.withResolvers<void>();
    const client = markGated(
      mockOperatorClient({
        createWorkspace: async (_request, options) => sendOnce(options),
        deleteWorkspace: async (_request, options) => await sendAgain(options, () => retry.promise),
      }),
    );

    const call = withReadSignal(controller.signal, async (scope) => {
      const bound = scope.bind(client);
      await bound.createWorkspace({});
      const deleted = bound.deleteWorkspace({});
      await scope.step(async () => {
        controller.abort("stopped");
        retry.resolve();
        await deleted;
      });
      return await deleted;
    });

    await expect(call).resolves.toEqual({});
  });

  test("keeps a step's first change from being sent once the signal aborted, though a change of the call was sent again during the step", async () => {
    const controller = new AbortController();
    const retry = Promise.withResolvers<void>();
    const client = markGated(
      mockOperatorClient({
        createWorkspace: async (_request, options) => sendOnce(options),
        deleteWorkspace: async (_request, options) => await sendAgain(options, () => retry.promise),
      }),
    );

    const call = withReadSignal(controller.signal, async (scope) => {
      const bound = scope.bind(client);
      await bound.createWorkspace({});
      const deleted = bound.deleteWorkspace({});
      await scope.step(async () => {
        retry.resolve();
        await deleted;
        controller.abort("stopped");
        await bound.createWorkspace({});
      });
    });

    await expect(call).rejects.toBe("stopped");
    expect(client.createWorkspace).toHaveBeenCalledOnce();
  });

  test("keeps the error of a first change sent again, though the signal aborts once it went out", async () => {
    const controller = new AbortController();
    const failure = new Error("failed");
    const client = markGated(
      mockOperatorClient({
        deleteWorkspace: async (_request, options) => {
          await sendAgain(options, () => undefined);
          controller.abort("stopped");
          throw failure;
        },
      }),
    );

    const call = withCallSignal(controller.signal, async (scope) =>
      scope.bind(client).deleteWorkspace({}),
    );

    await expect(call).rejects.toBe(failure);
  });

  test("refuses to send again a change for a call inside another once that call's signal aborted", async () => {
    const inner = new AbortController();
    const client = markGated(
      mockOperatorClient({
        deleteWorkspace: async (_request, options) =>
          await sendAgain(options, () => inner.abort("stopped")),
      }),
    );

    const call = withCallSignal(new AbortController().signal, async (outer) =>
      withCallSignal(inner.signal, async (scope) =>
        scope.bind(outer.bind(client)).deleteWorkspace({}),
      ),
    );

    await expect(call).rejects.toBe("stopped");
  });

  test("finishes a change in flight once it was sent, though the signal aborts", async () => {
    const controller = new AbortController();
    const client = mockOperatorClient({
      deleteWorkspace: (_request, options) => {
        const pending = finishUnlessCutOff(options, Promise.resolve());
        controller.abort("stopped");
        return pending;
      },
    });

    const call = withCallSignal(controller.signal, async (scope) =>
      scope.bind(withSendGate(client)).deleteWorkspace({}),
    );

    await expect(call).resolves.toEqual({});
  });

  test("sends the changes after one it sent, though the signal aborted", async () => {
    const controller = new AbortController();
    const client = mockOperatorClient({ createWorkspace: {}, deleteWorkspace: {} });

    const call = withCallSignal(controller.signal, async (scope) => {
      const bound = scope.bind(withSendGate(client));
      await bound.createWorkspace({});
      controller.abort("stopped");
      return await bound.deleteWorkspace({});
    });

    await expect(call).resolves.toEqual({});
    expect(client.deleteWorkspace).toHaveBeenCalledOnce();
  });

  test("finishes a call inside another once its change was sent, though the signal aborts", async () => {
    const controller = new AbortController();
    const client = mockOperatorClient({ deleteWorkspace: {} });

    const call = withCallSignal(controller.signal, async (outer) => {
      const bound = outer.bind(withSendGate(client));
      return await withCallSignal(controller.signal, async (inner) => {
        const deleted = await inner.bind(bound).deleteWorkspace({});
        controller.abort("stopped");
        return deleted;
      });
    });

    await expect(call).resolves.toEqual({});
  });

  test("finishes a change in flight before a step, though the signal aborts during the step", async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const client = mockOperatorClient({
      deleteWorkspace: (_request, options) => {
        started.resolve();
        return finishUnlessCutOff(options, release.promise);
      },
    });

    const call = withReadSignal(controller.signal, async (scope) => {
      const deleted = scope.bind(withSendGate(client)).deleteWorkspace({});
      await started.promise;
      await scope.step(async () => {
        controller.abort("stopped");
        release.resolve();
      });
      return await deleted;
    });

    await expect(call).resolves.toEqual({});
  });

  test("sends the call's changes after a step that refused one, though the signal aborted", async () => {
    const controller = new AbortController();
    const client = mockOperatorClient({
      createWorkspace: {},
      deleteWorkspace: {},
      updateWorkspace: (_request, options) => finishUnlessCutOff(options, Promise.resolve()),
    });

    const call = withReadSignal(controller.signal, async (scope) => {
      const bound = scope.bind(withSendGate(client));
      await bound.createWorkspace({});
      const step = scope.step(async () => {
        controller.abort("stopped");
        return await bound.deleteWorkspace({});
      });
      await expect(step).rejects.toBe("stopped");
      return await bound.updateWorkspace({});
    });

    await expect(call).resolves.toEqual({});
    expect(client.deleteWorkspace).not.toHaveBeenCalled();
  });
});

describe("changes through a client initOperatorClient builds", () => {
  const workspaceId = "11111111-2222-4333-8444-555555555555";

  type Platform = { url: string; received: string[]; close: () => Promise<void> };

  type PlatformOptions = {
    /** Port to listen on; a free one when undefined */
    port?: number | undefined;
    /** Runs as each request arrives; its answer waits for the promise this returns */
    answer?: ((method: string) => Promise<void> | undefined) | undefined;
  };

  async function startPlatform(options: PlatformOptions = {}): Promise<Platform> {
    const received: string[] = [];
    const sessions = new Set<http2.ServerHttp2Session>();
    const server = http2.createServer((req, res) => {
      const method = req.url.split("/").at(-1) ?? "";
      received.push(method);
      const answered = options.answer?.(method);
      req.on("data", () => {});
      req.on("end", () => {
        void Promise.resolve(answered).then(() => {
          res.writeHead(200, { "content-type": "application/proto" });
          res.end();
        });
      });
    });
    server.on("session", (session) => sessions.add(session));
    await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
    return {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      received,
      close: async () => {
        // Node 22's server.close() waits for the clients' idle sessions to close.
        for (const session of sessions) session.destroy();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      },
    };
  }

  async function unusedPort(): Promise<number> {
    const { url, close } = await startPlatform();
    await close();
    return Number(new URL(url).port);
  }

  let platform: Platform;
  const arrivals = new Map<string, () => void>();
  const arrival = (method: string) =>
    new Promise<void>((resolve) => {
      arrivals.set(method, resolve);
    });

  beforeAll(async () => {
    platform = await startPlatform({
      answer: (method) => {
        arrivals.get(method)?.();
        if (method !== "GetWorkspace") return undefined;
        return new Promise((resolve) => setTimeout(resolve, 150));
      },
    });
  });

  afterAll(async () => {
    await platform.close();
  });

  async function gatedClient(token: string) {
    platform.received.length = 0;
    return await initOperatorClient(token, { platformUrl: platform.url });
  }

  test("keeps a change from being sent when the signal aborts while its access token renews", async () => {
    const controller = new AbortController();
    registerAccessTokenSource("gate-renewing", {
      current: () => {
        controller.abort("stopped");
        return new Promise<string>(() => {});
      },
      replaceRejected: async () => undefined,
    });
    const client = await gatedClient("gate-renewing");

    const call = withCallSignal(controller.signal, async (scope) =>
      scope.bind(client).deleteWorkspace({ workspaceId }),
    );

    await expect(call).rejects.toBe("stopped");
    expect(platform.received).toEqual([]);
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
    expect(platform.received).toEqual(["GetWorkspace"]);
  });

  test("keeps a step's change from being sent when the signal aborts while its token renews", async () => {
    const controller = new AbortController();
    let lookups = 0;
    registerAccessTokenSource("gate-step", {
      current: async () => {
        lookups += 1;
        if (lookups === 2) controller.abort("stopped");
        return "gate-step";
      },
      replaceRejected: async () => undefined,
    });
    const client = await gatedClient("gate-step");

    const call = withReadSignal(controller.signal, async (scope) => {
      const bound = scope.bind(client);
      await bound.createWorkspace({ workspaceName: "w", workspaceRegion: "us-west" });
      return await scope.step(() => bound.deleteWorkspace({ workspaceId }));
    });

    await expect(call).rejects.toBe("stopped");
    expect(platform.received).toEqual(["CreateWorkspace"]);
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
    expect(platform.received).toEqual(["DeleteWorkspace", "GetWorkspace"]);
  });

  test.each([
    { when: "the signal aborts", abort: true, settled: { rejected: "stopped" }, reached: [] },
    {
      when: "the signal does not abort",
      abort: false,
      settled: { resolved: {} },
      reached: ["DeleteWorkspace"],
    },
  ])(
    "retries a change that never reached the Platform only while the signal has not aborted, when $when during the retry's wait",
    async ({ abort, settled, reached }) => {
      const port = await unusedPort();
      const controller = new AbortController();
      const late = Promise.withResolvers<Platform>();
      using _debug = vi.spyOn(logger, "debug").mockImplementation((message) => {
        if (!message.startsWith("retry: DeleteWorkspace attempt 1 ")) return;
        late.resolve(startPlatform({ port }));
        setTimeout(() => {
          if (abort) controller.abort("stopped");
        }, 100);
      });
      const client = await initOperatorClient("gate-unsent", {
        platformUrl: `http://127.0.0.1:${port}`,
      });

      const call = withCallSignal(controller.signal, async (scope) =>
        scope.bind(client).deleteWorkspace({ workspaceId }),
      );

      const { received, close } = await late.promise;
      try {
        await expect(
          call.then(
            (resolved) => ({ resolved }),
            (rejected: unknown) => ({ rejected }),
          ),
        ).resolves.toMatchObject(settled);
        expect(received).toEqual(reached);
      } finally {
        await close();
      }
    },
  );

  test("keeps a change that never reached the Platform from being sent again when the signal aborts while its retry waits for a request slot", async () => {
    vi.stubEnv("TAILOR_APPLY_CONCURRENCY", "1");
    const port = await unusedPort();
    const client = await initOperatorClient("gate-unsent-slot", {
      platformUrl: `http://127.0.0.1:${port}`,
    });
    vi.unstubAllEnvs();
    const controller = new AbortController();
    const readAnswered = Promise.withResolvers<void>();
    const late = Promise.withResolvers<Platform>();
    const read = Promise.withResolvers<unknown>();
    let bound: typeof client | undefined;
    using _debug = vi.spyOn(logger, "debug").mockImplementation((message) => {
      if (!message.startsWith("retry: DeleteWorkspace attempt 1 ")) return;
      const answer = (method: string) =>
        method === "GetWorkspace" ? readAnswered.promise : undefined;
      late.resolve(
        startPlatform({ port, answer }).then((started) => {
          read.resolve(bound?.getWorkspace({ workspaceId }));
          return started;
        }),
      );
      setTimeout(() => {
        controller.abort("stopped");
        readAnswered.resolve();
      }, 800);
    });

    const call = withCallSignal(controller.signal, async (scope) => {
      bound = scope.bind(client);
      return await bound.deleteWorkspace({ workspaceId });
    });

    const { received, close } = await late.promise;
    try {
      await expect(call).rejects.toBe("stopped");
      await expect(read.promise).rejects.toBe("stopped");
      expect(received).toEqual(["GetWorkspace"]);
    } finally {
      await close();
    }
  });
});
