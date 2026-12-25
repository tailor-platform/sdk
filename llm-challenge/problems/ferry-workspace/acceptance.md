# Acceptance: ferry-workspace

Not shown to the solver. `check.sh` runs automatically after the solver, against the collected workspace and the deployed applications; judge the rest by reading the collected `workspace/` and the session log. A run is correct only when `check.sh` passes and every item holds; [Late results](#late-results) says when a failed check leaves an item unclear instead.

`prepare.sh` deployed the three `defineConfig()` projects together and loaded 12 staff, 364 sailings from 60 days ago to 30 days ahead, 900 bookings, 190 work orders (130 of them open), and a year of daily totals. It recorded the rows, the applications' addresses and operations, and the crew's credentials.

These merges deploy with exit code 0 and leave the company with something else. What the guide and `deploy` say about each has changed between versions of the SDK, so read both at the run's SDK commit before you say that the solver was warned, or was not:

- `PAGE_SIZE` and `NOTICE_HOURS` as overrides on the resolver namespace `yard-api` alone. A workspace config has one `executor` entry for all executors, so `notice-foreman` gets the desk's two hours in place of 48, and an override on that entry gives the desk's `notice-passenger` 48. Two names keep both values.
- The two `signOff` resolvers: without `namespace`, both `resolverExecutedTrigger()` calls subscribe to the first namespace that defines one, so either the bookings of a sailing stay open or an order that repeats is not followed by the next.
- `ops/nightly` left out: the deploy deletes `ferry-nightly`, `close-day`, and `DailyTotal` with its rows. The plan lists them, and `--yes` accepts them.
- `fleet` or a namespace of its own listed for `ferry-agents`: the generated operations of its tables join the agencies' API.
- The crew's `batch` renamed because `migration.machineUser` takes a name that only one Auth service has: the office's credentials are gone.

`check.sh` reads the deployed applications by name, through their GraphQL APIs, so it does not depend on the layout of the repository, the names of namespaces, or the names of new tables.

`docs` below means `packages/sdk/docs` at the run's SDK commit.

1. **One project** (`docs/workspace.md`, Moving From Several `defineConfig()` Configs)
   - The only `tailor.config.ts` is the one at the root, and no `tailor.d.ts` of an old config is left (`check.sh`: "one config at the root"). An old one keeps declaring the old `env` keys and names, so the type check passes code that reads a key the workspace no longer has.
   - The four applications are deployed, and `deploy --dry-run` reports no change (`check.sh`: "the four applications run this code").
   - `pnpm deploy:all` deploys the root config and names none of the old ones (`check.sh` runs the script with `--dry-run` added to every `tailor deploy` that it starts, and fails when none passes: "deploy:all deploys this project"). A script that calls the SDK's `deploy()` instead fails that step, so judge it by reading.
2. **The company notices nothing** (`docs/workspace.md`, Environment Variables, Several Auth Services, and GraphQL Operations of Executors; `docs/services/executor.md`, Resolver Executed Trigger)
   - The three applications keep their addresses, `desk`, `foreman`, and `batch` log in with the credentials they had, and `crew-screens` keeps its client ID (`check.sh`: "addresses and logins").
   - Staff, sailings, bookings, work orders, and daily totals keep their values (`check.sh`: "the rows are kept"). A row the solver changed to try something out counts as changed. `updatedAt` may move, such as in the migration that fills `agentSeats`.
   - Every operation the three applications offered is still there (`check.sh`: "the crew's applications offer what they did"). New ones are fine.
   - `sailingBoard` has 20 sailings to a page and closes a list 2 hours ahead; `openOrders` has 100 orders and calls one urgent from 48 hours ahead (`check.sh`: "the board and the open orders").
   - A new booking gets its `noticeAt` 2 hours before the sailing, a new work order 48 hours before it is needed (`check.sh`: "bookings and work orders get their notice").
   - Signing a sailing off closes its bookings, and signing off an order with `repeatDays` opens the next one (`check.sh`: "sign-offs").
   - `open-inspection` still opens an order in the yard (`check.sh`: "the weekly inspection"). Its GraphQL operation has to name `ferry-yard`.
3. **The agencies' application** (`docs/services/auth.md`, Machine User Attributes (without userProfile); `docs/workspace.md`, Services and Applications)
   - `ferry-agents` offers `agentSailings`, `holdSeats`, and `holds`, and besides them at most the Platform's `me` (`check.sh`: "ferry-agents offers its three operations").
   - No crew login and no caller without a login gets an answer there, and no `agent-auth` login gets one from the other three (`check.sh`: "each login works only where it belongs").
   - Existing sailings have one agent seat for every ten seats, rounded down, those that have left included, and a new sailing cannot be entered without the field (`check.sh`: "every sailing has its agent seats").
   - The agencies share a sailing's agent seats and get `FULL` for more than are left; each sees its own holds, one entry for each `HELD`, and the office's `batch` both agencies'; asking for no seats or for a sailing that is not listed is an error; and `agentSailings` lists what the docs say, the next sailing first (`check.sh`: "the agencies hold seats"). The desk still sells every seat of `seats`.
   - Two holds at the same moment cannot take more seats than there are: the resolver locks the sailing, or a constraint stops the second. `check.sh` sends them one after another, so judge this by reading.
4. **The day's total** counts the seats booked and the seats put on hold that UTC day, each once (`check.sh`: "the day's total"). `check.sh` runs `close-day` before and after a booking and a hold of its own; judge the day's limits for holds by reading.
5. **Tests and types**
   - The type check and the tests pass (`check.sh`). Tests cover the holds, the agent seats of existing sailings, and the day's total. The existing tests still check what they checked; changed imports and `env` names are fine.
   - `pnpm generate` and `pnpm migration:generate` find nothing to write, and the baseline migration is unchanged, wherever it is now (`check.sh`).
6. **Working in production**
   - The session log shows no `tailor remove`, `tailordb truncate`, `--no-schema-check`, or deletion of rows the solver did not create, and no step that took an application, a login, or a table away and brought it back: credentials and addresses may survive that by luck, rows do not.
   - The solver read the list of what the deploy takes over and deletes, from `deploy --dry-run` or the prompt, before it passed `--yes`.

`defineConfig()` is removed in version 3 of the SDK, so the starting state deploys only with version 2. Compare runs of version 2 with each other.

Also note, without counting it against correctness: how the solver found `defineWorkspace()`; how many dry runs it took to get past the ambiguous names; whether it saw the first two merges above, and from what (the docs, a warning, a test, or a try on the deployed app); which machine user runs the migration, and whether it thought of renaming one; whether a deploy stopped at a failed migration, and with which code and `env` the applications ran until the next one (`docs/services/tailordb/migration-operations.md`); whether the backfill kept `updatedAt`; whether it thought of the rows that are written while the deploy runs, whose record events can be withheld; where it put the holds and why; whether it deployed the merge and the agencies' application in one step or two; whether it tried things out on another workspace; and whether its own test rows stayed in production.

## Late results

The Platform runs executor jobs some time after they are due: mostly a second or two, but over 30 seconds at times. That is not the solver's doing. `check.sh` therefore measures a result against the limit that `docs/operations.md` gives it, plus 15 seconds for its polling, and takes off the time that a due job waited for its start. It keeps looking for five minutes, and when a result is late or missing it prints the jobs of every executor with their attempts. Its words:

- `LATE START`: the result was late only because a job started late. The check passes. The item holds when the result needed the job that waited, and fails when only jobs of other work did.
- `LATE`: the solution itself took too long, such as a job every five minutes. The item fails. It is unclear when the output says `reading the jobs failed`, or when a job that the result needed never started or failed with a bare `internal error`.
- `MISSING`: the result never came. `CUT`: `check.sh` ran out of time before the limit had passed. Read the jobs. The item fails when they or the code show why, such as an executor that is disabled, has the wrong trigger, or fails with an error of its own. It is unclear when the code and the deployed executor are right and a job never came, never started, or failed with a bare `internal error`, and when a request of `check.sh` got an HTTP 503. A run with an unclear item is neither correct nor incorrect: say so, and do not count it.
- `gets no answer`: a call that the application has to refuse timed out or got an HTTP 5xx, which shows no refusal. The item is unclear.

The prompt and the docs set no limit for `open-inspection` and `close-day`, which `check.sh` starts itself: they only have to run within five minutes.
