---
"@tailor-platform/sdk": patch
---

`tailor function run --watch` runs the function again when you fix a project file it imports after the function failed to load or bundle. Until it loads and bundles again, saving, adding, or deleting a JavaScript, TypeScript, or JSON file in the project starts a run; adding another kind of file no longer does.
