---
"@tailor-platform/sdk": patch
---

`tailor deploy`, `tailor tailordb migration sync`, `tailor tailordb migration resolve`, and `tailor tailordb migration test` now report a table update that the Platform refuses because records still hold enum values it removes with the error code `TAILORDB_ENUM_VALUE_IN_USE` and how to proceed in `error.suggestion`. The error used to carry only `RPC_FAILED_PRECONDITION`, with no suggestion. Code that calls `deploy()` reads both with `errorToJson()`. With `--no-schema-check`, a local definition refused this way after the pending migrations now suggests `tailor tailordb migration generate`, as a local definition that existing records refuse for another reason does. The suggestions of `tailor tailordb migration resolve`, and the `sync` suggestion for this refusal, now name `tailor query --engine sql`: while a migration keeps the tables in maintenance mode, the GraphQL engine has no mutations to change records with.
