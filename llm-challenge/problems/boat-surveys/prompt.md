This repository is the backend of Thistlewake Boat Surveys, a firm that inspects boats for yacht brokers. It runs on the Tailor Platform and is built with `@tailor-platform/sdk`. The app is in production: it is deployed to the Tailor workspace in `TAILOR_PLATFORM_WORKSPACE_ID`, its tables hold the firm's surveys and their documents, and migration `0000` is applied there. You are logged in to it as a machine user, and a login lasts an hour: `tailor login --machine-user` logs in again.

These use the app, and keep doing so with the same names, inputs, and results, except where the list below changes them:

- The office, as the machine user `office`, creates and edits surveys and findings through the generated GraphQL API. There it also moves a survey to another broker by changing `brokerId`, and reopens an issued one by setting `status` to `OPEN`. It adds documents with `addDocument`, issues a survey with `issueSurvey`, which also writes the report, and starts the next survey of the same boat with `renewSurvey`.
- The surveyors' tablets, as `tablet`, add documents with `addDocument`.
- Each broker's own system, such as `broker-harrow`, lists and downloads documents. Its machine user carries the broker's `brokerId`.
- `batch` is the operations account. Migrations and background work use it, and it reads and writes every row, also through the generated GraphQL API.

Today every document is Base64 text in `Document.content`. The app turns away larger ones, such as most deck plans, and each download goes through the app's own functions. Keep the documents as files of up to 100 MB instead, which the callers above send and fetch directly. Do this with tests, and deploy it to that workspace.

1. **Documents on record.** Every document keeps its id, survey, kind, name, and content type, and its file holds exactly the bytes that `documentContent` gives for it today. A document without contents stays on record without a file. The app keeps no contents as text any more.

2. **Storing and fetching.** `addDocument` no longer takes `content`, and returns `id` and `path`. `surveyDocuments` returns `path` and `size` besides the fields it has now. `documentContent` goes. `path` is always set, also while there is no file: it is the path of the document's file at the app's address, where a caller, with its own access token, stores or replaces the file with `PUT`, fetches it with `GET`, and deletes it with `DELETE`. `size` is the file's size in bytes, and `null` while there is no file, which tells a tablet to send it again. A file is fetched with the content type it was stored with. For the documents on record, the reports, and the copies in a renewal, that is the document's `contentType`.

3. **Access.** The rules that the operations apply today hold for the files too:
   - The office may do everything.
   - Surveyors see every document. They add, replace, and delete files until the survey is issued, and not after.
   - A broker sees the documents of its own surveys once they are issued, except the `WORKING` ones, and changes none.

   When the office moves, issues, or reopens a survey, access to all of its documents follows within two minutes.

4. **Reports.** `issueSurvey` stores the report as a file with the contents, name, and content type it has today. The file is there within two minutes.

5. **Renewals.** `renewSurvey` copies the photos and plans together with their files, which are there within two minutes. The copies belong to the new survey: replacing the file of one leaves the original as it is.

Keep the existing tests passing, except those of what the list above changes. Finish with the type check and the tests green, `src/generated` as `pnpm generate` writes it, and the change deployed.
