---
"@tailor-platform/sdk": minor
---

**Breaking change**: Calling `.serial()` on a TailorDB field that has a `.default()` is now a type error (`serial cannot be set on fields with a default`), as `.default()` on a serial field already was, and loading a table that still has such a field fails with `.default() cannot be used together with .serial()`, for example in `tailor deploy` and `tailor generate`. Such a field was deployed with a create hook that fills in the default whenever a create leaves the field out, and seed data got the default too, while the generated Kysely types and PGlite schema treated it as a serial column. Remove `.default()` to have the field numbered, or remove `.serial()` to keep the default.
