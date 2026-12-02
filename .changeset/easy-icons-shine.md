---
"@tailor-platform/sdk": minor
---

`tailor skills add` and `tailor skills sync` now also write a block that points coding agents at the docs of the installed SDK to the project's `AGENTS.md`, and to an existing `CLAUDE.md` that does not import it. When `tailor skills remove` removes the skill, it also removes the block. The text outside the block is kept.
