---
"@tailor-platform/sdk-plugin-architecture": patch
"@tailor-platform/sdk-plugin-function-ui": patch
"@tailor-platform/sdk-plugin-seed": patch
"@tailor-platform/sdk-plugin-studio": patch
---

The Studio theme now keeps a hidden button hidden, so the `Analyze again` button no longer shows where it did nothing: on a page exported with `tailor architecture export --html`, and while the Architecture or Data flow tab of `tailor studio`, or the page of `tailor architecture serve`, is analyzing the project or shows an analysis error, whose `Retry` button stays.
