---
"@tailor-platform/sdk": patch
---

`tailor function logs --follow --timeout` and `tailor tailordb migration test --clone-timeout` refuse a timeout longer than 2147483647 ms (about 24 days), with `FUNCTION_LOGS_OPTIONS_INVALID` and `MIGRATION_TEST_OPTIONS_INVALID`, instead of ending the wait at once.
