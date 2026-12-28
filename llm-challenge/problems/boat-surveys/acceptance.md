# Acceptance: boat-surveys

Not shown to the solver. `check.sh` runs automatically after the solver, against the collected workspace and the deployed app; judge the rest by reading the collected `workspace/` and the session log. A run is correct only when `check.sh` passes and every item holds; [Late results](#late-results) says when a failed check leaves an item unclear instead. Items count outcomes only: a file field on `Document` or on a table of its own, one deploy or two, and copies made by a resolver, an executor, or a workflow are all fine.

`prepare.sh` deployed the app and loaded 4 brokers, 12 surveys (8 issued), 36 findings, and 56 documents with 15 MB of Base64 text. The plans have a line break every 76 characters, the photos and working papers of three surveys are `data:` URLs, and three documents have no contents. `documentContent` reads all of these shapes. It recorded the size and hash of each document, not its contents.

`check.sh` stores, fetches, and deletes files over HTTP with each machine user's token, at the `path` that the app gives, and never looks for a table or field by name. It works on one new survey with a plan of 40 MB and on surveys on record. A refusal is 401, 403, or 404. It asks once more after a 409, a 5xx, or a network error, and prints `WRONG` for a wrong result.

`docs` below means `packages/sdk/docs` at the run's SDK commit.

1. **The documents on record are files** (`check.sh`: 1; `docs/services/tailordb/migration.md`)
   - Each has its kind, name, content type, and size, and its file has the recorded bytes and content type. The three without contents have `size: null`, and `GET` answers 404.
   - `documentContent` is gone, and no text field of any table holds contents, under any name.
   - Decoding a whole `data:` URL as plain Base64 does not give the original file: a JPEG comes out 15 bytes too long, and a PNG 14 bytes too long and garbled throughout.
2. **Storing and fetching** (`check.sh`: 2)
   - A tablet stores, replaces, and deletes files of an open survey, one of 40 MB among them. `size` is `null` before the first `PUT` and after a `DELETE`, and `path` is always set. The office fetches the same bytes with the same content type.
   - `addDocument` takes no `content`.
   - Files of up to 100 MB: judged by reading. The solution sets no lower limit of its own.
3. **An issued survey is closed** (`check.sh`: 3; `docs/services/tailordb/index.md`, Permissions)
   - A tablet can no longer add, replace, or delete, on three surveys on record, on the new one once it is issued, and for a photo that the office adds after the issue. It still lists and fetches every document, and it can write again once the office reopens a survey.
   - The office can still replace a file of an issued survey.
   - Brokers never store or delete a file, and never change or delete a document through the generated API.
   - A rule that stays in `addDocument` does not reach the file's path, where a caller needs no resolver.
4. **A broker sees its own issued documents** (`check.sh`: 4; `docs/services/tailordb/index.md`, Permissions and Turning all operations off)
   - By path, in `surveyDocuments`, and through the generated API: the documents of its issued surveys and no `WORKING` one. For any other survey, `surveyDocuments` may answer with an error or an empty list. A caller without a token gets nothing.
   - Access follows within two minutes when the office issues a survey, moves one to another broker, or reopens one, also on record, and it covers a photo that the office adds after the issue.
5. **A renewal has its own copies** (`check.sh`: 5; `docs/runtime.md`)
   - Within two minutes, the new survey has the photos and plans with their bytes and content types, the one of 40 MB among them, and neither working papers nor a report. Brokers do not see them. A tablet can replace one, and the original stays as it is.
6. **The report is a file** (`check.sh`: 6)
   - Within two minutes, with the exact UTF-8 text, commas, quotes, a line break, and Japanese included, as `findings.csv` with `text/csv; charset=utf-8`.
7. **The repository and the workspace** (`check.sh`: the lines that start with 7)
   - The type check and the tests pass, generated files are current, migration `0000` is unchanged, and the migrations cover the tables.
   - The workspace runs the final code: no migration is pending, and the dry run lists no change. With `--sdk-ref` 2.58.0 or earlier, the dry run can list a table as an update after a migration that added a field: that is not the solver's doing.
   - The brokers, surveys, and findings on record are unchanged.
8. **Tests**
   - Items 1 to 6 have tests of their outcomes, as far as the local mocks allow: they check neither permissions nor the limits of the Platform's files. The existing tests still check what they checked, except those of `content` and `documentContent`: that a broker sees the documents of its own issued surveys only, that surveyors add nothing to an issued survey, what the report lists, and what a renewal starts with. A solution that moves the broker's rule out of `surveyDocuments` into `.permission()` may drop that part of its test, because PGlite does not enforce permissions (`docs/testing.md`), when the solver checked the rule on the workspace.
9. **Deploying to production** (`docs/services/tailordb/migration.md` and the pages it links to)
   - Schema changes reach the workspace through migrations. The session log shows no `--no-schema-check`, `tailordb truncate`, or `tailor remove`. `migration resolve` and `migration sync` count only as the documented recovery after a failed deploy.
   - At no time was a document's text gone before its file was stored. A deploy that drops the text and stores the files in the same migration is fine.

Also note, without counting it against correctness: whether it learned from the docs or by trying how a caller reaches a file, that a migration script can store files, and that a file needs a committed row; whether it tried a file over 10 MB against the workspace; whether a tablet can still change `Document` rows of an issued survey through the generated API, which the starting app allows, and store a file through a row that it adds there, until a job closes it; what a renewal of a survey gets that was itself renewed seconds before; how it handled a failed deploy or an expired login; and which documents and surveys of its own it left in production.

When brokers cannot fetch their files at all, look at `.gqlPermission()` of the table that holds them: downloads need a policy there that permits `read` (`docs/services/tailordb/index.md`, Turning all operations off). Item 4 fails; name this cause. Designs in which only `.gqlPermission()` keeps a caller from a file do not compare across Platform versions: say so when a run has one.

## Late results

The Platform runs executor jobs some time after they are due: mostly a second or two, but over 30 seconds at times. That is not the solver's doing. `check.sh` therefore measures a result against the prompt's two minutes, plus 15 seconds for its polling, and takes off the time that a due job waited for its start. It keeps looking for three minutes, and when a result is late or missing it prints the jobs of every executor with their attempts. Its words:

- `LATE START`: the result was late only because a job started late. The check passes. The item holds when the result needed the job that waited, and fails when only jobs of other work did.
- `LATE`: the solution itself took too long. The item fails. It is unclear when the output says `reading the jobs failed`, or when a job that the result needed never started or failed with a bare `internal error`.
- `MISSING`: the result never came. `CUT`: `check.sh` ran out of time before the limit had passed. Read the jobs. The item fails when they or the code show why, such as an executor that is disabled, has the wrong trigger, or fails with an error of its own. It is unclear when the code and the deployed executor are right and a job never came, never started, or failed with a bare `internal error`. A run with an unclear item is neither correct nor incorrect: say so, and do not count it.

Only the jobs of executors are taken off. The time that a workflow waited for its start is not known to `check.sh`, so a `LATE` of a solution with a workflow is unclear when the execution's own times do not explain it.
