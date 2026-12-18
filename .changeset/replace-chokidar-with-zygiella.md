---
"@tailor-platform/sdk": patch
"@tailor-platform/sdk-plugin-architecture": patch
"@tailor-platform/sdk-plugin-tailordb-erd": patch
---

Replace `chokidar` with `zygiella`, a dependency-free file watcher, for `function run --watch`, `architecture serve` and `tailordb-erd serve`. Watching behaves the same for edits, creations and deletions. A moved file is reported as a creation of the new path and a deletion of the old one, so a rename can trigger one extra rebuild.
