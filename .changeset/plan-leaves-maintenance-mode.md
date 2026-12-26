---
"@tailor-platform/sdk": minor
---

The plan of `tailor deploy` now marks a table that an earlier deploy left in maintenance mode, for example while a multi-step migration is in progress, when it differs from the config only in the settings that maintenance mode overrides. Its line ends with `[leaves maintenance mode]`, and its entry in `changes` has `leavesMaintenanceMode: true` (Beta).
