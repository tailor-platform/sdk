---
"@tailor-platform/sdk": minor
---

**Breaking change**: `tailor deploy` and `tailor generate` now stop when an Auth service sets both `tenantProvider` and `userProfile` but `userProfile.tenantIdField` is missing. Set `userProfile.tenantIdField` to the UUID field of the user table that holds the ID of the tenant the user belongs to. Without it, signing in looked the user up across all tenants instead of within the tenant.

`userProfile.tenantIdField` also fills the runtime principal's `attributes.tenantId`, so the tenant ID no longer has to be read from the end of `attributeList`. `tailor generate` types it in `Attributes`. Setting `tenantId` in `userProfile.attributes` next to `tenantIdField` is an error.

`attributeList` is deprecated, in `userProfile`, in `machineUsers`, and on the runtime principal, and is removed in v3. Use `attributes` instead; `tailor upgrade` flags the places that use `attributeList`.
