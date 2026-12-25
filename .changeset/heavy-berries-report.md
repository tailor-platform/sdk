---
"@tailor-platform/sdk": patch
---

Fix `Response`, `Request`, `Headers`, `FormData`, and `fetch` throwing `Buffer is not defined` (`global is not defined` on Node.js 22) in tests that use the `tailor-runtime` Vitest environment. Code under test still cannot use `Buffer` or `global`: each now reads as `undefined`, so `Buffer.from(...)` throws a `TypeError` instead of a `ReferenceError`.
