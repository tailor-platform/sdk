---
"@tailor-platform/sdk-codemod": patch
---

Fix `tailor upgrade` skipping a command line in a GitHub Actions workflow that passes a global option value or a version pin as an expression with spaces, such as `tailor -e ${{ inputs.env }} function script a.ts` or `npx tailor-sdk@${{ inputs.sdk-version }} apply`. The `v2/apply-to-deploy`, `v2/cli-rename`, `v2/test-run-arg-input`, `v3/function-script-rename`, and `v3/function-test-run-rename` codemods now read such an expression as one value. When `v3/function-script-rename` or `v3/function-test-run-rename` cannot rewrite such a command that a package runner starts, such as `npx @tailor-platform/sdk@${{ inputs.sdk-version }} function script a.ts`, it now reports it.
