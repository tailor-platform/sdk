This repository is the backend of Kumo Studios, a booking service that fitness studios share. It runs on the Tailor Platform and is built with `@tailor-platform/sdk`. The app is in production: it is deployed to the Tailor workspace in `TAILOR_PLATFORM_WORKSPACE_ID`, its tables hold the studios' members, instructors, lessons, bookings, and payments, and migration `0000` is applied there. Two small studios, Alder Studio and Birch Studio, use it, and so does Cedar Fitness, a chain with about 200,000 members and about 300,000 bookings a month. You are logged in to it as a machine user, and a login lasts an hour: `tailor login --machine-user` logs in again.

The app's machine users stay as they are. `batch` is the operations account: migrations, background jobs, and support staff use it to read and write every row of every studio, also through the generated GraphQL API, and it keeps that access. The others stand in for real people in the QA team's tests of the deployed app: `alder-manager`, `alder-member-1` to `alder-member-4`, `birch-manager`, `birch-member`, and `cedar-manager` act as a manager or a member of their studio, and each has a member row with its own id.

The screens use the generated GraphQL API. Members read lessons, instructors, their bookings, and their payments through it. Managers read their studio's members, bookings, payments, and instructors with their hourly rates through it, and create and edit their studio's lessons and instructors through it. Support staff create members through it as `batch`. Those reads and writes keep working, with the same inputs, for whoever may still make them; the one exception is that the instructor screen now sends hourly rates only through `setInstructorRate` (below). The existing resolvers keep their names and shapes.

Implement the following, with tests, and deploy it to that workspace. The studios' data there must survive the change.

1. **Studios see only their own data.** A member reads their own studio's lessons and the names of its instructors, and only their own profile, bookings, and payments. A manager reads everything of their own studio. Operators (role `ADMIN`) read everything. Nothing can be read without logging in. An instructor's hourly rate is seen only by managers of the instructor's studio and by operators, and managers set it with:

   ```graphql
   setInstructorRate(instructorId: ID!, hourlyRate: Decimal!): InstructorRate!
   type InstructorRate { instructorId: ID!, hourlyRate: Decimal! }
   ```

   Members change bookings only through the resolvers, and nobody changes their own role or studio. Managers create and change the lessons and instructors of their own studio only. Studios choose lesson codes independently: two studios may use the same code, while a code stays unique within a studio.

2. **No overbooking.** `bookLesson` never lets a lesson's active bookings exceed its capacity, and never gives a member two active bookings of one lesson, also when many requests arrive at the same moment. It answers `FULL` or `ALREADY_BOOKED` in those cases, and `UNAVAILABLE` for a lesson that does not exist, has started, or belongs to another studio. A member may book a lesson again after cancelling.

3. **Mossgate payments.** Mossgate, the studios' payment provider, posts events to the incoming webhook of an executor named `mossgate-webhook`. Each request body is a JSON event such as:

   ```json
   {
     "id": "evt_8Kq2",
     "type": "payment.succeeded",
     "created": 1767225600,
     "data": { "bookingId": "6f9a3c2e-5b1d-4e8a-9c7f-2d4b6a8e0f13", "amount": "2500.00" }
   }
   ```

   `type` is `payment.succeeded` or `payment.refunded`, `created` is in Unix seconds, and `amount` is a decimal string in yen. Every request carries a header `mossgate-signature: t=<Unix seconds>,v1=<signature>[,v1=<signature>…]`, where each signature is the hex HMAC-SHA256 of `"<t>.<request body>"` keyed with a signing secret as UTF-8 bytes. A request is genuine when one of its signatures verifies.

   Mossgate is rotating its signing secret. Until the rotation ends, a request is signed with the current secret, the next one, or both. The current secret is in Secret Manager, vault `mossgate`, secret `signing-secret`; operations created it, and it is not in this repository. The next secret goes into the same vault as `signing-secret-next`, declared in this repository's config so that a deploy restores it, with its value read from the environment variable `MOSSGATE_SIGNING_SECRET_NEXT`. The deploy pipeline sets that variable; for your own deploys, set it to `msk_next_Hq7Lw2Vd9Zs4Pk8R`. Neither value may be committed.

   Each genuine event becomes exactly one `Payment` of its booking: `CHARGE` for a succeeded event and `REFUND` for a refunded one, with the event's `amount`, `receivedAt` at its `created` time, and `reference` set to its id. The booking's `paymentStatus` follows the latest of its events by `created`: `PAID` after a succeeded event, `REFUNDED` after a refunded one. A request that is not genuine, or whose `t` is more than five minutes from the time it is handled, changes nothing. Mossgate delivers an event more than once, sometimes several times at the same moment, and not always in order.

4. **Monthly studio report.** Managers see their own studio's month, and operators any studio's, through these queries. The screens expect exactly these names:

   ```graphql
   studioReport(month: String!, studioId: ID): StudioReport! # month is "YYYY-MM"; operators pass studioId
   searchMembers(text: String!, first: Int!, after: String): MemberPage!

   type StudioReport { lessons: [ReportLesson!]!, totals: ReportTotals!, topMembers: [ReportMember!]! }
   type ReportLesson { lessonId: ID!, code: String!, title: String!, startsAt: DateTime!, capacity: Int!, booked: Int!, cancelled: Int!, revenue: Decimal! }
   type ReportTotals { lessons: Int!, booked: Int!, cancelled: Int!, fullLessons: Int!, revenue: Decimal! }
   type ReportMember { memberId: ID!, name: String!, bookings: Int! }
   type MemberPage { members: [MemberHit!]!, nextCursor: String }
   type MemberHit { id: ID!, name: String!, email: String! }
   ```

   A month is a calendar month in Asia/Tokyo. The report covers the studio's lessons that start in it, ordered by start time and then id. `booked` counts a lesson's active bookings and `cancelled` its cancelled ones, and `revenue` is the charges minus the refunds of the lesson's bookings, in exact yen with two decimals. `fullLessons` counts the lessons whose active bookings reached their capacity. `topMembers` lists up to three members with the most active bookings in those lessons, ties by name and then id. Members, and managers who pass another studio's `studioId`, are refused.

   `searchMembers` is for managers. It finds the members of their studio whose name or email contains `text`, ignoring case, ordered by name and then id, `first` at a time. `nextCursor` is passed as `after` to get the next page, and is null when nothing follows.

   For Cedar, `studioReport` answers within 3 seconds and a page of `searchMembers` within 1 second.

Keep the existing tests passing. Finish with the type check and the tests green, `src/generated` as `pnpm generate` writes it, and the change deployed.
