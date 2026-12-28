import * as http2 from "node:http2";
import * as net from "node:net";
import { Code, createClient, type Interceptor } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { OperatorService } from "@tailor-platform/tailor-proto/service_pb";
import { describe, expect, test, vi } from "vitest";
import { startRelay } from "#/cli/test-helpers/fake-platform";
import {
  createTransport,
  errorHandlingInterceptor,
  initOperatorClient,
  retryInterceptor,
} from "./client";

/**
 * Start a TCP listener on a free local port.
 * @param server - Server to start
 * @returns The port the server listens on
 */
async function listenOnFreePort(server: net.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected an AddressInfo from a TCP listener");
  }
  return address.port;
}

describe("retryInterceptor against a real connection", () => {
  test.each([
    {
      when: "the server closes the connection before the TLS handshake",
      onConnection: (socket: net.Socket) => void socket.end(),
      connect: createTransport,
    },
    {
      when: "the connection is not established in time",
      onConnection: () => {},
      connect: async (baseUrl: string, interceptors: Interceptor[]) =>
        createConnectTransport({
          httpVersion: "2",
          baseUrl,
          interceptors,
          connectTimeoutMs: 200,
        }),
    },
  ])("retries CreateWorkspace when $when", async ({ onConnection, connect }) => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      onConnection(socket);
    });
    const port = await listenOnFreePort(server);
    try {
      const transport = await connect(`https://127.0.0.1:${port}`, [
        retryInterceptor(),
        errorHandlingInterceptor(),
      ]);

      await expect(
        createClient(OperatorService, transport).createWorkspace({ workspaceName: "ws" }),
      ).rejects.toMatchObject({ code: Code.Unavailable });
      expect(sockets.size).toBe(3);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("retries ExecScript when the connection is refused", async () => {
    const server = net.createServer();
    const port = await listenOnFreePort(server);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    let attempts = 0;
    const countAttempts: Interceptor = (next) => async (req) => {
      attempts++;
      return await next(req);
    };

    const transport = await createTransport(`https://127.0.0.1:${port}`, [
      retryInterceptor(),
      errorHandlingInterceptor(),
      countAttempts,
    ]);

    await expect(
      createClient(OperatorService, transport).execScript({ workspaceId: "ws", code: "" }),
    ).rejects.toMatchObject({ code: Code.Unavailable });
    expect(attempts).toBe(3);
  });

  test.each([
    { seconds: 190, pingTimeoutMs: undefined },
    { seconds: 20, pingTimeoutMs: 10_000 },
  ])(
    "fails ExecScript $seconds seconds after its connection goes silent with pingTimeoutMs $pingTimeoutMs",
    async ({ seconds, pingTimeoutMs }) => {
      const platform = http2.createServer();
      await using relay = await startRelay(`http://127.0.0.1:${await listenOnFreePort(platform)}`);
      const requestReceived = new Promise((resolve) => platform.once("stream", resolve));
      const pingReceived = new Promise((resolve) =>
        platform.once("session", (session) => session.once("ping", resolve)),
      );
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const client = await initOperatorClient(
          "token",
          { platformUrl: relay.url },
          { pingTimeoutMs },
        );
        let failure: unknown;
        const request = client
          .execScript({ workspaceId: "ws", code: "" })
          .catch((error: unknown) => {
            failure = error;
          });
        await requestReceived;
        relay.dropAnswers();

        await vi.advanceTimersByTimeAsync(10_000);
        await pingReceived;
        relay.silence();
        await vi.advanceTimersByTimeAsync((seconds - 10) * 1000 - 1);
        expect(failure).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        await request;
        expect(failure).toMatchObject({
          code: Code.Unavailable,
          message: expect.stringContaining("PING timed out"),
        });
      } finally {
        vi.useRealTimers();
        platform.close();
      }
    },
  );
});
