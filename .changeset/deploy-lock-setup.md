---
"@tailor-platform/sdk-plugin-setup": minor
---

The deploy step of generated workflows sets `TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT: 5m`, so a deploy waits up to 5 minutes for another run that holds the workspace's deploy lock instead of failing at once. Run `tailor setup update` to add it to an existing workflow.
