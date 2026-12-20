import * as net from "node:net";
import { afterEach, describe, expect, test, vi } from "vitest";
import { startServer, type RunningServer } from "./local-server";

const running: RunningServer[] = [];
const occupied: net.Server[] = [];
const sockets: net.Socket[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((s) => s.close()));
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(occupied.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function start(
  createHandler: (port: number) => (request: Request) => Promise<Response> | Response,
  port = 0,
  warn = vi.fn(),
) {
  const server = await startServer({ createHandler, port, warn });
  running.push(server);
  return server;
}

function occupy(port = 0): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer().listen(port, "127.0.0.1", () => {
      occupied.push(server);
      resolve((server.address() as net.AddressInfo).port);
    });
  });
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe("startServer", () => {
  test("hands the handler the port it actually listens on, without a warning for port 0", async () => {
    let seen = 0;
    const warn = vi.fn();
    const server = await start(
      (port) => {
        seen = port;
        return () => new Response("ok");
      },
      0,
      warn,
    );
    expect(seen).toBe(server.port);
    expect(server.url).toBe(`http://127.0.0.1:${server.port}/`);
    expect(warn).not.toHaveBeenCalled();
  });

  test("moves to the next port when the preferred one is in use, and warns with both ports", async () => {
    const busy = await occupy();
    const warn = vi.fn();
    const server = await start(() => () => new Response("ok"), busy, warn);
    expect(server.port).toBeGreaterThan(busy);
    expect(warn.mock.calls).toEqual([
      [`Port ${busy} is already in use; listening on ${server.port} instead.`],
    ]);
  });

  test("does not warn when it listens on the preferred port", async () => {
    const preferred = await freePort();
    const warn = vi.fn();
    const server = await start(() => () => new Response("ok"), preferred, warn);
    expect(server.port).toBe(preferred);
    expect(warn).not.toHaveBeenCalled();
  });

  test("passes method, path, headers and body to the handler and returns its response", async () => {
    const server = await start(() => async (request) => {
      const body = await request.text();
      return new Response(`${request.method} ${new URL(request.url).pathname} ${body}`, {
        status: 201,
        headers: { "x-seen": request.headers.get("x-in") ?? "" },
      });
    });
    const res = await fetch(`http://127.0.0.1:${server.port}/a/b`, {
      method: "POST",
      headers: { "x-in": "hello" },
      body: "payload",
    });
    expect(res.status).toBe(201);
    expect(res.headers.get("x-seen")).toBe("hello");
    expect(await res.text()).toBe("POST /a/b payload");
  });

  test("sends each Set-Cookie header the handler returns", async () => {
    const server = await start(() => () => {
      const headers = new Headers();
      headers.append("set-cookie", "a=1");
      headers.append("set-cookie", "b=2");
      return new Response("ok", { headers });
    });
    const res = await fetch(server.url);
    expect(res.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
  });

  test("finishes a HEAD response to a stream, so the next request on the connection is answered", async () => {
    let cancelled = false;
    const server = await start(
      () => (request) =>
        new URL(request.url).pathname === "/stream"
          ? new Response(
              new ReadableStream<Uint8Array>({
                cancel() {
                  cancelled = true;
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            )
          : new Response("second"),
    );
    const socket = net.connect(server.port, "127.0.0.1");
    sockets.push(socket);
    let received = "";
    socket.on("data", (chunk) => (received += chunk.toString()));
    const host = `Host: 127.0.0.1:${server.port}`;
    socket.write(`HEAD /stream HTTP/1.1\r\n${host}\r\n\r\nGET /next HTTP/1.1\r\n${host}\r\n\r\n`);
    await vi.waitFor(() => expect(received).toContain("second"), { timeout: 2000 });
    expect(cancelled).toBe(true);
  });

  test("keeps serving when a HEAD response's stream fails to cancel", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const server = await start(
        () => (request) =>
          new URL(request.url).pathname === "/stream"
            ? new Response(
                new ReadableStream<Uint8Array>({
                  cancel() {
                    throw new Error("cleanup failed");
                  },
                }),
              )
            : new Response("alive"),
      );
      const head = await fetch(`${server.url}stream`, { method: "HEAD" });
      expect(head.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
      expect(await (await fetch(`${server.url}next`)).text()).toBe("alive");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("delivers a streamed chunk before the response ends", async () => {
    const server = await start(() => () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("data: 1\n\n"));
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    });
    const res = await fetch(`http://127.0.0.1:${server.port}/`);
    const reader = res.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: 1\n\n");
    await reader.cancel();
  });

  test("aborts the request signal when the client disconnects", async () => {
    const { promise: handled, resolve: markHandled } = Promise.withResolvers<void>();
    const { promise: abortSeen, resolve: markAborted } = Promise.withResolvers<void>();
    const server = await start(() => (request) => {
      request.signal.addEventListener("abort", () => markAborted(), { once: true });
      markHandled();
      return new Response(new ReadableStream<Uint8Array>());
    });
    const socket = net.connect(server.port, "127.0.0.1");
    sockets.push(socket);
    socket.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n\r\n`);
    await handled;
    socket.destroy();
    await expect(abortSeen).resolves.toBeUndefined();
  });

  test("answers 500 and keeps serving when the handler rejects", async () => {
    let calls = 0;
    const server = await start(() => () => {
      if (calls++ === 0) return Promise.reject(new Error("boom"));
      return new Response("ok");
    });
    expect((await fetch(`http://127.0.0.1:${server.port}/`)).status).toBe(500);
    expect(await (await fetch(`http://127.0.0.1:${server.port}/`)).text()).toBe("ok");
  });

  test("keeps serving when a streamed body errors after the first chunk", async () => {
    let calls = 0;
    const server = await start(() => () => {
      if (calls++ > 0) return new Response("ok");
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("data: 1\n\n"));
          setTimeout(() => controller.error(new Error("boom")), 10);
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    });
    const first = await fetch(`http://127.0.0.1:${server.port}/`);
    await first.text().catch(() => undefined);
    expect(await (await fetch(`http://127.0.0.1:${server.port}/`)).text()).toBe("ok");
  });

  test("cancels the response stream when the client disconnects", async () => {
    let cancelled!: () => void;
    const cancelSeen = new Promise<void>((resolve) => (cancelled = resolve));
    const server = await start(() => () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("data: 1\n\n"));
        },
        cancel: () => cancelled(),
      });
      return new Response(stream);
    });
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${server.port}/`, { signal: controller.signal });
    await res.body!.getReader().read();
    controller.abort();
    await expect(cancelSeen).resolves.toBeUndefined();
  });
});
