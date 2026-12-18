---
"@tailor-platform/sdk": patch
"@tailor-platform/sdk-plugin-architecture": patch
"@tailor-platform/sdk-plugin-tailordb-erd": patch
---

Replace `chokidar` with `zygiella`, a dependency-free file watcher, for `function run --watch`, `architecture serve` and `tailordb-erd serve`. Watching behaves the same for edits, creations and deletions. A moved file is reported as a creation of the new path and a deletion of the old one, so a rename can trigger one extra rebuild.

The `CHOKIDAR_USEPOLLING` and `CHOKIDAR_INTERVAL` environment variables no longer have any effect, because `zygiella` does not read them. If you relied on them to detect saves on a file system that sends no change notifications, those commands now report `Ready` but miss your edits.

`function run --watch` also runs again when you edit its temporary argument file on Windows, where the watcher reports paths with backslashes and the edit used to be ignored.
