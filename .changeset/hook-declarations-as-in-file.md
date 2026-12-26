---
"@tailor-platform/sdk": patch
---

TailorDB hooks and validators now include only the variables of their file that they use, in the order of the file, and in place of a JavaScript built-in of the same name. In a project with TailorDB migrations, a table whose script changes for one of these reasons counts as changed, and `tailor tailordb migration generate` records the new script.

- A variable that shares only its name with a parameter or a local variable of a function they use is no longer included. With `const toYen = (amount: number) => amount * 150;` and `const amount = toYen(10);`, a hook that called `toYen` threw a `ReferenceError`.
- An import or a variable named like a JavaScript built-in, such as `const Event = { Paid: 7 };`, is now used in place of the built-in. A hook or validator that itself reads such an import from a Node.js module, such as `import crypto from "node:crypto"`, or `Temporal` from `@tailor-platform/sdk/runtime`, still gets the platform's `crypto` or `Temporal`. A class, a destructured variable, or an `enum` read other than by a member (`Event.Paid`), of such a name cannot be included, so commands that load the table stop with `TAILORDB_HOOK_UNRESOLVED_REFERENCE`, as they do for one of any other name, also where the hook worked with the built-in.
- The included variables get their values in the order of the file. With `const seq = [5, 10].values();`, `const low = seq.next().value;`, and `const high = seq.next().value;`, a hook that read `high` before `low` got them the other way round.
