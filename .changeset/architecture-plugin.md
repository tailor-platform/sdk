---
"@tailor-platform/sdk-plugin-architecture": minor
"@tailor-platform/sdk": patch
---

Added `@tailor-platform/sdk-plugin-architecture`, a Tailor CLI plugin that provides `tailor architecture export` and `tailor architecture serve` (beta). `export` prints the graph of an application's resources and how they use each other as JSON, or as a self-contained HTML viewer with `--html`, and writes to a file with `-o`. `serve` serves the viewer locally to requests addressed to the local host only, and updates it when project files change, including shared code outside the config directory, running one analysis at a time; when the analysis fails, the viewer shows the error and the file it comes from. Functions whose code was not analyzed, such as jobs no workflow reaches, are flagged instead of shown without dependencies. Services declared `external` are shown as defined outside the project. The plugin also provides the Architecture tab of `tailor studio`. `tailor architecture` now suggests installing it when it is not installed.
