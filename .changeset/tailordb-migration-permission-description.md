---
"@tailor-platform/sdk": patch
---

Fix `tailor tailordb migration generate` writing a `permission_modified` migration on every run for a table whose record permission has a policy with a `description`. Such a policy read as changed once it had been written to the migration files, so `tailor deploy` and `tailordb migration validate` kept failing the local schema check and `generate --data-only` was refused.
