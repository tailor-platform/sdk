---
"@tailor-platform/sdk": minor
---

pnpm 12.18.0 or later can now link the `tailor` agent skill from the SDK: run `pnpm approve` in a project that depends on `@tailor-platform/sdk`. `tailor skills add`, `sync`, and `remove` leave a skill pnpm linked as it is, and `tailor skills list` reports a link named `tailor` under `.agents/skills` or `.claude/skills` with the status `pnpm`. If you installed the skill with `tailor skills add`, run `tailor skills remove` before approving, or pnpm adds a second copy under another name.
