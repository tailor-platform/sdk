---
"@tailor-platform/sdk": minor
---

**Breaking change**: `tailor deploy` and `tailor generate` now stop when an Auth service sets `tenantProvider` without `userProfile`, or without `userProfile.tenantIdField`, or when `userProfile.tenantIdField` is set without `tenantProvider`, or when `tenantIdField` is optional, an array, not a UUID, unique, a one-to-one relation, or not a relation to the `id` of the `tenantProvider` table, which must sit in the same TailorDB namespace as the user table. Set `userProfile.tenantIdField` to the UUID field of the user table that holds the ID of the tenant the user belongs to, declared with `.relation({ type: "n-1", toward: { table: tenant } })`. Without it, signing in looked the user up across all tenants instead of within the tenant.

`userProfile.tenantIdField` also fills the runtime principal's `attributes.tenantId`, so the tenant ID no longer has to be read from the end of `attributeList`. `tailor generate` types it in `Attributes`. Setting `tenantId` in `userProfile.attributes` next to `tenantIdField` is an error.

`attributeList` is deprecated, in `userProfile`, in `machineUsers`, and on the runtime principal, and so is the `UserAttributeListKey` type; both are removed in v3. Use `attributes` instead; `tailor upgrade` flags the places that use `attributeList`.
