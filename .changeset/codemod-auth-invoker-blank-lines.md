---
"@tailor-platform/sdk-codemod": patch
---

`tailor upgrade` no longer removes blank lines from code its `v2/auth-invoker-unwrap`, `v2/auth-invoker-call-unwrap`, and `v2/principal-unify` codemods do not migrate. A file that held two or more blank lines in a row lost all but one of them, inside template literals too, when it mentioned `authInvoker` or `auth.invoker` or when `v2/principal-unify` removed an SDK import from it, so files with nothing to migrate were rewritten and a second `tailor upgrade` changed a project the first one had migrated.
