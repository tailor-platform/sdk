---
"@tailor-platform/sdk": minor
"@tailor-platform/create-sdk": patch
---

Enable the content mapper (beta) without listing its file extension: `"contentMappers": [{ "package": "@tailor-platform/sdk" }]` in `tsconfig.json` is enough. A `tsconfig.json` that still sets `"extensions": [".tailor"]` keeps working.
