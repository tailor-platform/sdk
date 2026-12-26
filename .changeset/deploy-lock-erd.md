---
"@tailor-platform/sdk-plugin-tailordb-erd": minor
---

**Breaking change (beta)**: `tailor tailordb erd deploy` takes the workspace's deploy lock while it uploads, so it stops with `DEPLOY_LOCK_HELD` when another run, such as `tailor deploy`, is changing the workspace. To wait for that run instead, pass `--lock-wait-timeout 5m` or set `TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT=5m`.
