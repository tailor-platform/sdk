---
"@tailor-platform/sdk": minor
---

Add `tailor skills agents`, which writes a block that points coding agents at the docs of the installed SDK to the project's `AGENTS.md`, and to an existing `CLAUDE.md` that does not import it. The text outside the block is kept, and `--remove` removes the block. `tailor skills add` and `tailor skills sync` print a reminder when `tailor skills agents` would change a file.
