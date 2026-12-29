---
"@tailor-platform/sdk": patch
---

`tailor tailordb migration test` no longer changes the workspace that `tailor deploy` uses when no `-w`, `TAILOR_PLATFORM_WORKSPACE_ID`, or profile names one. Before, it saved the workspace it tested in, also with `--keep` and `--target-workspace-id`, so the next such deploy went to that workspace, or, once the test had deleted it, stopped with `WORKSPACE_CONTEXT_STALE` when it could not prompt. That deploy now goes to the workspace saved before the test. With none saved, it asks for one, or stops with `WORKSPACE_SELECTION_REQUIRED` when it cannot prompt. To deploy to a workspace that the test kept, pass its ID as `-w`. If an earlier version already saved a test workspace, run `tailor deploy -w <workspace>` once with the workspace you want.

When a migration fails in the test, the error now says to fix the failure and run `tailor tailordb migration test` again, and names the workspace if it stays. Before, the error and the warnings could say to deploy again, as after a failed `tailor deploy`.
