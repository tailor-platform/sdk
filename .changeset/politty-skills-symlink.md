---
"@tailor-platform/sdk": patch
"@tailor-platform/sdk-codemod": patch
"@tailor-platform/sdk-plugin-architecture": patch
"@tailor-platform/sdk-plugin-function-ui": patch
"@tailor-platform/sdk-plugin-seed": patch
"@tailor-platform/sdk-plugin-setup": patch
"@tailor-platform/sdk-plugin-studio": patch
"@tailor-platform/sdk-plugin-tailordb-erd": patch
---

fix(deps): update dependency @​politty/zod to v0.10.3, which fixes `tailor skills add` deleting the skill it installed when `.claude/skills` is a symlink to `.agents/skills`.
