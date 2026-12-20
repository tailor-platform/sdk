---
"@tailor-platform/sdk": patch
---

Fix `tailor profile update <name> --platform-url ""` checking the user and the workspace on the Platform the profile was leaving. The command reported success and left a profile that later failed with `User "<id>" not found.`, refused a workspace of the Platform the profile moved to with `Workspace "<id>" not found.`, or sent the old Platform's token to the new one. The user and the workspace are now checked on the Platform the updated profile selects, as they are when `--platform-url` is set to a URL; pass that Platform's `--user` and `--workspace-id` along with it.
