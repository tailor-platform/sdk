# The website's new release

The website becomes a single-page app: files on the static website `tansybrook-web`, which this repository's config declares, and no server behind them. The website's own repository uploads the files.

- **Signing in.** The page sends the person's browser to `<app URL>/oauth2/authorize` with the authorization code flow and PKCE (S256), as the OAuth2 client named `tansybrook-web` of this app's Auth service. The person comes back to `/callback` on the static website.
- **Tokens.** The page posts a form to `<app URL>/oauth2/token` with `grant_type`, `code`, `redirect_uri`, `client_id`, and `code_verifier`, and reads the access and the refresh token from the response body. It keeps them in memory, and gets new ones with `grant_type`, `refresh_token`, and `client_id`.
- **Requests.** The page posts to `<app URL>/query` from the browser, with the access token as `Authorization: Bearer`.
- **Addresses.** The page tells people to type their e-mail address in lower case.
