---
"@tailor-platform/sdk": minor
---

When `deploy()` from `@tailor-platform/sdk/cli` fails after it could not record its SDK version on the workspace, such as when an `onDeployed` hook fails, the error's `context.warnings` (see `errorToJson`) lists the `workspaceSdkVersionNotRecorded` warning, and so does the error `tailor deploy --json` prints. The warning now has a `message`, a `suggestion` when the workspace has no room for more labels, and `context.workspaceId` and `context.error`, like other warnings, and the result's `warnings` lists it among the other warnings the deploy reported, in the order it reported them, rather than right after the plan's warnings. Its `details` field, which holds the same message as `context.error`, is deprecated and removed in v3. `tailor deploy` and `tailor tailordb migration test` print the suggestion on a line of its own.
