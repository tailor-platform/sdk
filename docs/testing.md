# Testing

## Test Projects

Vitest is configured with several projects (see [`packages/sdk/vitest.config.ts`](../packages/sdk/vitest.config.ts)):

- **unit / unit-core / unit-windows** — Unit tests under `src/**` and `scripts/**`, plus `e2e/cli.test.ts` (the e2e CLI helper's own tests, which need no workspace), split by isolation needs; the `unit*` glob selects all three, and the Windows CI job runs `unit-windows`, whose tests have Windows-specific behavior
- **integration** — Deploy fixture integration tests
- **e2e** — E2E files in `e2e/**` other than `e2e/cli.test.ts` (120-second test timeout); excluded from coverage CI, which runs without Platform credentials
- **scripts** — Tests for repository scripts

CI's `Test` workflow runs `unit*`, `integration`, and `scripts` on every Node version it tests. On pushes to main and pull requests into it, one Node version also collects coverage when the SDK metrics' inputs change.

```bash
# All tests
pnpm test

# In packages/sdk/:
pnpm test                      # All projects
pnpm test:unit                 # Unit only
pnpm test:changed [<ref>]      # Unit tests affected by uncommitted changes, or by changes since <ref> (e.g. origin/main)
pnpm test:e2e                  # E2E only (most suites need Platform credentials)
pnpm test path/to/file.test.ts # Single file
pnpm test -t "pattern"         # Pattern match
pnpm test:mutation <files>     # Mutation testing (see Mutation Testing)
```

`-t` matches against the full test name; Vitest 5 joins nested `describe`/`test` names with `>` (e.g. `-t "describe name > test name"`).

## Migration Compatibility Tests

`packages/sdk/src/cli/tailordb/migrate/snapshot-compatibility.test.ts` executes hooks and validators from committed historical fixtures through the current migration reader and manifest generator. The fixtures live in `__test_fixtures__/compatibility/` beside the test; their README records provenance. Preserve the saved expressions rather than regenerating them with the current SDK.

When changing the migration reader or script compiler, verify execution results as well as successful parsing. Cover snapshots and both sides of diffs, nested fields and arrays, mixed historical/current files, validator failure order, and serialization/reloading after rebaselining. Run the existing file-version rejection, replay, rebaseline, and bundler tests alongside these fixtures.

Before raising the minimum supported migration format, identify a released bridge SDK that reads the complete old history and writes a baseline accepted by the target SDK. Test that transition with frozen fixtures before dropping a reader. A new format number alone cannot establish the script contract: historical writers reused format numbers across script changes.

## Model-Based Tests

`packages/sdk/src/cli/deploy/tailordb/migration-model.test.ts` checks the migration deploy flow against a [chisel](https://github.com/toiroakr/chisel) machine, `test-helpers/migration-deploy-machine.ts`. The machine states what one namespace must hold at each migration script, each checkpoint commit, a held maintenance mode, and the end: its tables, their shapes, whether they are restricted, their GraphQL permissions, and the values their records expose. The invariants in `test-helpers/migration-deploy-spec.ts` state what a migration script relies on: while the script runs, each table's shape accepts the records of the schema before the migration (the fields stay and no required, unique, or enum rule rejects them) and takes the values the script writes for the schema after it; no step gives a table a shape its records violate; and a new workspace starts without tables or records. With `failure`, a script may also fail and roll its migration back: the machine states which tables the rollback restores to the shape before the migration, which stay in the script's shape because their records would reject it, and that the records of a table the rollback drops go with it. `migration-deploy-machine.test.ts` checks them on every reachable state of one table with one migration, on 1,000 sampled starting histories of three tables with up to four migrations, and on every pair of shapes for the Pre-phase rule; `migration-model.test.ts` replays thousands of histories that `simulateMachine` draws with seed 1 by default. The test plans each history with `planTailorDB` and deploys it with `applyTailorDB` against an in-memory namespace that, like the Platform, rejects creating a table or GraphQL permission that exists and writing one that is missing. A run that the machine refuses for a missing script is not replayed against the code, since the deploy ends before it writes anything; `migration-deploy-machine.test.ts` instead checks that the machine's breaking change agrees with the `requiresMigrationScript` that the SDK computes for every pair of shapes. It compares what the namespace shows at each step (whole table definitions except indexes and the order of enum values, permission contents, and records), and the steps the deploy reaches, with the machine. The namespace's tables also hold the values their records expose, which only the simulated scripts write, and the test reports every table definition the deploy writes that those values violate, including between the steps.

The histories are a sample, not every history. Resuming a migration that stopped partway, failures other than a failed script, the GraphQL permissions a rollback leaves, foreign keys, indexes, renames, type changes, permissions that differ between migrations, records the application writes during the deploy, the default schema-check mode, and a breaking migration that records `--no-script` instead of shipping a script (the machine refuses every breaking migration without a script, while the deploy runs the acknowledged one) are outside the model. The model assumes a removed field's stored values are cleared before its name is reused. It does not run `migrate.ts`: a script is either a no-op or writes the target schema's values to every table. What it guarantees is that a table's shape does not reject the records that remain; it does not guarantee that no data is lost. The rows a script itself deletes, rows written during the deploy, and the stored values of a removed field are outside that guarantee, and so is a rollback that drops an enum value the records hold: the Platform accepts it and the column then cannot be read, so the machine leaves it unchecked, and `strictRollback` makes the test report it once the gap is closed. `keepsRecords` (whether a table's records stay valid under a new shape) and `dropMissing` (which values a definition without a field exposes) follow the TailorDB migration docs and were not checked against the Platform; the fake namespace uses copies of them, so a mistake in them passes the test.

### Writing Model-Based Tests

- Put the machine under `test-helpers/` beside its test, which keeps it out of the changeset check's package sources. Import chisel from `@toiroakr/chisel/runtime` for the machine and `@toiroakr/chisel/verification` for the checks.
- Write the machine as the intended behavior, observed where the test can stop the code: a mocked call, or the end of the command. The test replays each simulated run against the real code, compares at those points, and compares the steps it reached with the run's steps.
- The points miss what the code writes between them. Give the fake the state the machine tracks and check each write against it, as `createFakeNamespace` checks each table definition against the records the table holds. Compare whole resources, leaving out only what the model does not choose, and give each modeled resource values that tell it apart from the others, as each model table's permission does, so writing the wrong one fails.
- Generate only scenarios a user can reach through the CLI, by constraining `where` of `initialFrom`, and build each value valid by construction. `buildDeployMachine`'s `slot: "pair"` draws whether a table exists and its shape separately, so absent tables are common in the runs that `simulateMachineTraces` draws; the default `slot: "enum"` has one value for an absent table and is the form to search exhaustively.
- State what the rules of the machine are for as `invariant` definitions in `deploySpecification`, from the user docs rather than from the rules themselves, and show each fails when a rule breaks: name the places of the machine with `mutationSite`, and write each way the rule can break as a mutant outside the machine, in `test-helpers/migration-deploy-mutants.ts`, that replaces them (`checkMachine(specification, { mutants })`). `migration-deploy-machine.test.ts` checks one mutant for each way the flow can break (`relax-required-or`, `no-relax`, `script-after-commit`, `relax-enum-before-only`, `script-keeps-records`, `fresh-ignored`; with `failure`, `rollback-ignores-conflict`, `rollback-never-restores`, `rollback-keeps-dropped-records`, `rollback-empties-kept-records`, `rollback-empties-written-records`) and expects `killed`. Check a property of pure definitions once over all of its inputs, as the test does for the shape a script sees over every pair of shapes.
- A search of every reachable state of three tables with four migrations is out of reach (about 1e23 starting histories), so the test checks that size with `sampleStarts`, which can find a violation but never answers `held`. Searching two migrations of one table takes about three minutes, and two tables with one migration takes longer with `symmetry`; run those by hand when changing the machine, with `domainLimit` raised above the default of 10,000 so the starts are enumerated.
- Count each case that matters in `countModelCases` and list it in the test's `COVERED_CASES`, which fails when a case appears fewer than `MIN_CASE_COUNT` times. When the machine's start gains a choice, add the cases it creates. Choosing among a few outcomes first (which tables exist, then their shapes) keeps rare branches common.
- A behavior the code does not have yet is a known gap. Reproduce it, then name it as a definition of the tables, or the part of them such as their permissions, the machine leaves unchecked, with a comment saying what the code does instead. Make the test fail when the definition hides no mismatch, so the fix cannot leave it behind, and name that fix in the PR that adds the gap.
- To show the test catches a bug, temporarily put the bug back (or revert the fix's source change) and confirm the test fails at the step you expect.
- To reproduce one failing scenario, run `simulateMachineTraces` with the seed and find the run whose scenario the failure message prints.
- `simulateMachine` answers only with a violated invariant, so `simulateMachineTraces` adds the invariant that `Done` is never reached and runs each seed once; the counterexample is the run. A run's seed is a hash of `MODEL_SEED` and the run's number, because `simulateMachine` takes a 32-bit seed and the seeds workflow passes a run ID. The seed is 1 unless `MODEL_SEED` sets it, and the test's name shows it; to try another, run `MODEL_SEED=<n> pnpm test src/cli/deploy/tailordb/migration-model.test.ts` in `packages/sdk`.
- The `migration-model-seeds.yml` workflow runs the test daily with its run ID as `MODEL_SEED` and posts a failure to Slack with the seed and the commit. A seed draws the same histories only while the machine, the number of steps per run, and the chisel version stay the same, so reproduce it at the reported commit. Re-running the workflow repeats the same seed at the same commit, so it cannot confirm a fix. To handle a failure:
  1. Reproduce it at the reported commit with `MODEL_SEED`.
  2. Decide whether the machine or the code is wrong; a failing seed can be a model mistake rather than a bug.
  3. For a code bug, open a pull request that reproduces it and lists the failing seeds, and add later seeds that fail the same way to it.
- In a chisel machine, `update` builds expressions rather than running code: comparing a state's field takes `$eq`, choosing takes `c.choose`, and a boolean built from several fields is folded with the helpers of `migration-deploy-machine.ts`.
- When a second machine arrives, move the run drawing and the decoding of states out of `migration-machine-traces.ts` into a shared test helper.

## E2E Tests

Most E2E suites require Platform credentials, and each of those creates its own disposable workspace. CI deletes the workspaces in a cleanup step keyed by the run ID; `globalSetup`'s teardown also deletes them, authenticating the same way the tests do (`TAILOR_PLATFORM_TOKEN` or the `tailor login` session). If no credentials can be resolved at teardown it only warns, and the workspaces are left for prune to reclaim after their 24-hour expiry.

Located in `packages/sdk/e2e/`. CI runs these only in the `sdk-e2e.yml` workflow (pull requests and pushes to main).

### Writing E2E Suites

- Create each workspace with `createTrackedWorkspace` (`e2e/globalSetup.ts`), named by `e2eWorkspaceName` (`scripts/cleanup-e2e-selection.ts`). The name carries the prefix and run ID the CI cleanup selects by, and the helper registers the workspace for teardown and its 24-hour expiry.
- Build a TailorDB migration suite on `MigrationWorkspace` (`e2e/migration-workspace.ts`), which owns the workspace, temporary project, config, and generate/deploy calls.
- Deploy only a fixture the suite owns, declaring just the resources its tests use. Do not deploy `example/`: a fresh deploy replays its whole migration history, and each data migration waits on a Platform job, so setup time grows with every migration added there. The `Workspace Deploy Test` workflow already covers a fresh deploy of `example/`.
- Run CLI subprocesses through `e2e/cli.ts` (`runCli` / `tryCli`, or `runProcess` / `tryProcess` for another executable). A synchronous call blocks the test worker for the whole call, so Vitest timeouts cannot fire and the worker's Platform connections can go stale. oxlint rejects importing `execSync`, `execFileSync`, `spawnSync`, or the default export of `child_process` under `e2e/`.
- Pass the test's `signal` (`test("…", async ({ signal }) => …)`) to every call. A timed-out test keeps running in the background, so without it the call it started, or one it starts later, overlaps the next test against the same workspace. Hooks have no test signal; pass `undefined` there and keep the hook timeout above the call's budget.
- Give each CLI call an explicit budget (`CLI_BUDGET_MS` covers the common cases) and derive the test timeout from the budgets it spends with `cliTestTimeout`, adding `WORKSPACE_CREATION_ALLOWANCE_MS` when the test also creates a workspace, so a stuck call fails with its own output instead of a bare test timeout.
- Before raising a budget, find which phase grew. The helper logs every CLI line with its elapsed time, reports each call's share of its budget, and emits an `E2E CLI budget` warning on GitHub Actions once a call uses 60% of it.
- Let setup failures fail the suite. Do not substitute a placeholder for a failed lookup; it surfaces later as an unrelated-looking assertion failure.

### SQL Parity Suite

`e2e/sql-parity.test.ts` runs each case in `e2e/fixtures/sql-parity/cases.ts` on a deployed namespace and on PGlite, and checks PGlite's outcome against TailorDB's as the file's header describes. `KNOWN_GAPS` lists the cases where they differ; a listed case that starts to match fails the suite, which asks to remove its entry.

The PGlite limits in `packages/sdk/docs/testing.md` ("Real SQL execution with PGlite") tell users where TailorDB's SQL behaves differently: what a statement returns (its values and types), or whether TailorDB accepts it. Other pages can state such a difference too, or only its Platform side as a caveat. When a change adds, changes, or removes such a statement on any page, keep the difference pinned by a case:

- A difference the change states gets its case, added or updated in the same PR, and the case goes into `KNOWN_GAPS` with its reason wrapped in `documented()`, naming by its repository path each page that states the gap or its Platform side. Run the suite with the case left out of `KNOWN_GAPS` (the `e2e-test` skill covers credentials and cleanup), and quote in the PR the failure line that shows the difference.
- A change that drops a page's statement of a gap while the case still differs also drops that page from the gap's `documented()` reason.
- When a gap closes, the failure shows its `documented()` reason: update the pages it names in the PR that removes the entry.
- A gap no page names on its own, covered only by a general statement such as "PGlite also runs some orderings TailorDB rejects", keeps a plain reason.

`scripts/sql-parity-rule.test.js` fails until the `sql-parity` rule's paths in `.agents/rules.json` list exactly the `packages/sdk/docs/` pages the reasons name, so an edit to any of those pages loads the rule that points here.

What PGlite does not reproduce (hooks, validations, permissions, and vector ranking under the `stubVectorSimilarity` stand-in) is outside the suite.

## Mutation Testing

[Mootant](https://mootant.org/) changes one expression of a source file at a time (a mutant) and runs the unit tests against it. A mutant that no test fails on survives, which points to an assertion the tests are missing. Use it locally when refactoring or adding tests; CI does not run it.

Run it in `packages/sdk/` on the source files you changed:

```bash
pnpm test:mutation --since origin/main $(git diff --name-only --relative --diff-filter=d $(git merge-base origin/main HEAD) -- 'src/*.ts' ':!*.test.ts' ':!*.test-d.ts' ':!src/*/test-helpers/*' ':!src/*/__test_fixtures__/*' ':!src/vitest/integration/*')
```

- `--since origin/main` limits the mutants to the lines changed since the merge base with `origin/main`, uncommitted changes included; without it, every line of the given files is mutated. `git diff` lists a new file once it is in the index (`git add -N` is enough).
- Give it source files, not a directory. Before trying mutants, Mootant runs every `unit*` test that imports any of the given files (`vitest.mutation.config.ts` keeps it to those projects), so a file that many tests import takes a minute or more, and a directory such as `src/parser` several minutes. A directory also mutates files the `unit*` projects do not collect as tests, such as test helpers and fixtures, which the command above leaves out.
- Each surviving mutant prints its change, a test file to extend, and an id; `pnpm test:mutation <file> --mutant <id>` re-checks it after you add a test. `--html` writes `.mootant/report.html`.
- Mootant does not type-check, so a survivor can be a change TypeScript already rejects, which needs no test. Changed `.describe()` texts and Zod issue messages also survive unless a test asserts them; Mootant does not mutate the text of thrown errors.
- Mootant runs `unit-core` with `isolate: true` and prints a `config-overridden` warning about it on every run.

## Conventions

### Type Assertions

In `packages/sdk`, Vitest type-checks only `*.test-d.ts`, yet reports `Type Errors  no errors` on every run. A type assertion (`assertType`, `expectTypeOf`, `@ts-expect-error`) in a `*.test.ts` fails only under `pnpm typecheck`.

`toMatchTypeOf` is **deprecated**. Use one of:

- `toEqualTypeOf` — Exact type match
- `toMatchObjectType` — Structural match
- `toExtend` — Subtype check

This is enforced by oxlint's local plugin (see `packages/sdk/oxlint-plugins/index.js` and `.oxlintrc.json`).

### Operator Client Mocks

Build an `OperatorClient` mock with `mockOperatorClient()` from `packages/sdk/src/cli/test-helpers/operator-client.ts`, giving each method its response or an implementation, so `tsc` checks them against the RPC (unknown fields only in a response given directly). A streaming method takes only an implementation, such as an async generator function, which starts a new stream on each call. `tsc` also rejects a `vi.fn` spy given as a method, whose response would go unchecked. To mock more methods on a client, such as a test's overrides on top of a helper's defaults, use `withOperatorClientMocks(client, methods)`, which returns a copy that keeps the spy types a spread loses. In `*.test.ts` files and files under `test-helpers/`, oxlint's `local/typed-operator-client-mock` rejects a cast to the client type or to a type naming it (such as `loadOperatorWorkspaceContext`'s result), and an `as never` or `as any` handed to a mocked client loader (`vi.mocked(initOperatorClient)` or a fake deps member such as `deps.initOperatorClient`) or given as `fakeCliDeps()`'s `client`, including when the client type or the loader is imported under an alias or through a namespace. On a mocked client method and in the methods given to `mockOperatorClient()` or `withOperatorClientMocks()`, it also rejects an `as never` or `as any` response and an annotated request parameter, which `tsc` would leave unchecked. It has no type information, so it misses a client passed `as never` to a function under test or cast through a local type alias; build that client with `mockOperatorClient({})` too. For the same reason, it takes any type indexed with `["client"]`, such as an options type's `["client"]`, for the client, even when that field holds something else, and checks a method mock only when the method's receiver is named `client` or ends in `Client`.

### Platform Access in Command Tests

Commands create their operator client with `cliDeps(args).initOperatorClient` (`packages/sdk/src/cli/platform/deps.ts`), so a command test passes a client to `runCommand(command, argv, { deps: fakeCliDeps({ client }) })` or `runCliCommand(command, argv, { deps })` instead of mocking `#/cli/platform/client`. `fakeCliDeps()` (`packages/sdk/src/cli/test-helpers/cli-deps.ts`) returns a `vi.fn` spy, so a test can assert on the token a command connects with. A command run without `deps` fails when it calls `cliDeps(args)`, instead of connecting to the Platform. A function `cli/lib.ts` exports runs with `defaultCliDeps`, which does connect, and nothing stops a test that calls it. When the function delegates to a `<name>With(deps, options)` form, such as `removeWith`, call that form instead, exporting it from its module when it is private. Not every one has that form: `runFunctionWatch` passes `defaultCliDeps` straight to `resolveFunctionRunTarget`, which its test mocks.

Commands read the access token and workspace ID with the real `loadAccessToken` and `loadWorkspaceId`, so a test gives them what they read instead of mocking `#/cli/platform/context`: `platformLoginForTest()` (`packages/sdk/src/cli/test-helpers/platform-login.ts`) stores the current user's login with `testAccessToken`, stores the profiles it is given, and sets `TAILOR_PLATFORM_WORKSPACE_ID` and `TAILOR_PLATFORM_TOKEN` when asked, all undone when the test ends. A workspace ID must be a UUID, as `loadWorkspaceId` checks; `testWorkspaceId` is one. The other loaders in `#/cli/platform/context` run for real too: give a profile its machine user, Platform and Console URLs, read-only flag, or user defaults through `platformLoginForTest()`'s profile options. `fetchAll` and `fetchPaged` run over the list RPCs of the mock client. For the Platform's HTTP endpoints (OAuth2, user info, machine user tokens), `platformHttpForTest()` (`packages/sdk/src/cli/test-helpers/platform-http.ts`) stubs `fetch` for the test, answers each route it is given, and returns the requests it received.

Outside `packages/sdk/src/cli/platform/`, oxlint's `local/no-platform-module-mock` rejects, in `*.test.ts` files, files under `test-helpers/`, and `vitest.setup.ts`, a `vi.mock` or `vi.doMock` of `#/cli/platform/client`, `#/cli/platform/context`, `#/cli/platform/operator-context`, `#/cli/platform/deps`, or `#/cli/args/readonly-guard`, by `#/` or relative path. A test that has to replace one of their exports, such as `closeConnectionPool`, disables the rule on that line with the reason. It does not check a specifier other than a string literal.

### Logger Mocks

Mock `#/cli/ui/logger` with a factory that takes `importOriginal` and spreads its result before overriding `logger` or `styles`. Most CLI modules import the logger module, directly or through another module such as `#/cli/errors/errors`, so a factory that returns only `logger` fails a test as soon as a module it imports indirectly reads another export, such as `jsonDefaultAgent`.

Build the mocked `logger` with `mockCliLogger()` from `packages/shared/src/test-helpers/cli-logger.ts` in `vi.hoisted`: its methods are `vi.fn()` mocks, and its other members, such as `jsonMode` and `verbose`, read and write the real logger. A hand-built object lacks every member it does not list, so a test breaks as soon as the code under test reads one. CLI plugin tests mock `@tailor-platform/sdk/cli` the same way.

```ts
import type * as LoggerModule from "#/cli/ui/logger";

const logger = await vi.hoisted(async () => {
  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
  const actual = await vi.importActual<typeof LoggerModule>("#/cli/ui/logger");
  return mockCliLogger(actual.logger);
});

vi.mock("#/cli/ui/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof LoggerModule>()),
  logger,
}));
```

The helper is imported inside `vi.hoisted` because `vi.mock` factories run before the file's static imports. `verbose` falls back to the `DEBUG` and `RUNNER_DEBUG` environment variables, so a test whose code reads it sets `logger.verbose` itself. To silence logger methods without a module mock, use `silenceLogger()` from `packages/sdk/src/cli/test-helpers/silence-logger.ts`.

In every package's `*.test.ts` files and files under `test-helpers/`, oxlint's `local/logger-mock-import-original` (`pnpm lint:vitest`) rejects a `vi.mock` or `vi.doMock` of the logger module, by `#/` or relative path, whose inline factory takes no parameter, including one that spreads `vi.importActual()` instead. For that module and `@tailor-platform/sdk/cli`, it also rejects a `logger` the factory returns other than a `mockCliLogger()` call or a variable bound to a `vi.hoisted()` that calls it. It does not check a factory passed by name, that a factory spreads what `importOriginal()` returns, or a `logger` that arrives through a spread such as `...sdk` or under a computed key.

### Temporary Directories

In every package under `packages/` and in the Vitest tests under `scripts/`, create a test's temporary directory with the helpers in `packages/shared/src/test-helpers/temp-dir.ts` (`@tailor-platform/shared/test-helpers/temp-dir`), which return its real path (`/private/var/...` behind macOS's `/var` symlink) and remove it:

- `using tmp = tempDir(prefix)` removes the directory when the enclosing scope ends: a test, an `aroundEach`, or an `aroundAll`.
- `tempDirForTest(prefix)` removes it when the current test finishes, so a helper that a test calls can return a path without a tracking array or an `afterEach`. Call it in a test, a `beforeEach`, or an `aroundEach`; it throws in a `beforeAll` or an `aroundAll`.
- `makeTempDir(prefix)` leaves the removal to the caller. Use it for a directory that outlives those scopes, which the caller removes with `removeTempDir(dir)`, or for one inside a directory that another helper removes, which needs no removal of its own.

Each takes `{ parent }` to create the directory in an existing directory instead of the OS temp directory. A test whose files must resolve `@tailor-platform/sdk` or other packages from inside the package passes `{ parent: import.meta.dirname }`. In `packages/sdk`, give it a prefix that starts with `.`, so a directory a killed run leaves behind stays out of `git status` (`packages/sdk/.gitignore` ignores `src/**/.*/`).

To point `os.tmpdir()` at an existing directory, call `stubOsTempDir(dir)` from the same module instead of stubbing `TMPDIR`, `TMP`, and `TEMP` yourself, and undo it with `vi.unstubAllEnvs()`.

oxlint's `local/no-direct-mkdtemp` (run by `pnpm lint:vitest`) rejects every `mkdtemp`, `mkdtempSync`, and `mkdtempDisposable(Sync)` call, whatever the parent. Under `packages/`, it checks `*.test.ts` files, `test-helpers/` and `test-helpers.ts` files, `vitest.setup.ts` and `vitest.global-setup.ts`, and `packages/sdk/e2e/`; it also checks the Vitest tests under `scripts/`. It misses a directory created with `mkdirSync`, such as a fixed-name scratch directory, and calls through a renamed import or a computed member. `create-sdk` templates are not checked, since a generated project cannot import the helpers. The `node --test` scripts under `.github/scripts/` keep their own `mkdtemp` calls: `tempDirForTest` needs Vitest, and most of the workflows that run them check out the repository without installing dependencies.

### Stored Logins and Keyring

`packages/sdk/vitest.setup.ts` points `XDG_CONFIG_HOME` at a temporary directory for each test file and replaces `@napi-rs/keyring` with the in-memory fake in `packages/sdk/src/cli/test-helpers/fake-keyring.ts`, emptied before each test, so no unit test reads or writes the developer's stored logins or OS keyring. A test that reads or writes the platform config takes a directory of its own from `tempPlatformConfigDirForTest()` (`packages/sdk/src/cli/test-helpers/platform-config-dir.ts`). Call it before anything writes the config: in the `aroundEach` that seeds the config when a suite seeds there, since `aroundEach` runs before `beforeEach`. Seed or inspect keyring tokens through `fakeKeyringPasswords`; mock `@napi-rs/keyring` in a file only to test keyring behavior the fake lacks, such as a failing call, since a `vi.mock` moves the file into the isolated `unit` project.

## Documentation Tests

CLI reference docs are auto-generated from command definitions. When adding or modifying CLI commands:

```bash
# Check if docs are in sync
pnpm docs:check

# Regenerate docs
pnpm docs:update
```

The same commands check and regenerate the docs page list in `packages/sdk/agent-skills/tailor/SKILL.md`, which is built from each page's frontmatter `description`. After `pnpm docs:update` changes it, run `bash .github/scripts/sync-skills.sh` at the repository root to copy it to `skills/`.

`packages/sdk/src/cli/command-mentions.test.ts` fails when a message, doc, README, or script in `packages/` names a `tailor` command that neither the CLI nor its plugins define. After renaming or removing a command, update the places it lists.

## Example App Tests

`example/` has its own test suite used in CI:

```bash
cd example
pnpm test                          # Generator tests
pnpm test:e2e                      # E2E tests
pnpm test:generator:update-expects # Regenerate the expected fixtures (build first, see below)
```

`pnpm test` writes generated files and bundles to `tests/fixtures/plugins/`, then runs the bundled-execution tests against them, along with the PGlite and migration tests. No Vitest test reads `tests/fixtures/expected/`; only `tests/kysely-parity.ts` type-checks against its `db.ts`. The `generate.yml` workflow regenerates the example's files and these fixtures and fails if that changes a file. On a pull request from this repository, the `securefix.yml` workflow also pushes the regenerated files as a `chore: apply automated fixes` commit, after which the check passes, so review that commit's diff. After changing code generation, run `pnpm generate` at the repository root (it builds the packages first), then `pnpm --filter example run test:generator:update-expects`, and commit the result when the diff is intended.

To show that a change leaves bundled resolvers, executors, workflow jobs, auth hooks, and HTTP adapters unchanged, run `pnpm snapshot:bundles <outDir>` in `example/` of two built checkouts, your branch and its base commit (for example `git worktree add <dir> <base>`, then `pnpm install && pnpm build` there), and `diff -r` the two directories. Check out the base at the same depth as your branch (for example a sibling directory of the same parent): inline sourcemaps record relative source paths, so a checkout at a different depth makes some inline-true outputs differ. The script bundles `tailor.config.ts` and `tests/tailor.config.plugins-compat.ts` with inline sourcemaps on and off, bypassing the bundle cache. The cache manifest is not included: its input hashes and dependency paths depend on where the checkout is, and the dependency paths also vary between runs of the same build.
