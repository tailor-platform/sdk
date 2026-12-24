---
"@tailor-platform/sdk": minor
---

Deprecate `attributeList` in `userProfile`, in `machineUsers`, and on the runtime principal (`TailorPrincipal`), and the exported `UserAttributeListKey` type; they are removed in v3. Use `attributes` instead: enable the fields you need in `userProfile.attributes` and read them by name. For a machine user, `attributes` accepts only the user table fields enabled in `userProfile.attributes` when `userProfile` is set. The tenant ID a user signed in to with `tenantProvider` has no replacement in `attributes` yet, so code that reads it cannot move to v3 until one exists. `tailor upgrade` flags the places that use `attributeList`.
