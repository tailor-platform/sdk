---
"@tailor-platform/sdk": patch
---

`tailor tailordb migration resolve` and `tailor tailordb migration sync` now take tables out of maintenance mode only after every other change has gone through. Before, when the update of one table was rejected, for example because a record had no value for a field that becomes required, the other tables already accepted GraphQL writes and published record events again, although `resolve` left the migration in progress. Change the records with `tailor query --engine sql`, which maintenance mode does not block, and run the command again.
