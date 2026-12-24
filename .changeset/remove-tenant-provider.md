---
"@tailor-platform/sdk": patch
---

Remove the `tenantProvider` option of `defineAuth()` and the `TenantProviderConfig` type, which never worked. A config that still sets the option now fails to load with `Unrecognized key: "tenantProvider"`; delete it from your `tailor.config.ts`. `tailor api` no longer fills in `namespaceName` for the tenant config endpoints.
