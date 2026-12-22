---
"@tailor-platform/sdk": patch
"@tailor-platform/sdk-plugin-architecture": patch
"@tailor-platform/sdk-plugin-tailordb-erd": patch
---

Replace `chokidar` with `zygiella`, a dependency-free file watcher, for `function run --watch`, `architecture serve` and `tailordb-erd serve`. Unlike before, the two `serve` commands no longer notice an edit to the target of a symlinked file.

`CHOKIDAR_USEPOLLING` and `CHOKIDAR_INTERVAL` keep working for file systems that send no change notifications. With polling on, the watched files are now re-read every `CHOKIDAR_INTERVAL` ms (100 by default) in addition to listening for notifications.

`function run --watch` also runs again when you edit its temporary argument file on Windows, where the watcher reports paths with backslashes and the edit used to be ignored, and when you save a file the function imports from a dot directory of the project.
