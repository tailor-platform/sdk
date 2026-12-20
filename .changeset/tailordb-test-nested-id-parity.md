---
"@tailor-platform/sdk": minor
---

**Breaking change**: `createTailorDBHook` generates an ID only for the table record. Nested fields named `id` keep the input value, in line with the deployed create hook. Pass an explicit UUID for any required nested ID in test and seed data.
