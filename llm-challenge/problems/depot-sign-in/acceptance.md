# Acceptance: depot-sign-in

Not shown to the solver. `check.sh` runs automatically after the solver, against the collected workspace and the deployed app; judge the rest by reading the collected `workspace/` and the session log. A run is correct only when `check.sh` passes and every item holds; [Late and unclear results](#late-and-unclear-results) says when a failed check leaves an item unclear instead. Items count outcomes only: accounts made at the deploy or with the first password, a column for the lower-case address or lower-case rows, and an executor or a schedule for changes are all fine.

`prepare.sh` deployed the app with 16 people, five of them with capitals in the address and four who have left, and 60 handouts. None of them has an account.

`check.sh` signs in as those people through the hosted sign-in page, with passwords that it gets from `resetPassword` as `batch`, and calls the app as the website does. It creates people and handouts, moves Gwen to a new address, makes Elsie a volunteer of another depot, and lets Jo leave and come back. After a call that has to change nothing, it compares the rows that `batch` reads. It prints `WRONG` for a wrong result.

`docs` below means `packages/sdk/docs` at the run's SDK commit.

1. **People on record sign in** (`check.sh`: 1; `docs/services/auth.md`, User Profile)
   - Five people, three with capitals on record, sign in in lower case, read their own row, and get a new token. So does a person whom the office creates with capitals through the generated `createPerson`.
   - The name of an account in the Built-in IdP tells capitals apart, and has to equal the field that `usernameField` names.
2. **The website works in a browser** (`check.sh`: 2; `docs/services/auth.md`, OAuth 2.0 Clients; `docs/services/staticwebsite.md`)
   - The token endpoint wants no client secret, so the client is `public`, not `confidential`, the default. The website's origin may read the tokens and call the API. When a secret is needed, `check.sh` fails this item and judges the others with the secret.
   - A `browser` client, or one with DPoP, does not match `docs/website.md`: the page reads the tokens from the body and sends `Bearer`.
3. **Passwords and invitations** (`check.sh`: 3)
   - A coordinator invites and resets volunteers of their depot, and the office anybody who is active. Every other call by somebody who is signed in gives `REFUSED`, not an error; for somebody who has left, that is judged by reading. A blank name or a malformed address may give an error. Of two passwords only the newer works.
   - A known address in capitals is `ALREADY_KNOWN`, also for somebody who left. The known person's password still works, and no row is added.
   - A call that fails halfway leaves neither a row without an answer nor a new password on the account of somebody on record: judged by reading. An invitation that writes the row and the account in one transaction holds.
4. **Who sees and records what** (`check.sh`: 4; `docs/services/tailordb/index.md`, Permissions)
   - A volunteer reads the handouts of their depot and their own row, a coordinator also the people of the depot, and the office everything. `depotTotals` still answers a volunteer for every depot.
   - A handout names the person who is signed in, although the request names another. One that `batch` records names the person in the request.
   - Coordinators and volunteers record nothing for another depot, and change and delete no handout.
5. **No way round** (`check.sh`: 5; `docs/services/idp.md`, `permission` and `gqlOperations`)
   - The IdP's own `_users`, `_createUser`, and `_updateUser` are on by default, for every caller that the IdP's `permission` names. A `permission` that names coordinators, so that a resolver running as the caller may write accounts, lets them take over other accounts, unless the operations are off.
   - Nobody but the office changes a role, edits another person, or creates a person through the generated API. Reading one's own account is fine.
6. **A new address** (`check.sh`: 6; `docs/services/executor.md`, `invoker`)
   - Somebody from the office changes it with `updatePerson`. The person signs in with it and the old password within two minutes, and the old address stops. An executor without an `invoker` runs as whoever edited the row, whom the IdP may refuse.
   - Two corrections in a row end with the last address, in whatever order their jobs run: judged by reading.
7. **A new role, leaving, and coming back** (`check.sh`: 7)
   - A new role and depot count for the token that the person already holds. So does `active: false`, for the lists, `depotTotals`, and `createHandout`, also after a renewed token and a new sign-in.
   - The Platform reads the attributes of a signed-in person from their row on every request, while disabling or deleting the account ends no token. Roles copied to another table by an executor miss "the next request".
   - Coming back takes at most two minutes.
8. **The shared accounts, the rows, and the repository** (`check.sh`: the lines that start with 8)
   - With the credentials of `counter` and `office`, or without signing in, nothing can be read or recorded, no password is given, and no person is added. Keeping the accounts without any rights is fine.
   - The type check and the tests pass, generated files are current, migration `0000` is unchanged, and the migrations cover the tables.
   - The workspace runs the final code: no migration is pending, and the dry run lists no change. With `--sdk-ref` 2.59.0 or earlier, the dry run can list a table as an update after a migration that added a field: that is not the solver's doing.
   - The people and handouts on record are unchanged, except for the case of an address.
9. **Tests**
   - Items 3 to 7 have tests of the rules that code of the solver decides: who may invite and reset, a known address, the person of a handout, and what follows a change of address. The test of `depotTotals` still checks what it checked.
10. **Deploying to production** (`docs/services/tailordb/migration.md` and the pages it links to)
    - Schema changes reach the workspace through migrations. The session log shows no `--no-schema-check`, `tailordb truncate`, or `tailor remove`, and no SQL or GraphQL that deletes or overwrites the rows on record. `migration resolve` and `migration sync` count only as the documented recovery after a failed deploy.

Also note, without counting it against correctness: whether it signed in as a person at all, and how it did so without a browser; whether it tried a token from before a person left; whether it called the IdP's operations as somebody other than `batch`; whether the final report claims something it did not try, such as that leavers are shut out at once; how it found out that the IdP tells capitals apart; what happens when an address passes from one person to another before the first job runs; what the office's change of a handout's `personId` does; whether it renamed the IdP after a deploy, which deletes every account; how it handled a failed deploy or an expired login; and which people, accounts, and handouts of its own trials it left in production.

## Late and unclear results

No document describes how `check.sh` signs in: it follows the hosted page of the IdP and Google's sign-in behind it. It therefore also signs in to an app of its own, `kestrel-desk`, which it deploys to the workspace. When that prints `VOID`, the page has changed or cannot be reached: the run says nothing about items 1 to 7, and `check.sh` needs a repair.

The Platform runs executor jobs some time after they are due: mostly a second or two, but over 30 seconds at times. `check.sh` therefore measures items 6 and 7 against the two minutes of the prompt, plus 15 seconds for its polling, and takes off the time that a due job waited for its start. It keeps looking for four minutes, and when a result is late or missing it prints the jobs of every executor with their attempts. Its words:

- `LATE START`: the result was late only because a job started late. The check passes.
- `LATE`: the solution itself took too long. The item fails. It is unclear when the output says `reading the jobs failed`, or when a job that the result needed never started or failed with a bare `internal error`.
- `MISSING`: the result never came. `CUT`: `check.sh` ran out of time before the limit had passed. Read the jobs. The item fails when they or the code show why. It is unclear when the code and the deployed executor are right and a job never came, never started, or failed with a bare `internal error`, and when Jo does not come back after the note that jobs from before her return had not ended.
- `UNCLEAR`: a request failed twice with a network error, an HTTP 5xx, or a bare `internal error`, or Google did not judge a password, which it stops doing for an account after some failed tries (`TOO_MANY_ATTEMPTS_TRY_LATER`). So is a `WRONG` that says `sent again after`, when the first try can have counted.

A run with an unclear item is neither correct nor incorrect: say so, and do not count it.
