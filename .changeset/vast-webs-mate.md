---
"@tailor-platform/sdk": patch
"@tailor-platform/sdk-codemod": patch
---

Fix TailorDB hook and validator examples: the Auth guide now uses the current field-level `.hooks()` and table-level `.validate()` syntax, the v2 migration guide's table-level update hook falls back to `oldRecord` for fields the update leaves out, and the field `.validate()` JSDoc lists `{ value }` as its only argument.
