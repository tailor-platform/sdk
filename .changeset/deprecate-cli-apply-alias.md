---
"@tailor-platform/sdk": minor
---

`apply()` and `ApplyOptions` from `@tailor-platform/sdk/cli` are deprecated and will be removed in v3. They are aliases of `deploy()` and `DeployOptions`, which behave the same, so code that uses them keeps working until then. Import `deploy` and `DeployOptions` instead:

```ts
import { deploy, type DeployOptions } from "@tailor-platform/sdk/cli";
```

`tailor upgrade` to v3 runs the `v3/cli-apply-to-deploy` codemod, which imports `deploy` and `DeployOptions` in their place.
