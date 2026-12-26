---
"@tailor-platform/sdk": patch
---

`tailor tailordb migration test --assert` now prints what the script logged, whether the assertion passes or fails, and says when it passed. With `--json`, a passed assertion adds `"assertion": "passed"` to the result.
