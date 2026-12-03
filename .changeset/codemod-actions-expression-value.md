---
"@tailor-platform/sdk-codemod": patch
---

Fix `tailor upgrade` skipping or mangling a command line that holds a GitHub Actions expression such as `${{ inputs.env }}`:

- `v2/apply-to-deploy`, `v2/cli-rename`, `v3/function-script-rename`, and `v3/function-test-run-rename` now rewrite a command whose global option value is an expression with spaces, such as `tailor -e ${{ inputs.env }} function script a.ts`. `v2/apply-to-deploy` and `v2/cli-rename` also rewrite one whose `tailor-sdk` version pin is, such as `npx tailor-sdk@${{ inputs.sdk-version }} apply`. `v2/test-run-arg-input` does the same in Markdown.
- `v3/function-script-rename` now reports such a command that a package runner starts, such as `npx @tailor-platform/sdk@${{ inputs.sdk-version }} function script a.ts`. `v3/function-test-run-rename` does the same when the expression comes after `function`, as in `npx @tailor-platform/sdk function -e ${{ inputs.env }} test-run a.ts`.
- `v2/sdk-skills-shim` now rewrites `npx tailor-sdk-skills@${{ inputs.sdk-version }}` to `npx @tailor-platform/sdk skills add`, instead of leaving `@${{ inputs.sdk-version }}` attached to `skills add`.
- `v3/function-run-name-to-workflow-run` now flags `--name` that follows an expression holding `&&` or `||`, such as `tailor function run a.ts -w ${{ github.ref == 'refs/heads/main' && vars.PROD_WS || vars.DEV_WS }} --name x`.
