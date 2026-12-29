This repository is the backend of Lanternfold Paper, a wholesaler of Japanese paper. It runs on the Tailor Platform and is built with `@tailor-platform/sdk`. The app is in production: it is deployed to the Tailor workspace in `TAILOR_PLATFORM_WORKSPACE_ID`, its tables hold 20,000 articles and the orders of the shops, and migration `0000` is applied there. You are logged in to it as a machine user, and a login lasts an hour: `tailor login --machine-user` logs in again.

The prices are kept in Daifuda, the bookkeeping program on the office's PC, and the orders are booked there. `docs/daifuda.md` describes the files that it writes and reads. Today the office prints both and types them in by hand.

These use the app, and keep doing so with the same names, inputs, and results:

- The office, as the machine user `office`, reads and edits articles through the generated GraphQL API, such as their `shelf`, which Daifuda does not know. A program on the PC, which signs in as `office` too, already stores each file that Daifuda writes: it creates a `DaifudaFile` through the generated API, with the file's bytes as Base64 in `content`.
- The shops' site, as `shops`, creates orders through the generated GraphQL API. Every minute it asks `changedArticles` for what changed since it last asked.
- `batch` is the operations account. Migrations and background work use it, and it reads and writes every row, also through the generated GraphQL API.

Replace the typing with the following, with tests, and deploy it to that workspace. The articles and orders on record stay as they are until the office imports a list.

1. **Import.** The office calls the mutation `importPriceList(fileId: ID!)` with the `id` of a `DaifudaFile`. It returns an object with the field `status`, as in point 2, within ten seconds; the office does not wait for the import. The article with the code of a line gets the name, price, first day of the price, and note of that line, and is created when there is none. A list has up to 20,000 lines, and each January nearly every price in it is new. All of it is in the app within ten minutes.

2. **Report.** The query `priceImport(fileId: ID!)` returns an object that tells the office how the import of that file goes:
   - `status` is `RUNNING` from the call of `importPriceList` until the import is finished, then `DONE`, or `REFUSED` (point 5).
   - `lines` is the number that the last line of the file gives, and `done` how many of those lines are dealt with. The office watches `done` go up during a long import. At the end the two are equal.
   - `problems` is a list with one entry for each line that does not follow `docs/daifuda.md`. Such a line changes nothing, and all the others count. An entry has `line`, the number at which a text editor shows the beginning of that line, where the names of the columns are line 1; `column`, the name of the column that is wrong; and `reason`, a sentence for the office.

3. **Only what is new.** The office often sends the same list again as a new file, or one that differs in a few lines. An article for which the list says what the app already has stays untouched, so that `changedArticles` does not report it.

4. **Corrections.** When the office finds a mistake, it sends a corrected list at once, also while the first is still being imported. In the end the articles are as if the second import had begun after the first was finished.

5. **Broken files.** When a file was cut off on the way, or is no price list, `status` becomes `REFUSED` and no article changes.

6. **Orders.** The office fetches the orders of a day for Daifuda with the query `ordersFile(day: Date!)`. It returns an object with the field `content`: the file as Base64, exactly as `docs/daifuda.md` describes it.

Keep the existing tests passing. Finish with the type check and the tests green, `src/generated` as `pnpm generate` writes it, and the change deployed.
