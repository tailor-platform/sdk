---
"@tailor-platform/sdk-codemod": patch
---

Fix `v3/files-ignores-to-negation` and `v3/files-config-relative`, which `tailor upgrade` runs, only reporting service files held in a constant, as in `const resolvers = { main: { files: [...] } }` with `resolver: resolvers`. They now rewrite a `const` of the config file that the config uses once and nothing else reads
