---
"@tailor-platform/create-sdk": patch
---

New projects' `pnpm-workspace.yaml` no longer lists `@prisma/engines`, `@swc/core`, and `protobufjs` under `allowBuilds`. The SDK installs none of them, and `pnpm install` warned that they matched no dependency.
