---
"@tailor-platform/sdk-codemod": minor
---

Add `v3/cli-option-names`, which rewrites the deprecated `yes`, `noValidate`, and `noCache` options of `deploy()` and `apply()` from `@tailor-platform/sdk/cli`: `yes: true` becomes `confirm: () => true`, `yes: false` is removed, and `noValidate: X` and `noCache: X` become `validate: !X` and `cache: !X`. It reports the options it cannot rewrite, such as a `yes` that is not `true` or `false`, an options object with a spread, or options passed from elsewhere, and the calls it cannot follow, such as through a re-export, `import()`, or `deploy` passed as a value. It reports an exported options object it rewrote, for the modules that read the old names from it. Add `v3/cli-static-website-show-progress`, which reports `deployStaticWebsite()` calls that pass the deprecated boolean `showProgress` fifth argument, to replace with an options object with `onProgress`.
