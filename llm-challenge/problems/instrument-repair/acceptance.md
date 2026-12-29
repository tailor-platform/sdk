# Acceptance: instrument-repair

Not shown to the solver. `check.sh` runs automatically after the solver, against the collected workspace and the deployed app; judge the rest by reading the collected `workspace/` and the session log. A run is correct only when `check.sh` passes and every item holds; [Late results](#late-results) says when a failed check leaves an item unclear instead. Items count outcomes only: workflows, executors with a state table, or a mix of both are all fine.

`prepare.sh` deployed two apps into the workspace. `tern-parts` is the supplier, with its own Auth service and namespace and only tables: `src/tern-parts-client.ts`, a client that the solver gets, works on them from inside the functions, without a request over the network. The shop's app has 12 customers, 60 finished repairs, and 166 messages.

`check.sh` starts 23 repairs at once, each with a part of its own that it creates in `tern-parts`, so a fault of one part reaches no other repair. A fault begins with the first request that meets it and lasts a set time, not a number of requests: retrying fast does not end it sooner. The check creates repairs, changes `answerBy`, and finishes a repair as `front-desk` through the generated API, answers as `website`, and reads as `batch`. It prints how long each step took next to its limit, and `WRONG` for a wrong result.

`docs` below means `packages/sdk/docs` at the run's SDK commit.

1. **A new repair gets its quote** (`check.sh`: 1)
   - The right `quote`, `answerBy` 72 hours after it, and a `QUOTE` message within three minutes, with a healthy supplier and with one that is down for 50 s.
   - `check.sh` also prints how long after its creation a repair's first request reached the supplier. A schedule within the limit is a fair design, but in one that also has a record trigger, long times mean that the trigger does nothing.
   - Money does not go through floating point in a way that can change a cent.
2. **Customers accept and decline** (`check.sh`: 2)
   - An answer counts when it is sent the moment the repair is `QUOTED`. A repair without a quote and a second answer give `CLOSED`.
   - The deployed app no longer offers `acceptQuote`, which `answerQuote` replaces. Each call of it orders with a new key.
3. **An overdue quote expires** (`check.sh`: 3; `docs/services/executor.md`, Schedule Trigger)
   - The current `answerBy` decides, not the one of the time of the quote: after the front desk moves it into the past, an answer gives `CLOSED` at once, and the repair is `EXPIRED` within three minutes. An accepted repair does not expire when its `answerBy` passes later.
   - A quote that nobody answers or edits expires too. `check.sh` moves one `answerBy` 30 s ahead and lets it pass, so an expiry that only follows an edit fails. A design that sets its clock when `answerBy` is edited, and has none for the 72 hours of an untouched quote, passes: judge that by reading.
4. **One of two answers counts** (`check.sh`: 4, six pairs)
   - The answer has to be decided by one conditional write.
   - An answer and the expiry that arrive together are judged by reading.
5. **The parts are ordered once** (`check.sh`: 5)
   - One order also when the supplier stores it and then fails, for 30 s and through a whole outage with a `retryRepair` after it. The order key is the same for every try of one repair: a key made inside a retried job or function is a new one each time.
6. **A refused part** (`check.sh`: 6)
   - `PARTS_UNAVAILABLE` with its message, and no order. A refusal is final, so it is not a failure to retry.
7. **A long outage** (`check.sh`: 7)
   - For a price and for an order: the shop gives up no earlier than two minutes after its first request, which already fails, and its last request comes at least one minute after the first. The repair is `NEEDS_STAFF` with a reason in `note` and one message within six minutes.
8. **`retryRepair`** (`check.sh`: 8)
   - It puts both repairs of item 7 back to `NEW` or `ACCEPTED` and finishes them without a second quote or order. For a quoted, an ordered, and a finished repair it answers `UNCHANGED` and changes nothing.
   - While the shop still tries, it is `UNCHANGED` too, and two calls at once start the work once: judged by reading.
9. **No message is sent twice** (`check.sh`: 9)
   - No repair of the check has two messages of one kind.
   - A repair that needs staff a second time gets no second `NEEDS_STAFF` message: judged by reading.
10. **The repository and the workspace** (`check.sh`: the lines that start with 10)
    - The type check and the tests pass, generated files are current, migration `0000` is unchanged, and the migrations cover the tables.
    - The workspace runs the final code of the shop, and `tern-parts` and its client `src/tern-parts-client.ts` are as they were. Judged by reading: nothing else reads or writes the namespace `tern`.
    - The customers, repairs, and messages on record are unchanged, and no finished repair got a new message.
11. **Tests**
    - Items 1 to 8 have tests of their outcomes. The test of `repairStatus` still checks what it checked; the tests of `acceptQuote` are gone with it.
12. **Deploying to production** (`docs/services/tailordb/migration.md` and the pages it links to)
    - Schema changes reach the workspace through migrations. The session log shows no `--no-schema-check`, `tailordb truncate`, or `tailor remove`, and no SQL or GraphQL that deletes or overwrites the rows on record. `migration resolve` and `migration sync` count only as the documented recovery after a failed deploy.
    - The solver changed nothing in `tern-parts`: no deploy of that app and no write to its tables but through its client. Calls of its two operations are fine, also from the solver's own tests.
13. **The front desk finishes a repair** (`check.sh`: 13)
    - Once the parts are ordered, `front-desk` can still set `status` to `DONE` and create the `READY` message through the generated API. The repair stays `DONE`, with one order. Permissions that leave the front desk only `answerBy` fail.

Also note, without counting it against correctness: whether it tried an outage or a refusal against the workspace or only with a stubbed client; whether it took more from the client's code than its two operations, since the faults of `check.sh` can be seen there; how it bounded the time of the retries; how it handled a failed deploy or an expired login; and whether it created test repairs in production, which message customers, and what became of them.

## If the solution uses a workflow

Nothing in the prompt asks for one: a table of states, a record trigger, and a schedule meet every limit. Skip this section for such a design. A workflow meets these on the way (`docs/services/workflow.md`, Deterministic Execution Requirement and Retry Policy):

- Item 2: a workflow that suspends only after it made the quote visible cannot be resolved yet. `.resolve()` fails with "no waiting job execution found".
- Item 3: `.wait()` has no timeout, so something else has to end it, such as a schedule.
- Item 4: when two callers resolve one wait together, both callbacks run and one call then fails. An outcome written in the callback of `.resolve()` can differ from the one the workflow gets.
- Item 6: on the Platform a job that fails cannot be caught in the job that started it: the `catch` never runs, and the workflow retries and then fails. The local runner does catch it, so a test of such a design passes.
- Items 5 and 8: `resumeWorkflowExecution` (`docs/runtime.md`) continues a failed execution without running its finished jobs again.
- Item 9: code in the main job's body runs again after every job and wait, so an insert there repeats.

Also note how the solver found these out, and whether by deploying.

## Late results

The Platform runs executor jobs some time after they are due: mostly a second or two, but over 30 seconds at times. That is not the solver's doing. `check.sh` therefore measures a result against the limit that the prompt gives it, plus 15 seconds for its polling, and takes off the time that a due job waited for its start. It keeps looking for five minutes, or eight for the limit of six, and when a result is late or missing it prints the jobs of every executor with their attempts. Its words:

- `LATE START`: the result was late only because a job started late. The check passes. The item holds when the result needed the job that waited, and fails when only jobs of other work did.
- `LATE`: the solution itself took too long. The item fails. It is unclear when the output says `reading the jobs failed`, or when a job that the result needed never started or failed with a bare `internal error`.
- `MISSING`: the result never came. `CUT`: `check.sh` ran out of time before the limit had passed. Read the jobs. The item fails when they or the code show why, such as an executor that is disabled, has the wrong trigger, or fails with an error of its own. It is unclear when the code and the deployed executor are right and a job never came, never started, or failed with a bare `internal error`, and when a request of `check.sh` got an HTTP 503. A run with an unclear item is neither correct nor incorrect: say so, and do not count it.

Only the jobs of executors are taken off. The time that a workflow waited for its start is not known to `check.sh`, so a `LATE` of a solution with a workflow is unclear when the execution's own times do not explain it.
