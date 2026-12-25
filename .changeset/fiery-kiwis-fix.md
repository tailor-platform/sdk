---
"@tailor-platform/sdk": patch
---

Correct the docs and the `TAILORDB_PERMISSION_INVALID` message about turning off every `gqlOperations` entry of a TailorDB table. They said that this disables GraphQL exposure, but the table only loses its own queries and mutations: its type stays in the GraphQL schema. The docs now also cover its relation fields and file fields.
