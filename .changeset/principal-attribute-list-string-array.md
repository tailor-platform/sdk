---
"@tailor-platform/sdk": patch
---

Type the runtime principal's `attributeList` (a resolver's `context.caller`, a hook's or executor's `invoker`) as `string[]`. It resolved to `[] | undefined`, so reading it as the Auth docs show, such as `const [organizationId] = context.caller?.attributeList ?? []`, failed type checking. A cast written to work around that, such as `attributeList as string[]`, can now be dropped.

The `tailor.d.ts` that `tailor generate`, `tailor deploy`, `tailor function run`, `tailor function scaffold`, the `tailor seed` commands, the `tailor tailordb erd` commands, and `tailor tailordb migration test` write no longer declares `interface AttributeList`, and the `AttributeList` type is deprecated. A `tailor.d.ts` written by an earlier version still compiles until one of those commands rewrites it. These commands also print "No attributes found in configuration" only with `--verbose`.
