---
description: "Install, sync, list, and remove Tailor SDK agent skills for AI coding assistants, and point AGENTS.md and CLAUDE.md at the SDK docs."
politty:
  index:
    title: "Skills Commands"
    description: "Commands for managing Tailor SDK agent skills."
---

## Linking the skill with pnpm

pnpm 12.18.0 or later can link the `tailor` skill from the SDK when your project depends on
`@tailor-platform/sdk` directly, so it follows the installed version without `skills add` or
`skills sync`. Run `pnpm approve` and approve the SDK's skills, which records this in
`pnpm-workspace.yaml`:

```yaml
permissions:
  "@tailor-platform/sdk":
    skills: true
```

pnpm links into the skill directories at the workspace root, such as `.claude/skills` and
`.agents/skills`. It links nothing when there is no such directory, unless `skills.dirs` names one
or a coding agent that pnpm recognizes runs it, so create one first. npm, Yarn, and Bun do not link
skills, so use `skills add` with them.

Do not approve the skills with a pnpm older than 12.18.0: it links the skill under the name
`pnpm-@tailor-platform+sdk-tailor`, and `pnpm install` fails when there is no skill directory.

In a monorepo where a package below the root depends on the SDK, pnpm still links at the
workspace root, while `skills add` run in that package copies the skill into the package. Use one
of the two, not both. The skill refers to `node_modules/@tailor-platform/sdk`, which is then in
that package rather than at the root.

`skills add`, `skills sync`, and `skills remove` leave a skill that pnpm linked as it is, and
`skills list` reports it with the status `pnpm`. This covers a link named `tailor` under
`.agents/skills` or `.claude/skills` of the directory you run the command in. A link elsewhere (such
as `.cursor/skills`), a link with a `pnpm-` prefix, or a link at the workspace root seen from a
package is not reported, and `skills add` then installs another copy. If you installed the skill with `skills add`
before, run `skills remove` before approving. Otherwise pnpm adds a second copy named
`pnpm-@tailor-platform+sdk-tailor`; to get back a single `tailor`, run `skills remove` and then
`pnpm install --force`.

{{politty:command:skills}}
