---
"@tailor-platform/sdk-codemod": minor
---

Add the `v3/resolver-default-permission` codemod, which `tailor upgrade` runs when you upgrade to v3. In v3, callers who are not logged in cannot call a resolver unless the resolver allows it with `permission` or its namespace with `defaultPermission`. The codemod adds `defaultPermission: "allowAnonymous"` to the resolver namespaces a config owns that set none, so these callers keep the access they have in v2, and lists the resolvers it keeps open so you can replace the default with the access you want. It leaves a namespace as it is when it can tell that every resolver in it sets `permission`; when it cannot, it adds the default and reports what it could not check. It reports a namespace it cannot read without changing it.
