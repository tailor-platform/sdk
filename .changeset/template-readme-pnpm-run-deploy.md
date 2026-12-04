---
"@tailor-platform/create-sdk": patch
---

The Getting Started sections of the `executor`, `generators`, `resolver`, `static-web-site`, `tailordb`, and `workflow` template READMEs now run the deploy script with `pnpm run deploy`. On pnpm 10 and some later releases, or with an option such as `--workspace-id`, `pnpm deploy` runs pnpm's own `deploy` command and fails without deploying; in a project already created from one of these templates, run `pnpm run deploy`.
