---
"@tailor-platform/sdk-codemod": patch
---

Fix what `v3/config-to-workspace`, which `tailor upgrade` runs, reports when it merges several `defineConfig()` configs:

- For an `env` key that two configs set differently, it suggested an override on `executor` or `workflow`. Such an override applies to every executor or workflow of the workspace, so it also changed the value for the other application. It now says to rename the key in one of the configs and in the functions that read it. It no longer suggests `env` on an Auth service, which `defineAuth()` does not accept.
- When an executor uses `resolverExecutedTrigger()`, it reported a resolver name that two namespaces define only when `name` was a string literal with no nested object before it. It now also reads a name after a nested object, a shorthand, a constant, and options held in a variable, and reports a resolver whose name it cannot read, such as one from a spread or from a function of another file.
- It reported repeated names only when it merged the configs. It now also reports them when a setting that differs, such as `buildOptions`, keeps it from merging the configs.
- It also finds a TailorDB type name that two namespaces define when it is a constant, comes with a plural (`["User", "Users"]`), or follows a type argument.

It now also merges configs whose application name is a constant with `as` or `satisfies`, such as `name: NAME as string`, and `v3/config-to-app` converts a config whose `defineIdp()` name is one. Before, they left these configs as they were and reported them.
