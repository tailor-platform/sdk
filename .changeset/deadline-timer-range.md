---
"@tailor-platform/sdk": patch
---

`tailor function logs --follow --timeout` and `tailor tailordb migration test --clone-timeout` no longer stop at once when given a timeout longer than about 24 days.
