---
"@tailor-platform/sdk-plugin-setup": patch
---

The ERD preview job that `tailor setup ci branch --erd-preview` generates runs the `tailor` bin of the project's `@tailor-platform/sdk`. It ran `dist/cli/index.mjs`, which the SDK has not shipped since 2.2.0, so on every pull request it ran on, the job failed with `Cannot find module .../dist/cli/index.mjs` while exporting the base branch's ERD or diffing the ERDs, and posted no ERD viewer. Run `tailor setup update` to regenerate the workflow.
