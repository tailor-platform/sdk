import * as http2 from "node:http2";
import * as net from "node:net";
import { setTimeout } from "node:timers/promises";
import { ConnectError } from "@connectrpc/connect";
import { codeToHttpStatus, errorToJsonBytes } from "@connectrpc/connect/protocol-connect";
import { vi } from "vitest";

/** A request {@link startFakePlatform} received. */
type FakePlatformRequest = {
  method: string;
  headers: http2.IncomingHttpHeaders;
};

/** An HTTP/2 server that takes requests of clients from `initOperatorClient()`. */
export type FakePlatform = {
  url: string;
  /** Method of each request, in the order they arrived */
  received: string[];
  requests: FakePlatformRequest[];
  close: () => Promise<void>;
};

export type FakePlatformOptions = {
  /** Port to listen on; a free one when undefined */
  port?: number | undefined;
  /**
   * Runs as each request arrives. The answer waits for the promise this returns, and is the encoded
   * message it resolves to, an empty message without one, or the `ConnectError` it rejects with.
   */
  answer?: ((method: string) => Promise<Uint8Array | void> | undefined) | undefined;
};

function envelope(flags: number, data: Uint8Array): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt8(flags, 0);
  head.writeUInt32BE(data.length, 1);
  return Buffer.concat([head, data]);
}

/**
 * Start a server that answers every Operator request.
 * @param options - Port and answers
 * @returns The running server
 */
export async function startFakePlatform(options: FakePlatformOptions = {}): Promise<FakePlatform> {
  const received: string[] = [];
  const requests: FakePlatformRequest[] = [];
  const sessions = new Set<http2.ServerHttp2Session>();
  const server = http2.createServer((req, res) => {
    const method = req.url.split("/").at(-1) ?? "";
    received.push(method);
    requests.push({ method, headers: req.headers });
    const answered = Promise.resolve(options.answer?.(method));
    answered.catch(() => {});
    const contentType = String(req.headers["content-type"]);
    if (contentType.startsWith("application/connect+")) {
      res.writeHead(200, { "content-type": contentType });
      req.on("data", () => {});
      void answered.then((message = new Uint8Array()) =>
        res.end(Buffer.concat([envelope(0, message), envelope(2, Buffer.from("{}"))])),
      );
      return;
    }
    req.on("data", () => {});
    req.on("end", () => {
      void answered.then(
        (message) => {
          res.writeHead(200, { "content-type": contentType });
          res.end(message ?? new Uint8Array());
        },
        (error: unknown) => {
          const failure = ConnectError.from(error);
          res.writeHead(codeToHttpStatus(failure.code), { "content-type": "application/json" });
          res.end(errorToJsonBytes(failure, undefined));
        },
      );
    });
  });
  server.on("session", (session) => sessions.add(session));
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    received,
    requests,
    close: async () => {
      // Node 22's server.close() waits for the clients' idle sessions to close.
      for (const session of sessions) session.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A TCP relay to a server, whose open connections can go silent without closing. */
type Relay = {
  url: string;
  /** Drop what the server sends from now on. */
  dropAnswers: () => void;
  /** Pass on nothing more on the connections open now; later ones work. */
  silence: () => void;
  /**
   * Go silent while the client is idle, so that connect-node checks the connection before the next
   * request. `Date` is fake from then on until the relay is disposed.
   */
  silenceIdle: () => Promise<void>;
  [Symbol.asyncDispose]: () => Promise<void>;
};

/**
 * Start a relay to a local server.
 * @param target - URL of the server
 * @returns The running relay
 */
export async function startRelay(target: string): Promise<Relay> {
  const sockets = new Set<net.Socket>();
  let answering = true;
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(new URL(target).port), "127.0.0.1");
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => {});
    }
    client.pipe(upstream);
    upstream.on("data", (data) => {
      if (answering) client.write(data);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const silence = () => {
    for (const socket of sockets) socket.unpipe().pause();
  };
  return {
    url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    dropAnswers: () => {
      answering = false;
    },
    silence,
    silenceIdle: async () => {
      // connect-node drops the limit of a check that starts before the last answer's stream closed.
      await setTimeout(50);
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 11_000 });
      silence();
    },
    [Symbol.asyncDispose]: async () => {
      vi.useRealTimers();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
