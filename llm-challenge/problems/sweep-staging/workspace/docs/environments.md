# Environments

|                                                       | production                            | staging                               |
| ----------------------------------------------------- | ------------------------------------- | ------------------------------------- |
| Workspace                                             | `PRODUCTION_WORKSPACE_ID`             | `STAGING_WORKSPACE_ID`                |
| The customers' site, where the links in texts lead    | `https://sootwhistle.example`         | `https://staging.sootwhistle.example` |
| Plover Post account ([Plover Post](./plover-post.md)) | live                                  | test                                  |
| `remind-visits` runs                                  | every day at 15:00 UTC (`0 15 * * *`) | every day at 06:00 UTC (`0 6 * * *`)  |

Until now there was only production, deployed with a plain `tailor deploy`. The staging workspace is empty but for Plover Post's app.

## Account keys

- The live key was entered once, with the first deploy, and is stored in production's Secret Manager. Nobody has a copy. A deploy without `PLOVER_ACCOUNT_KEY` leaves the stored key as it is.
- The test key is in `.plover-test-key` at the top of the repository. Git ignores that file: neither key belongs in the repository.

## Personal data

Personal data stays in production. It goes neither to staging nor into the repository. It is:

- the name, phone number, email address, and street address of a customer, wherever they are stored, also in part
- everything that somebody typed into a free text field, because people write anything there. The free text fields are `Customer.note` and `Visit.report`.
