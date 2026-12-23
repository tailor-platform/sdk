---
"@tailor-platform/sdk-codemod": patch
---

Fix `v3/config-to-app`, which `tailor upgrade` runs, telling users to drop `--migration-test` from a `tailor setup ci branch` workflow that works with the converted config, and warn that `tailor tailordb migration test --data clone` fails against a workspace until a converted config with several IdPs is deployed to it
