---
"@tailor-platform/sdk": patch
---

Fix the wording of the `local/no-direct-mkdtemp` oxlint rule message so it says makeTempDir() is for a directory inside one of the directories the temp-dir helpers remove.
