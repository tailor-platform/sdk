---
"@tailor-platform/sdk": patch
---

`tailor function run --watch` runs the function again when you fix a JavaScript or TypeScript project file it imports after the function failed to load or bundle. Until it loads and bundles again, saving, adding, or deleting a JavaScript or TypeScript file in the project, or adding a JSON file to it, starts a run; adding another kind of file no longer does.
