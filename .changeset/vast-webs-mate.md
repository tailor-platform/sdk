---
"@tailor-platform/sdk": patch
"@tailor-platform/sdk-codemod": patch
---

Fix hook and validator examples that no longer type-check or never report an error: the Auth guide now uses the current field-level `.hooks()` and table-level `.validate()` syntax, the Resolver and TailorDB guides' validators return an error message instead of a boolean, and the field `.validate()` JSDoc lists `{ value }` as its only argument. The v2 migration guide and the `v2/tailordb-hook-redesign` prompt now tell table-level update hooks to read fields the update leaves out from `oldRecord`.
