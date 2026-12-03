---
"@tailor-platform/sdk": patch
---

Type the runtime principal's `attributeList` (a resolver's `context.caller`, a hook's or executor's `invoker`) as `string[]`. It resolved to `[] | undefined`, so reading it as the Auth docs show, such as `const [organizationId] = context.caller?.attributeList ?? []`, failed type checking. A cast written to work around that, such as `attributeList as string[]`, can now be dropped.

`tailor generate` no longer writes `interface AttributeList` into `tailor.d.ts`, and the `AttributeList` type is deprecated. A `tailor.d.ts` written by an earlier version still compiles; the next `tailor generate` or `tailor deploy` rewrites it.
