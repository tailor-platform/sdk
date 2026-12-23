---
"@tailor-platform/sdk": patch
---

The warning that commands such as `tailor generate` and `tailor deploy` print for resolvers without `permission` in a namespace without `defaultPermission`, and the documentation, now say that from v3, anonymous callers cannot reach them unless the resolver or the namespace allows it.
