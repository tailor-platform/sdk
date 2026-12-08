---
"@tailor-platform/sdk-plugin-architecture": patch
---

`tailor studio` now starts analyzing the project when it starts, so the Architecture tab shows the graph at once instead of after the 1 to 2 seconds the analysis took when you opened it. Opening the tab again shows the same result; `Refresh` (and `Retry` after an error) analyzes the current files again. When the analysis at start fails, for example because `tailor.config.ts` has an error, Studio keeps running and the tab analyzes again when you open it.
