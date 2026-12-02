---
"@tailor-platform/sdk": patch
"@tailor-platform/sdk-codemod": patch
---

The v2 migration guide and the `v2/tailordb-hook-redesign` prompt now say that `input.<field> ?? oldRecord.<field>` in a table-level update hook also falls back to the old value when the update sets the field to `null`, and tell hooks for fields an update may clear to test `"<field>" in input` instead.
