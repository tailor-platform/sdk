---
"@tailor-platform/sdk": patch
---

`tailor deploy` no longer lists and uploads a function whose code did not change just because a table change rewrote the file that `kyselyTypePlugin` (`distPath`) or `enumConstantsPlugin` of the same config generates. Those files are now left out of the inline sourcemap of deployed functions; error positions in every other file resolve as before. Unless `buildOptions.inlineSourcemap` is `false`, the first deploy after you upgrade updates the functions that import these files once.
