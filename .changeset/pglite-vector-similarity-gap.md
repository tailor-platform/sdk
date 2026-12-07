---
"@tailor-platform/sdk": minor
---

Add `stubVectorSimilarity` to `@tailor-platform/sdk/vitest`: it creates a stand-in `vector_similarity` function on a PGlite instance, so code that orders rows by `vector_similarity(column, value)` runs in PGlite-backed tests, where it otherwise fails with `function vector_similarity(text, unknown) does not exist` although TailorDB accepts it. The stand-in returns the same score for every row, so it does not rank rows as the platform does. The testing guide now lists vector search among what the PGlite schema script does not reproduce, and recommends testing vector ranking with E2E tests.
