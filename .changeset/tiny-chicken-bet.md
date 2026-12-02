---
"@tailor-platform/eslint-plugin-sdk": minor
---

Add three rules, all warnings in the recommended config: `require-executor-invoker` reports a `scheduleTrigger()` or `incomingWebhookTrigger()` executor that sets no `invoker` and so runs anonymously, `no-undefined-only-input-check` reports an optional resolver input compared with `undefined` but not `null`, and `no-unsupported-tailordb-sql` reports Kysely queries that use SQL TailorDB does not accept, such as `SELECT DISTINCT` and subqueries. `no-unconditional-permit` now also reports unconditional entries in exported permission constants, and GraphQL permission entries that let every logged-in user write records, so an existing setup may report more. An `.oxlintrc.json` that lists rules one by one needs the three new entries: `"tailor-sdk/require-executor-invoker"`, `"tailor-sdk/no-undefined-only-input-check"`, and `"tailor-sdk/no-unsupported-tailordb-sql"`.
