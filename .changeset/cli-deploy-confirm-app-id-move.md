---
"@tailor-platform/sdk": minor
---

`deploy()` from `@tailor-platform/sdk/cli` takes `confirmAppIdMove` (beta), which decides whether an app directory moved where `tailor deploy` asks: when `.github/tailor.lock` has no entry for a config and one entry whose config no longer exists. Without it, `deploy()` still stops with `APP_ID_NOT_RECORDED`, whose suggestion now names `confirmAppIdMove`.
