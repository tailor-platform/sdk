---
"@tailor-platform/create-sdk": patch
---

Make `lint` and `lint:fix` in every project template fail on a disable directive that suppresses nothing, such as an `// oxlint-disable-next-line` left behind after the code it covered was fixed.
