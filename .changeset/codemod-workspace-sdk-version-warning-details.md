---
"@tailor-platform/sdk-codemod": minor
---

Add `v3/workspace-sdk-version-warning-details`, for the `details` field that v3 removes from the `workspaceSdkVersionNotRecorded` warning of `deploy()`: it reports for review the files that name that warning, or read `details` in a file that also reads `warnings`, so they read `context.error` instead.
