---
paths:
  - "packages/sdk/docs/**"
  - "packages/sdk/src/**/*.ts"
  - "packages/create-sdk/README.md"
  - "packages/create-sdk/templates/*/README.md"
---

# User-Facing Docs Authoring

`packages/sdk/docs/**` ships inside the published npm package (`@tailor-platform/sdk`) and is read by **SDK users**. Write for that reader: document only what a user needs to use the SDK, not how the SDK or Platform is built. The same principle applies to JSDoc on **exported** symbols, which reaches users through editor tooltips, and to the create-sdk READMEs: `packages/create-sdk/README.md`, and each template's `packages/create-sdk/templates/<name>/README.md`, which is copied into every project scaffolded from that template. A create-sdk README must agree with the files it describes and with the `packages/sdk/docs/**` sections it restates.

## Write for the user, not the implementer

- Do **not** leak SDK/Platform internals: internal API / RPC / method / class names (e.g. `TestExecScript`), wire-format or transport terms the user never types (`proto` / `protobuf` / `gRPC` / `unary RPC`), internal module/layer structure (`parser` / `configure` / `types`), runtime-internal delegation, internal wrapping behavior, internal on-disk layout / ID-sanitization algorithms, and AST / code-injection internals.
- Describe behavior in terms of what the user does and observes, not the mechanism behind it.

## Keep "why" only when the user needs it

A reference to internal mechanics is fine when the reader must understand it to use the API correctly (e.g. the workflow deterministic-execution requirement, or why `migrate.ts` sees a particular schema state). Drop explanations that exist purely for internal convenience or naming.

## JSDoc is the single source of truth

Do not copy detailed API reference — full interface/type definitions or exhaustive field tables — into prose. Explain intent and let JSDoc / IDE autocompletion be the SSOT.

## No private references

Never link to or mention private/internal repositories or internal issue trackers (e.g. a `<org>/<private-repo>` link or an `<org>/<tracker>#NNN` reference) from published docs.

## Every page needs a `description`

Each page under `packages/sdk/docs/**` starts with a YAML frontmatter `description` that says what the user can do on the page. Docs tooling reads it for summaries such as the table of contents in `llms.txt`, and the `tailor` skill lists every page by it: after adding, moving, or removing a page or changing a `description`, run `pnpm docs:update` in `packages/sdk`, then `bash .github/scripts/sync-skills.sh` at the repository root.

- Hand-written pages: put `description` in the page's own frontmatter.
- CLI pages: put `description` as a top-level key in the `.template.md`, next to the `politty` block. The generator keeps it and strips only `politty`.
- Migration guides: the description lives in `renderMigrationDoc` (`packages/sdk-codemod/src/migration-doc.ts`); do not edit `migration/v<major>.md` by hand.

## Beta marks

A heading or list item in `packages/sdk/docs/**` dedicated to one beta API or behavior carries `(Beta)`; one on an enclosing heading or on the sentence introducing the list also counts, and generated CLI docs show it through the `(beta)` in the command description. A heading or list item for an API that is not beta does not carry `(Beta)` itself. [Breaking changes to beta features](../../docs/changeset.md#breaking-changes-to-beta-features) defines what is beta. When you mark or unmark an API, update its headings and list items in the same change.

## CLI docs are generated

`packages/sdk/docs/cli-reference.md` and `packages/sdk/docs/cli/*.md` are generated: [politty](https://github.com/toiroakr/politty) renders `cli-reference.md` and each `cli/<name>.md` from command definitions and the `<name>.template.md` beside it, and `pnpm docs:update` in `packages/sdk` overwrites every output in full. Change them at their sources:

- A command's section: its `description` / `notes`, or the template. `packages/sdk/src/cli/docs.test.ts` fails with the `templateFiles` entry or placeholder a new command needs.
- `docs/cli/error-codes.md`: the error code registry, `packages/sdk/src/cli/errors/codes.ts`, and the warning type registry, `packages/sdk/src/cli/errors/warning-types.ts`, where a `CLIError` code or a warning type is added, described, or retired.
- The environment variable table of `cli-reference.template.md`: `packages/sdk/src/cli/args/env-vars.ts`. Register there every `TAILOR_*` variable the CLI reads, and read it through that file's accessors.
- The `deploy --dry-run --json` and `deploy --json` examples of `cli/application.template.md`: what `tailor deploy --dry-run --json` and `tailor deploy --json --yes` print for the config, the plan, and the Platform responses that `packages/sdk/src/cli/docs.test.ts` gives them. Change those there to change what the examples show.

## Keep this rule and the CI check in sync

The same principles are enforced in CI by `.github/workflows/docs-consistency-check.yml` (the "Reader-Perspective Review", "Beta Marks", and "create-sdk READMEs" sections of its prompt). When you change the guidance here, update that workflow to match — and vice versa — so the rule humans read and the check CI runs do not drift apart.
