---
"@tailor-platform/sdk": minor
"@tailor-platform/sdk-plugin-tailordb-erd": patch
---

`@tailor-platform/sdk/cli` now exports `relationKindByType`, which gives the relation kind (`1-1`, `n-1`, or `keyOnly`) of each type that `.relation()` accepts. The ERD viewer that `tailor tailordb erd export`, `tailor tailordb erd deploy`, `tailor tailordb erd serve`, and `tailor tailordb erd diff` generate, also shown in the `tailor studio` ERD tab, now takes relation kinds from it to draw cardinality, instead of keeping its own list of relation types. Cardinality is drawn the same as before for every relation type.
