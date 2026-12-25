import * as http2 from "node:http2";
import * as net from "node:net";
import { Code, createClient, type Interceptor } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { OperatorService } from "@tailor-platform/tailor-proto/service_pb";
import { describe, expect, test, vi } from "vitest";
import { createTransport, errorHandlingInterceptor, retryInterceptor } from "./client";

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
      connectTimeoutMs: 20_000,
    },
    {
      when: "the connection is not established in time",
      onConnection: () => {},
      connectTimeoutMs: 200,
    },
  ])("retries CreateWorkspace when $when", async ({ onConnection, connectTimeoutMs }) => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      onConnection(socket);
    });
    const port = await listenOnFreePort(server);
    try {
      const transport = createConnectTransport({
        httpVersion: "2",
        baseUrl: `https://127.0.0.1:${port}`,
        interceptors: [retryInterceptor(), errorHandlingInterceptor()],
        connectTimeoutMs,
      });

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

  test("fails ExecScript 190 seconds after its connection goes silent", async () => {
    const sockets = new Set<net.Socket>();
    let answering = true;
    const platform = http2.createServer();
    const platformPort = await listenOnFreePort(platform);
    const relay = net.createServer((client) => {
      const upstream = net.connect(platformPort, "127.0.0.1");
      sockets.add(client).add(upstream);
      client.pipe(upstream);
      upstream.on("data", (data) => {
        if (answering) client.write(data);
      });
    });
    const port = await listenOnFreePort(relay);
    const requestReceived = new Promise((resolve) => platform.once("stream", resolve));
    const pingReceived = new Promise((resolve) =>
      platform.once("session", (session) => session.once("ping", resolve)),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const transport = await createTransport(`http://127.0.0.1:${port}`, [
        retryInterceptor(),
        errorHandlingInterceptor(),
      ]);
      let failure: unknown;
      const request = createClient(OperatorService, transport)
        .execScript({ workspaceId: "ws", code: "" })
        .catch((error: unknown) => {
          failure = error;
        });
      await requestReceived;
      answering = false;

      await vi.advanceTimersByTimeAsync(10_000);
      await pingReceived;
      for (const socket of sockets) socket.unpipe().pause();
      await vi.advanceTimersByTimeAsync(179_999);
      expect(failure).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await request;
      expect(failure).toMatchObject({
        code: Code.Unavailable,
        message: expect.stringContaining("PING timed out"),
      });
    } finally {
      vi.useRealTimers();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => relay.close(() => resolve()));
      await new Promise<void>((resolve) => platform.close(() => resolve()));
    }
  });
});
