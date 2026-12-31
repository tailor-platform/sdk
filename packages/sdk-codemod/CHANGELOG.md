# @tailor-platform/sdk-codemod

## 0.20.1

### Patch Changes

- [#3856](https://github.com/tailor-platform/sdk/pull/3856) [`42d6e25`](https://github.com/tailor-platform/sdk/commit/42d6e258caa9245e47f8ce51f52541d847a90f31) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​politty/zod to v0.10.3

- [#3879](https://github.com/tailor-platform/sdk/pull/3879) [`99a32ae`](https://github.com/tailor-platform/sdk/commit/99a32aec87779d754d1e61b8ff442ef1603074bc) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​politty/zod to v0.11.0

- [#3886](https://github.com/tailor-platform/sdk/pull/3886) [`288e6d0`](https://github.com/tailor-platform/sdk/commit/288e6d0663c7a743f24368f4cefc2ee58289fdca) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​politty/zod to v0.11.1

## 0.20.0

### Minor Changes

- [#3790](https://github.com/tailor-platform/sdk/pull/3790) [`35076d5`](https://github.com/tailor-platform/sdk/commit/35076d5b2f3cc23c76d6f35093cfb63b5c6983f3) Thanks [@toiroakr](https://github.com/toiroakr)! - Add `v3/attribute-list-to-attributes`, a migration that flags uses of `attributeList` in `userProfile`, in machine users, and on the runtime principal, which v3 removes. It has no transform, since the name each value gets is up to you; its description and prompt list the replacements.

- [#3785](https://github.com/tailor-platform/sdk/pull/3785) [`ed53cc4`](https://github.com/tailor-platform/sdk/commit/ed53cc4d06408029ec36e0eeb5683750dd579db5) Thanks [@dqn](https://github.com/dqn)! - Add the `v3/kysely-type-temporal-default` codemod, which `tailor upgrade` runs when you upgrade to v3. v3 changes the default of the `temporal` option of `kyselyTypePlugin()` to `true`; the codemod adds `temporal: false` to calls that leave the option out, so the generated types and the values `getDB()` returns stay the same, and reports calls whose options it cannot read or where the same file shows that `temporal` may be `undefined`

- [#3792](https://github.com/tailor-platform/sdk/pull/3792) [`1cc2361`](https://github.com/tailor-platform/sdk/commit/1cc23616c20d1325572637c01ffd8d23ae249f16) Thanks [@dqn](https://github.com/dqn)! - Add the `v3/resolver-default-permission` codemod, which `tailor upgrade` runs when you upgrade to v3. In v3, callers who are not logged in cannot call a resolver unless the resolver allows it with `permission` or its namespace with `defaultPermission`. The codemod adds `defaultPermission: "allowAnonymous"` to the resolver namespaces a config owns that set none, so these callers keep the access they have in v2, and lists the resolvers it keeps open so you can replace the default with the access you want. It leaves a namespace as it is when it can tell that every resolver in it sets `permission`; when it cannot, it adds the default and reports what it could not check. It reports a namespace it cannot read or change.

### Patch Changes

- [#3827](https://github.com/tailor-platform/sdk/pull/3827) [`64d9cfb`](https://github.com/tailor-platform/sdk/commit/64d9cfb1c0e73e9a553f9fac63e5c1d7b5fb0a72) Thanks [@dqn](https://github.com/dqn)! - Fix what `v3/config-to-workspace`, which `tailor upgrade` runs, reports when it merges several `defineConfig()` configs:
  
  - For an `env` key that two configs set differently, it suggested an override on `executor` or `workflow`. Such an override applies to every executor or workflow of the workspace, so it also changed the value for the other application. It now says to rename the key in one of the configs and in the functions that read it. It no longer suggests `env` on an Auth service, which `defineAuth()` does not accept.
  - When an executor uses `resolverExecutedTrigger()`, it reported a resolver name that two namespaces define only when `name` was a string literal with no nested object before it. It now also reads a name after a nested object, a shorthand, a constant, and options held in a variable, and reports a resolver whose name it cannot read, such as one from a spread or from a function of another file.
  - It reported repeated names only when it merged the configs. It now also reports them when a setting that differs, such as `buildOptions`, keeps it from merging the configs.
  - It also finds a TailorDB type name that two namespaces define when it is a constant, comes with a plural (`["User", "Users"]`), or follows a type argument.
  
  It now also merges configs whose application name is a constant with `as` or `satisfies`, such as `name: NAME as string`, and `v3/config-to-app` converts a config whose `defineIdp()` name is one. Before, they left these configs as they were and reported them.

- [#3785](https://github.com/tailor-platform/sdk/pull/3785) [`cb1861d`](https://github.com/tailor-platform/sdk/commit/cb1861dc51c16e18f11f4fcb32cb552330075136) Thanks [@dqn](https://github.com/dqn)! - Fix `v3/config-to-workspace`, which `tailor upgrade` runs, merging a config with the wrong one when several configs define the service it declares as `external`. The codemod took the first by path, so an admin config that uses the `main-db` of a staging and a production config was merged with one of them. It now uses the config that holds the `defineAuth()` call of an `auth.asExternal()`, that is deployed together with it, or that defines another service it uses, and otherwise leaves all of them as they are and reports them. A config the codemod cannot merge, such as one that already uses `defineApp()`, counts as a possible owner too. It also reads the namespaces that `db` or `resolver` takes from a constant or a spread, so a config that declares an `external` one that way is reported, where it became a `defineApp()` config that still declared it. The warning for a config that stays `defineConfig()` also names the files whose findings say why.

- [#3785](https://github.com/tailor-platform/sdk/pull/3785) [`b8856b9`](https://github.com/tailor-platform/sdk/commit/b8856b95d5011fccedcfd787a2f1fb0f3a3585fd) Thanks [@dqn](https://github.com/dqn)! - Shorten the reports `tailor upgrade` makes when it prepares a project for v3:
  
  - `v3/function-test-run-rename` no longer warns about `function test-run` in a command line or argument list that names `tailorctl`, and every warning about a leftover shows the text it found instead of a regular expression.
  - `v3/cli-option-names` and `v3/cli-apply-to-deploy` no longer report an `import()` or `require()` of `@tailor-platform/sdk/cli` that destructures only other exports.
  - `v3/file-upload-encoding` no longer reports a file whose uploads all pass `encoding` in the call, unless it declares a function named `upload` or `uploadFile`, and names the line of the first one that does not.
  - `v3/seed-subpath-to-plugin` reports generated `*.schema.ts` files once per directory, and names the line in every other file.

- [#3785](https://github.com/tailor-platform/sdk/pull/3785) [`f418009`](https://github.com/tailor-platform/sdk/commit/f4180093753683a75013503ffe7e8ab486552e96) Thanks [@dqn](https://github.com/dqn)! - Fix `v3/secrets-get-to-secretmanager`, which `tailor upgrade` runs, reporting `.get()` and `.getAll()` only on an object named `secrets`. It now also reports them on a `defineSecretManager()` object with another name that contains `secret`, such as `mailSecrets`, and no longer reports reading a property of the record that `secretmanager.getSecrets()` returns

- [#3785](https://github.com/tailor-platform/sdk/pull/3785) [`402197e`](https://github.com/tailor-platform/sdk/commit/402197ef9fa083c016bdcb6f74b7474df401850e) Thanks [@dqn](https://github.com/dqn)! - Fix `v3/files-ignores-to-negation` and `v3/files-config-relative`, which `tailor upgrade` runs, only reporting service files held in a constant, as in `const resolvers = { main: { files: [...] } }` with `resolver: resolvers`. They now rewrite a `const` of the config file that the config uses once and nothing else reads

- [#3785](https://github.com/tailor-platform/sdk/pull/3785) [`f5c5849`](https://github.com/tailor-platform/sdk/commit/f5c5849ecf8335a60e16611510d35e10466ba3db) Thanks [@dqn](https://github.com/dqn)! - Fix `v3/config-to-app` and `v3/config-to-workspace`, which `tailor upgrade` runs, leaving out, without a word, a config with a file name other than `tailor.config.*`, unless a script or workflow step named its path without a `cd` first. They now follow a `cd <dir>` before `tailor deploy -c <file>` or `TAILOR_CONFIG_PATH` in a script or workflow step, on its own line too, and report every other file that calls `defineConfig()`. When they cannot read where the `cd` goes, such as `cd "$APP_DIR"` or a `cd` in an `if`, they no longer merge the configs with the same names in the directory the command starts in: they leave the configs the command may deploy together as they are and report them

- [#3812](https://github.com/tailor-platform/sdk/pull/3812) [`c5b903b`](https://github.com/tailor-platform/sdk/commit/c5b903bd077cc81472ba4b27579f777b26ecc3c7) Thanks [@dqn](https://github.com/dqn)! - `v3/files-config-relative` now rewrites `files` and `ignores` patterns when the project directory's path contains characters that glob patterns give a meaning, such as `[` or `{`, instead of reporting that they match no files and need a rewrite by hand. It also no longer reports patterns that already match from the config's directory when that directory's path contains such characters.

- [#3774](https://github.com/tailor-platform/sdk/pull/3774) [`78f9ca8`](https://github.com/tailor-platform/sdk/commit/78f9ca8d6dcc59ea7a07da21d720ccbffc172451) Thanks [@dqn](https://github.com/dqn)! - Fix `v3/config-to-app`, which `tailor upgrade` runs, telling users to drop `--migration-test` from a `tailor setup ci branch` workflow that works with the converted config, and warn that `tailor tailordb migration test --data clone` fails against a workspace until a converted config with several IdPs is deployed to it

- [#3734](https://github.com/tailor-platform/sdk/pull/3734) [`8c91541`](https://github.com/tailor-platform/sdk/commit/8c915414aa87ff336154d6a15b74f3cb3c73bb2f) Thanks [@toiroakr](https://github.com/toiroakr)! - Update `@politty/zod` to 0.10.2. An option given without a value (`--name`, `--limit`) or with an empty number value (`--limit=`) now fails with exit code 2 and a clear message before the command runs. Only number options were affected before: they were read as `1` or `0` by a coercing schema, while a string option already failed with exit code 2 and only its message changes. CLI plugins built on `defineCommand` from `@tailor-platform/sdk/cli` get the same check.

- [#3744](https://github.com/tailor-platform/sdk/pull/3744) [`8602bae`](https://github.com/tailor-platform/sdk/commit/8602bae3e6009f944e232e122072242439f2423d) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency get-tsconfig to v4.14.8

- [#3802](https://github.com/tailor-platform/sdk/pull/3802) [`e164cb6`](https://github.com/tailor-platform/sdk/commit/e164cb6db69f55f39b7c9ead0a8aee0113ae4993) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​politty/zod to v0.10.1

- [#3805](https://github.com/tailor-platform/sdk/pull/3805) [`1c04273`](https://github.com/tailor-platform/sdk/commit/1c042737a082f970348ce94dc97d73d64b95bf54) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​politty/zod to v0.10.2

- [#3779](https://github.com/tailor-platform/sdk/pull/3779) [`407c06c`](https://github.com/tailor-platform/sdk/commit/407c06c073ee3d9a3bf63c51eff16440396e4ee0) Thanks [@dqn](https://github.com/dqn)! - Internal refactoring: split the functions that plan static websites, generate CI workflows, apply seed data, and run codemods into smaller ones. No user-facing behavior change.

## 0.19.0

### Minor Changes

- [#3606](https://github.com/tailor-platform/sdk/pull/3606) [`0e7b7dc`](https://github.com/tailor-platform/sdk/commit/0e7b7dc02a5ade9a6f3601ffbde07218dfa325be) Thanks [@dqn](https://github.com/dqn)! - Add `v3/cli-wait-show-progress`, which reports each `showProgress` passed to `waitWorkflowExecution()`, `watchExecutorJob()`, or the `wait()` method of a `startWorkflow()` or `resumeWorkflow()` handle, an option removed in v3, for review.

- [#3663](https://github.com/tailor-platform/sdk/pull/3663) [`ba6a7ea`](https://github.com/tailor-platform/sdk/commit/ba6a7ea5fd1e523f83e1c2f47b4814057f1eda25) Thanks [@dqn](https://github.com/dqn)! - Add `v3/workspace-sdk-version-warning-details`, for the `details` field that v3 removes from the `workspaceSdkVersionNotRecorded` warning of `deploy()`: it reports for review the files that name that warning, or read `details` in a file that also reads `warnings`, so they read `context.error` instead.

### Patch Changes

- [#3713](https://github.com/tailor-platform/sdk/pull/3713) [`f6cb761`](https://github.com/tailor-platform/sdk/commit/f6cb761a24d97416c77c1b323a0fd5bcbcf413f9) Thanks [@dqn](https://github.com/dqn)! - `tailor setup ci branch --erd-preview --pr-artifacts` also publishes each ERD viewer, and a Markdown summary of its changes, to the pull request's Artifacts tab, a GitHub.com feature in public preview. The comment links them beside each viewer artifact, and a failed publish logs a warning instead of failing the job. `--pr-artifacts` cannot be combined with `--ghes`, and `tailor setup update` keeps it. The preview draws the diagram only with this release of `@tailor-platform/sdk-plugin-tailordb-erd` or later, so update it in the project too. The ERD viewer HTML that `tailor tailordb erd export`, `diff`, `serve`, and `deploy` write now also draws its diagram where a page inserts it without running its `<script>` elements, such as GitHub's pull request artifact preview.
  
  `tailor setup ci branch --architecture-preview` publishes each app's architecture viewer to the pull request's Artifacts tab, from a job that builds it with `tailor architecture export --html`; the project needs `@tailor-platform/sdk-plugin-architecture`. It cannot be combined with `--ghes` or used with a workspace config, and `tailor setup update` keeps it. The HTML that `tailor architecture export --html` writes now holds the Data flow view too (`renderViewerHtml()` with `{ view: "both" }`): a card opens it in the same page, and links at the top switch between Architecture and Data flow. The architecture viewer also draws where a page inserts it without running its `<script>` elements, such as GitHub's pull request artifact preview, so update the plugin in the project. The workspace config conversion codemod warns about a branch target with `--architecture-preview` as it does for `--erd-preview`, since a workspace config supports neither.

- [#3650](https://github.com/tailor-platform/sdk/pull/3650) [`f467c52`](https://github.com/tailor-platform/sdk/commit/f467c52bfed9d18f8008bc244e94e548434f2848) Thanks [@dqn](https://github.com/dqn)! - Update `@politty/zod` to 0.10.0. CLI plugins that import `defineCommand`, `runMain`, or `runCommand` from `@tailor-platform/sdk/cli` get the command changes in `@politty/zod` 0.8.0 and 0.8.1 ([release notes](https://github.com/toiroakr/politty/releases)), such as `--help` describing subcommands registered as loader functions.

- [#3640](https://github.com/tailor-platform/sdk/pull/3640) [`9fd32eb`](https://github.com/tailor-platform/sdk/commit/9fd32ebba6ef6fe789b87613c0ca243aa2ae2fb3) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​ast-grep/napi to v0.51.4

## 0.18.0

### Minor Changes

- [#3603](https://github.com/tailor-platform/sdk/pull/3603) [`e489825`](https://github.com/tailor-platform/sdk/commit/e48982596962c3ea1f55c6adcbdbae2a8daeb94a) Thanks [@dqn](https://github.com/dqn)! - Passing several configs to `deploy()` from `@tailor-platform/sdk/cli` as one comma-separated `configPath` string is deprecated: pass an array. `tailor deploy --config` and `TAILOR_CONFIG_PATH` keep splitting on commas.
  
  `v3/cli-option-names` also rewrites a comma-separated `configPath` string of `deploy()` and `apply()` into an array, and its reports on options it cannot see say how to change one.

- [#3603](https://github.com/tailor-platform/sdk/pull/3603) [`27cac93`](https://github.com/tailor-platform/sdk/commit/27cac930ac250c2a683afbcd539e80c3b3081c44) Thanks [@dqn](https://github.com/dqn)! - Add `v3/cli-option-names`, which rewrites the deprecated `yes`, `noValidate`, and `noCache` options of `deploy()` and `apply()` from `@tailor-platform/sdk/cli`: `yes: true` becomes `confirm: () => true`, `yes: false` is removed, and `noValidate: X` and `noCache: X` become `validate: !X` and `cache: !X`. It reports the options it cannot rewrite, such as a `yes` that is not `true` or `false`, an options object with a spread, or options passed from elsewhere, and the calls it cannot follow, such as through a re-export, `import()`, `require()`, or `deploy` passed as a value. It reports an exported options object it rewrote, for the modules that read the old names from it. Add `v3/cli-static-website-show-progress`, which reports `deployStaticWebsite()` calls that pass the deprecated boolean `showProgress` fifth argument, to replace with an options object with `onProgress`, and the uses of `deployStaticWebsite` it cannot follow, such as a re-export or a variable holding it. `v2/forward-relation-name`, which only reports, is now listed as a manual migration.

### Patch Changes

- [#3601](https://github.com/tailor-platform/sdk/pull/3601) [`9e82d0b`](https://github.com/tailor-platform/sdk/commit/9e82d0bcd2b7b15d30e9d953c3dbd38c9b18ddc6) Thanks [@dqn](https://github.com/dqn)! - `v3/cli-apply-to-deploy` now reports a test mock or another call that names `@tailor-platform/sdk/cli` in a file whose `apply` it rewrote, such as a mock whose factory is defined in another file, which still defines `apply` after the upgrade. It also counts `ApplyOptions` read as a type, so a namespace import read only as `cli.ApplyOptions` under a shadowing local binding is reported.

- [#3515](https://github.com/tailor-platform/sdk/pull/3515) [`31b058d`](https://github.com/tailor-platform/sdk/commit/31b058d953072595defcda5fe93dba1231e6de76) Thanks [@dqn](https://github.com/dqn)! - Update dependency `@politty/zod` to v0.7.10.

## 0.17.0

### Minor Changes

- [#3582](https://github.com/tailor-platform/sdk/pull/3582) [`63f124a`](https://github.com/tailor-platform/sdk/commit/63f124ac65ec4227770a8216a357c16f7db79513) Thanks [@dqn](https://github.com/dqn)! - Add the `v3/cli-apply-to-deploy` codemod. In files that import from `@tailor-platform/sdk/cli`, it imports `deploy` and `DeployOptions` in place of the deprecated `apply` and `ApplyOptions` and renames their uses, re-exports them under the names the file re-exported, and rewrites `apply` and `ApplyOptions` read through a namespace import. It reports an import of `apply` or `ApplyOptions` in a file that already binds `deploy` or `DeployOptions` or binds the old name again, a dynamic or type `import()` of the module in a file that names them, a shadowed namespace import or one used other than as a member access, an `export *` of the module, and any other call that names the module, such as a test mock or `vi.importActual()`, in a file that names `apply` or `ApplyOptions`.

### Patch Changes

- [#3562](https://github.com/tailor-platform/sdk/pull/3562) [`65d3b55`](https://github.com/tailor-platform/sdk/commit/65d3b558fc3202d39153556351a904d6d910bfb4) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency get-tsconfig to v4.14.7

## 0.16.5

### Patch Changes

- [#3499](https://github.com/tailor-platform/sdk/pull/3499) [`7afa876`](https://github.com/tailor-platform/sdk/commit/7afa876723066b2430c002bc9fa4b65795b73fd5) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency get-tsconfig to v4.14.6

## 0.16.4

### Patch Changes

- [#3484](https://github.com/tailor-platform/sdk/pull/3484) [`f850ced`](https://github.com/tailor-platform/sdk/commit/f850ced2ee0b92b76ff5bc7ec9449c70670ea1aa) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency get-tsconfig to v4.14.4

- [#3489](https://github.com/tailor-platform/sdk/pull/3489) [`8ef505c`](https://github.com/tailor-platform/sdk/commit/8ef505c6aefd29c4c60342f2b1f5cce912c838e9) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​politty/zod to v0.7.9

- [#3460](https://github.com/tailor-platform/sdk/pull/3460) [`230e062`](https://github.com/tailor-platform/sdk/commit/230e0629eaf3ea97782de0fb9323ba790ebcde9b) Thanks [@dqn](https://github.com/dqn)! - The note on migrating the `@tailor-platform/sdk/test` global mocks, which `tailor upgrade` prints, now says `WORKFLOW_TEST_ENV_KEY` and `unauthenticatedTailorUser` are removed instead of listing `unauthenticatedTailorUser` as unchanged.

## 0.16.3

### Patch Changes

- [#3425](https://github.com/tailor-platform/sdk/pull/3425) [`e34d1ba`](https://github.com/tailor-platform/sdk/commit/e34d1ba2edac87c71af7edc3cb1d144ab386302c) Thanks [@dqn](https://github.com/dqn)! - Link the `db.fields.timestamps()` entry of the v2 migration guide to the TailorDB migration operations page, where splitting a large backfill is now documented.

- [#3436](https://github.com/tailor-platform/sdk/pull/3436) [`ea1ca10`](https://github.com/tailor-platform/sdk/commit/ea1ca106d6820fe6091badfbbbb708f710c4fb19) Thanks [@dqn](https://github.com/dqn)! - Fix `tailor upgrade` skipping or mangling a command line that holds a GitHub Actions expression such as `${{ inputs.env }}`:
  
  - `v2/apply-to-deploy`, `v2/cli-rename`, `v3/function-script-rename`, and `v3/function-test-run-rename` now rewrite a command whose global option value is an expression with spaces, such as `tailor -e ${{ inputs.env }} function script a.ts`. `v2/apply-to-deploy` and `v2/cli-rename` also rewrite one whose `tailor-sdk` version pin is, such as `npx tailor-sdk@${{ inputs.sdk-version }} apply`. `v2/test-run-arg-input` does the same in Markdown.
  - `v3/function-script-rename` now reports such a command that a package runner starts, such as `npx @tailor-platform/sdk@${{ inputs.sdk-version }} function script a.ts`. `v3/function-test-run-rename` does the same when the expression comes after `function`, as in `npx @tailor-platform/sdk function -e ${{ inputs.env }} test-run a.ts`.
  - `v2/sdk-skills-shim` now rewrites `npx tailor-sdk-skills@${{ inputs.sdk-version }}` to `npx @tailor-platform/sdk skills add`, instead of leaving `@${{ inputs.sdk-version }}` attached to `skills add`.
  - `v3/function-run-name-to-workflow-run` now flags `--name` that follows an expression holding `&&` or `||`, such as `tailor function run a.ts -w ${{ github.ref == 'refs/heads/main' && vars.PROD_WS || vars.DEV_WS }} --name x`.

- [#3442](https://github.com/tailor-platform/sdk/pull/3442) [`d93a06a`](https://github.com/tailor-platform/sdk/commit/d93a06a9f40499290e3f4ca3c1a7350592e67273) Thanks [@dqn](https://github.com/dqn)! - Speed up `tailor upgrade` across major versions on large projects. A project with about 4,000 source files now upgrades from v2 to v3 in about a quarter of the time it took before.

- [#3417](https://github.com/tailor-platform/sdk/pull/3417) [`8d27b0c`](https://github.com/tailor-platform/sdk/commit/8d27b0c57fa57eea311dba549350014a97cc2958) Thanks [@dqn](https://github.com/dqn)! - Fix `v3/config-to-workspace`, run by `tailor upgrade`, rewriting the input of a workflow or job. An object with a `kind` such as `"function"` or `"graphql"` that is only the input of `.start()`, `.startWorkflow()`, or `.execJobFunction()`, inline or through variables of the same file, no longer gets its `invoker` rewritten or an `appName` added. An object that is an input and may be an operation too, such as a variable the file also uses in any other way, is reported instead of being rewritten, and so is an `invoker` under an `operation` key of an input or in a variable that is both input and options. The options of `.start()` are still rewritten, unless the same name is also used in an input.

## 0.16.2

### Patch Changes

- [#3398](https://github.com/tailor-platform/sdk/pull/3398) [`d580304`](https://github.com/tailor-platform/sdk/commit/d5803040d87d234e413692efa3c385363f30bee4) Thanks [@toiroakr](https://github.com/toiroakr)! - The v2 migration guide and the `v2/tailordb-hook-redesign` prompt now say that `input.<field> ?? oldRecord.<field>` in a table-level update hook also falls back to the old value when the update sets the field to `null`, and tell hooks for fields an update may clear to test `"<field>" in input` instead.

- [#3394](https://github.com/tailor-platform/sdk/pull/3394) [`1518cdb`](https://github.com/tailor-platform/sdk/commit/1518cdb7dd12f58dfaa7ffb2af9087e2f4e2cb71) Thanks [@dqn](https://github.com/dqn)! - Fix hook and validator examples that no longer type-check or never report an error: the Auth guide now uses the current field-level `.hooks()` and table-level `.validate()` syntax, the Resolver and TailorDB guides' validators return an error message instead of a boolean, and the field `.validate()` JSDoc lists `{ value }` as its only argument. The v2 migration guide and the `v2/tailordb-hook-redesign` prompt now tell table-level update hooks to read fields the update leaves out from `oldRecord`.

## 0.16.1

### Patch Changes

- [#3323](https://github.com/tailor-platform/sdk/pull/3323) [`bdf862c`](https://github.com/tailor-platform/sdk/commit/bdf862c12c9a516780f34738e3f9a9d3f720b395) Thanks [@dqn](https://github.com/dqn)! - `v3/config-to-workspace` no longer asks to rename a TailorDB type name that two merged namespaces repeat. It reports what has to name the namespace instead: record triggers, `userProfile`, and the seed data files. A resolver name that two namespaces repeat is reported as needing `namespace` on its `resolverExecutedTrigger()` calls.

## 0.16.0

### Minor Changes

- [#3261](https://github.com/tailor-platform/sdk/pull/3261) [`f493045`](https://github.com/tailor-platform/sdk/commit/f4930454218db58cefb26a275528b85174b0d64f) Thanks [@dqn](https://github.com/dqn)! - Add the v3 codemods `v3/config-to-app` and `v3/config-to-workspace`, which `tailor upgrade` runs on the upgrade to v3. `v3/config-to-app` rewrites a `defineConfig()` config deployed on its own to `defineApp()`. `v3/config-to-workspace` merges the configs deployed to one workspace into one `defineWorkspace()` config in the upgraded directory and deletes them. Both record the config under `workspaces` in `.github/tailor.lock`, and report what they leave for a manual change. `tailor upgrade` now lists the files the codemods deleted.

### Patch Changes

- [#3264](https://github.com/tailor-platform/sdk/pull/3264) [`ac95495`](https://github.com/tailor-platform/sdk/commit/ac9549505c23286d44d3ca93dec6faf6207a4365) Thanks [@toiroakr](https://github.com/toiroakr)! - Fix `tailor upgrade` skipping a command line that puts a global option between its tokens, such as `tailor --json function test-run a.ts`, `tailor function --verbose test-run a.ts`, `tailor function --json script`, `tailor-sdk --envFile .env apply`, or `tailor-sdk --no-json crash-report list`. The `v2/apply-to-deploy`, `v2/cli-rename`, `v2/test-run-arg-input`, `v3/function-script-rename`, and `v3/function-test-run-rename` codemods now skip every spelling of `--verbose`, `--json`, `--env-file`, and `--env-file-if-exists` that the CLI accepts, including `--no-json`, camelCase names such as `--envFile`, and joined short flags such as `-je .env`. When `v3/function-test-run-rename` cannot rewrite a command that a package runner starts, it now also reports one that has a global option between `function` and `test-run`. `v2/test-run-arg-input` also no longer splits a command at an escaped `\&`, `\|`, or `\;`, so `--name foo\&bar --arg '{"input":{...}}'` is unwrapped like any other `--arg`. The leftover check of `v3/function-test-run-rename` also reads a global option in a script's argv array in every spelling the CLI accepts, such as `['function', '--envFile', '.env local', 'test-run']` or `-je`, so it no longer misses such a command. A shell script or other text file with an already migrated command whose option value is named `test-run`, such as `tailor function --env-file test-run run a.ts`, is no longer reported.

## 0.15.0

### Minor Changes

- [#3244](https://github.com/tailor-platform/sdk/pull/3244) [`9f1c657`](https://github.com/tailor-platform/sdk/commit/9f1c65754f402cc4d02051f83bdca1db854ea99e) Thanks [@dqn](https://github.com/dqn)! - The context of the `onDeployed` plugin hook now has `staticWebsites`, the static websites of the config that registers the plugin keyed by name, which the plugin can `publish` to. Its `application` is deprecated and will be removed in v3: read the registering config's applications from `applications`, picking those whose `configPath` equals the context's `configPath`. `tailor upgrade` to v3 runs the `v3/plugin-context-application` codemod, which reports plugins that read `application` for a manual change.

- [#3259](https://github.com/tailor-platform/sdk/pull/3259) [`3866c02`](https://github.com/tailor-platform/sdk/commit/3866c021bbba085654cb760de0f64c2474a7edce) Thanks [@toiroakr](https://github.com/toiroakr)! - `tailor function run --name` is deprecated and will be removed in v3. It keeps working and prints a deprecation warning when used. Use `tailor workflow run <file> --job <name>` instead, which also runs the jobs the job starts with `.start()` and accepts only a JSON object or `null` as its argument. `tailor upgrade` reports each use of `function run --name` for a manual change through the `v3/function-run-name-to-workflow-run` codemod.

- [#3260](https://github.com/tailor-platform/sdk/pull/3260) [`4e0d088`](https://github.com/tailor-platform/sdk/commit/4e0d08847897ac0d7435d6d0d6b1b1a78e12beb6) Thanks [@toiroakr](https://github.com/toiroakr)! - Add `tailor function scaffold`, which scaffolds a one-off script to run with `function run`, and deprecate `tailor function script`. `scaffold` takes the same arguments and behaves as `script` did, matching `tailor workflow scaffold`. `script` keeps working as an alias that prints a deprecation warning, and is removed in v3. A `db.ts` written by `function script` is still refreshed when you scaffold over it, and the file now says `Generated by tailor function scaffold`. `tailor upgrade` offers the `v3/function-script-rename` codemod to rewrite `function script` invocations in package.json scripts, shell scripts, YAML, Markdown, and commands written as strings in TypeScript and JavaScript files.

### Patch Changes

- [#3281](https://github.com/tailor-platform/sdk/pull/3281) [`45409ce`](https://github.com/tailor-platform/sdk/commit/45409ce1c644d38df6dbec4a399d0a8e2ab339d5) Thanks [@toiroakr](https://github.com/toiroakr)! - `tailor upgrade` checks each string of a `package.json` separately when it looks for `tailor generate --watch` and `tailor function run --name`, so a `package.json` written on one line no longer reports a `--watch` or `--name` flag that belongs to another script.

- [#3274](https://github.com/tailor-platform/sdk/pull/3274) [`80d42d5`](https://github.com/tailor-platform/sdk/commit/80d42d5f0604289d4186433e106037826c600751) Thanks [@toiroakr](https://github.com/toiroakr)! - `tailor upgrade` now reports a deprecated command written in a TypeScript/JavaScript string for manual review even when the string contains an escape sequence or a `${...}` substitution, such as `` `tailor deploy ${file} --old-flag` ``. Previously such a command was split at the escape or substitution and could be missed.

- [#3200](https://github.com/tailor-platform/sdk/pull/3200) [`89c89e9`](https://github.com/tailor-platform/sdk/commit/89c89e9910b42ad7616ee383c6489f8956080afa) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​ast-grep/napi to v0.51.3

- [#3265](https://github.com/tailor-platform/sdk/pull/3265) [`39f812e`](https://github.com/tailor-platform/sdk/commit/39f812e53427544dfaefe280b8ec272e08668b7d) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​politty/zod to v0.7.8

- [#3301](https://github.com/tailor-platform/sdk/pull/3301) [`ca08bdd`](https://github.com/tailor-platform/sdk/commit/ca08bdde691e3f2e13b3fa9a0a2488b6a6a2ff76) Thanks [@dqn](https://github.com/dqn)! - `tailor upgrade` no longer takes minutes on projects with large JavaScript or TypeScript files, such as bundled output or long arrays of seed data.

## 0.14.0

### Minor Changes

- [#3232](https://github.com/tailor-platform/sdk/pull/3232) [`15f56c9`](https://github.com/tailor-platform/sdk/commit/15f56c9b32a8e5a80ea7a4842cfcb56ee933bc7c) Thanks [@dqn](https://github.com/dqn)! - With `kyselyTypePlugin({ contentMapper: true })`, `createScopedGetDB` from `@tailor-platform/sdk/plugin/kysely-type/db` returns a `getDB` that type-checks only for the TailorDB namespaces you name, such as `createScopedGetDB<"customer-db" | "order-db">()`. To keep part of your code to those namespaces, export that `getDB` from a module of your own and forbid importing the SDK's with `no-restricted-imports`. It restricts nothing at runtime.
  
  The context of the generation hooks `onTailorDBReady`, `onResolverReady`, and `onExecutorReady` now has `auths`, every Auth service of the config keyed by its name. Their `auth` is deprecated and will be removed in v3. `tailor upgrade` to v3 runs the `v3/plugin-context-auths` codemod, which reports plugins that read `auth` for a manual change.

## 0.13.1

### Patch Changes

- [#3199](https://github.com/tailor-platform/sdk/pull/3199) [`dfa1b4d`](https://github.com/tailor-platform/sdk/commit/dfa1b4d1160c1d7b752a292fbf1c5aa9e09b2632) Thanks [@renovate](https://github.com/apps/renovate)! - Update `@politty/zod` to 0.7.5, so a lone `-` after an option that takes a value, such as `--value -`, is read as its value instead of being rejected

## 0.13.0

### Minor Changes

- [#3107](https://github.com/tailor-platform/sdk/pull/3107) [`eba6ca7`](https://github.com/tailor-platform/sdk/commit/eba6ca7cf04c33bb50cc43eb6543f674398ecadd) Thanks [@dqn](https://github.com/dqn)! - The warnings shown when `files` patterns or the tsconfig fall back to the directory you ran the command from no longer say the fallback is removed before v2: both fallbacks are removed in v3. `tailor upgrade` to v3 runs the `v3/files-config-relative` codemod, which rewrites the `files` and `ignores` patterns, written as string literals or as template literals without substitutions, of a config outside the project directory it runs on (`--path`, the current directory by default) when they match files only from that project directory, so that they name the same files relative to the config's directory. It reports configs it cannot rewrite for review, and prints a notice for the tsconfig fallback.

### Patch Changes

- [#3129](https://github.com/tailor-platform/sdk/pull/3129) [`7055ea6`](https://github.com/tailor-platform/sdk/commit/7055ea6692fd794fe6d61a20ee5830e1d994d27e) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​ast-grep/napi to v0.51.2

- [#3147](https://github.com/tailor-platform/sdk/pull/3147) [`04441c6`](https://github.com/tailor-platform/sdk/commit/04441c685a2034db9b8da32fd08f6cced981dfb3) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​politty/zod to v0.7.3

## 0.12.1

### Patch Changes

- [#3113](https://github.com/tailor-platform/sdk/pull/3113) [`b573c2b`](https://github.com/tailor-platform/sdk/commit/b573c2bbbfd14cb6b802e8581ab0c22781d12cb9) Thanks [@dqn](https://github.com/dqn)! - **Breaking change**: A service `files` pattern ending in `.test.ts` or `.spec.ts` now includes the test files it matches, wherever it sits in `files`, so including them no longer needs the deprecated `ignores: []`. Test files stay excluded by default: a pattern that does not end in `.test.ts` or `.spec.ts` matches no test files. A config without `ignores` that already lists a pattern ending in `.test.ts` or `.spec.ts` now loads the files it matches, and the next `tailor deploy` deploys them; remove the pattern to keep them excluded. The v3 codemod writes `!**/*.test.ts` and `!**/*.spec.ts` after the last pattern that neither starts with `!` nor ends in `.test.ts` or `.spec.ts`, and flags a pattern ending in `.test.ts` or `.spec.ts` placed before that point for a manual migration.

- [#3104](https://github.com/tailor-platform/sdk/pull/3104) [`34cef36`](https://github.com/tailor-platform/sdk/commit/34cef366b27c11b19882facfd50f635934f33cdb) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​clack/prompts to v1.9.0

- [#3121](https://github.com/tailor-platform/sdk/pull/3121) [`515842d`](https://github.com/tailor-platform/sdk/commit/515842d1149be85c2fa217bbee7be6fa01ee81f7) Thanks [@dqn](https://github.com/dqn)! - Fix `v3/files-ignores-to-negation` reporting configs it can migrate: `files` and `ignores` patterns written as template literals without `${}`, and `db` or `resolver` namespaces with a computed key such as `[sharedDb]`, are now migrated instead of flagged for manual review, and the test-file exclusion is no longer appended again when `files` already writes it as a template literal. Projects created from the hello-world, inventory-management, and multi-application templates no longer get these findings from `tailor upgrade`.

- [#3141](https://github.com/tailor-platform/sdk/pull/3141) [`edd0fd8`](https://github.com/tailor-platform/sdk/commit/edd0fd8f2572fa55bbcd08766b167cb66ebf47f2) Thanks [@dqn](https://github.com/dqn)! - Update the Node.js requirement in the v2 migration notice to Node.js 22 (22.22.2 or later), 24 (24.15.0 or later), or 26 and later.

## 0.12.0

### Minor Changes

- [#3080](https://github.com/tailor-platform/sdk/pull/3080) [`e1f1410`](https://github.com/tailor-platform/sdk/commit/e1f1410fb38f1173ca6c2e4df4482dd6772b27fc) Thanks [@toiroakr](https://github.com/toiroakr)! - `defineConfig()` now takes `idp` as a single IdP, `idp: myIdp`, or as a single external declaration, `idp: { name: "shared-idp", external: true }`. The array form, `idp: [myIdp]`, still works but is deprecated, which editors and `no-deprecated` lint rules show on the `defineConfig()` call, and will be removed in v3, where a config declares one IdP.
  
  `tailor upgrade` runs the `v3/idp-array-to-single` codemod, which writes the IdP of a one-element array as the `idp` value itself and removes an empty array. An array with two or more IdPs has no mechanical replacement, so the codemod reports it for you to change by hand.
  
  ```ts
  export default defineConfig({
    name: "backoffice",
    idp: backofficeIdp,
  });
  ```

- [#3013](https://github.com/tailor-platform/sdk/pull/3013) [`75a6b2b`](https://github.com/tailor-platform/sdk/commit/75a6b2b3a1d2075f19bf2170e02a330c16846990) Thanks [@toiroakr](https://github.com/toiroakr)! - The seed schema files `tailor generate` writes now import `defineSchema` (and `fillIdpUserPassword` for the IdP user) from `@tailor-platform/sdk-plugin-seed/schema` instead of `@tailor-platform/sdk/seed`. Update `@tailor-platform/sdk-plugin-seed` to the release that adds the `./schema` entry (install it first if the project does not have it; the `tailor seed` commands need it as well), then run `tailor generate` again to rewrite the files. With an older plugin, `tailor seed validate` cannot load the regenerated files and `tsc` reports TS2307 for `@tailor-platform/sdk-plugin-seed/schema`. The `v3/seed-subpath-to-plugin` codemod entry tells `tailor upgrade` to re-run `tailor generate`. Schema files generated before keep working. `@tailor-platform/sdk/seed` is now `@deprecated` and is removed in v3: import `defineSchema`, `fillIdpUserPassword`, `ForeignKeyDefinition`, and `IndexDefinition` from `@tailor-platform/sdk-plugin-seed/schema` instead. `validateSeedData`, `fillSeedData`, and `hookSeedRows` have no replacement import; run `tailor seed validate`, `tailor seed fill`, or `tailor seed apply`.

### Patch Changes

- [#3004](https://github.com/tailor-platform/sdk/pull/3004) [`6852128`](https://github.com/tailor-platform/sdk/commit/685212835cc46909dddbe253790ee1119471387b) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​politty/zod to v0.7.2

## 0.11.0

### Minor Changes

- [#2986](https://github.com/tailor-platform/sdk/pull/2986) [`57fa11a`](https://github.com/tailor-platform/sdk/commit/57fa11afc854a359caa7ae7457dcc3eb06c59432) Thanks [@dqn](https://github.com/dqn)! - `files` in `db`, `resolver`, `executor`, `workflow`, and `httpAdapter` now treats a pattern starting with `!` as an exclusion: for each file, the last `files` pattern that matches it decides. Before, such a pattern matched nothing and excluded nothing, so a config that already lists `!` patterns now leaves those files out, and the next deploy removes the resources they defined. A file that several `files` patterns match is now loaded once.
  
  `ignores` is deprecated and will be removed in v3, together with the default exclusion of `**/*.test.ts` and `**/*.spec.ts`. `tailor upgrade` runs the `v3/files-ignores-to-negation` codemod, which moves `ignores` into `files` as `!` patterns and adds `"!**/*.test.ts"` and `"!**/*.spec.ts"` to services without `ignores`.
  
  ```ts
  export default defineConfig({
    name: "my-app",
    executor: {
      files: ["executors/**/*.ts", "!executors/ci-only.ts"],
    },
  });
  ```

- [#3025](https://github.com/tailor-platform/sdk/pull/3025) [`ee30e41`](https://github.com/tailor-platform/sdk/commit/ee30e41a37cbb38f0b3764e6cbe068eb8a51f59e) Thanks [@dqn](https://github.com/dqn)! - The plugin hook `onNamespaceLoaded` is renamed to `onTailorDBNamespaceLoaded`, which says that it runs once for each TailorDB namespace in the config (except external ones). Its context and output types are renamed to `TailorDBNamespaceLoadedContext` and `TailorDBNamespacePluginOutput`.
  
  `onNamespaceLoaded`, `PluginNamespaceProcessContext`, and `NamespacePluginOutput` are deprecated and will be removed in v3; plugins that use them keep working until then. A plugin that defines both `onNamespaceLoaded` and `onTailorDBNamespaceLoaded` is rejected when the config loads. `tailor upgrade` runs the `v3/tailordb-namespace-loaded-rename` codemod, which renames the hook and the two types.
  
  ```ts
  export const auditLogPlugin: Plugin = {
    id: "@example/audit-log",
    description: "Adds an audit log table",
    importPath: "@example/audit-log",
    onTailorDBNamespaceLoaded({ namespace }) {
      return { tables: { auditLog: db.table(`AuditLog_${namespace}`, { message: db.string() }) } };
    },
  };
  ```

## 0.10.8

### Patch Changes

- [#2955](https://github.com/tailor-platform/sdk/pull/2955) [`0e86776`](https://github.com/tailor-platform/sdk/commit/0e867766a8b5daa17927f6018c59281457bfebb9) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​politty/zod to v0.7.1

- [#2964](https://github.com/tailor-platform/sdk/pull/2964) [`a376815`](https://github.com/tailor-platform/sdk/commit/a376815b3b95d9359738439cd1be669d09b9c614) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​ast-grep/napi to v0.51.1

- [#2973](https://github.com/tailor-platform/sdk/pull/2973) [`c0ae913`](https://github.com/tailor-platform/sdk/commit/c0ae913259e1b51c7df799f3c023e4dd4ea567c9) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency semver to v7.8.6

- [#2982](https://github.com/tailor-platform/sdk/pull/2982) [`cd33cdb`](https://github.com/tailor-platform/sdk/commit/cd33cdb901bf2eb4ee57e77ba8d62b134c1064d1) Thanks [@dqn](https://github.com/dqn)! - The v2 migration guide and `tailor upgrade` prompt for the programmatic CLI functions no longer say that `triggerExecutor`'s `payload` is typed from the executor definition. `payload` is accepted only for an executor with an incoming webhook trigger, and its shape is not checked; `startWorkflow`'s `arg` is still typed from the workflow definition.

## 0.10.7

### Patch Changes

- [#2905](https://github.com/tailor-platform/sdk/pull/2905) [`bc3dd45`](https://github.com/tailor-platform/sdk/commit/bc3dd45ccbb67641f9c7636594a4fdcda963dd4e) Thanks [@renovate](https://github.com/apps/renovate)! - chore(deps): update dependency @​types/node to v26.6.6

## 0.10.6

### Patch Changes

- [#2846](https://github.com/tailor-platform/sdk/pull/2846) [`535ba8d`](https://github.com/tailor-platform/sdk/commit/535ba8d1c259d6f75726a4da47ff02a8b80a5446) Thanks [@renovate](https://github.com/apps/renovate)! - chore(deps): update dependency node to v26

- [#2875](https://github.com/tailor-platform/sdk/pull/2875) [`1883f3b`](https://github.com/tailor-platform/sdk/commit/1883f3b20ba368481838b521de04ffc8334d03d4) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update @​inquirer

## 0.10.5

### Patch Changes

- [#2822](https://github.com/tailor-platform/sdk/pull/2822) [`b433a27`](https://github.com/tailor-platform/sdk/commit/b433a27e06c7aa1e2bc998b8f703aab6c9d8a7ff) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​politty/zod to v0.6.3

## 0.10.4

### Patch Changes

- [#2669](https://github.com/tailor-platform/sdk/pull/2669) [`704cfa1`](https://github.com/tailor-platform/sdk/commit/704cfa16b3a287ccb6e46657fa075d9bce86eed7) Thanks [@dqn](https://github.com/dqn)! - Update `@politty/zod` to 0.6.0. The codemod CLI now reports a mistyped subcommand, with a suggestion, before an unknown option given after it.

- [#2765](https://github.com/tailor-platform/sdk/pull/2765) [`eb01ec6`](https://github.com/tailor-platform/sdk/commit/eb01ec6b2286e71c04a1b009f859846f91c603d0) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​politty/zod to v0.6.0

## 0.10.3

### Patch Changes

- [#2751](https://github.com/tailor-platform/sdk/pull/2751) [`4db61d5`](https://github.com/tailor-platform/sdk/commit/4db61d56790f55ffb0a4f3e39fc725c15375b65e) Thanks [@dqn](https://github.com/dqn)! - Internal refactor: codemods that carried copies of the same helpers now share one implementation. The codemods rewrite and report the same code as before.

- [#2745](https://github.com/tailor-platform/sdk/pull/2745) [`f0abb8b`](https://github.com/tailor-platform/sdk/commit/f0abb8ba3990d960566a142f032f92fb23219636) Thanks [@dqn](https://github.com/dqn)! - Internal cleanup: remove unused per-codemod `codemod.yaml` manifests and the unused `language` codemod metadata field. No change to codemod behavior.

- [#2760](https://github.com/tailor-platform/sdk/pull/2760) [`a7d1cb8`](https://github.com/tailor-platform/sdk/commit/a7d1cb8ce6dbc324f57ff2704f5ffe92af5bf963) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update @​inquirer

- [#2766](https://github.com/tailor-platform/sdk/pull/2766) [`15b6f4a`](https://github.com/tailor-platform/sdk/commit/15b6f4a7a9b6c0c2dd6514c6a5a7ca73a4870000) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency pkg-types to v2.4.0

## 0.10.2

### Patch Changes

- [#2688](https://github.com/tailor-platform/sdk/pull/2688) [`ce18d6e`](https://github.com/tailor-platform/sdk/commit/ce18d6e674b7fe754de3ed10f93c5048cc0043a7) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​ast-grep/napi to v0.51.0

## 0.10.1

### Patch Changes

- [#2675](https://github.com/tailor-platform/sdk/pull/2675) [`4c63cf3`](https://github.com/tailor-platform/sdk/commit/4c63cf38d0058cf55d39bc464827adfc04e52a79) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​politty/zod to v0.5.2

## 0.10.0

### Minor Changes

- [#2660](https://github.com/tailor-platform/sdk/pull/2660) [`df71b44`](https://github.com/tailor-platform/sdk/commit/df71b44d2c03d8f767bea5448ee64bb1f114dcfb) Thanks [@dqn](https://github.com/dqn)! - The `tailor` CLI, the setup, seed, and TailorDB ERD plugins, `create-sdk`, and the codemod CLI now exit with code 2 when they reject the command line itself, such as an unknown option or subcommand, an unexpected argument, or an option value that fails validation, so scripts and agents can tell a mistyped command from one that failed while running, which still exits with 1. A command that only warns about an unknown option or an extra argument, such as `create-sdk`, keeps running as before. A script that checks for exactly 1 after a mistyped command needs to accept 2. `runMain` and `runCommand` from `@tailor-platform/sdk/cli` follow the same rule, so a CLI plugin built on them exits with 2 for these errors, and `runCommand` reports them with `exitCode` 2.

### Patch Changes

- [#2622](https://github.com/tailor-platform/sdk/pull/2622) [`0eb4326`](https://github.com/tailor-platform/sdk/commit/0eb4326b6274bbd06f36f4888460b85f547cbb6d) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​ast-grep/napi to v0.50.0

- [#2638](https://github.com/tailor-platform/sdk/pull/2638) [`55c8466`](https://github.com/tailor-platform/sdk/commit/55c8466e5830cf9aad029ef65df3049704789f22) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency zod to v4.6.7

## 0.9.2

### Patch Changes

- [#2588](https://github.com/tailor-platform/sdk/pull/2588) [`3de270f`](https://github.com/tailor-platform/sdk/commit/3de270f6bb1d75b74ed4d277593f0e70ecc2b59b) Thanks [@dqn](https://github.com/dqn)! - Update `@politty/zod` to 0.4.3. A positional argument is no longer accepted under its own name as an option, so pass the value positionally: `tailor profile create dev`, not `tailor profile create --name dev`. Most commands report such an option as unknown; a few, such as `tailor completion` and `npm create @tailor-platform/sdk`, only warn and ignore it. `tailor secret vault create --name`, `tailor secret vault delete --name`, and `tailor tailordb truncate --tables`, which the documentation and earlier release notes use, still accept both forms. Mixing the two forms, as in `tailor tailordb truncate --tables User Order`, is rejected; repeat the option for each table, as in `--tables User --tables Order`.

- [#2556](https://github.com/tailor-platform/sdk/pull/2556) [`56abcc9`](https://github.com/tailor-platform/sdk/commit/56abcc9a063ca90c4561d908c1975296227a3480) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update @​inquirer

- [#2604](https://github.com/tailor-platform/sdk/pull/2604) [`4dde6ea`](https://github.com/tailor-platform/sdk/commit/4dde6ea565c97b1bfbdc8606bd0c565d25af6623) Thanks [@renovate](https://github.com/apps/renovate)! - chore(deps): update dependency @​types/node to v24.19.2

## 0.9.1

### Patch Changes

- [#2509](https://github.com/tailor-platform/sdk/pull/2509) [`54f95b9`](https://github.com/tailor-platform/sdk/commit/54f95b91dc1aad1561b93ab9f57a1f7c4a7342c2) Thanks [@renovate](https://github.com/apps/renovate)! - chore(deps): update dependency @​types/node to v24.19.1

## 0.9.0

### Minor Changes

- [#2463](https://github.com/tailor-platform/sdk/pull/2463) [`f708521`](https://github.com/tailor-platform/sdk/commit/f708521ecc5c6e77fa5731d5256bbd483b49dc66) Thanks [@toiroakr](https://github.com/toiroakr)! - `defineConfig()` accepts `buildOptions`, which groups the settings that control how resolvers, executors, workflow jobs, and other functions are bundled: `inlineSourcemap`, `logLevel`, and `allowedRuntimeGlobals`. The top-level `inlineSourcemap` and `logLevel` still work but are deprecated and will be removed in v3; `tailor upgrade` moves them into `buildOptions` with the `v3/define-config-build-options` codemod. Setting the same option both at the top level and in `buildOptions` fails config validation instead of silently using one of them.
  
  ```ts
  export default defineConfig({
    name: "my-app",
    buildOptions: {
      inlineSourcemap: false,
      logLevel: "WARN",
    },
  });
  ```

### Patch Changes

- [#2465](https://github.com/tailor-platform/sdk/pull/2465) [`d8222e4`](https://github.com/tailor-platform/sdk/commit/d8222e40ab8f9668d19707bcc76fc7b134a08c26) Thanks [@renovate](https://github.com/apps/renovate)! - chore(deps): update dependency @​types/node to v24.19.0

## 0.8.14

### Patch Changes

- [#2346](https://github.com/tailor-platform/sdk/pull/2346) [`87a6579`](https://github.com/tailor-platform/sdk/commit/87a65793bb8d8c6d5335f69d672db4ce4bc6ab9c) Thanks [@dqn](https://github.com/dqn)! - Add the `TAILOR_JSON_OUTPUT` environment variable to default CLI output to JSON without passing `--json` on every call, for agents, scripts, and CI. Set it to `true` or `1` to enable JSON; `false` or `0` keeps table output. An explicit `--json` still wins, and with the variable unset every command keeps its current output, so existing pipes and CI steps are unaffected. Dispatched CLI plugins inherit the variable from the environment.

- [#2423](https://github.com/tailor-platform/sdk/pull/2423) [`621922e`](https://github.com/tailor-platform/sdk/commit/621922e4474b8cf0a67a89a0bfcdc78dd5be6334) Thanks [@toiroakr](https://github.com/toiroakr)! - Codemods that ship in a minor release now get their `tailor upgrade` boundary set to the version that actually releases them, so upgrades from any earlier release keep being offered the migration.

- [#2339](https://github.com/tailor-platform/sdk/pull/2339) [`1d60b6a`](https://github.com/tailor-platform/sdk/commit/1d60b6ab84089d4b645fbcc4b96fbceb59b3ce6f) Thanks [@toiroakr](https://github.com/toiroakr)! - Lock the beta plugin config export name to `plugins`. `definePlugins()` must be assigned to `export const plugins` in `tailor.config.ts`; any other export name (`plugins2`, `generator`, `generators`, etc.) is no longer read for plugins, matching the documented convention. A `plugins` export that is not an array, or that contains an item that is not a valid plugin, now fails config loading with a descriptive error instead of being silently dropped. A duplicate plugin ID within `plugins` now fails config loading in every code path instead of silently keeping only the last one.
  
  Provide a v2 minor-release upgrade codemod for existing `generator`/`generators` exports. Preserve unrelated imports and shadowed variables, and leave imports unchanged when their config cannot be safely renamed. Include `.mts` and `.cts` imports and report remaining split exports or multiple plugin arrays for manual migration.

## 0.8.13

### Patch Changes

- [#2399](https://github.com/tailor-platform/sdk/pull/2399) [`78e3b5e`](https://github.com/tailor-platform/sdk/commit/78e3b5eccb7e4c088303d7eac6c6b4bdf17a44e4) Thanks [@renovate](https://github.com/apps/renovate)! - chore(deps): update dependency @​types/node to v24.13.5

- [#2421](https://github.com/tailor-platform/sdk/pull/2421) [`a04b239`](https://github.com/tailor-platform/sdk/commit/a04b239c58b73224a8db29c1a79b4163397816b6) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @​politty/zod to v0.3.0

- [#2402](https://github.com/tailor-platform/sdk/pull/2402) [`e8651de`](https://github.com/tailor-platform/sdk/commit/e8651deceadfc411c943543b2e89bc31d8e267c7) Thanks [@toiroakr](https://github.com/toiroakr)! - Fix the Secret Manager runtime-access guidance: reading a secret from a resolver, executor, or workflow via the `secrets` object exported by `defineSecretManager()` fails to build with `FORBIDDEN_RUNTIME_GLOBAL (process)` once any vault value comes from `process.env`, because that object also carries the raw config values into the deployed bundle. The docs now recommend `secretmanager.getSecret()` / `getSecrets()` from `@tailor-platform/sdk/runtime` instead, which never touches the config object.
  
  `secretmanager.getSecret()` / `getSecrets()`'s vault and secret name arguments are now type-checked and autocompleted, the same way `aigateway.get()` and `authconnection.getConnectionToken()` already are: after `tailor generate`/`tailor deploy`, vault names declared via `defineSecretManager()` are suggested (any other string still works, since vaults can also be managed via the CLI), and secret names inside a declared vault are checked against that vault's configuration.
  
  `defineSecretManager()`'s `get()` / `getAll()` methods are now `@deprecated` for the same reason and will be removed in a future major version; a codemod (`v3/secrets-get-to-secretmanager`) is registered to guide the migration.

## 0.8.12

### Patch Changes

- [#2365](https://github.com/tailor-platform/sdk/pull/2365) [`094bf55`](https://github.com/tailor-platform/sdk/commit/094bf55be5fb771ec5116a4317537799d987fe83) Thanks [@toiroakr](https://github.com/toiroakr)! - Remove the `v3/setup-branch-flag-rename` codemod. It rewrote `tailor setup branch --branch` to `--target`, but `@tailor-platform/sdk-plugin-setup` now removes the `--branch` alias outright instead of deprecating it until v3, so the rewrite no longer applies.

- [#2332](https://github.com/tailor-platform/sdk/pull/2332) [`766a3f9`](https://github.com/tailor-platform/sdk/commit/766a3f91acaf7fa9cd643f7c2bf9fe6055d578c5) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @clack/prompts to v1.8.0

- [#2378](https://github.com/tailor-platform/sdk/pull/2378) [`867d586`](https://github.com/tailor-platform/sdk/commit/867d586a8b08a27f0b1a26dec2f18efa7963e375) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency zod to v4.6.5

## 0.8.11

### Patch Changes

- [#2362](https://github.com/tailor-platform/sdk/pull/2362) [`08ff50b`](https://github.com/tailor-platform/sdk/commit/08ff50b50a31c6a27ccb8f6ca409365032d13e0d) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency zod to v4.6.4

## 0.8.10

### Patch Changes

- [#2328](https://github.com/tailor-platform/sdk/pull/2328) [`bbb817b`](https://github.com/tailor-platform/sdk/commit/bbb817b87b66963bf5840430665712db15cc4495) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update @inquirer

- [#2331](https://github.com/tailor-platform/sdk/pull/2331) [`73cb3fa`](https://github.com/tailor-platform/sdk/commit/73cb3fab10ee9f24d5ade55b1b497d610d8b99e6) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency pkg-types to v2.3.3

- [#2350](https://github.com/tailor-platform/sdk/pull/2350) [`4537014`](https://github.com/tailor-platform/sdk/commit/4537014882c2ff0115e09753158dc7eda0bcc767) Thanks [@renovate](https://github.com/apps/renovate)! - chore(deps): update dependency @types/node to v24.13.4

## 0.8.9

### Patch Changes

- [#2274](https://github.com/tailor-platform/sdk/pull/2274) [`5168d35`](https://github.com/tailor-platform/sdk/commit/5168d35b49e9e3d691c0f2f79041b333f327ce43) Thanks [@toiroakr](https://github.com/toiroakr)! - Add explicit `utf8` and `base64` encoding options to `file.upload` and generated `uploadFile` helpers. String uploads without encoding retain their existing text behavior but are deprecated ahead of v3; byte uploads remain unchanged and are not deprecated. Include migration guidance for existing string uploads.

- [#2295](https://github.com/tailor-platform/sdk/pull/2295) [`e9ca76d`](https://github.com/tailor-platform/sdk/commit/e9ca76d8e18670ae71d1203cb930cf14f8c6e816) Thanks [@renovate](https://github.com/apps/renovate)! - Depend on `@politty/zod` directly instead of the `politty` wrapper package. `politty` re-exported everything from `@politty/zod` unchanged, so this is an internal dependency swap with no effect on CLI behavior.

## 0.8.8

### Patch Changes

- [#2273](https://github.com/tailor-platform/sdk/pull/2273) [`656714a`](https://github.com/tailor-platform/sdk/commit/656714a8215a03458b2a2a5b084faafb805b3b59) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update @inquirer

- [#2277](https://github.com/tailor-platform/sdk/pull/2277) [`7926310`](https://github.com/tailor-platform/sdk/commit/7926310a7d5154e5bace9be7f66760a264df1151) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency pkg-types to v2.3.2

## 0.8.7

### Patch Changes

- [#2243](https://github.com/tailor-platform/sdk/pull/2243) [`353ff98`](https://github.com/tailor-platform/sdk/commit/353ff98c3e8702ac21244ce92a4cd66795bd9ba8) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @ast-grep/napi to v0.45.3

## 0.8.6

### Patch Changes

- [#2229](https://github.com/tailor-platform/sdk/pull/2229) [`f13dbac`](https://github.com/tailor-platform/sdk/commit/f13dbacb0c13fddaed0fb7ea99e541237e8b1218) Thanks [@renovate](https://github.com/apps/renovate)! - Upgrade zod dependency to v4.5.4

## 0.8.5

### Patch Changes

- [#2225](https://github.com/tailor-platform/sdk/pull/2225) [`4a295de`](https://github.com/tailor-platform/sdk/commit/4a295dee514408339bf511129d01cffe3a42da2d) Thanks [@dqn](https://github.com/dqn)! - Keep package script migrations consistent across codemods.

## 0.8.4

### Patch Changes

- [#2190](https://github.com/tailor-platform/sdk/pull/2190) [`b358644`](https://github.com/tailor-platform/sdk/commit/b35864405973390a40b4ca202ce1d887689d6603) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency picomatch to v4.0.7

## 0.8.3

### Patch Changes

- [#2205](https://github.com/tailor-platform/sdk/pull/2205) [`1cff028`](https://github.com/tailor-platform/sdk/commit/1cff028c263be7b42e58e3dbc5278f444df802aa) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update @inquirer

## 0.8.2

### Patch Changes

- [#2186](https://github.com/tailor-platform/sdk/pull/2186) [`d39fa40`](https://github.com/tailor-platform/sdk/commit/d39fa40291f08e8f8d0b8a14aa3b1edfeb348efc) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @ast-grep/napi to v0.45.2

## 0.8.1

### Patch Changes

- [#2153](https://github.com/tailor-platform/sdk/pull/2153) [`07ac5d0`](https://github.com/tailor-platform/sdk/commit/07ac5d019a14143438bf1072fe2bf7a7e9f6980c) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @inquirer/prompts to v8.6.0

## 0.8.0

### Minor Changes

- [#2136](https://github.com/tailor-platform/sdk/pull/2136) [`6fba096`](https://github.com/tailor-platform/sdk/commit/6fba09676fc20e08e3325c26c0e72dc9ed4fd8f6) Thanks [@toiroakr](https://github.com/toiroakr)! - `.relation()`'s `toward.type` option is renamed to `toward.table`, since it names a target table rather than a TypeScript/GraphQL type — matching the `db.type()` → `db.table()` rename. The old spelling keeps working as a deprecated alias until v3; `tailor upgrade` offers the `v3/relation-toward-table` codemod to rewrite `toward: { type: ... }` to `toward: { table: ... }` across TypeScript/JavaScript sources. The relation's own `type` (its cardinality, e.g. `"n-1"`) is unchanged.

### Patch Changes

- [#2135](https://github.com/tailor-platform/sdk/pull/2135) [`5b7b676`](https://github.com/tailor-platform/sdk/commit/5b7b676740350dfe35ae479aa73da1f67c4d4f2f) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency politty to v0.11.9

## 0.7.0

### Minor Changes

- [#2088](https://github.com/tailor-platform/sdk/pull/2088) [`c9f91d9`](https://github.com/tailor-platform/sdk/commit/c9f91d944e4b041250979ec4438c36cabf818e14) Thanks [@dqn](https://github.com/dqn)! - The `--branch` option of `tailor setup branch` is renamed to `--target`, so it no longer collides with the subcommand name. The old spelling keeps working as a deprecated alias until v3 and prints a deprecation warning when used; `tailor upgrade` offers the `v3/setup-branch-flag-rename` codemod to rewrite `setup branch --branch` invocations across package.json scripts, shell and Windows scripts, YAML, Markdown, and JavaScript/TypeScript sources. The `--branch` option of `setup tag`, `setup preview`, and `setup coordinate` is unchanged.

### Patch Changes

- [#2137](https://github.com/tailor-platform/sdk/pull/2137) [`d38497a`](https://github.com/tailor-platform/sdk/commit/d38497ac214f547483028e2622d53dbf1414ecb2) Thanks [@dqn](https://github.com/dqn)! - Keep LLM review detection working in multi-major upgrades: each codemod's review detector and suspicious patterns now inspect the file as of that codemod's position in the transform chain, so a later codemod's rewrite can no longer silently hide an earlier codemod's review findings.

- [#2138](https://github.com/tailor-platform/sdk/pull/2138) [`870c8cd`](https://github.com/tailor-platform/sdk/commit/870c8cdaa007adcbb8f565fe9b4d238d98c00e6d) Thanks [@dqn](https://github.com/dqn)! - Stop exporting internal declarations that were only used within their own module.

- [#2089](https://github.com/tailor-platform/sdk/pull/2089) [`90948e6`](https://github.com/tailor-platform/sdk/commit/90948e6f6e1f3624a9c30595b3ff3a46ffbbced0) Thanks [@toiroakr](https://github.com/toiroakr)! - Add a targeted hint to the `Remote schema drift detected` error when every reported drift is a missing script hash — the pattern left by an environment last deployed with the pre-v2 CLI, which never wrote script hashes. The hint points at `migration sync <N>`, which is already listed as one of the general resolution options. The v2 migration guide (`docs/migration/v2.md`) now also documents that the first `tailor deploy` against such an environment needs a `migration sync` first.

## 0.6.0

### Minor Changes

- [#2075](https://github.com/tailor-platform/sdk/pull/2075) [`bd0e397`](https://github.com/tailor-platform/sdk/commit/bd0e39720015248e6ebb2c31efca49f9238b7060) Thanks [@dqn](https://github.com/dqn)! - `tailor function test-run` is renamed to `tailor function run`. The old name keeps working as a deprecated alias until v3 and prints a deprecation warning when used; `tailor upgrade` offers the `v3/function-test-run-rename` codemod to rewrite `function test-run` invocations across package.json scripts, shell and Windows scripts, YAML, Markdown, and JavaScript/TypeScript sources.

### Patch Changes

- [#2031](https://github.com/tailor-platform/sdk/pull/2031) [`ecc18ee`](https://github.com/tailor-platform/sdk/commit/ecc18eebc4e5c03c78e362a9b17bacc31bc88a31) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @ast-grep/napi to v0.45.1

- [#2065](https://github.com/tailor-platform/sdk/pull/2065) [`5a3a0e1`](https://github.com/tailor-platform/sdk/commit/5a3a0e1ce8bfadb769dc4540ef257e944f0c077e) Thanks [@toiroakr](https://github.com/toiroakr)! - Raise the minimum supported Node.js version to 22.18.0 (from 22.15.0).
  
  `tailor seed validate` crashed on Node 22.15.0–22.17.x with `Expected a string, an ArrayBuffer, or a TypedArray to be returned for the "source" from the "load" hook but got null`. This is a Node.js bug ([nodejs/node#58607](https://github.com/nodejs/node/issues/58607)): requiring a `node:`-scheme-only builtin (`node:sqlite`, used internally by the seed validator) while both a synchronous `resolve` and `load` hook are registered via `module.registerHooks()` crashes the loader on those versions. The SDK always registers both hooks, so any project on Node 22.15.0–22.17.x hit this. Node fixed it upstream in 22.18.0 ([nodejs/node#58612](https://github.com/nodejs/node/pull/58612)); this release raises `engines.node` to match, since Node 22.15.0–22.17.x never actually supported `tailor seed validate`.

## 0.5.0

### Minor Changes

- [#2023](https://github.com/tailor-platform/sdk/pull/2023) [`9dc826f`](https://github.com/tailor-platform/sdk/commit/9dc826fc0a83aa926de5b07245513f67c1ace877) Thanks [@dqn](https://github.com/dqn)! - Guide users through the v2 type-only import requirement. The CLI loads TypeScript by stripping types from each file in isolation, so a plain import of a type-only export fails at load time with `SyntaxError: ... does not provide an export named '<name>'` and no indication that the import form is the cause.
  
  - The CLI now appends a suggestion to that error: import the name with `import type` and set `"verbatimModuleSyntax": true` in tsconfig.json to catch violations at typecheck.
  - Projects scaffolded by `tailor init` now enable `verbatimModuleSyntax` in their tsconfig.json, so new projects catch violations at typecheck instead of at load time.
  - The v2 migration guide gains a `v2/type-only-imports` entry documenting the requirement, the failure mode, and the migration steps, offered by `tailor upgrade` when crossing the v2 boundary.

## 0.4.2

### Patch Changes

- [#1934](https://github.com/tailor-platform/sdk/pull/1934) [`2a3ec7b`](https://github.com/tailor-platform/sdk/commit/2a3ec7b108275410bf5b35d23784b07aa147c5ea) Thanks [@toiroakr](https://github.com/toiroakr)! - Drop the `chalk` dependency in favor of Node's built-in styling, and decide color support per output stream. Diagnostics on stderr now keep their colors when you redirect stdout (`tailor executor list > out.txt`), and stop writing escape codes into the file when you redirect stderr (`tailor deploy 2> log.txt`). `NO_COLOR`, `FORCE_COLOR` and non-TTY detection keep working as before.
  
  `@tailor-platform/sdk-codemod`, `@tailor-platform/sdk-plugin-seed` and `@tailor-platform/sdk-plugin-tailordb-erd` now declare the Node and Bun versions they need (`node >=22.15.0`, `bun >=1.2.0`), matching `@tailor-platform/sdk`. Installing them on an older runtime reports the mismatch instead of failing once the CLI runs.

- [#2008](https://github.com/tailor-platform/sdk/pull/2008) [`f2135ab`](https://github.com/tailor-platform/sdk/commit/f2135ab6dd3d130d88803b9829a26024de930ed3) Thanks [@toiroakr](https://github.com/toiroakr)! - Consistently call a TailorDB schema definition a "table" instead of a "type" across the docs, matching the `db.type()` → `db.table()` rename. Also fix three leftover `db.type(...)` code samples in `docs/services/tailordb.md` that should have read `db.table(...)`.
  
  Update the `v2/idp-publish-events-rename` codemod registry description to say "tables" instead of "types", matching the same wording fix.

## 0.4.1

### Patch Changes

- [#1957](https://github.com/tailor-platform/sdk/pull/1957) [`a465547`](https://github.com/tailor-platform/sdk/commit/a465547df712ca8c607c1e42cf12c15fe3e830d1) Thanks [@toiroakr](https://github.com/toiroakr)! - Invoke the CLI as `npx @tailor-platform/sdk <command>` wherever an invocation is written for you. `npx` resolves a command it cannot find locally as a package name, so `npx tailor` fell through to an unrelated `tailor` package on npm whenever the SDK was not installed in the project — including in CI, where npm installs without prompting. Omitting the version specifier keeps using the project's installed SDK when there is one.
  
  - Setup examples in the README, the quickstart, and the scaffolded project READMEs now use the package-runner form. Bun examples use `bun tailor <command>`, which resolves the local binary without fetching from the registry.
  - Workflows generated by `tailor setup` use `npx @tailor-platform/sdk` for npm projects and `bun run tailor` for Bun projects. `tailor setup check` reports the template as outdated so existing projects regenerate; re-run `tailor setup` to pick it up.
  - The `v2/seed-exec-to-cli-plugin` and `v2/sdk-skills-shim` codemods write the package-runner form when the invocation they produce goes through a runner that installs from the registry (`npx`, `bunx`, `pnpm`/`yarn dlx`, `npm exec`). A runner that resolves project binaries, such as `pnpm exec`, still gets the bare `tailor` binary.

## 0.4.0

### Minor Changes

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`23904bc`](https://github.com/tailor-platform/sdk/commit/23904bcb1807f96ecd3026e72d9b4de44eb8705f) Thanks [@toiroakr](https://github.com/toiroakr)! - Add the `v2/principal-unify` codemod so `tailor-sdk upgrade` can migrate SDK principal APIs to `TailorPrincipal`.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`20aa5a9`](https://github.com/tailor-platform/sdk/commit/20aa5a95167d370b4b3cc7352cb60a22a695d673) Thanks [@toiroakr](https://github.com/toiroakr)! - Remove the APIs that were marked `@deprecated` on the way to v2, so 2.0.0 ships without deprecated aliases. Each removal has migration coverage in `tailor upgrade`:
  
  - `@tailor-platform/sdk/cli` no longer re-exports `kyselyTypePlugin`, `enumConstantsPlugin`, `fileUtilsPlugin`, and `seedPlugin`. Import them from `@tailor-platform/sdk/plugin/kysely-type`, `/plugin/enum-constants`, `/plugin/file-utils`, and `/plugin/seed` (codemod `v2/plugin-cli-import`).
  - `tailor.workflow.startJobFunction` and the `StartJobFunctionOptions` type are removed; use the canonical `execJobFunction` / `ExecJobFunctionOptions` (new codemod `v2/exec-job-function-rename`). `mockWorkflow()` no longer exposes the `startJobFunction` alias — assert on its `execJobFunction` mock instead — and `v2/workflow-trigger-rename` now rewrites `triggerJobFunction` straight to `execJobFunction`.
  - `@tailor-platform/sdk/test` no longer exports the platform-global mocks `setupTailordbMock`, `setupWorkflowMock`, `setupWaitPointMock`, `setupInvokerMock`, and `setupTailorErrorsMock`, nor the bundled-output helper `createImportMain`. Use the `tailor-runtime` environment from `@tailor-platform/sdk/vitest` with `mockTailordb` / `mockWorkflow` (migration guidance: `v2/sdk-test-mocks-to-vitest`). `createTailorDBHook`, `createStandardSchema`, and `unauthenticatedTailorUser` are unchanged.
  - The programmatic CLI functions no longer accept name-keyed options: `GetWorkflowOptions`, `StartWorkflowOptions`, `ListWorkflowExecutionsOptions`, `GetExecutorOptions`, `TriggerExecutorOptions`, `ListExecutorJobsOptions`, `GetExecutorJobOptions`, and `WatchExecutorJobOptions` are removed along with the overloads that took them. Pass the definition itself — `startWorkflow({ workflow: myWorkflow, invoker: "admin" })`, `watchExecutorJob({ executor: myExecutor, jobId })` — which also types `arg` and `payload` from the definition (migration guidance: `v2/cli-typed-options`). The name-keyed entry points remain available as CLI commands (`tailor workflow start <name>`, `tailor executor trigger <name>`).

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`b3ff0b4`](https://github.com/tailor-platform/sdk/commit/b3ff0b43bfbfc69eea797541292eff840e1d8f87) Thanks [@toiroakr](https://github.com/toiroakr)! - The `v2/seed-exec-to-cli-plugin` migration now rewrites generated seed runner invocations automatically. `node <distPath>/exec.mjs [options] [types...]` becomes `tailor seed apply [options] [types...]` and `node <distPath>/exec.mjs validate` becomes `tailor seed validate`, in package.json scripts, shell scripts, CI configs, docs, and TypeScript sources, carrying node's `--env-file` / `--env-file-if-exists` over to the CLI flag form in both the `=` and space-separated spellings. Each invocation must sit on one line, so a command split across YAML sequence items or markdown bullets is reported for review rather than rewritten. Files that `fork()` the runner are left untouched and reported with their exact line, because replacing the forked child with a CLI call also unwinds the surrounding `await`/Promise plumbing; the migration prompt now covers that rewrite and the stale `exec.mjs` deletion.

### Patch Changes

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`0379fe8`](https://github.com/tailor-platform/sdk/commit/0379fe8c2e7acb927d94f56204b39cf58fa4ac2a) Thanks [@toiroakr](https://github.com/toiroakr)! - Rewrite `tailor-sdk apply` to `tailor-sdk deploy` in source files that contain embedded CLI command strings.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`6519a54`](https://github.com/tailor-platform/sdk/commit/6519a5434f0cc664a609ef2cae2398b19cad4673) Thanks [@toiroakr](https://github.com/toiroakr)! - Rename auth attribute module augmentation from `AttributeMap` to `Attributes`.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`5e35c59`](https://github.com/tailor-platform/sdk/commit/5e35c59032156eadeb45ac4c1b1453ecad79163c) Thanks [@toiroakr](https://github.com/toiroakr)! - Add LLM-assisted review support to the codemod runner. A codemod can declare `suspiciousPatterns` plus a `prompt`; after running, files whose post-transform content still matches a suspicious pattern are reported as `llmReviews` (in the JSON output and on stderr) together with the codemod's migration prompt. This surfaces the cases a deterministic transform cannot safely complete (e.g. a value reached through a variable) so they can be finished with an LLM. The `auth.invoker(...)` codemod adopts this for its non-literal-argument cases.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`8b918f6`](https://github.com/tailor-platform/sdk/commit/8b918f68867240b5713c5f8340836971d1c30882) Thanks [@toiroakr](https://github.com/toiroakr)! - Generate the v2 migration guide (`packages/sdk/docs/migration/v2.md`) from the codemod registry, which is the single source of truth. Each entry renders its name, automation level (Automatic / Partially automatic / Manual), description, optional before/after `examples`, and — for changes the codemods cannot fully migrate on their own — the LLM/manual migration prompt. Run `pnpm codemod:docs:update` to regenerate and `pnpm codemod:docs:check` (wired into `pnpm check`) to verify it is in sync.
  
  `scriptPath` is now optional, so the registry can also describe codemod-less ("manual") migrations that ship only guidance (`examples` / `prompt` / `suspiciousPatterns`) with no automatic transform. A manual entry with a `prompt` but no scoping pattern is surfaced as a project-wide `llmReviews` entry at runtime.
  
  Add a `sdk-codemod list` command that prints every registered rule (id, name, kind, version range).

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`bfb9451`](https://github.com/tailor-platform/sdk/commit/bfb945122720cec94be23484e23d7ce7607257d8) Thanks [@toiroakr](https://github.com/toiroakr)! - Reduce false-positive v2 codemod warnings and LLM-review prompts from source comments, string literals, and identifier substring matches.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`752ca9d`](https://github.com/tailor-platform/sdk/commit/752ca9dea12c7ba56ac1ed8091efc3fb6e7812be) Thanks [@toiroakr](https://github.com/toiroakr)! - Report the codemod runner identity in the JSON summary, including the source checkout commit and local build command when run from a branch build, so prerelease migration validation can distinguish exact npm packages from branch-head behavior.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`1a055c9`](https://github.com/tailor-platform/sdk/commit/1a055c9909ac951f807fc2249c9abc1d5805398f) Thanks [@toiroakr](https://github.com/toiroakr)! - Rename the TailorDB schema builder from `db.type()` to `db.table()`.
  
  Update TailorDB definitions:
  
  ```diff
   import { db } from "@tailor-platform/sdk";
  
  -export const user = db.type("User", {
  +export const user = db.table("User", {
     name: db.string(),
   });
  ```

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`982dee1`](https://github.com/tailor-platform/sdk/commit/982dee1bb73d8ca1faf35f7d256eba0c5ed86957) Thanks [@toiroakr](https://github.com/toiroakr)! - Make the deprecation process mechanical: an `@deprecated` tag in the SDK now states the version it shipped in and the codemod that migrates callers off it (`@deprecated since 2.1.0 — use {@link newApi} instead. codemod: v2/old-to-new`), and `pnpm check:deprecations` fails when a tag misses either half, names a codemod that is not registered, or outlives its codemod's boundary — so the release PR that bumps to a major turns red while an API due for removal is still declared, instead of the alias shipping and being noticed releases later. While the shipping version is still undecided the tag carries the literal `NEXT_RELEASE`, which the release workflow rewrites to the version the release PR bumps to — the same step that already resolves `prereleaseUntil: V2_NEXT_PENDING` codemod boundaries.
  
  Registered codemods are validated more strictly too: a `since` that is not valid semver, or that is not older than `until`, now fails fast instead of surfacing as a semver error partway through `tailor upgrade` or as a codemod whose empty version range silently matches nothing.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`039389d`](https://github.com/tailor-platform/sdk/commit/039389d17ddf3014fc53ffdb756ec6ea1425826c) Thanks [@toiroakr](https://github.com/toiroakr)! - Generate the `Env` interface in `tailor.d.ts` from the type of each `defineConfig({ env })` value instead of the value itself. The resolved value used to be written in as a literal type, so running `generate` or `deploy` with real environment variables loaded stamped those values into a file that is normally committed.
  
  ```diff
   interface Env {
  -  API_BASE: "https://api.example.com";
  -  RETRIES: 3;
  -  VERBOSE: true;
  +  API_BASE: string;
  +  RETRIES: number;
  +  VERBOSE: boolean;
   }
  ```
  
  `env` keys that aren't valid TypeScript identifiers (for example `"API-BASE"`) are now quoted as well; previously they were emitted bare and produced a `tailor.d.ts` that failed to parse.
  
  Run `tailor generate` after upgrading to refresh the file. Code that relied on the literal narrowing — comparing `env.STAGE` against a literal union, for example — has to widen its own types or read the value through a local narrowing check. If a `tailor.d.ts` you already committed contains a sensitive value, treat that value as exposed and rotate it; keep secrets in [Secret Manager](https://github.com/tailor-platform/sdk/blob/main/packages/sdk/docs/services/secret.md) rather than `env`.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`a6038e2`](https://github.com/tailor-platform/sdk/commit/a6038e25151bf32694cc2d20fd3845b1ed959ccc) Thanks [@toiroakr](https://github.com/toiroakr)! - Move the TailorDB `erdSite` setting out of the core config schema into the ERD plugin's own configuration. `db.<namespace>.erdSite` is no longer accepted in `tailor.config.ts`; configure the ERD deploy target on the plugin instead:
  
  ```ts
  import { definePlugins } from "@tailor-platform/sdk";
  import { tailordbErdPlugin } from "@tailor-platform/sdk-plugin-tailordb-erd";
  
  export const plugins = definePlugins(
    // TailorDB namespace name → static website name
    tailordbErdPlugin({ sites: { tailordb: "my-erd-site" } }),
  );
  ```
  
  The `tailor tailordb erd` commands resolve deploy targets from `tailordbErdPlugin({ sites })` and now validate each namespace against `config.db` and each site name against `staticWebsites`, so typos surface when the config is loaded instead of at deploy time. The `v2/erd-site-to-plugin` codemod migrates existing configs automatically. For programmatic users, `loadTailorDBNamespaces()` additionally returns the config module's registered `plugins`, and namespace selector callbacks receive them as a second argument.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`4022203`](https://github.com/tailor-platform/sdk/commit/40222035a5de08e1d0d3e7b8d96047fdbd2b2d19) Thanks [@toiroakr](https://github.com/toiroakr)! - `executeScript` now takes its `arg` as a JSON-serializable value instead of a pre-serialized JSON string. Pass the value directly (e.g. `arg: { a: 1 }`) instead of `arg: JSON.stringify({ a: 1 })`.
  
  Add the `v2/execute-script-arg` codemod, which unwraps `JSON.stringify(...)` passed as the `executeScript` `arg` option. Indirect forms (a stringified value held in a variable, etc.) cannot be rewritten automatically and are surfaced as an LLM-assisted review task with a migration prompt.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`078418a`](https://github.com/tailor-platform/sdk/commit/078418afde150fc971aa7fec7eb87ffff014e134) Thanks [@toiroakr](https://github.com/toiroakr)! - Reduce noisy `executeScript` LLM-review prompts by flagging files only when unresolved `arg` stringification remains likely.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`54f4d08`](https://github.com/tailor-platform/sdk/commit/54f4d085e077913ae3a923bcb520362b9e57d876) Thanks [@toiroakr](https://github.com/toiroakr)! - `seedPlugin` no longer generates the `exec.mjs` seed runner. Seeding and validation move to the `tailor seed` commands provided by the `@tailor-platform/sdk-plugin-seed` CLI plugin: install it with `npm install -D @tailor-platform/sdk-plugin-seed`, replace `node <distPath>/exec.mjs` with `tailor seed apply` and `node <distPath>/exec.mjs validate` with `tailor seed validate`, and delete the stale generated `exec.mjs`. Seed data and schema generation (`data/*.jsonl`, `data/*.schema.ts`) is unchanged. Because the plugin reads the config at run time, `machineUserName` changes in seedPlugin options now take effect without regenerating. `@tailor-platform/sdk/cli` gains `loadSeedContext` (and `SeedContext` types) for this, `SeedData` is now JSON-typed, and `executeScript` accepts a plain object `invoker` (`ScriptInvoker`).

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`c8778f2`](https://github.com/tailor-platform/sdk/commit/c8778f22b4306705b085602b7c221f4166c31447) Thanks [@toiroakr](https://github.com/toiroakr)! - Fix `tailor upgrade` reporting zero codemods across several v2 prerelease boundaries. `v2/db-type-to-table` and `v2/runtime-subpath-namespace` now trigger at `2.0.0-next.4` (where they actually shipped) instead of `2.0.0-next.3`, and `v2/forward-relation-name`, `v2/tailordb-validate-simplify`, and `v2/tailordb-hook-redesign` now trigger at `2.0.0-next.5` instead of `2.0.0-next.4`.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`e79dc3f`](https://github.com/tailor-platform/sdk/commit/e79dc3fd6862f7f00df08ef8f2b8721f562afa8c) Thanks [@toiroakr](https://github.com/toiroakr)! - Apply the v2 `rename-bin` codemod to SDK CLI command strings in TypeScript and JavaScript source files.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`d69add3`](https://github.com/tailor-platform/sdk/commit/d69add3f24e944dd7153eef9da6e0c36a5e4a989) Thanks [@toiroakr](https://github.com/toiroakr)! - Run v2 codemods when the target version is a v2 prerelease.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`b6340d0`](https://github.com/tailor-platform/sdk/commit/b6340d086822fbf5bd6fffa16a7dba47ccc3a59a) Thanks [@toiroakr](https://github.com/toiroakr)! - Derive default TailorDB forward relation names from the relation field name by removing a trailing `ID`, `Id`, or `id`, instead of deriving them from the target table name.
  
  The v2 migration review identifies non-self relations without `toward.as`. Add an explicit name to preserve the v1 GraphQL field name, or update consumers to use the new field-based name.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`8cb5bcd`](https://github.com/tailor-platform/sdk/commit/8cb5bcdfe4d2494790b2b9ad72c7e1c43715f9e8) Thanks [@toiroakr](https://github.com/toiroakr)! - Flag `tailor generate --watch` / `-W` invocations and programmatic `generate({ watch })` usage for manual review as part of the v2 migration (the flag and its dependency watcher are removed in `@tailor-platform/sdk` v2).

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`d1405c0`](https://github.com/tailor-platform/sdk/commit/d1405c0b0dbd6205c1817c79b239fe980906c19b) Thanks [@toiroakr](https://github.com/toiroakr)! - Rename the `defineIdp` option `publishUserEvents` to `publishEvents`, so all four services that publish events use one field name. A codemod rewrites the option key on `defineIdp` calls, including aliased and namespace imports, and rewrites a shorthand `{ publishUserEvents }` to `{ publishEvents: publishUserEvents }` so it keeps reading the same local. Occurrences it cannot rewrite — an options object built outside the call, a computed key, or a type declaration of the option — are reported for manual migration.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`cd48fda`](https://github.com/tailor-platform/sdk/commit/cd48fdab46746aa2e8f5d8dd43073e3b4832c07c) Thanks [@toiroakr](https://github.com/toiroakr)! - Rename resolver, executor, workflow trigger, and typed workflow start machine-user options from `authInvoker` to `invoker`.
  
  Update create-sdk templates and the v2 auth invoker codemod to generate the new `invoker` option.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`28c0dde`](https://github.com/tailor-platform/sdk/commit/28c0dde9a33e4db39b04b083e22feb837e3605a7) Thanks [@toiroakr](https://github.com/toiroakr)! - Limit the `openDownloadStream` migration review prompt to files that reference deprecated download stream APIs.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`6374ec6`](https://github.com/tailor-platform/sdk/commit/6374ec64f3602c35ed2b2e45ba2260591327fafb) Thanks [@toiroakr](https://github.com/toiroakr)! - Replace `tailor skills install` with project-local `tailor skills add`, `list`, `remove`, and `sync` commands for bundled Tailor SDK agent skills.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`d9d9c49`](https://github.com/tailor-platform/sdk/commit/d9d9c49ab4c98034c64b0e5c6ba9cf106341a6c3) Thanks [@toiroakr](https://github.com/toiroakr)! - Flag files that need project-specific review after the v2 principal migration, including resolver helper adapters and nullable `caller` follow-ups.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`244fe8d`](https://github.com/tailor-platform/sdk/commit/244fe8d703b35f4aceaf31f918f94fc84e3be789) Thanks [@toiroakr](https://github.com/toiroakr)! - Report precise file-local findings for `principal-unify` review follow-ups, including nullable caller call sites and `context.user` helper adapters.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`5059c27`](https://github.com/tailor-platform/sdk/commit/5059c273d3f14c92239a17d3a7eeb44e0822ed99) Thanks [@toiroakr](https://github.com/toiroakr)! - Fix `v2/principal-unify` review findings for nested SDK field parser invoker values and destructured context helper messages.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`7240c25`](https://github.com/tailor-platform/sdk/commit/7240c252546dc69989755a6f5af26c6062c36883) Thanks [@toiroakr](https://github.com/toiroakr)! - Remove the deprecated `auth.getConnectionToken()` helper from values returned by `defineAuth()`. Use `authconnection.getConnectionToken(...)` from `@tailor-platform/sdk/runtime` in resolvers, executors, and workflows instead. The v2 codemod rewrites direct `auth.getConnectionToken(...)` calls when the `auth` binding is imported from `tailor.config`.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`304a24a`](https://github.com/tailor-platform/sdk/commit/304a24af51cc130268a7f8145a10dc6b165f8d46) Thanks [@toiroakr](https://github.com/toiroakr)! - Remove the v1 runtime globals compatibility layer. Importing from `@tailor-platform/sdk` no longer activates the ambient `tailor.*` / `tailordb.*` declarations; opt into globals with `@tailor-platform/sdk/runtime/globals` or use the typed wrappers from `@tailor-platform/sdk/runtime`.
  
  The capital-cased `Tailordb.*` namespace is removed. If your project still references `Tailordb.QueryResult`, `Tailordb.CommandType`, `Tailordb.Client`, or `typeof Tailordb.Client`, migrate before upgrading: run `pnpm dlx @tailor-platform/sdk-codemod v2/tailordb-namespace` to rewrite them to lowercase `tailordb.*`, then add `import "@tailor-platform/sdk/runtime/globals"` so the rewritten references resolve.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`88db10e`](https://github.com/tailor-platform/sdk/commit/88db10ef57fa575731e1ed557ea74b86edcf5c5c) Thanks [@toiroakr](https://github.com/toiroakr)! - Remove deprecated CLI aliases for the v2 command surface. Use `tailor-sdk deploy` instead of `tailor-sdk apply`, `tailor-sdk crashreport` instead of `tailor-sdk crash-report`, and the hyphenated `--machine-user` option instead of the hidden `--machineuser` alias.
  
  Fix the v2 CLI rename codemod to migrate the hidden `--machineuser` option to `--machine-user`.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`160b406`](https://github.com/tailor-platform/sdk/commit/160b4061ee38675df85dd74af23b7041fe8e4944) Thanks [@toiroakr](https://github.com/toiroakr)! - Rename the CLI binary from `tailor-sdk` to `tailor`.
  
  The output directory default changes from `.tailor-sdk` to `.tailor`, and the GitHub Actions lock file path changes from `.github/tailor-sdk.lock` to `.github/tailor.lock`.
  
  Run the `v2/rename-bin` codemod to migrate `tailor-sdk` invocations in package.json scripts, shell scripts, CI workflows, and documentation:
  
  ```sh
  npx @tailor-platform/sdk-codemod --from 1.x --to 2.0.0
  ```

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`8b03f82`](https://github.com/tailor-platform/sdk/commit/8b03f827642e64f3b3af5a05ecdef405028a803a) Thanks [@toiroakr](https://github.com/toiroakr)! - Standardize SDK-owned environment variables on the `TAILOR_*` namespace.
  
  Replace the removed SDK-specific environment variables with their new names: `TAILOR_CONFIG_PATH`, `TAILOR_DTS_PATH`, `TAILOR_CI_ALLOW_ID_INJECTION`, `TAILOR_DEPLOY_BUILD_ONLY`, `TAILOR_BUILD_OUTPUT_DIR`, `TAILOR_SKILLS_SOURCE`, `TAILOR_TEMPLATE_SDK_VERSION`, `TAILOR_PLATFORM_URL`, `TAILOR_PLATFORM_OAUTH2_CLIENT_ID`, `TAILOR_INLINE_SOURCEMAP`, `TAILOR_QUERY_NEWLINE_ON_ENTER`, and `TAILOR_APP_LOG_LEVEL`. The deprecated `TAILOR_TOKEN` fallback is removed; use `TAILOR_PLATFORM_TOKEN`. The v2 codemod rewrites unambiguous removed SDK environment variable names and flags generic names such as `LOG_LEVEL` and `PLATFORM_URL` for manual review.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`1a8945d`](https://github.com/tailor-platform/sdk/commit/1a8945d183b990aaf1dfb1dd9ca9813a7277a118) Thanks [@toiroakr](https://github.com/toiroakr)! - Add a `V2_NEXT_PENDING` placeholder `prereleaseUntil` for codemods whose exact `2.0.0-next.N` release boundary isn't known yet at implementation time, plus a `pnpm codemod:resolve-pending` step (wired into the release workflow) that resolves it to the real version constant once the release PR bumps `@tailor-platform/sdk`'s version. Prevents codemod boundaries from drifting out of sync with the version they actually ship in, which previously required a manual follow-up fix after each release.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`3dcd82d`](https://github.com/tailor-platform/sdk/commit/3dcd82d54d6c059df90f2dc4788a7059fe4004ab) Thanks [@toiroakr](https://github.com/toiroakr)! - Restore Tailor field outputs for UUID, date, datetime, time, and decimal fields to plain string-compatible types and remove the strict scalar string migration guidance.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`fe1721e`](https://github.com/tailor-platform/sdk/commit/fe1721efa04f15d3d1ac3287c30c4c550220403e) Thanks [@toiroakr](https://github.com/toiroakr)! - Flag JavaScript files and embedded code strings that still reference ambient Tailor runtime globals during v2 migration review.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`5fc3a1d`](https://github.com/tailor-platform/sdk/commit/5fc3a1d027767d60e8a427adf1ff7e5f43dab331) Thanks [@toiroakr](https://github.com/toiroakr)! - Flag files that still reference ambient Tailor runtime globals so the v2 migration can opt them into `@tailor-platform/sdk/runtime/globals`.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`df3a772`](https://github.com/tailor-platform/sdk/commit/df3a77257823e9e8e7b7c89e418b3113964e9b20) Thanks [@toiroakr](https://github.com/toiroakr)! - Automatically migrate simple direct `tailor.idp.Client` runtime global usage to the typed `idp.Client` wrapper during v2 upgrades.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`04ca361`](https://github.com/tailor-platform/sdk/commit/04ca3619c4d2d88afe8ee3b25d4ba47ac799de51) Thanks [@toiroakr](https://github.com/toiroakr)! - Remove flat value and default exports from `@tailor-platform/sdk/runtime/*` subpath modules. Import each subpath through its self-named namespace export instead, for example `import { iconv } from "@tailor-platform/sdk/runtime/iconv"`.
  
  The aggregate `@tailor-platform/sdk/runtime` entry remains named-only, and its deprecated `file.deleteFile` alias is removed in favor of `file.delete`. The v2 codemod rewrites straightforward namespace-star subpath imports, flat named value imports, and aggregate `file.deleteFile` calls to the new namespace-object style.
  
  `TailorContextAPI` and `TailorWorkflowAPI` now describe the SDK wrapper objects. Code that types the platform-provided `globalThis.tailor.context` or `globalThis.tailor.workflow` objects directly must use `PlatformContextAPI` or `PlatformWorkflowAPI` instead.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`c051dab`](https://github.com/tailor-platform/sdk/commit/c051dab12c233de65313c4fcee96a26c604ec5da) Thanks [@toiroakr](https://github.com/toiroakr)! - Mention the `--upsert` flag in the `v2/seed-exec-to-cli-plugin` migration guide's `tailor seed apply` option list.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`eba2728`](https://github.com/tailor-platform/sdk/commit/eba2728a7b473da7caa134cbfdfc53a714d9d328) Thanks [@toiroakr](https://github.com/toiroakr)! - Keep v2 codemods from reusing type-only runtime helper imports when adding runtime value imports.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`add2079`](https://github.com/tailor-platform/sdk/commit/add2079f4c89bcb950c0c7f55312880993b3dc7b) Thanks [@toiroakr](https://github.com/toiroakr)! - Add the `v2/tailor-output-ignore-dir` codemod so SDK upgrades rewrite exact `.tailor-sdk/` ignore-file entries to `.tailor/` while leaving other `.tailor-sdk` paths unchanged.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`b5a0d70`](https://github.com/tailor-platform/sdk/commit/b5a0d70f8e29d58f77809ef2514be9065e0a954f) Thanks [@toiroakr](https://github.com/toiroakr)! - Unify function principal context around `TailorPrincipal`.
  
  Resolver contexts now use `caller` and `invoker` as `TailorPrincipal | null`, workflow and executor invokers also use `TailorPrincipal | null`, and event executor `actor` uses `TailorPrincipal | null` with `id`/`type` fields. The legacy `TailorUser`, `TailorInvoker`, `TailorActor`, `TailorActorType`, and `unauthenticatedTailorUser` exports are removed.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`f1ec5b5`](https://github.com/tailor-platform/sdk/commit/f1ec5b5fbedce73d217830e2c6ac4a243b830a2d) Thanks [@toiroakr](https://github.com/toiroakr)! - Redesign TailorDB hooks and validators with several breaking changes:
  
  - Add shared `now` timestamp to all hooks — multiple fields stamped with the same `Date`
  - Field-level hooks: `{ value, data, invoker }` → create `{ input, invoker, now }` / update `{ input, oldValue, invoker, now }` (`data` removed, `oldValue` added for update only)
  - Type-level hooks: per-field mapping (`Hooks<F>`) → single `{ create, update }` object (`TypeHook<F>`) returning partial field overrides
  - Type-level create hooks no longer receive `oldRecord`; update hooks receive non-nullable `oldRecord`
  - Field-level validators: return type changed from `boolean` to `string | void` (return error message or void to pass); `[fn, message]` tuple form removed
  - Type-level validators: `Validators<F>` per-field record → `TypeValidateFn<F>` single function with `issues(field, message)` callback
  - Add `.default(value)` on fields to set a create-time default (makes required fields optional in create input)
  - Remove exported types: `Hooks<F>`, `Validators<F>`, `ValidateConfig`

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`bf11bf8`](https://github.com/tailor-platform/sdk/commit/bf11bf8d3bad6195c86ed289c764490dc6d680ee) Thanks [@toiroakr](https://github.com/toiroakr)! - Update politty to v0.11.3

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`eeb235d`](https://github.com/tailor-platform/sdk/commit/eeb235debe910c05f755f036486878e7c763cb7e) Thanks [@toiroakr](https://github.com/toiroakr)! - Rename `defineWaitPoint` and `defineWaitPoints` to `createWaitPoint` and `createWaitPoints`.
  
  These functions create runtime instances with `.wait()` and `.resolve()` methods that call the platform API at runtime, so the `create*` prefix is more accurate. Update any usages:
  
  ```diff
  -import { defineWaitPoint, defineWaitPoints } from "@tailor-platform/sdk";
  +import { createWaitPoint, createWaitPoints } from "@tailor-platform/sdk";
  
  -export const approval = defineWaitPoint<Payload, Result>("approval");
  +export const approval = createWaitPoint<Payload, Result>("approval");
  
  -export const waitPoints = defineWaitPoints((define) => ({ ... }));
  +export const waitPoints = createWaitPoints((define) => ({ ... }));
  ```

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`93b68ac`](https://github.com/tailor-platform/sdk/commit/93b68ace83dcb0af2a8b0afa8aa3336cb18c818b) Thanks [@toiroakr](https://github.com/toiroakr)! - Rename `Workflow.trigger()` (returned by `createWorkflow()`) and `WorkflowJob.trigger()` (returned by `createWorkflowJob()`) to `.start()`, aligning the SDK's ergonomic verb with the platform's `start*` RPC vocabulary:
  
  ```diff
   const inventory = checkInventory.trigger({ orderId: input.orderId });
  +const inventory = checkInventory.start({ orderId: input.orderId });
  
  -const workflowRunId = await orderProcessingWorkflow.trigger(args, { invoker: "manager" });
  +const workflowRunId = await orderProcessingWorkflow.start(args, { invoker: "manager" });
  ```
  
  `mockWorkflow()`'s `wf.job(definition)` / `wf.workflow(definition)` now return a mock of the `.start` method, and `wf.setTriggerHandler` / `wf.triggeredJobs` are renamed to `wf.setStartHandler` / `wf.startedJobs`. No codemod ships for the `.trigger()` → `.start()` call-site rename itself — see the `v2/workflow-start-rename` migration guide entry for manual migration steps.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`93b68ac`](https://github.com/tailor-platform/sdk/commit/93b68ace83dcb0af2a8b0afa8aa3336cb18c818b) Thanks [@toiroakr](https://github.com/toiroakr)! - Remove the pre-alignment `tailor.workflow` names `triggerWorkflow`, `triggerJobFunction`, and `resumeWorkflow` (and their `TriggerWorkflowOptions` / `TriggerJobFunctionOptions` option types) from `@tailor-platform/sdk/runtime`, the ambient `@tailor-platform/sdk/runtime/globals` types, and the `mockWorkflow()` test facade. Use the canonical names instead:
  
  ```diff
   import { workflow } from "@tailor-platform/sdk/runtime";
  
  -await workflow.triggerWorkflow("myWorkflow", { data: "value" });
  +await workflow.startWorkflow("myWorkflow", { data: "value" });
  -workflow.triggerJobFunction("myJob", { data: "value" });
  +workflow.startJobFunction("myJob", { data: "value" });
  -await workflow.resumeWorkflow("execution-id");
  +await workflow.resumeWorkflowExecution("execution-id");
  ```
  
  Run the `v2/workflow-trigger-rename` codemod to migrate call sites automatically.

## 0.4.0-next.10

### Minor Changes

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`a4cdee0`](https://github.com/tailor-platform/sdk/commit/a4cdee079707105213f8e5833dcaa613f39c8464) Thanks [@toiroakr](https://github.com/toiroakr)! - Remove the APIs that were marked `@deprecated` on the way to v2, so 2.0.0 ships without deprecated aliases. Each removal has migration coverage in `tailor upgrade`:
  
  - `@tailor-platform/sdk/cli` no longer re-exports `kyselyTypePlugin`, `enumConstantsPlugin`, `fileUtilsPlugin`, and `seedPlugin`. Import them from `@tailor-platform/sdk/plugin/kysely-type`, `/plugin/enum-constants`, `/plugin/file-utils`, and `/plugin/seed` (codemod `v2/plugin-cli-import`).
  - `tailor.workflow.startJobFunction` and the `StartJobFunctionOptions` type are removed; use the canonical `execJobFunction` / `ExecJobFunctionOptions` (new codemod `v2/exec-job-function-rename`). `mockWorkflow()` no longer exposes the `startJobFunction` alias — assert on its `execJobFunction` mock instead — and `v2/workflow-trigger-rename` now rewrites `triggerJobFunction` straight to `execJobFunction`.
  - `@tailor-platform/sdk/test` no longer exports the platform-global mocks `setupTailordbMock`, `setupWorkflowMock`, `setupWaitPointMock`, `setupInvokerMock`, and `setupTailorErrorsMock`, nor the bundled-output helper `createImportMain`. Use the `tailor-runtime` environment from `@tailor-platform/sdk/vitest` with `mockTailordb` / `mockWorkflow` (migration guidance: `v2/sdk-test-mocks-to-vitest`). `createTailorDBHook`, `createStandardSchema`, and `unauthenticatedTailorUser` are unchanged.
  - The programmatic CLI functions no longer accept name-keyed options: `GetWorkflowOptions`, `StartWorkflowOptions`, `ListWorkflowExecutionsOptions`, `GetExecutorOptions`, `TriggerExecutorOptions`, `ListExecutorJobsOptions`, `GetExecutorJobOptions`, and `WatchExecutorJobOptions` are removed along with the overloads that took them. Pass the definition itself — `startWorkflow({ workflow: myWorkflow, invoker: "admin" })`, `watchExecutorJob({ executor: myExecutor, jobId })` — which also types `arg` and `payload` from the definition (migration guidance: `v2/cli-typed-options`). The name-keyed entry points remain available as CLI commands (`tailor workflow start <name>`, `tailor executor trigger <name>`).

- [#1912](https://github.com/tailor-platform/sdk/pull/1912) [`d9f8a52`](https://github.com/tailor-platform/sdk/commit/d9f8a528e2f9f597a71a4c42f004f050d9ef9643) Thanks [@dqn](https://github.com/dqn)! - The `v2/seed-exec-to-cli-plugin` migration now rewrites generated seed runner invocations automatically. `node <distPath>/exec.mjs [options] [types...]` becomes `tailor seed apply [options] [types...]` and `node <distPath>/exec.mjs validate` becomes `tailor seed validate`, in package.json scripts, shell scripts, CI configs, docs, and TypeScript sources, carrying node's `--env-file` / `--env-file-if-exists` over to the CLI flag form in both the `=` and space-separated spellings. Each invocation must sit on one line, so a command split across YAML sequence items or markdown bullets is reported for review rather than rewritten. Files that `fork()` the runner are left untouched and reported with their exact line, because replacing the forked child with a CLI call also unwinds the surrounding `await`/Promise plumbing; the migration prompt now covers that rewrite and the stale `exec.mjs` deletion.

### Patch Changes

- [#1923](https://github.com/tailor-platform/sdk/pull/1923) [`1015816`](https://github.com/tailor-platform/sdk/commit/101581679c4b586a5bfdcb4d72a292b56a81bc2c) Thanks [@toiroakr](https://github.com/toiroakr)! - Make the deprecation process mechanical: an `@deprecated` tag in the SDK now states the version it shipped in and the codemod that migrates callers off it (`@deprecated since 2.1.0 — use {@link newApi} instead. codemod: v2/old-to-new`), and `pnpm check:deprecations` fails when a tag misses either half, names a codemod that is not registered, or outlives its codemod's boundary — so the release PR that bumps to a major turns red while an API due for removal is still declared, instead of the alias shipping and being noticed releases later. While the shipping version is still undecided the tag carries the literal `NEXT_RELEASE`, which the release workflow rewrites to the version the release PR bumps to — the same step that already resolves `prereleaseUntil: V2_NEXT_PENDING` codemod boundaries.
  
  Registered codemods are validated more strictly too: a `since` that is not valid semver, or that is not older than `until`, now fails fast instead of surfacing as a semver error partway through `tailor upgrade` or as a codemod whose empty version range silently matches nothing.

- [#1915](https://github.com/tailor-platform/sdk/pull/1915) [`dc691ec`](https://github.com/tailor-platform/sdk/commit/dc691ec1e2181400c6715233f0588a1b5150038f) Thanks [@toiroakr](https://github.com/toiroakr)! - Generate the `Env` interface in `tailor.d.ts` from the type of each `defineConfig({ env })` value instead of the value itself. The resolved value used to be written in as a literal type, so running `generate` or `deploy` with real environment variables loaded stamped those values into a file that is normally committed.
  
  ```diff
   interface Env {
  -  API_BASE: "https://api.example.com";
  -  RETRIES: 3;
  -  VERBOSE: true;
  +  API_BASE: string;
  +  RETRIES: number;
  +  VERBOSE: boolean;
   }
  ```
  
  `env` keys that aren't valid TypeScript identifiers (for example `"API-BASE"`) are now quoted as well; previously they were emitted bare and produced a `tailor.d.ts` that failed to parse.
  
  Run `tailor generate` after upgrading to refresh the file. Code that relied on the literal narrowing — comparing `env.STAGE` against a literal union, for example — has to widen its own types or read the value through a local narrowing check. If a `tailor.d.ts` you already committed contains a sensitive value, treat that value as exposed and rotate it; keep secrets in [Secret Manager](https://github.com/tailor-platform/sdk/blob/main/packages/sdk/docs/services/secret.md) rather than `env`.

- [#1926](https://github.com/tailor-platform/sdk/pull/1926) [`a7343a5`](https://github.com/tailor-platform/sdk/commit/a7343a5976ece5ae66febe713ae04e97dfd9bee5) Thanks [@toiroakr](https://github.com/toiroakr)! - Rename the `defineIdp` option `publishUserEvents` to `publishEvents`, so all four services that publish events use one field name. A codemod rewrites the option key on `defineIdp` calls, including aliased and namespace imports, and rewrites a shorthand `{ publishUserEvents }` to `{ publishEvents: publishUserEvents }` so it keeps reading the same local. Occurrences it cannot rewrite — an options object built outside the call, a computed key, or a type declaration of the option — are reported for manual migration.

- [#1808](https://github.com/tailor-platform/sdk/pull/1808) [`d8564db`](https://github.com/tailor-platform/sdk/commit/d8564db44a1a59e5269f1f6236fdb75005270063) Thanks [@toiroakr](https://github.com/toiroakr)! - Mention the `--upsert` flag in the `v2/seed-exec-to-cli-plugin` migration guide's `tailor seed apply` option list.

## 0.4.0-next.9

### Patch Changes

- [#1837](https://github.com/tailor-platform/sdk/pull/1837) [`b74966b`](https://github.com/tailor-platform/sdk/commit/b74966bcefa499df1cbb5ef7e36ca76442658579) Thanks [@toiroakr](https://github.com/toiroakr)! - Update politty to v0.11.3

## 0.3.0-next.8

### Patch Changes

- [#1811](https://github.com/tailor-platform/sdk/pull/1811) [`b2fc104`](https://github.com/tailor-platform/sdk/commit/b2fc104d9cdfc52e98c97bc18d80a9e2e9d5f4c2) Thanks [@toiroakr](https://github.com/toiroakr)! - Move the TailorDB `erdSite` setting out of the core config schema into the ERD plugin's own configuration. `db.<namespace>.erdSite` is no longer accepted in `tailor.config.ts`; configure the ERD deploy target on the plugin instead:
  
  ```ts
  import { definePlugins } from "@tailor-platform/sdk";
  import { tailordbErdPlugin } from "@tailor-platform/sdk-plugin-tailordb-erd";
  
  export const plugins = definePlugins(
    // TailorDB namespace name → static website name
    tailordbErdPlugin({ sites: { tailordb: "my-erd-site" } }),
  );
  ```
  
  The `tailor tailordb erd` commands resolve deploy targets from `tailordbErdPlugin({ sites })` and now validate each namespace against `config.db` and each site name against `staticWebsites`, so typos surface when the config is loaded instead of at deploy time. The `v2/erd-site-to-plugin` codemod migrates existing configs automatically. For programmatic users, `loadTailorDBNamespaces()` additionally returns the config module's registered `plugins`, and namespace selector callbacks receive them as a second argument.

- [#1807](https://github.com/tailor-platform/sdk/pull/1807) [`817454f`](https://github.com/tailor-platform/sdk/commit/817454fff35e4093bce5fdcb9e1fcda8bbd1d7ef) Thanks [@dqn](https://github.com/dqn)! - `seedPlugin` no longer generates the `exec.mjs` seed runner. Seeding and validation move to the `tailor seed` commands provided by the `@tailor-platform/sdk-plugin-seed` CLI plugin: install it with `npm install -D @tailor-platform/sdk-plugin-seed`, replace `node <distPath>/exec.mjs` with `tailor seed apply` and `node <distPath>/exec.mjs validate` with `tailor seed validate`, and delete the stale generated `exec.mjs`. Seed data and schema generation (`data/*.jsonl`, `data/*.schema.ts`) is unchanged. Because the plugin reads the config at run time, `machineUserName` changes in seedPlugin options now take effect without regenerating. `@tailor-platform/sdk/cli` gains `loadSeedContext` (and `SeedContext` types) for this, `SeedData` is now JSON-typed, and `executeScript` accepts a plain object `invoker` (`ScriptInvoker`).

## 0.3.0-next.7

### Patch Changes

- [#1787](https://github.com/tailor-platform/sdk/pull/1787) [`898d0b0`](https://github.com/tailor-platform/sdk/commit/898d0b0f809d15ea883a32a78a247eda4ca7caa7) Thanks [@toiroakr](https://github.com/toiroakr)! - Fix `tailor upgrade` reporting zero codemods across several v2 prerelease boundaries. `v2/db-type-to-table` and `v2/runtime-subpath-namespace` now trigger at `2.0.0-next.4` (where they actually shipped) instead of `2.0.0-next.3`, and `v2/forward-relation-name`, `v2/tailordb-validate-simplify`, and `v2/tailordb-hook-redesign` now trigger at `2.0.0-next.5` instead of `2.0.0-next.4`.

- [#1787](https://github.com/tailor-platform/sdk/pull/1787) [`6653afd`](https://github.com/tailor-platform/sdk/commit/6653afd5a0be52f8c9a1dc6fa50e445f0f678dc0) Thanks [@toiroakr](https://github.com/toiroakr)! - Add a `V2_NEXT_PENDING` placeholder `prereleaseUntil` for codemods whose exact `2.0.0-next.N` release boundary isn't known yet at implementation time, plus a `pnpm codemod:resolve-pending` step (wired into the release workflow) that resolves it to the real version constant once the release PR bumps `@tailor-platform/sdk`'s version. Prevents codemod boundaries from drifting out of sync with the version they actually ship in, which previously required a manual follow-up fix after each release.

- [#1782](https://github.com/tailor-platform/sdk/pull/1782) [`c971797`](https://github.com/tailor-platform/sdk/commit/c971797c9bfa035a43771c46f2b1c3bd93f989a9) Thanks [@toiroakr](https://github.com/toiroakr)! - Rename `Workflow.trigger()` (returned by `createWorkflow()`) and `WorkflowJob.trigger()` (returned by `createWorkflowJob()`) to `.start()`, aligning the SDK's ergonomic verb with the platform's `start*` RPC vocabulary:
  
  ```diff
   const inventory = checkInventory.trigger({ orderId: input.orderId });
  +const inventory = checkInventory.start({ orderId: input.orderId });
  
  -const workflowRunId = await orderProcessingWorkflow.trigger(args, { invoker: "manager" });
  +const workflowRunId = await orderProcessingWorkflow.start(args, { invoker: "manager" });
  ```
  
  `mockWorkflow()`'s `wf.job(definition)` / `wf.workflow(definition)` now return a mock of the `.start` method, and `wf.setTriggerHandler` / `wf.triggeredJobs` are renamed to `wf.setStartHandler` / `wf.startedJobs`. No codemod ships for the `.trigger()` → `.start()` call-site rename itself — see the `v2/workflow-start-rename` migration guide entry for manual migration steps.

- [#1782](https://github.com/tailor-platform/sdk/pull/1782) [`c971797`](https://github.com/tailor-platform/sdk/commit/c971797c9bfa035a43771c46f2b1c3bd93f989a9) Thanks [@toiroakr](https://github.com/toiroakr)! - Remove the pre-alignment `tailor.workflow` names `triggerWorkflow`, `triggerJobFunction`, and `resumeWorkflow` (and their `TriggerWorkflowOptions` / `TriggerJobFunctionOptions` option types) from `@tailor-platform/sdk/runtime`, the ambient `@tailor-platform/sdk/runtime/globals` types, and the `mockWorkflow()` test facade. Use the canonical names instead:
  
  ```diff
   import { workflow } from "@tailor-platform/sdk/runtime";
  
  -await workflow.triggerWorkflow("myWorkflow", { data: "value" });
  +await workflow.startWorkflow("myWorkflow", { data: "value" });
  -workflow.triggerJobFunction("myJob", { data: "value" });
  +workflow.startJobFunction("myJob", { data: "value" });
  -await workflow.resumeWorkflow("execution-id");
  +await workflow.resumeWorkflowExecution("execution-id");
  ```
  
  Run the `v2/workflow-trigger-rename` codemod to migrate call sites automatically.

## 0.3.0-next.6

### Patch Changes

- [#1789](https://github.com/tailor-platform/sdk/pull/1789) [`e4db171`](https://github.com/tailor-platform/sdk/commit/e4db171e2a0138ea1a0ba1a972bf895fd0616a28) Thanks [@toiroakr](https://github.com/toiroakr)! - Flag `tailor generate --watch` / `-W` invocations and programmatic `generate({ watch })` usage for manual review as part of the v2 migration (the flag and its dependency watcher are removed in `@tailor-platform/sdk` v2).

## 0.3.0-next.5

### Patch Changes

- [#1719](https://github.com/tailor-platform/sdk/pull/1719) [`4a05aec`](https://github.com/tailor-platform/sdk/commit/4a05aecfb100a1ea7292a6ae5809a2d1e6eddbfe) Thanks [@dqn](https://github.com/dqn)! - Derive default TailorDB forward relation names from the relation field name by removing a trailing `ID`, `Id`, or `id`, instead of deriving them from the target table name.
  
  The v2 migration review identifies non-self relations without `toward.as`. Add an explicit name to preserve the v1 GraphQL field name, or update consumers to use the new field-based name.

- [#1678](https://github.com/tailor-platform/sdk/pull/1678) [`e0e768d`](https://github.com/tailor-platform/sdk/commit/e0e768d77470d13806ed7b2ee2117fe374d51d40) Thanks [@toiroakr](https://github.com/toiroakr)! - Redesign TailorDB hooks and validators with several breaking changes:
  
  - Add shared `now` timestamp to all hooks — multiple fields stamped with the same `Date`
  - Field-level hooks: `{ value, data, invoker }` → create `{ input, invoker, now }` / update `{ input, oldValue, invoker, now }` (`data` removed, `oldValue` added for update only)
  - Type-level hooks: per-field mapping (`Hooks<F>`) → single `{ create, update }` object (`TypeHook<F>`) returning partial field overrides
  - Type-level create hooks no longer receive `oldRecord`; update hooks receive non-nullable `oldRecord`
  - Field-level validators: return type changed from `boolean` to `string | void` (return error message or void to pass); `[fn, message]` tuple form removed
  - Type-level validators: `Validators<F>` per-field record → `TypeValidateFn<F>` single function with `issues(field, message)` callback
  - Add `.default(value)` on fields to set a create-time default (makes required fields optional in create input)
  - Remove exported types: `Hooks<F>`, `Validators<F>`, `ValidateConfig`

## 0.3.0-next.4

### Patch Changes

- [#1693](https://github.com/tailor-platform/sdk/pull/1693) [`4751214`](https://github.com/tailor-platform/sdk/commit/4751214c0923e094a844f9ce322279a47e871075) Thanks [@dqn](https://github.com/dqn)! - Rename the TailorDB schema builder from `db.type()` to `db.table()`.
  
  Update TailorDB definitions:
  
  ```diff
   import { db } from "@tailor-platform/sdk";
  
  -export const user = db.type("User", {
  +export const user = db.table("User", {
     name: db.string(),
   });
  ```

- [#1704](https://github.com/tailor-platform/sdk/pull/1704) [`9c81d9c`](https://github.com/tailor-platform/sdk/commit/9c81d9c18b1d29b3e9307ea17fe54c8ce55f4dda) Thanks [@dqn](https://github.com/dqn)! - Remove flat value and default exports from `@tailor-platform/sdk/runtime/*` subpath modules. Import each subpath through its self-named namespace export instead, for example `import { iconv } from "@tailor-platform/sdk/runtime/iconv"`.
  
  The aggregate `@tailor-platform/sdk/runtime` entry remains named-only, and its deprecated `file.deleteFile` alias is removed in favor of `file.delete`. The v2 codemod rewrites straightforward namespace-star subpath imports, flat named value imports, and aggregate `file.deleteFile` calls to the new namespace-object style.
  
  `TailorContextAPI` and `TailorWorkflowAPI` now describe the SDK wrapper objects. Code that types the platform-provided `globalThis.tailor.context` or `globalThis.tailor.workflow` objects directly must use `PlatformContextAPI` or `PlatformWorkflowAPI` instead.

## 0.3.0-next.3

### Patch Changes

- [#1559](https://github.com/tailor-platform/sdk/pull/1559) [`ff8ef1c`](https://github.com/tailor-platform/sdk/commit/ff8ef1c1323daf81812c182e146fd53da20e676e) Thanks [@dqn](https://github.com/dqn)! - Rename auth attribute module augmentation from `AttributeMap` to `Attributes`.

- [#1584](https://github.com/tailor-platform/sdk/pull/1584) [`7faff07`](https://github.com/tailor-platform/sdk/commit/7faff07982909b63b87185dc1186e2919a06d4bb) Thanks [@dqn](https://github.com/dqn)! - Report the codemod runner identity in the JSON summary, including the source checkout commit and local build command when run from a branch build, so prerelease migration validation can distinguish exact npm packages from branch-head behavior.

- [#1599](https://github.com/tailor-platform/sdk/pull/1599) [`b88f6a2`](https://github.com/tailor-platform/sdk/commit/b88f6a2e1c6d8e25a797bec6ca90428f5be3b1b9) Thanks [@dqn](https://github.com/dqn)! - Apply the v2 `rename-bin` codemod to SDK CLI command strings in TypeScript and JavaScript source files.

- [#1578](https://github.com/tailor-platform/sdk/pull/1578) [`579cb47`](https://github.com/tailor-platform/sdk/commit/579cb4705cb295c1fcf9bff948d205fb245ff4e5) Thanks [@dqn](https://github.com/dqn)! - Run v2 codemods when the target version is a v2 prerelease.

- [#1686](https://github.com/tailor-platform/sdk/pull/1686) [`aecaf8c`](https://github.com/tailor-platform/sdk/commit/aecaf8c1bb7813a32e998ea7d034684541cb1c85) Thanks [@dqn](https://github.com/dqn)! - Replace `tailor skills install` with project-local `tailor skills add`, `list`, `remove`, and `sync` commands for bundled Tailor SDK agent skills.

- [#1585](https://github.com/tailor-platform/sdk/pull/1585) [`1c1ca49`](https://github.com/tailor-platform/sdk/commit/1c1ca499b4fd55a616b1531ec7ab280ceed531d3) Thanks [@dqn](https://github.com/dqn)! - Report precise file-local findings for `principal-unify` review follow-ups, including nullable caller call sites and `context.user` helper adapters.

- [#1601](https://github.com/tailor-platform/sdk/pull/1601) [`144f3e3`](https://github.com/tailor-platform/sdk/commit/144f3e30f2b0c5dac1a3288ff65c9dc5ca82c13b) Thanks [@dqn](https://github.com/dqn)! - Fix `v2/principal-unify` review findings for nested SDK field parser invoker values and destructured context helper messages.

- [#1622](https://github.com/tailor-platform/sdk/pull/1622) [`0fe8bad`](https://github.com/tailor-platform/sdk/commit/0fe8bad9afbb7702bc067ac9635b77c0438497a6) Thanks [@dqn](https://github.com/dqn)! - Remove the deprecated `auth.getConnectionToken()` helper from values returned by `defineAuth()`. Use `authconnection.getConnectionToken(...)` from `@tailor-platform/sdk/runtime` in resolvers, executors, and workflows instead. The v2 codemod rewrites direct `auth.getConnectionToken(...)` calls when the `auth` binding is imported from `tailor.config`.

- [#1557](https://github.com/tailor-platform/sdk/pull/1557) [`7ff575f`](https://github.com/tailor-platform/sdk/commit/7ff575fdfa15c00b5fc6282b28c0cb50bfdf927b) Thanks [@toiroakr](https://github.com/toiroakr)! - Rename the CLI binary from `tailor-sdk` to `tailor`.
  
  The output directory default changes from `.tailor-sdk` to `.tailor`, and the GitHub Actions lock file path changes from `.github/tailor-sdk.lock` to `.github/tailor.lock`.
  
  Run the `v2/rename-bin` codemod to migrate `tailor-sdk` invocations in package.json scripts, shell scripts, CI workflows, and documentation:
  
  ```sh
  npx @tailor-platform/sdk-codemod --from 1.x --to 2.0.0
  ```

- [#1563](https://github.com/tailor-platform/sdk/pull/1563) [`501e8bf`](https://github.com/tailor-platform/sdk/commit/501e8bfdd2bca7201a1c9b036bf72087476da416) Thanks [@dqn](https://github.com/dqn)! - Standardize SDK-owned environment variables on the `TAILOR_*` namespace.
  
  Replace the removed SDK-specific environment variables with their new names: `TAILOR_CONFIG_PATH`, `TAILOR_DTS_PATH`, `TAILOR_CI_ALLOW_ID_INJECTION`, `TAILOR_DEPLOY_BUILD_ONLY`, `TAILOR_BUILD_OUTPUT_DIR`, `TAILOR_SKILLS_SOURCE`, `TAILOR_TEMPLATE_SDK_VERSION`, `TAILOR_PLATFORM_URL`, `TAILOR_PLATFORM_OAUTH2_CLIENT_ID`, `TAILOR_INLINE_SOURCEMAP`, `TAILOR_QUERY_NEWLINE_ON_ENTER`, and `TAILOR_APP_LOG_LEVEL`. The deprecated `TAILOR_TOKEN` fallback is removed; use `TAILOR_PLATFORM_TOKEN`. The v2 codemod rewrites unambiguous removed SDK environment variable names and flags generic names such as `LOG_LEVEL` and `PLATFORM_URL` for manual review.

- [#1684](https://github.com/tailor-platform/sdk/pull/1684) [`de3ef5e`](https://github.com/tailor-platform/sdk/commit/de3ef5e7421a998624154df5e90da62e17664524) Thanks [@dqn](https://github.com/dqn)! - Restore Tailor field outputs for UUID, date, datetime, time, and decimal fields to plain string-compatible types and remove the strict scalar string migration guidance.

- [#1582](https://github.com/tailor-platform/sdk/pull/1582) [`b8b48a3`](https://github.com/tailor-platform/sdk/commit/b8b48a379a73314c26fbf53c74c2181e77f0565b) Thanks [@dqn](https://github.com/dqn)! - Flag JavaScript files and embedded code strings that still reference ambient Tailor runtime globals during v2 migration review.

- [#1583](https://github.com/tailor-platform/sdk/pull/1583) [`006a588`](https://github.com/tailor-platform/sdk/commit/006a5884583f23fc6852714c41e58a7ab6d65a5a) Thanks [@dqn](https://github.com/dqn)! - Automatically migrate simple direct `tailor.idp.Client` runtime global usage to the typed `idp.Client` wrapper during v2 upgrades.

- [#1639](https://github.com/tailor-platform/sdk/pull/1639) [`6616674`](https://github.com/tailor-platform/sdk/commit/6616674eb41a53619138603405a4498e3f09d70b) Thanks [@dqn](https://github.com/dqn)! - Keep v2 codemods from reusing type-only runtime helper imports when adding runtime value imports.

- [#1581](https://github.com/tailor-platform/sdk/pull/1581) [`79780bc`](https://github.com/tailor-platform/sdk/commit/79780bce19864a238602f4dd7a82fcc84e9f8501) Thanks [@dqn](https://github.com/dqn)! - Add the `v2/tailor-output-ignore-dir` codemod so SDK upgrades rewrite exact `.tailor-sdk/` ignore-file entries to `.tailor/` while leaving other `.tailor-sdk` paths unchanged.

- [#1556](https://github.com/tailor-platform/sdk/pull/1556) [`645949e`](https://github.com/tailor-platform/sdk/commit/645949ed64bda8b82fc44c0db54928698b12a2eb) Thanks [@toiroakr](https://github.com/toiroakr)! - Rename `defineWaitPoint` and `defineWaitPoints` to `createWaitPoint` and `createWaitPoints`.
  
  These functions create runtime instances with `.wait()` and `.resolve()` methods that call the platform API at runtime, so the `create*` prefix is more accurate. Update any usages:
  
  ```diff
  -import { defineWaitPoint, defineWaitPoints } from "@tailor-platform/sdk";
  +import { createWaitPoint, createWaitPoints } from "@tailor-platform/sdk";
  
  -export const approval = defineWaitPoint<Payload, Result>("approval");
  +export const approval = createWaitPoint<Payload, Result>("approval");
  
  -export const waitPoints = defineWaitPoints((define) => ({ ... }));
  +export const waitPoints = createWaitPoints((define) => ({ ... }));
  ```

## 0.3.0-next.2
### Minor Changes



- [#1473](https://github.com/tailor-platform/sdk/pull/1473) [`7ddf3c7`](https://github.com/tailor-platform/sdk/commit/7ddf3c716adf85a66a75d554da7730b5406f84b1) Thanks [@dqn](https://github.com/dqn)! - Add the `v2/principal-unify` codemod so `tailor-sdk upgrade` can migrate SDK principal APIs to `TailorPrincipal`.


### Patch Changes



- [#1515](https://github.com/tailor-platform/sdk/pull/1515) [`dcf66a1`](https://github.com/tailor-platform/sdk/commit/dcf66a1e648f5287eaea9ea330eb4ad726a4d363) Thanks [@dqn](https://github.com/dqn)! - Rewrite `tailor-sdk apply` to `tailor-sdk deploy` in source files that contain embedded CLI command strings.



- [#1482](https://github.com/tailor-platform/sdk/pull/1482) [`8b5870e`](https://github.com/tailor-platform/sdk/commit/8b5870e85db1efec7647acb98226f8161e3d1583) Thanks [@toiroakr](https://github.com/toiroakr)! - Add LLM-assisted review support to the codemod runner. A codemod can declare `suspiciousPatterns` plus a `prompt`; after running, files whose post-transform content still matches a suspicious pattern are reported as `llmReviews` (in the JSON output and on stderr) together with the codemod's migration prompt. This surfaces the cases a deterministic transform cannot safely complete (e.g. a value reached through a variable) so they can be finished with an LLM. The `auth.invoker(...)` codemod adopts this for its non-literal-argument cases.



- [#1495](https://github.com/tailor-platform/sdk/pull/1495) [`6234022`](https://github.com/tailor-platform/sdk/commit/6234022d7dc03813b8dade831b86f63a5f7a20e6) Thanks [@toiroakr](https://github.com/toiroakr)! - Generate the v2 migration guide (`packages/sdk/docs/migration/v2.md`) from the codemod registry, which is the single source of truth. Each entry renders its name, automation level (Automatic / Partially automatic / Manual), description, optional before/after `examples`, and — for changes the codemods cannot fully migrate on their own — the LLM/manual migration prompt. Run `pnpm codemod:docs:update` to regenerate and `pnpm codemod:docs:check` (wired into `pnpm check`) to verify it is in sync.

  `scriptPath` is now optional, so the registry can also describe codemod-less ("manual") migrations that ship only guidance (`examples` / `prompt` / `suspiciousPatterns`) with no automatic transform. A manual entry with a `prompt` but no scoping pattern is surfaced as a project-wide `llmReviews` entry at runtime.

  Add a `sdk-codemod list` command that prints every registered rule (id, name, kind, version range).


- [#1517](https://github.com/tailor-platform/sdk/pull/1517) [`a649764`](https://github.com/tailor-platform/sdk/commit/a6497649be2786b3f6e410c8aa98c4247a599258) Thanks [@dqn](https://github.com/dqn)! - Reduce false-positive v2 codemod warnings and LLM-review prompts from source comments, string literals, and identifier substring matches.



- [#1476](https://github.com/tailor-platform/sdk/pull/1476) [`fa83075`](https://github.com/tailor-platform/sdk/commit/fa83075f5e0e91085c0ef0cb44b7058a28a79ec3) Thanks [@toiroakr](https://github.com/toiroakr)! - `executeScript` now takes its `arg` as a JSON-serializable value instead of a pre-serialized JSON string. Pass the value directly (e.g. `arg: { a: 1 }`) instead of `arg: JSON.stringify({ a: 1 })`.

  Add the `v2/execute-script-arg` codemod, which unwraps `JSON.stringify(...)` passed as the `executeScript` `arg` option. Indirect forms (a stringified value held in a variable, etc.) cannot be rewritten automatically and are surfaced as an LLM-assisted review task with a migration prompt.


- [#1518](https://github.com/tailor-platform/sdk/pull/1518) [`ab10b1f`](https://github.com/tailor-platform/sdk/commit/ab10b1fea309ec5496e09bdca394d46d58603f5f) Thanks [@dqn](https://github.com/dqn)! - Reduce noisy `executeScript` LLM-review prompts by flagging files only when unresolved `arg` stringification remains likely.



- [#1509](https://github.com/tailor-platform/sdk/pull/1509) [`7cadaa7`](https://github.com/tailor-platform/sdk/commit/7cadaa7c4987b81130ca80ba80bc5d5b26276394) Thanks [@dqn](https://github.com/dqn)! - Rename resolver, executor, workflow trigger, and typed workflow start machine-user options from `authInvoker` to `invoker`.

  Update create-sdk templates and the v2 auth invoker codemod to generate the new `invoker` option.


- [#1519](https://github.com/tailor-platform/sdk/pull/1519) [`4e3fa47`](https://github.com/tailor-platform/sdk/commit/4e3fa47d24e6bb1145eac13c355e976f2d594851) Thanks [@dqn](https://github.com/dqn)! - Limit the `openDownloadStream` migration review prompt to files that reference deprecated download stream APIs.



- [#1521](https://github.com/tailor-platform/sdk/pull/1521) [`2d0689e`](https://github.com/tailor-platform/sdk/commit/2d0689e8ac0079473294fab367799a5431c130f4) Thanks [@dqn](https://github.com/dqn)! - Flag files that need project-specific review after the v2 principal migration, including resolver helper adapters and nullable `caller` follow-ups.



- [#1525](https://github.com/tailor-platform/sdk/pull/1525) [`425a19d`](https://github.com/tailor-platform/sdk/commit/425a19dd58da6e373b739d3b3e838c2ff3d1736a) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency semver to v7.8.5



- [#1520](https://github.com/tailor-platform/sdk/pull/1520) [`ed3d338`](https://github.com/tailor-platform/sdk/commit/ed3d338ce71d68904ef1fb83afbbd06a7e5f6973) Thanks [@dqn](https://github.com/dqn)! - Flag files that still reference ambient Tailor runtime globals so the v2 migration can opt them into `@tailor-platform/sdk/runtime/globals`.



- [#1439](https://github.com/tailor-platform/sdk/pull/1439) [`c5b10d2`](https://github.com/tailor-platform/sdk/commit/c5b10d2841ded08927285bce538c05220cde5e4c) Thanks [@dqn](https://github.com/dqn)! - Unify function principal context around `TailorPrincipal`.

  Resolver contexts now use `caller` and `invoker` as `TailorPrincipal | null`, workflow and executor invokers also use `TailorPrincipal | null`, and event executor `actor` uses `TailorPrincipal | null` with `id`/`type` fields. The legacy `TailorUser`, `TailorInvoker`, `TailorActor`, `TailorActorType`, and `unauthenticatedTailorUser` exports are removed.

## 0.3.0-next.1
### Patch Changes



- [#1460](https://github.com/tailor-platform/sdk/pull/1460) [`f49c6d1`](https://github.com/tailor-platform/sdk/commit/f49c6d1b5a856969cb4e04ae7d3a87ed34aa020f) Thanks [@dqn](https://github.com/dqn)! - Remove the v1 runtime globals compatibility layer. Importing from `@tailor-platform/sdk` no longer activates the ambient `tailor.*` / `tailordb.*` declarations; opt into globals with `@tailor-platform/sdk/runtime/globals` or use the typed wrappers from `@tailor-platform/sdk/runtime`.

  The capital-cased `Tailordb.*` namespace is removed. If your project still references `Tailordb.QueryResult`, `Tailordb.CommandType`, `Tailordb.Client`, or `typeof Tailordb.Client`, migrate before upgrading: run `pnpm dlx @tailor-platform/sdk-codemod v2/tailordb-namespace` to rewrite them to lowercase `tailordb.*`, then add `import "@tailor-platform/sdk/runtime/globals"` so the rewritten references resolve.


- [#1457](https://github.com/tailor-platform/sdk/pull/1457) [`84325f8`](https://github.com/tailor-platform/sdk/commit/84325f8602a5631b7c323c997b1425235509920e) Thanks [@dqn](https://github.com/dqn)! - Remove deprecated CLI aliases for the v2 command surface. Use `tailor-sdk deploy` instead of `tailor-sdk apply`, `tailor-sdk crashreport` instead of `tailor-sdk crash-report`, and the hyphenated `--machine-user` option instead of the hidden `--machineuser` alias.

  Fix the v2 CLI rename codemod to migrate the hidden `--machineuser` option to `--machine-user`.

## 0.3.0-next.0
### Minor Changes



- [#1435](https://github.com/tailor-platform/sdk/pull/1435) [`49c0cc9`](https://github.com/tailor-platform/sdk/commit/49c0cc99171d7e317a50a18804a21067d89f9493) Thanks [@dqn](https://github.com/dqn)! - Add the `v2/plugin-cli-import` codemod so `tailor-sdk upgrade` rewrites deprecated plugin imports from `@tailor-platform/sdk/cli` (`kyselyTypePlugin`, `enumConstantsPlugin`, `fileUtilsPlugin`, `seedPlugin`) to their dedicated `@tailor-platform/sdk/plugin/*` subpaths, splitting any non-plugin specifiers onto a separate import.

## 0.3.0
### Minor Changes



- [#1435](https://github.com/tailor-platform/sdk/pull/1435) [`49c0cc9`](https://github.com/tailor-platform/sdk/commit/49c0cc99171d7e317a50a18804a21067d89f9493) Thanks [@dqn](https://github.com/dqn)! - Add the `v2/plugin-cli-import` codemod so `tailor-sdk upgrade` rewrites deprecated plugin imports from `@tailor-platform/sdk/cli` (`kyselyTypePlugin`, `enumConstantsPlugin`, `fileUtilsPlugin`, `seedPlugin`) to their dedicated `@tailor-platform/sdk/plugin/*` subpaths, splitting any non-plugin specifiers onto a separate import.

## 0.3.9

### Patch Changes

- [#1901](https://github.com/tailor-platform/sdk/pull/1901) [`7d1974f`](https://github.com/tailor-platform/sdk/commit/7d1974f52952a8f39a7adfc06644404b2510f1c3) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency politty to v0.11.6

- [#1903](https://github.com/tailor-platform/sdk/pull/1903) [`83c5bc4`](https://github.com/tailor-platform/sdk/commit/83c5bc453a77a734599b665ebe2873ff6b305f1d) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @ast-grep/napi to v0.45.0

## 0.3.8

### Patch Changes

- [#1818](https://github.com/tailor-platform/sdk/pull/1818) [`56608cc`](https://github.com/tailor-platform/sdk/commit/56608ccc445c1aeb683ddfd72965446b1062cfbd) Thanks [@toiroakr](https://github.com/toiroakr)! - Adopt Vitest 4.1 `aroundEach`/`aroundAll` hooks across the test suites, and update the TailorDB client mock example in the testing docs to the same style

## 0.3.7

### Patch Changes

- [#1744](https://github.com/tailor-platform/sdk/pull/1744) [`3ca5b48`](https://github.com/tailor-platform/sdk/commit/3ca5b48fca4e8e1f0878350afc11d42d36bf3cab) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency politty to v0.11.2

## 0.3.6

### Patch Changes

- [#1688](https://github.com/tailor-platform/sdk/pull/1688) [`7f67996`](https://github.com/tailor-platform/sdk/commit/7f679963adc1df438e49200f1170415629817f44) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @ast-grep/napi to v0.44.1

## 0.3.5

### Patch Changes

- [#1659](https://github.com/tailor-platform/sdk/pull/1659) [`6ba468f`](https://github.com/tailor-platform/sdk/commit/6ba468f4654a723ab4db01d3f3474ae96c25cc71) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency picomatch to v4.0.5

## 0.3.4

### Patch Changes

- [#1626](https://github.com/tailor-platform/sdk/pull/1626) [`06cc5f2`](https://github.com/tailor-platform/sdk/commit/06cc5f2960c5a09e9783d6b0923ed8c1b3d606a8) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency politty to v0.11.0

## 0.3.3
### Patch Changes



- [#1598](https://github.com/tailor-platform/sdk/pull/1598) [`a5a4c58`](https://github.com/tailor-platform/sdk/commit/a5a4c58cabc24af3088d85c7a0d975d5be459def) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency politty to v0.10.1

## 0.3.2
### Patch Changes



- [#1525](https://github.com/tailor-platform/sdk/pull/1525) [`425a19d`](https://github.com/tailor-platform/sdk/commit/425a19dd58da6e373b739d3b3e838c2ff3d1736a) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency semver to v7.8.5



- [#1533](https://github.com/tailor-platform/sdk/pull/1533) [`e3bc2ce`](https://github.com/tailor-platform/sdk/commit/e3bc2ce65ab30ee53e5de0eb48ca6c24049fcd1b) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency politty to v0.9.2



- [#1554](https://github.com/tailor-platform/sdk/pull/1554) [`a2ca1f9`](https://github.com/tailor-platform/sdk/commit/a2ca1f989a69153138ddef66931f1e8a94c8c3e9) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @ast-grep/napi to v0.44.0

## 0.3.1
### Patch Changes



- [#1428](https://github.com/tailor-platform/sdk/pull/1428) [`753ac38`](https://github.com/tailor-platform/sdk/commit/753ac3876319d007322c23a7052a2399d194fb72) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency semver to v7.8.4

## 0.3.0
### Minor Changes



- [#1435](https://github.com/tailor-platform/sdk/pull/1435) [`49c0cc9`](https://github.com/tailor-platform/sdk/commit/49c0cc99171d7e317a50a18804a21067d89f9493) Thanks [@dqn](https://github.com/dqn)! - Add the `v2/plugin-cli-import` codemod so `tailor-sdk upgrade` rewrites deprecated plugin imports from `@tailor-platform/sdk/cli` (`kyselyTypePlugin`, `enumConstantsPlugin`, `fileUtilsPlugin`, `seedPlugin`) to their dedicated `@tailor-platform/sdk/plugin/*` subpaths, splitting any non-plugin specifiers onto a separate import.

## 0.2.7

### Patch Changes

- [#1412](https://github.com/tailor-platform/sdk/pull/1412) [`ada99e7`](https://github.com/tailor-platform/sdk/commit/ada99e79847239381b29348598df81be4fbe909e) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency semver to v7.8.3

## 0.2.6

### Patch Changes

- [#1380](https://github.com/tailor-platform/sdk/pull/1380) [`2ed1344`](https://github.com/tailor-platform/sdk/commit/2ed1344e5ffff6e78d74ef3a0297fcff4a6201e7) Thanks [@dqn](https://github.com/dqn)! - Internal refactoring: replace mutating array methods (`sort`/`reverse`/`splice`) with non-mutating ES2023 equivalents (`toSorted`/`toReversed`/`toSpliced`). No user-facing behavior change.

## 0.2.5

### Patch Changes

- [#1353](https://github.com/tailor-platform/sdk/pull/1353) [`f0cfb61`](https://github.com/tailor-platform/sdk/commit/f0cfb61dcadb47819a8916da9bcf9b63a4ff5706) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency semver to v7.8.2

## 0.2.4

### Patch Changes

- [#1258](https://github.com/tailor-platform/sdk/pull/1258) [`bffece9`](https://github.com/tailor-platform/sdk/commit/bffece9b592972e2bc5e4a882232b2704623e6f4) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @ast-grep/napi to v0.43.0

## 0.2.3

### Patch Changes

- [#1245](https://github.com/tailor-platform/sdk/pull/1245) [`261a49d`](https://github.com/tailor-platform/sdk/commit/261a49de5d30d3a427a8a484956aa10ee6576abf) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency semver to v7.8.1

## 0.2.2

### Patch Changes

- [#1236](https://github.com/tailor-platform/sdk/pull/1236) [`8b018b8`](https://github.com/tailor-platform/sdk/commit/8b018b8c224e993adc7faf61614242e3f1141f56) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @ast-grep/napi to v0.42.3

- [#1249](https://github.com/tailor-platform/sdk/pull/1249) [`2e11bc2`](https://github.com/tailor-platform/sdk/commit/2e11bc28e76fca4874b9d35454e86253ca53b920) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency zod to v4.4.3

## 0.2.1

### Patch Changes

- [#1131](https://github.com/tailor-platform/sdk/pull/1131) [`f5d3d38`](https://github.com/tailor-platform/sdk/commit/f5d3d38f0b0f5634d4ecd4cb108731f57adc2a57) Thanks [@toiroakr](https://github.com/toiroakr)! - Add `v2/tailordb-namespace` codemod for the `@tailor-platform/function-types` → `@tailor-platform/sdk` vendoring: rewrite references to the deprecated capital-cased `Tailordb` ambient namespace (`Tailordb.QueryResult`, `Tailordb.CommandType`, `Tailordb.Client`, `typeof Tailordb.Client`) to the new lowercase `tailordb.*` namespace re-published by the SDK.

## 0.2.0

### Minor Changes

- [#1104](https://github.com/tailor-platform/sdk/pull/1104) [`3c1571c`](https://github.com/tailor-platform/sdk/commit/3c1571cd76d125854b8379dfb8edcb58c2f517a4) Thanks [@dqn](https://github.com/dqn)! - Add three v2 codemods that the upgrade runner can apply when migrating across the 1.x → 2.x boundary:

  - `v2/test-run-arg-input` strips the deprecated `{ "input": ... }` wrapper from `tailor-sdk function test-run --arg` JSON inside `package.json` scripts, shell scripts, and Markdown code blocks.
  - `v2/sdk-skills-shim` rewrites `tailor-sdk-skills` invocations to `tailor-sdk skills install` across `package.json`, shell, YAML, and Markdown files.
  - `v2/principal-unify` renames `TailorUser` / `TailorActor` / `TailorInvoker` to the unified `TailorPrincipal`, drops `unauthenticatedTailorUser` (replacing standalone value references with `null`; member-access forms are left as-is so the resulting type error points authors at sites that need manual review), and renames `user` to `caller` inside `createResolver` body parameters and member accesses.
  - `v2/apply-to-deploy` rewrites `tailor-sdk apply` invocations in `package.json` scripts, shell scripts, CI YAML, and Markdown to the v2-recommended `tailor-sdk deploy` alias. Optional `@version` pins (`tailor-sdk@latest`, `tailor-sdk@1.45.2`) are preserved.
  - `v2/cli-rename` rewrites `tailor-sdk crash-report` invocations to the v2 single-word `tailor-sdk crashreport` form across `package.json` scripts, shell scripts, CI YAML, and Markdown. Optional `@version` pins are preserved.
  - `v2/auth-invoker-unwrap` replaces `auth.invoker("name")` calls with the bare `"name"` string literal and drops the `auth` import when it has no other reference. Calls whose argument is not a literal string (`auth.invoker(variable)`, template literals) are left untouched so the author can decide.

### Patch Changes

- [#1181](https://github.com/tailor-platform/sdk/pull/1181) [`3da6be2`](https://github.com/tailor-platform/sdk/commit/3da6be28a9df97b7633ada4923564d3c18afbf49) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency @ast-grep/napi to v0.42.2

## 0.1.5

### Patch Changes

- [#1127](https://github.com/tailor-platform/sdk/pull/1127) [`79050d4`](https://github.com/tailor-platform/sdk/commit/79050d4606dc695522f2eaa65a0079b20c3d51c8) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency pkg-types to v2.3.1

## 0.1.4

### Patch Changes

- [#1074](https://github.com/tailor-platform/sdk/pull/1074) [`d272f26`](https://github.com/tailor-platform/sdk/commit/d272f2604f31f2b61d880f1e57d2732b18f5c982) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency politty to v0.4.15

## 0.1.3

### Patch Changes

- [#1030](https://github.com/tailor-platform/sdk/pull/1030) [`fc4cc7c`](https://github.com/tailor-platform/sdk/commit/fc4cc7cc4430c545c50eb8bb4b406023c91d8290) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency politty to v0.4.14

- [#1041](https://github.com/tailor-platform/sdk/pull/1041) [`0858d64`](https://github.com/tailor-platform/sdk/commit/0858d64b3a03a3a9d994ebe5cd18a803b9780cac) Thanks [@renovate](https://github.com/apps/renovate)! - chore(deps): update pnpm/action-setup action to v6.0.3

## 0.1.2

### Patch Changes

- [#1001](https://github.com/tailor-platform/sdk/pull/1001) [`2fd4b33`](https://github.com/tailor-platform/sdk/commit/2fd4b33c3c4a02e7adc4b1f52d716a1a97ffb7ec) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): pin dependency @ast-grep/napi to 0.42.1

- [#1003](https://github.com/tailor-platform/sdk/pull/1003) [`66eed51`](https://github.com/tailor-platform/sdk/commit/66eed51a93eec10898250ec625953a5c5a3ec7a1) Thanks [@renovate](https://github.com/apps/renovate)! - chore(deps): update dependency @types/picomatch to v4.0.3

- [#1009](https://github.com/tailor-platform/sdk/pull/1009) [`874d709`](https://github.com/tailor-platform/sdk/commit/874d70949c35283e6a015725434cf9a799439e96) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): update dependency diff to v9

## 0.1.1

### Patch Changes

- [#941](https://github.com/tailor-platform/sdk/pull/941) [`0a1b538`](https://github.com/tailor-platform/sdk/commit/0a1b53886ac738347e0e7fcb4f94e4c713fad316) Thanks [@toiroakr](https://github.com/toiroakr)! - Add `upgrade` command with codemod.com-based architecture for automated SDK version migrations. Codemod execution is handled by the new `@tailor-platform/sdk-codemod` package.
