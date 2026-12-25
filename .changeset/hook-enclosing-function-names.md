---
"@tailor-platform/sdk": patch
---

A TailorDB hook or validator that uses a variable of a function around it no longer runs with another value. With `const max = 1000;` and `const atMost = (max: number) => ({ value }: { value: number }) => (value <= max ? undefined : "too large");`, the validator `atMost(10)` accepted 500, because its script took the `max` of the file. A parameter named like a JavaScript built-in, such as `Event`, gave the built-in. The commands that load the table now stop with `TAILORDB_HOOK_UNRESOLVED_REFERENCE`, as they already did when the file had no variable of that name.

- Call the function inside the hook or validator: `(args) => atMost(10)(args)` in place of `atMost(10)`, or `(args, issues) => check(10)(args, issues)` for a validator of the table. When a function creates the field or the table, pass it the whole hook or validator in place of the value. In a project with TailorDB migrations, the table then counts as changed, and `tailor tailordb migration generate` records the new script.
- This also stops some hooks and validators that worked: when both variables had the same value, such as `atMost(max)`, when an optional parameter that is read behind `typeof` was not passed, and when one uses the variable of the file while another function of the file creates one with the same code. For the last, rename the variable in that function.
