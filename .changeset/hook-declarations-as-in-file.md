---
"@tailor-platform/sdk": patch
---

TailorDB hooks and validators now get the variables of their file as the file defines them. In a project with TailorDB migrations, a table whose script changes for one of these reasons counts as changed, and `tailor tailordb migration generate` records the new script.

- A variable that shares only its name with a parameter or a local variable of a function they use is no longer included. With `const toYen = (amount: number) => amount * 150;` and `const amount = toYen(10);`, a hook that called `toYen` threw a `ReferenceError`.
- An import or a variable named like a JavaScript built-in, such as `const Event = { Paid: 7 };`, is now used in place of the built-in. A class, an `enum`, or a destructured variable of such a name cannot be included, so commands that load the table stop with `TAILORDB_HOOK_UNRESOLVED_REFERENCE`, as they do for one of any other name.
