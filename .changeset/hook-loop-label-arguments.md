---
"@tailor-platform/sdk": patch
---

TailorDB hooks and validators, and the functions of a plugin resolver's fields, can use a loop label and a rest parameter (`(...values) => …`), and those written with `function` can use `arguments` and `new.target`. They were taken for variables from outside the function, and commands that load them, such as `tailor deploy` and `tailor generate`, stopped with `TAILORDB_HOOK_UNRESOLVED_REFERENCE` or `PLUGIN_RESOLVER_INVALID`.
