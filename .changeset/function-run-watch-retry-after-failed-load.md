---
"@tailor-platform/sdk": patch
---

`tailor function run --watch` runs the function again when you fix a JavaScript or TypeScript file in the project that it imports after the function failed to load or bundle. Until it loads and bundles again, saving, adding, or deleting a JavaScript or TypeScript file in the project, or adding a JSON file to it, starts a run; adding another kind of file no longer does. Changing an imported JSON file that was not part of the last successful bundle still does not start a run; after fixing one that keeps the function from loading, save the function file again.
