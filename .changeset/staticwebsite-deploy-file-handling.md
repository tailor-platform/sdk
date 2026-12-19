---
"@tailor-platform/sdk": patch
---

Fix which files a static website deployment uploads. This applies to `tailor staticwebsite deploy`, `deployStaticWebsite()`, and `publish()` of a static website in a plugin's `onDeployed` hook, which the frontend plugin calls:

- `.DS_Store` is left out like `Thumbs.db` and `desktop.ini`. It was counted as a file and reported as a skipped file, so a clean site built on macOS deployed with the "some files failed to upload" warning.
- A file without an extension is skipped with a warning wherever it is. At the root of the directory, one named like an extension, such as `log`, `bin`, or `conf`, was uploaded with that extension's content type.
- On Linux and macOS, a file or directory whose name holds a backslash, or a directory named like a drive (`c:`), is uploaded under its own name. The deployment failed with `ENOENT`, uploaded another file's content in its place, or read a file outside the directory.
- After an upload fails, the files still waiting are not uploaded, and `onProgress` gets no more events.
