---
"@tailor-platform/sdk": patch
---

Type the runtime principal's `attributeList` as `string[]`, wherever a `TailorPrincipal` appears, such as a resolver's `context.caller` or a hook's `invoker`. It resolved to `[] | undefined`, so reading it by position, such as `const [organizationId] = context.caller?.attributeList ?? []`, failed type checking. A cast written to work around that, such as `attributeList as string[]`, can now be dropped. The Auth docs now note that only machine users receive UUIDs through `userProfile.attributeList`, the ones their `machineUsers[*].attributeList` sets: a logged-in user's list holds none of these fields' values.

The `tailor.d.ts` that `tailor generate`, `tailor deploy`, `tailor function run`, `tailor function scaffold`, the `tailor seed` commands, the `tailor tailordb erd` commands, `tailor tailordb migration test`, and installing the SDK write no longer declares `interface AttributeList`, and the `AttributeList` type is deprecated. A `tailor.d.ts` written by an earlier version keeps compiling; the next run of any of these rewrites it without the declaration. These commands also print "No attributes found in configuration" only in verbose output.
