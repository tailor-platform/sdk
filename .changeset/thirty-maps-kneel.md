---
"@tailor-platform/sdk": patch
---

Use valid secret names in the Secret Manager examples in the docs and JSDoc. Names such as `API_KEY` fail config validation in commands such as `tailor deploy` and `tailor generate`.
