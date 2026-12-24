import { onTestFinished, vi } from "vitest";
import { internalError } from "#/cli/errors/errors";
import { assertDefined } from "#/utils/assert";

/** A request {@link platformHttpForTest} received. */
export type PlatformHttpRequest = {
  method: string;
  url: URL;
  headers: Headers;
  body: string;
};

/** Answers the requests of one route of {@link platformHttpForTest}. */
export type PlatformHttpRoute = (request: PlatformHttpRequest) => Response | Promise<Response>;

/** Paths of the OAuth2 discovery document of {@link platformHttpForTest} and the endpoints it names. */
export const platformOAuth2Paths = {
  discovery: "/.well-known/oauth-authorization-server/oauth2/platform",
  authorize: "/oauth2/platform/authorize",
  token: "/oauth2/platform/token",
  revoke: "/oauth2/platform/revoke",
} as const;

/**
 * Answer the Platform's HTTP requests (OAuth2, user info, machine user tokens) for the current test
 * by stubbing `fetch`. A route is keyed `"<METHOD> <path>"` and matches that path on any host; the
 * OAuth2 discovery document, naming {@link platformOAuth2Paths}, is served unless a route replaces
 * it. Requests to localhost reach the real `fetch`, so a test can call the CLI's own callback
 * server. A request no route matches fails, and one whose signal aborts rejects with its reason,
 * as `fetch` does. Call it in a test, a `beforeEach`, or an `aroundEach`.
 * @param routes - Responses by route
 * @returns The requests the routes received, in order
 */
export function platformHttpForTest(
  routes: Record<string, PlatformHttpRoute> = {},
): PlatformHttpRequest[] {
  const realFetch = globalThis.fetch;
  const handlers: Record<string, PlatformHttpRoute> = {
    [`GET ${platformOAuth2Paths.discovery}`]: () =>
      Response.json({
        authorization_endpoint: platformOAuth2Paths.authorize,
        token_endpoint: platformOAuth2Paths.token,
        revocation_endpoint: platformOAuth2Paths.revoke,
      }),
    ...routes,
  };
  const requests: PlatformHttpRequest[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "localhost" || url.hostname === "127.0.0.1") {
      return await realFetch(input, init);
    }
    // A collected Request stops following the signal it was built with.
    const signal = init?.signal ?? request.signal;
    signal.throwIfAborted();
    const route = handlers[`${request.method} ${url.pathname}`];
    if (!route) {
      throw internalError(`platformHttpForTest: no route for ${request.method} ${url.href}`);
    }
    const received = {
      method: request.method,
      url,
      headers: request.headers,
      body: await request.text(),
    };
    requests.push(received);
    return await untilAborted(route(received), signal);
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  return requests;
}

async function untilAborted(
  response: Response | Promise<Response>,
  signal: AbortSignal,
): Promise<Response> {
  const aborted = Promise.withResolvers<undefined>();
  const onAbort = () => aborted.resolve(undefined);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const settled = await Promise.race([response, aborted.promise]);
    signal.throwIfAborted();
    return assertDefined(settled, "route response missing");
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Route of {@link platformHttpForTest} that issues a machine user token, as an application's
 * `/oauth2/token` endpoint does for client credentials.
 * @param accessToken - Token to issue
 * @returns The route, to spread into the routes
 */
export function machineUserTokenRoute(accessToken: string): Record<string, PlatformHttpRoute> {
  return {
    "POST /oauth2/token": () =>
      Response.json({ token_type: "Bearer", access_token: accessToken, expires_in: 3600 }),
  };
}
