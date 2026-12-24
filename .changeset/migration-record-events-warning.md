---
"@tailor-platform/sdk": minor
---

`tailor deploy` now warns when maintenance mode withholds record events. Rows that resolvers, executors, or workflows create, update, or delete while a TailorDB namespace is in maintenance mode publish no record events, and executors with a record trigger never run for them. The new `migrationRecordEventsNotPublished` warning (beta) names the affected tables, and `tailor deploy --json` lists it in `warnings`. `tailor tailordb migration test` prints it too, for tables that set `publishEvents: true`.
