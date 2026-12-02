---
"@tailor-platform/sdk": minor
---

`tailor skills add` and `tailor skills sync` now also write a block to the project's `AGENTS.md`, and to an existing `CLAUDE.md` that does not import it, that points coding agents at the docs of the installed SDK. `tailor skills remove` removes it. The text outside the block is kept.
