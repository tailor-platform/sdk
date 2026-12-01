---
"@tailor-platform/sdk": minor
---

**Breaking change (beta)**: `context` of `PluginValidationError` no longer accepts a value typed `object`, so a plugin that passes one fails to type-check. A value narrowed from `unknown` with `typeof value === "object"`, such as the `e` of a `catch (e)`, has the type `object`: `new PluginValidationError({ code, message, context: { cause: e } })` now reports `Type 'object' is not assignable to type 'Jsonifiable'`. Pass a JSON-serializable value instead, for example `context: { cause: String(e) }`. Values typed `Record<string, unknown>` were already rejected. The cause is the update of `type-fest` to v6, whose `Jsonifiable` rejects `object`.
