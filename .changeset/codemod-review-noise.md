---
"@tailor-platform/sdk-codemod": patch
---

Shorten the reports `tailor upgrade` makes when it prepares a project for v3:

- `v3/function-test-run-rename` no longer warns about `function test-run` in a command line or argument list that names `tailorctl`, and every warning about a leftover shows the text it found instead of a regular expression.
- `v3/cli-option-names` and `v3/cli-apply-to-deploy` no longer report an `import()` or `require()` of `@tailor-platform/sdk/cli` that destructures only other exports.
- `v3/file-upload-encoding` no longer reports a file whose uploads all pass `encoding` in the call, unless it declares a function named `upload` or `uploadFile`, and names the line of the first one that does not.
- `v3/seed-subpath-to-plugin` reports generated `*.schema.ts` files once per directory, and names the line in every other file.
