---
"@tailor-platform/sdk-plugin-tailordb-erd": minor
---

**Breaking change (beta)**: `tailor tailordb erd serve` now accepts requests only for the `127.0.0.1` / `localhost` hosts on its port, and rejects requests a browser marks `Sec-Fetch-Site: cross-site` or `same-site`, which a page of another site or of another `localhost` port sends, as `tailor studio` does. A web page open in the same browser can no longer read the ERD through DNS rebinding. Opening the server through another host name or a forwarded port with another number now gets `403`; forward the same port number instead, for example `ssh -L 8080:127.0.0.1:8080 <host>` with `--port 8080`, and open the printed URL (`http://127.0.0.1:8080/?watch=1`). A `--port` that is taken now moves to the next free port instead of failing.
