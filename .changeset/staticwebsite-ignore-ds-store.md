---
"@tailor-platform/sdk": patch
---

Fix `tailor staticwebsite deploy`, `deployStaticWebsite()`, and `publish()` of a static website in a plugin's `onDeployed` hook, which the frontend plugin calls, uploading `.DS_Store`. It is now left out like `Thumbs.db` and `desktop.ini`. It was counted as a file and reported as a skipped file, so a clean site built on macOS deployed with the "some files failed to upload" warning.
