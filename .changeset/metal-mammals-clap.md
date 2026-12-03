---
"@tailor-platform/sdk": patch
---

Fix the published types of `t.date()`, `t.datetime()`, `t.time()`, and `t.decimal()` accepting a call without `as` when one TypeScript program includes `tailor.d.ts` files that disagree on `defaultDateRepresentation` or `defaultDecimalRepresentation`. As the configuration guide describes, such a call now fails to type-check; add `as` to it, or see the guide for the other options. Editors also show the descriptions and examples of the `t` builders, which the published types dropped.
