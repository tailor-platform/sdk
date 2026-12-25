import { defineConfig } from "tsdown";

export default defineConfig([
  {
    entry: ["src/index.ts"],
    format: ["esm"],
    target: "node22",
    platform: "node",
    clean: true,
    outDir: "dist",
    tsconfig: "./tsconfig.json",
    outExtensions: () => ({
      js: ".js",
    }),
  },
  {
    entry: {
      "v2/define-generators-to-plugins/scripts/transform":
        "codemods/v2/define-generators-to-plugins/scripts/transform.ts",
      "v2/plugin-export-name-normalize/scripts/transform":
        "codemods/v2/plugin-export-name-normalize/scripts/transform.ts",
      "v2/plugin-cli-import/scripts/transform":
        "codemods/v2/plugin-cli-import/scripts/transform.ts",
      "v2/test-run-arg-input/scripts/transform":
        "codemods/v2/test-run-arg-input/scripts/transform.ts",
      "v2/sdk-skills-shim/scripts/transform": "codemods/v2/sdk-skills-shim/scripts/transform.ts",
      "v2/principal-unify/scripts/transform": "codemods/v2/principal-unify/scripts/transform.ts",
      "v2/auth-attributes-rename/scripts/transform":
        "codemods/v2/auth-attributes-rename/scripts/transform.ts",
      "v2/apply-to-deploy/scripts/transform": "codemods/v2/apply-to-deploy/scripts/transform.ts",
      "v2/cli-rename/scripts/transform": "codemods/v2/cli-rename/scripts/transform.ts",
      "v2/env-var-rename/scripts/transform": "codemods/v2/env-var-rename/scripts/transform.ts",
      "v2/auth-invoker-call-unwrap/scripts/transform":
        "codemods/v2/auth-invoker-call-unwrap/scripts/transform.ts",
      "v2/auth-invoker-unwrap/scripts/transform":
        "codemods/v2/auth-invoker-unwrap/scripts/transform.ts",
      "v2/auth-connection-token-helper/scripts/transform":
        "codemods/v2/auth-connection-token-helper/scripts/transform.ts",
      "v2/runtime-subpath-namespace/scripts/transform":
        "codemods/v2/runtime-subpath-namespace/scripts/transform.ts",
      "v2/tailordb-namespace/scripts/transform":
        "codemods/v2/tailordb-namespace/scripts/transform.ts",
      "v2/db-type-to-table/scripts/transform": "codemods/v2/db-type-to-table/scripts/transform.ts",
      "v2/erd-site-to-plugin/scripts/transform":
        "codemods/v2/erd-site-to-plugin/scripts/transform.ts",
      "v2/forward-relation-name/scripts/transform":
        "codemods/v2/forward-relation-name/scripts/transform.ts",
      "v2/runtime-globals-opt-in/scripts/transform":
        "codemods/v2/runtime-globals-opt-in/scripts/transform.ts",
      "v2/execute-script-arg/scripts/transform":
        "codemods/v2/execute-script-arg/scripts/transform.ts",
      "v2/tailor-output-ignore-dir/scripts/transform":
        "codemods/v2/tailor-output-ignore-dir/scripts/transform.ts",
      "v2/rename-bin/scripts/transform": "codemods/v2/rename-bin/scripts/transform.ts",
      "v2/wait-point-rename/scripts/transform":
        "codemods/v2/wait-point-rename/scripts/transform.ts",
      "v2/exec-job-function-rename/scripts/transform":
        "codemods/v2/exec-job-function-rename/scripts/transform.ts",
      "v2/workflow-trigger-rename/scripts/transform":
        "codemods/v2/workflow-trigger-rename/scripts/transform.ts",
      "v2/seed-exec-to-cli-plugin/scripts/transform":
        "codemods/v2/seed-exec-to-cli-plugin/scripts/transform.ts",
      "v2/idp-publish-events-rename/scripts/transform":
        "codemods/v2/idp-publish-events-rename/scripts/transform.ts",
      "v3/function-test-run-rename/scripts/transform":
        "codemods/v3/function-test-run-rename/scripts/transform.ts",
      "v3/function-script-rename/scripts/transform":
        "codemods/v3/function-script-rename/scripts/transform.ts",
      "v3/relation-toward-table/scripts/transform":
        "codemods/v3/relation-toward-table/scripts/transform.ts",
      "v3/define-config-build-options/scripts/transform":
        "codemods/v3/define-config-build-options/scripts/transform.ts",
      "v3/files-config-relative/scripts/transform":
        "codemods/v3/files-config-relative/scripts/transform.ts",
      "v3/files-ignores-to-negation/scripts/transform":
        "codemods/v3/files-ignores-to-negation/scripts/transform.ts",
      "v3/file-upload-encoding/scripts/transform":
        "codemods/v3/file-upload-encoding/scripts/transform.ts",
      "v3/kysely-type-temporal-default/scripts/transform":
        "codemods/v3/kysely-type-temporal-default/scripts/transform.ts",
      "v3/resolver-default-permission/scripts/transform":
        "codemods/v3/resolver-default-permission/scripts/transform.ts",
      "v3/seed-subpath-to-plugin/scripts/transform":
        "codemods/v3/seed-subpath-to-plugin/scripts/transform.ts",
      "v3/tailordb-namespace-loaded-rename/scripts/transform":
        "codemods/v3/tailordb-namespace-loaded-rename/scripts/transform.ts",
      "v3/cli-apply-to-deploy/scripts/transform":
        "codemods/v3/cli-apply-to-deploy/scripts/transform.ts",
      "v3/cli-option-names/scripts/transform": "codemods/v3/cli-option-names/scripts/transform.ts",
      "v3/cli-static-website-show-progress/scripts/transform":
        "codemods/v3/cli-static-website-show-progress/scripts/transform.ts",
      "v3/idp-array-to-single/scripts/transform":
        "codemods/v3/idp-array-to-single/scripts/transform.ts",
      "v3/config-to-app/scripts/transform": "codemods/v3/config-to-app/scripts/transform.ts",
      "v3/config-to-workspace/scripts/transform":
        "codemods/v3/config-to-workspace/scripts/transform.ts",
    },
    format: ["esm"],
    target: "node22",
    platform: "node",
    outDir: "dist/codemods",
    tsconfig: "./tsconfig.json",
    outExtensions: () => ({
      js: ".js",
    }),
  },
]);
