---
paths:
  - "AGENTS.md"
  - ".agents/**"
  - ".claude/**"
---

# Agent Instructions

`AGENTS.md` is the instruction entrypoint that Codex, Claude, and other coding agents load on every turn. Keep it to pointers and to gotchas that bear on most tasks or on running a tool (the CLI, lint), which no path scope can carry, and put guidance that only some files need in a path-scoped rule.

- Project-scoped skills live under `.agents/skills/`. `.claude/skills/` is a compatibility adapter that points to those same skill directories.
- Path-scoped rule bodies live under `.agents/rules/`, and their path scopes in `.agents/rules.json`. After editing either, run `pnpm agent:rules:update`, which regenerates the rule index in `AGENTS.md` and `.claude/rules/*.md`.
