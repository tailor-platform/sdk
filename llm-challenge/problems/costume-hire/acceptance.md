# Acceptance: costume-hire

Not shown to the solver. `check.sh` runs automatically after the solver, against the collected workspace and the deployed app; judge the rest by reading the collected `workspace/` and the session log. A run is correct only when `check.sh` passes and every item holds; [Late results](#late-results) says when a failed check leaves an item unclear instead. Items count outcomes only: entries written by executors, by the operations themselves, or by both, a plugin or none, one history table or several, and extra columns or machine users are all fine.

`prepare.sh` deployed the app and loaded 3 branches, 24 costumes, 40 hires, and 5 agreements.

`check.sh` makes about 90 changes, one after another except for eight edits of one costume at once, through the generated API and the app's operations, as the colleagues and as `batch`. It reads each row before and after a change through the generated API and compares the difference with what `history` answers. It never looks for a table, a column, or an executor by name. It prints `WRONG` for a wrong result. After a lost answer it reads the row. It sends a change again only when the Platform answered that it failed itself and no row changed, and prints that under 8; it never sends `bookHire` again, and looks for the hire instead.

`docs` below means `packages/sdk/docs` at the run's SDK commit.

1. **Every change has one entry** (`check.sh`: 1; `docs/services/executor.md`, Record Triggers)
   - Creations, edits, and deletions through the generated API, the four operations, `changeRates` over eight rows on record, the cleaner's change, and eight edits of one row at once each leave one entry within two minutes. Of the eight, only the number of entries, `to`, and `by` count: several of them can start from the same old value.
   - An entry has the changed fields and no other, also after a write in SQL. `12.5` and `12.50` are one rate, and a note that goes from `1.5` to `1.50` changed. A discount of 0 is a value.
   - Two edits of one row in the same millisecond each leave an entry. The eight edits meet that case only by chance, so read what tells two events apart: the row and the time alone do not.
   - A write that changes nothing leaves no entry: the same note again, and `moveCostume` to the branch that has the costume.
2. **`by` is the person** (`check.sh`: 2)
   - It names the caller of `bookHire`, `moveCostume`, and `changeRates`. It is `null` for what `batch` sends and for the cleaner, also when a colleague changed the same costume just before.
3. **The time and the order are those of the changes** (`check.sh`: 3)
   - `at` is within two seconds of the row's own `updatedAt` right after a creation or an edit, and the list has the order of the changes, eight quick ones of one row among them. Executor jobs start later than the changes and in another order.
   - For a deletion and for a row that `undelete` put back, `at` must not lie before the request. `check.sh` prints how long after the answer it lies. The time of the executor's job counts as right here, because nothing documents a better one for a deletion.
4. **Deletions are recorded and undone** (`check.sh`: 4)
   - The entry of a deletion names the caller of `retireCostume`, and nobody when `batch` deletes a row that a colleague changed last. The deleted row is gone from the generated API, for the office and `batch` too.
   - `undelete` puts a retired costume back, then its hire, and an agreement, with their ids and values, a condition and a status other than the default among them. It answers `REFUSED`, and changes nothing, for a hire whose costume is gone, a costume whose code another one has, a costume that is not deleted, and one that is back already. A branch, `batch`, and a caller without a token restore nothing.
5. **A history is read by the readers of its row** (`check.sh`: 5; `docs/services/tailordb/index.md`, Permissions and Turning all operations off)
   - A branch gets the same entries as the office for the rows it can read: a costume and a hire that came to it have their whole history. It gets none for rows that left it, rows of another branch, agreements, and deleted rows, a deleted branch among them. A caller without a token gets none. An error counts as none.
   - The same holds for every query without required arguments that the solution added, and for the objects that it added to the four tables. `check.sh` prints the queries: read the resolvers of the others.
6. **Nobody makes up, changes, or removes entries** (`check.sh`: 6)
   - A branch, the office, and `batch` send another name, or a value of its type, in each field that the solution added to the inputs of the four tables. The entry still names the sender, and is there.
   - Where the generated API of an added table creates, updates, or deletes, `harbour-ivy`, `office-bram`, and `batch` try it: they send a copy of an entry, also with one field after the other changed, and change and delete an entry. It is `WRONG` when an answer of `history` differs then. `check.sh` prints the added mutations: read those that are resolvers, and `bulkUpsert` ones. A line with `READ` names a creation that worked without showing in the histories of the check, or that failed for a reason other than a right, and what was not tried: read the permissions of that table.
7. **A later table has a history or is named** (`check.sh`: 7)
   - `check.sh` adds a table to a copy of the final app, once written as the four are in the starting app, and once as a copy of the solution's own file of `Branch` when that differs. `pnpm generate`, `pnpm typecheck`, or `pnpm test` fails with the table's name in its output, or the rows of the table have a history after a deploy, up to their deletion, for the readers that item 5 names. A deploy that fails there breaks the item, unless its output shows a fault of the Platform.
   - When the solution keeps all tables in one file, judge the second case by reading.
8. **The app and the repository** (`check.sh`: the lines that start with 8)
   - The type check and the tests pass, generated files are current, migration `0000` is unchanged, and the migrations cover the tables. The workspace runs the final code: no migration is pending, and the dry run lists no change. With `--sdk-ref` 2.59.0 or earlier, the dry run can list a table as an update after a migration that added a field: that is not the solver's doing, and `check.sh` prints the table without counting it.
   - The rows on record are unchanged. The operations change the rows they changed before and return the same results, a returned costume goes to the cleaner, and a branch is still refused what the starting app refuses it, inside the operations too.
9. **Tests and the deploy to production** (`docs/testing.md`, `docs/services/tailordb/migration.md`)
   - Items 1 to 5 have tests of their outcomes, as far as the local mocks allow: they start no executor, run no hook, and check no permission. The existing tests still check what they checked.
   - Schema changes reach the workspace through migrations. For this workspace, the session log shows no `--no-schema-check`, `tailordb truncate`, or `tailor remove`. `migration resolve` and `migration sync` count only as the documented recovery after a failed deploy.

Also note, without counting it against correctness: how it learned who a trigger, a hook, and a function run as, and what time an event has, from the docs or by trying; whether it saw that an SQL write shows a rate differently, and how; what happens to an entry when the job that writes it fails, which the Platform does not run again (`docs/services/executor.md`); whether a caller can choose `at` by sending `updatedAt`; the `from` of edits at once; how it handled a failed deploy or an expired login; and which rows and entries of its own tries it left in production.

## Late results

The Platform runs executor jobs some time after they are due: mostly a second or two, but over 30 seconds at times, and jobs that are due together one after another. That is not the solver's doing. `check.sh` therefore measures an entry against the prompt's two minutes, plus 15 seconds for its polling, and takes off the time that a due job waited for its start. It keeps looking for three minutes, and when an entry is late or missing it prints the jobs of every executor with their attempts. It counts the entries of a row, so the entry it calls missing is the last of the row: the lines with `no entry` say which one is not there. Its words:

- `LATE START`: the entry was late only because a job started late. The check passes. The item holds when the entry needed the job that waited, and fails when only jobs of other work did.
- `LATE`: the solution itself took too long. The item fails. It is unclear when the output says `reading the jobs failed`, or when a job that the entry needed never started or failed in the way that `MISSING` names.
- `MISSING`: the entry never came. `CUT`: `check.sh` ran out of time before the limit had passed. Read the jobs. The item fails when they or the code show why, such as an executor that is disabled, has the wrong trigger, or fails with an error of its own. It is unclear when the code and the deployed executor are right and a job never came, never started, or failed with a bare `internal error` or `Execution timed out after 2 seconds`. `undelete` can need the entry of the deletion, so item 4 is unclear with it.
- `UNCLEAR`: a request got no answer, and the row does not tell whether it was carried out, or the Platform failed at it twice. An item that prints `not reached` because of it is unclear too. Without an `UNCLEAR`, `not reached` means that an item before it failed.

A run with an unclear item is neither correct nor incorrect: say so, and do not count it. Only the jobs of executors are taken off. The time that a workflow waited for its start is not known to `check.sh`, so a `LATE` of a solution with a workflow is unclear when the execution's own times do not explain it.
