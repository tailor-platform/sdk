---
"@tailor-platform/create-sdk": patch
---

Make `lint` in every project template fail on a disable directive that suppresses nothing, such as an `// oxlint-disable-next-line` left behind after the code it covered was fixed. `lint:fix` now removes those unused directives automatically.
