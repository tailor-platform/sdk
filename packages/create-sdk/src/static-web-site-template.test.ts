import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("../templates/static-web-site/public/config.js", () => ({
  appUrl: "https://app.example",
  clientId: "client-id",
}));

const redirectUri = "https://site.example/callback.html";
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);
const nonce = matching(/./);

describe("static-web-site template login", () => {
  const page = {
    origin: "https://site.example",
    search: "",
    assign: vi.fn<(url: string) => void>(),
  };
  const request = vi.fn<(url: string, options: RequestInit) => Promise<Response>>();
  let auth: typeof import("../templates/static-web-site/public/auth.js");

  beforeEach(async () => {
    const stored = new Map<string, string>();
    vi.stubGlobal("location", page);
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    });
    vi.stubGlobal("fetch", request);
    request.mockImplementation(() => Promise.resolve(Response.json({ data: { me: { id: "1" } } })));
    vi.resetModules();
    auth = await import("../templates/static-web-site/public/auth.js");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  const startSignIn = async () => {
    await auth.signIn();
    const url = new URL(page.assign.mock.lastCall![0]);
    return { endpoint: url.origin + url.pathname, params: Object.fromEntries(url.searchParams) };
  };

  test("signs in at the app and exchanges the code with the verifier of the challenge", async () => {
    // Base64 writes these bytes with "+" and "/", which a URL has to escape.
    vi.spyOn(crypto, "getRandomValues").mockImplementationOnce((bytes) => {
      new Uint8Array(bytes.buffer).fill(0xfb);
      return bytes;
    });
    const { endpoint, params } = await startSignIn();
    expect(endpoint).toBe("https://app.example/oauth2/authorize");
    expect(params).toEqual({
      response_type: "code",
      client_id: "client-id",
      redirect_uri: redirectUri,
      state: matching(/^[\w-]{43}$/),
      code_challenge: matching(/^[\w-]{43}$/),
      code_challenge_method: "S256",
    });

    page.search = `?${new URLSearchParams({ code: "the-code", state: params.state })}`;
    await auth.finishSignIn();

    const [url, { body, ...options }] = request.mock.calls[0];
    const { code_verifier: verifier, ...exchange } = Object.fromEntries(body as URLSearchParams);
    expect(url).toBe("https://app.example/oauth2/token");
    expect(options).toEqual({
      method: "POST",
      credentials: "include",
      headers: { "X-Tailor-Nonce": nonce },
    });
    expect(exchange).toEqual({
      grant_type: "authorization_code",
      code: "the-code",
      redirect_uri: redirectUri,
      client_id: "client-id",
    });
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(params.code_challenge);

    await expect(auth.finishSignIn()).rejects.toThrow("this tab did not start the sign-in");
  });

  test("refuses a callback of a sign-in that this tab did not start", async () => {
    page.search = "?code=the-code&state=other";
    await expect(auth.finishSignIn()).rejects.toThrow("this tab did not start the sign-in");

    await startSignIn();
    await expect(auth.finishSignIn()).rejects.toThrow("this tab did not start the sign-in");
    expect(request).not.toHaveBeenCalled();
  });

  test("reports why a sign-in did not finish", async () => {
    const callback = async () => {
      const { params } = await startSignIn();
      page.search = `?${new URLSearchParams({ code: "the-code", state: params.state })}`;
    };
    await callback();
    request.mockResolvedValueOnce(new Response("invalid_grant", { status: 400 }));
    await expect(auth.finishSignIn()).rejects.toThrow("invalid_grant");

    await callback();
    request.mockResolvedValueOnce(Response.json({}));
    request.mockResolvedValueOnce(Response.json({ data: { me: null } }));
    await expect(auth.finishSignIn()).rejects.toThrow("did not keep the cookies");
  });

  test("sends the token cookies with a query and with a sign-out", async () => {
    request.mockResolvedValueOnce(Response.json({ data: { me: { name: "Alice" } } }));
    await expect(auth.query("{ me { name } }")).resolves.toEqual({
      data: { me: { name: "Alice" } },
    });
    expect(request).toHaveBeenLastCalledWith("https://app.example/query", {
      method: "POST",
      credentials: "include",
      headers: { "X-Tailor-Nonce": nonce, "Content-Type": "application/json" },
      body: JSON.stringify({ query: "{ me { name } }" }),
    });

    await auth.signOut();
    expect(request).toHaveBeenLastCalledWith("https://app.example/oauth2/revoke", {
      method: "POST",
      credentials: "include",
      headers: { "X-Tailor-Nonce": nonce },
      body: new URLSearchParams({ token_type_hint: "refresh_token" }),
    });
  });
});
