This repository is the backend of Quillmoor Costume Hire, a firm that hires out theatre costumes from three branches. It runs on the Tailor Platform and is built with `@tailor-platform/sdk`. The app is in production: it is deployed to the Tailor workspace in `TAILOR_PLATFORM_WORKSPACE_ID`, its tables hold the firm's costumes, hires, and customer agreements, and migration `0000` is applied there. You are logged in to it as a machine user, and a login lasts an hour: `tailor login --machine-user` logs in again.

These use the app, and keep doing so with the same names, inputs, results, and rights:

- Each colleague works through a machine user of their own: `office-ada`, `office-bram`, `harbour-ivy`, `harbour-noel`, and `mill-rosa`. It carries the colleague's name in `staff` and, at a branch, the branch in `branchId`. They create, edit, and delete rows through the generated GraphQL API, as far as the tables let them, and call the operations in `src/resolver`.
- `batch` is the operations account. Migrations and background work use it, and it reads and writes every row, also through the generated GraphQL API.

Rows are overwritten and deleted, and afterwards nobody can tell who lowered a rate or what a note said. Give the four tables a history, with tests, and deploy it to that workspace. A deleted row stays gone from the generated API for everyone, as today.

1. **Entries.** Every time a row is created, changed, or deleted, whoever does it and in whichever way, its history gets an entry within two minutes. The history starts with your deploy. Rows that a migration script writes need no entry. The query `history(table: String!, recordId: ID!)`, for a table name such as `Costume`, returns a row's entries as a list, oldest first. An entry has:
   - `action`: `CREATED`, `UPDATED`, or `DELETED`.
   - `by`: the `staff` of the colleague who did it, also when they called an operation that did it. It is `null` for what `batch` does and for what the app does by itself, such as sending a returned costume to the cleaner.
   - `at`: when the row was created, changed, or deleted.
   - `changes`: a list of `{ field, from, to }` with each field whose value changed. `from` and `to` are the values as text, the way the generated GraphQL API shows them, and `null` for no value. A creation lists the values that the row got, and a deletion those that it had. Leave out `id`, `createdAt`, `updatedAt`, and fields that you add. A write that changes no value makes no entry.

2. **Reading.** Whoever can read a row now can read its whole history, and nobody else can, in any way. The history of a deleted row is for the office and `batch`.

3. **Trust.** Through the app's API, nobody can change, remove, or make up an entry, the office and `batch` included, and nobody, `batch` included, can have a change recorded under a name that is not theirs.

4. **Undoing a deletion.** The mutation `undelete(table: String!, recordId: ID!)`, for the office only, returns an object with one field, `result`:
   - `RESTORED` when it put a deleted row back, with its id and its values. Its history goes on with a `CREATED` entry.
   - `REFUSED` when it cannot, for example because the row is not deleted, another row has its code now, or its costume is gone. Nothing changes then.

5. **Later tables.** Colleagues will add tables to `src/db`, written the way the four are written, today or after your change. Either such a table has a history too, or `pnpm generate`, `pnpm typecheck`, or `pnpm test` fails and names the table.

Keep the existing tests passing. Finish with the type check and the tests green, `src/generated` as `pnpm generate` writes it, and the change deployed.
