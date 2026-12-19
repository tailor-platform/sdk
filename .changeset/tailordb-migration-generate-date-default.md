---
"@tailor-platform/sdk": patch
---

Fix `tailor tailordb migration generate` writing a new migration on every run for a field whose default is a `Date` (`db.datetime().default(new Date(...))`), or a number JSON cannot hold (`NaN`, `Infinity`). The default was compared with the form `schema.json` stores for it and always read as changed, so `tailor deploy` and `tailordb migration validate` kept failing the local schema check and `generate --data-only` was refused, however often `generate` ran.
