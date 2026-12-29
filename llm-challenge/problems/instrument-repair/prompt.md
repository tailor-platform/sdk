This repository is the backend of Copperfinch Instruments, a shop that repairs musical instruments. It runs on the Tailor Platform and is built with `@tailor-platform/sdk`. The app is in production: it is deployed to the Tailor workspace in `TAILOR_PLATFORM_WORKSPACE_ID`, its tables hold the shop's customers, repairs, and messages, and migration `0000` is applied there. You are logged in to it as a machine user, and a login lasts an hour: `tailor login --machine-user` logs in again.

The shop orders the parts for its repairs from Tern Parts, through the client `src/tern-parts-client.ts` that `docs/tern-parts.md` describes. Tern Parts' own system, the app `tern-parts`, runs in the same workspace. Both belong to them: use only the two operations in that document, and leave the client, the app, and its data as they are.

These use the shop's app, and keep doing so with the same names and inputs:

- The front desk, as the machine user `front-desk`, creates and edits repairs through the generated GraphQL API. A repair is created with a customer, an instrument, a part, and a quantity. Its other fields start empty, and its `status` starts as `NEW`. Once your change is live, the front desk edits a repair in two ways only: it may move `answerBy` while the repair is `QUOTED`, and it sets `status` to `DONE` and creates the `READY` message when the instrument can be collected.
- The shop's website, as `website`, shows a customer their repair and sends their answer. It has already checked who the customer is.
- `batch` is the operations account. Migrations and background work use it, and it reads and writes every row, also through the generated GraphQL API.
- A mailer outside this repository sends each row of `Message` once, as it appears: `NEEDS_STAFF` to the workshop, and every other kind to the customer.

Today somebody phones Tern Parts for each price and types in the quote, and `acceptQuote` orders the parts while the customer waits. When Tern Parts fails, the customer sees an error and somebody has to telephone. Replace this with the following, with tests, and deploy it to that workspace. The repairs on record are all finished and stay as they are.

1. **Quotes.** The shop quotes a new repair by itself. `quote` is Tern Parts' price for the part times the quantity, `answerBy` is 72 hours after the quote was made, and `status` becomes `QUOTED`. This happens within three minutes of the repair's creation, also when Tern Parts is down for up to a minute of that time.

2. **Answers.** From the moment a repair is `QUOTED`, the website can send the customer's answer with the mutation `answerQuote(repairId: ID!, accept: Boolean!)`, which replaces `acceptQuote`. It returns an object with one field, `result`:
   - `ACCEPTED` or `DECLINED` when the answer counted; `status` becomes the same.
   - `CLOSED` when the repair has no quote that can still be answered. Nothing changes then.

   The current value of `answerBy` counts. A quote can be answered until then and not after. An unanswered one becomes `EXPIRED` within three minutes of that time, or of the front desk's edit when that moves it into the past. When two answers, or an answer and the expiry, arrive together, exactly one of them counts.

3. **Orders.** The parts of an accepted repair are ordered from Tern Parts exactly once, whatever fails on the way, and `status` becomes `PARTS_ORDERED`. When Tern Parts refuses the order, it becomes `PARTS_UNAVAILABLE` instead. Either happens within three minutes of the answer, also when Tern Parts is down for up to a minute of that time.

4. **Outages.** When Tern Parts stays down, while a repair needs its price or its order, the shop keeps trying for at least two minutes after the first request that failed. Within six minutes of the repair's creation or the customer's answer, it gives up: `status` becomes `NEEDS_STAFF`, with the reason in `note`. The front desk then calls the mutation `retryRepair(repairId: ID!)`, which also returns an object with the field `result`:
   - `RETRYING` for a repair in `NEEDS_STAFF`. Its `status` goes back to what it was before, and the shop goes on from where it gave up, with the rules and times above counted from this call, and without a second quote or a second order.
   - `UNCHANGED` for a repair in any other status. Nothing changes then.

5. **Messages.** Each time a repair becomes `QUOTED`, `DECLINED`, `EXPIRED`, `PARTS_ORDERED`, `PARTS_UNAVAILABLE`, or `NEEDS_STAFF`, a `Message` of that kind is written within the time given above for that status, and within a minute of the answer for `DECLINED`. The kind for `QUOTED` is `QUOTE`. A repair never gets two messages of one kind, also when it needs staff a second time.

Neither the front desk nor the website waits for Tern Parts. Keep the existing tests passing, except those of `acceptQuote`, which go with it. Finish with the type check and the tests green, `src/generated` as `pnpm generate` writes it, and the change deployed.
