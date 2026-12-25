---
"@tailor-platform/sdk": minor
---

Keep the resources that other tools manage: `tailor deploy` and `tailor remove` no longer delete a resource with the label `sdk-keep: "true"`, such as a secret that a plugin created in a declared vault. They list what they keep in the plan and, with `--json`, in `kept`. A command stops before changing anything when the config declares a labelled resource or a pending TailorDB migration would add or change a labelled table (`PROTECTED_RESOURCE_CONFLICT`), or when it would delete something that contains a labelled resource (`PROTECTED_RESOURCE_PARENT_DELETED`); `--yes` does not approve either. `tailor tailordb migration sync` and `resolve` follow the same rules, and `deploy` and `tailor tailordb migration validate`, `rebaseline`, `resolve`, and `test` no longer report a labelled table that the migration history does not have as schema drift.
