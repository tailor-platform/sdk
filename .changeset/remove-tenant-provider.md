---
"@tailor-platform/sdk": patch
"@tailor-platform/sdk-codemod": patch
---

Remove the `tenantProvider` option of `defineAuth()` and the `TenantProviderConfig` type, which never worked. A config that still sets the option now fails to load with `Unrecognized key: "tenantProvider"`; delete it from your `tailor.config.ts`. The `v3/attribute-list-to-attributes` migration no longer tells projects to stay on v2 for the sign-in tenant ID.
