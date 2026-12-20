---
"@tailor-platform/sdk": patch
---

Fix `mockSecretmanager()`, `mockAigateway()` and `mockAuthconnection()` answering a name that every object inherits, such as `toString` or `constructor`, as if it had been configured: `getSecret` now resolves to `undefined` and `getSecrets` leaves the name out, `aigateway.get` rejects, and `getConnectionToken` falls back as for any other unconfigured connection. `getSecrets` also returns a secret named `__proto__`.
