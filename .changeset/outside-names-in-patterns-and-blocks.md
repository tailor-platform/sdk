---
"@tailor-platform/sdk": patch
---

The check for names that a function takes from outside itself now also finds them in a default or a computed key of a destructuring declaration or `catch` (`const { limit = MAX } = input`), and where an inner block, loop, `switch`, `catch`, or class expression declares the same name.

- TailorDB hooks and validators now include such an import or variable of the file. They were deployed without it, and threw a `ReferenceError` when they reached it. In a project with TailorDB migrations, the table then counts as changed, and `tailor tailordb migration generate` records the new script. When the name cannot be included, such as a parameter of an enclosing function, commands that load the table stop with `TAILORDB_HOOK_UNRESOLVED_REFERENCE`, and a function of a plugin resolver's field stops with `PLUGIN_RESOLVER_INVALID`: write the value inside the function, or declare it at the top level of the file.
- TailorDB hooks and validators that use an import or variable of the file named `input`, `args`, or `main` now read its value. They read a variable that the SDK adds to the script, or commands that load the table stopped with a build error. In a project with TailorDB migrations, these tables count as changed too.
- TailorDB hooks and validators can use an import from the file's own directory (`from "."`), or one with no space or a comment before its path. Commands that load the table stopped with a build error.
- Resolvers, executors, workflows, and other deployed functions that read a Node.js global this way, such as `const { env = process.env } = options`, now stop `tailor deploy`, `tailor workflow run`, `tailor tailordb migration test`, `tailor architecture export`, and `analyzeApplication()` with `FORBIDDEN_RUNTIME_GLOBAL` instead of failing when they run. When an installed package does and that code never runs for you, allow it with `buildOptions.allowedRuntimeGlobals`.
