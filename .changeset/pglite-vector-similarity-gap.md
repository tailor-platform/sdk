---
"@tailor-platform/sdk": patch
---

State in the testing guide that the PGlite schema script does not reproduce vector search: a query that orders by `vector_similarity(column, value)` fails on PGlite with `function vector_similarity(text, unknown) does not exist`, although TailorDB accepts it. The guide now recommends testing vector ranking with E2E tests, and shows a stand-in function that lets the rest of such code run locally without ranking rows as the platform does.
