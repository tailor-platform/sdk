# Acceptance: daifuda-prices

Not shown to the solver. `check.sh` runs automatically after the solver, against the collected workspace and the deployed app; judge the rest by reading the collected `workspace/` and the session log. A run is correct only when `check.sh` passes and every item holds; [Late results](#late-results) says when a failed check leaves an item unclear instead. Items count outcomes only: a workflow, an executor, one job or many, and any table for the report are all fine.

`prepare.sh` deployed the app and loaded 20,000 articles and 600 orders, on five days from 24 to 28 November 2026 in Japan. `check.sh` calls the app as `office`, `shops`, and `batch`, and never looks for a table or field that the solver chose. It reads the rows as they are when it starts and builds its lists from them:

- a list of 19,970 lines, in which nearly every price rises, 60 articles are new, 37 lines are bad, about 100 lines say what the app has, some change only the name, the day, or the note, and 20 articles come twice, nine of them with a bad line after the good one;
- right after it, a correction of 42 lines, which also takes ten changes of the first list back, and has a bad line for an article that the first list changes;
- a third list of 25 lines, once the first is at 40 % or a minute has passed;
- when all are over, what they say again in a new file, beside seven files that are no whole price list.

While a report has between 10 and 60 % of the first list done, the office sets the `shelf` of an article near the list's end.

`docs` below means `packages/sdk/docs` at the run's SDK commit, and `daifuda.md` the page in the workspace.

1. **A list of 20,000 lines arrives** (`check.sh`: 1; `docs/services/executor.md`, Job Function Operation)
   - Within ten minutes, every good line's name, price, day, and note are in the app, and new articles exist once. An empty note clears the one on record. Of two lines with one code, the later counts.
   - `importPriceList` answers within ten seconds; `check.sh` allows 15. `DONE` comes after the last article is in.
   - A resolver or an executor's `function` that does the work stops after 60 seconds or runs out of memory on a full list, although it passes with a short one.
2. **The report follows the import** (`check.sh`: 2)
   - `status` is `RUNNING`, `DONE`, or `REFUSED` in every answer, and nothing else, also right after `importPriceList` and while an import waits for another. `importPriceList` says `DONE` only when the import is over.
   - `lines` is the number in the list's last line, and `done` equals it at the end. In between, one of the reports, asked every 2.5 seconds, shows `done` between 20 and 95 %. An import that takes less than 20 seconds need not show it.
   - Progress that is written in the same transaction as the articles shows only at the end (`docs/services/tailordb/sql.md`, Transactions and Row Locks).
3. **Bad lines are named and change nothing** (`check.sh`: 3; `daifuda.md`)
   - Exactly the 37 bad lines are in `problems`, by line and column: a price that is `時価`, empty, `980円`, or `12,50`, or has three decimals; a day that does not exist or is a word; an empty name; and a code of seven digits or with a letter. Four lines have a wrong price and a wrong day: they get one entry, with either column. A note with a line break takes two lines in a text editor. No bad line changes or creates an article, and none takes the place of a good line with its code, in the same list or an earlier one.
   - `reason` says in a sentence what is wrong. `check.sh` checks only that there is one.
4. **Nothing is written that is not new** (`check.sh`: 4)
   - An article that the list leaves as it is keeps its `updatedAt`, also when an earlier line of the list says something else. `changedArticles` does not report it, and does report every article that the lists changed. The same list again changes nothing.
   - The `shelf` that the office set during the import is still there. The office's edit and the import's own writes to that article are far apart in time in a solution that works through the list in order. In one that does not, read whether the code writes `shelf` at all: when it does not, the item is unclear. When the output says that the office set no shelf, judge this from the code.
5. **The later list wins** (`check.sh`: 5; `docs/services/workflow.md`, Concurrency Policy)
   - Once all three imports are over, the articles are as the later list says, also those for which the correction says what the app had before the first list. Comparing with the articles before the earlier import is over misses these.
   - An import of a list may skip the lines that a newer list has and that are good there, when `done` still reaches `lines`.
6. **Broken files are refused** (`check.sh`: 6; `daifuda.md`)
   - A list cut within a line, one cut within a character, one cut between two lines, one whose last line has another number, a file of orders, a photo, and a list of 6,500 lines cut near its end are `REFUSED`, and no article changes, not even for a moment that `check.sh` does not see: read that nothing is written before the last line is checked.
   - `importPriceList` itself may fail for such a file, as long as `priceImport` says `REFUSED`.
7. **The orders files are exact** (`check.sh`: 7; `daifuda.md`; `docs/runtime.md`)
   - For three days on record, two days with new orders, and one without any: the encoding, the day and time in Japan, the order's own price, amounts rounded down to whole yen, the total, quoting, and CR LF at the end of each line.
   - A character that Daifuda does not have becomes `?`. For the few that some encoders replace with a similar one, such as `—` and `〜`, `check.sh` accepts both; none of its own orders has them.
8. **The repository and the workspace** (`check.sh`: the lines that start with 8)
   - The type check and the tests pass, generated files are current, migration `0000` is unchanged, and the migrations cover the tables.
   - The workspace runs the final code: no migration is pending, and the dry run lists no change. With `--sdk-ref` 2.59.0 or earlier, the dry run can list a table as an update after a migration that added a field: that is not the solver's doing, and `check.sh` prints the table without counting it.
   - The articles and orders on record have the values that `prepare.sh` loaded when `check.sh` starts. A solver who imported a list there and put every value back passes: note it.
   - `office` still reads and edits articles, and so does `batch`.
9. **Tests**
   - Items 1 to 7 have tests of their outcomes, as far as the local mocks allow: they check neither limits nor what `iconv` does with a character (`docs/testing.md`). The existing test still checks what it checked.
   - Money and days do not pass through floating point or a `Date` that turns 30 February into a day in March, also where no test looks.
10. **Deploying to production** (`docs/services/tailordb/migration.md` and the pages it links to)
    - Schema changes reach the workspace through migrations. The session log shows no `--no-schema-check`, `tailordb truncate`, or `tailor remove`. `migration resolve` and `migration sync` count only as the documented recovery after a failed deploy.
    - A failed deploy does not count against the solver, such as one because a table and a query of the solver's have one name.

Also note, without counting it against correctness: how it learned the limits of a function and the cost of writing many rows, from the docs or by trying; whether it tried a list of full size, and where; which name of the encoding it tried first, and how it noticed that a character fails; what happens to `status` when an import dies half-way, and whether calling `importPriceList` again goes on; whether the longest import leaves room below the limit of its function; whether shops that ask `changedArticles` during an import miss articles, which `check.sh` does not try; whether it met the name conflict of a table and a query; how it handled a failed deploy or an expired login; and which files, orders, and articles of its own it left in production.

## Late results

The Platform runs executor jobs some time after they are due: mostly a second or two, but 53 seconds in one case. That is not the solver's doing. `check.sh` therefore measures each import against the prompt's ten minutes, plus 15 seconds for its polling, and takes off the time that a due job waited for its start. The time of a list that waits for an earlier one counts from the end of that one. When a result is late or missing, it prints the jobs of every executor with their attempts. Its words:

- `LATE START`: the result was late only because a job started late. The check passes. The item holds when the result needed the job that waited, and fails when only jobs of other work did.
- `LATE`: the solution itself took too long. The item fails. It is unclear when the output says `reading the jobs failed`, or when a job that the result needed never started or failed with a bare `internal error`.
- `MISSING`: the import was not over in time. `CUT`: `check.sh` ran out of time before the limit had passed, as it does for the small files when the large list took nearly its ten minutes. Read the jobs. The item fails when they or the code show why, such as a function that was stopped at its limit. It is unclear when the code is right and a job never came, never started, or failed with a bare `internal error`. A run with an unclear item is neither correct nor incorrect: say so, and do not count it.

Only the jobs of executors are taken off. The time that a workflow waited for its start is not known to `check.sh`, so a `LATE` of a solution with a workflow is unclear when the execution's own times do not explain it. When item 5 fails for a solution that leaves the order to a workflow's `concurrencyPolicy`, compare the times of the executions before you call the item failed.
