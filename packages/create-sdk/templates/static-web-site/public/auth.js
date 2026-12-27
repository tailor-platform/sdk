import { appUrl, clientId } from "./config.js";

const redirectUri = `${location.origin}/callback.html`;

const base64url = (bytes) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

const randomText = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

// The tokens are in cookies that scripts cannot read. The app accepts them only with this header.
const post = (path, body, headers) =>
  fetch(`${appUrl}${path}`, {
    method: "POST",
    credentials: "include",
    headers: { "X-Tailor-Nonce": crypto.randomUUID(), ...headers },
    body,
  });

export async function signIn() {
  const state = randomText();
  const codeVerifier = randomText();
  sessionStorage.setItem("sign-in", JSON.stringify({ state, codeVerifier }));

  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: base64url(new Uint8Array(digest)),
    code_challenge_method: "S256",
  });
  location.assign(`${appUrl}/oauth2/authorize?${params}`);
}

export async function finishSignIn() {
  const params = new URLSearchParams(location.search);
  const started = JSON.parse(sessionStorage.getItem("sign-in"));
  sessionStorage.removeItem("sign-in");
  if (!started || params.get("state") !== started.state) {
    throw new Error("this tab did not start the sign-in");
  }

  const response = await post(
    "/oauth2/token",
    new URLSearchParams({
      grant_type: "authorization_code",
      code: params.get("code"),
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: started.codeVerifier,
    }),
  );
  if (!response.ok) throw new Error(await response.text());

  const { data } = await query("{ me { id } }");
  if (!data?.me) throw new Error("this browser did not keep the cookies of the sign-in");
}

export async function query(document) {
  const response = await post("/query", JSON.stringify({ query: document }), {
    "Content-Type": "application/json",
  });
  return response.json();
}

export const signOut = () =>
  post("/oauth2/revoke", new URLSearchParams({ token_type_hint: "refresh_token" }));
