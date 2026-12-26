---
"@tailor-platform/sdk": patch
---

Correct four passages of the docs: migration scripts can use `file`, `idp`, `logger`, and `context` of the runtime API, only a field-level create hook lets an insert leave out a required field, Base64 stored without a content type becomes `application/octet-stream`, and `tailorRuntime()` belongs in the unit test project when other Vitest projects import `node:*` modules. Document how clients store and read files, the generated GraphQL API and which fields its create input requires, the `me` query, accounts of the built-in IdP, that a token refresh ends the earlier access token, what starts record triggers, serial counters, permissions that depend on a related record, and transactions in `tailor query`.
