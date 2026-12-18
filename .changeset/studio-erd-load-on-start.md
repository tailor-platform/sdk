---
"@tailor-platform/sdk-plugin-tailordb-erd": patch
"@tailor-platform/sdk-plugin-architecture": patch
---

`tailor studio` now reads the ERD when it starts, so the ERD tab opens at once instead of after the half second or more it took to read the project each time you opened the tab or reloaded the browser. Reloading the browser now shows the ERD read last; edits to `tailor.config.ts` or the table files appear after `Reload schema`, the new button at the top right of the ERD tab. When reading fails, for example because a table file has a syntax error, the tab shows why instead of `Plugin handler failed`, and opening the tab again or `Reload schema` reads it again.

A page exported with `tailor architecture export --html` no longer shows the `Analyze again` button, which did nothing there.
