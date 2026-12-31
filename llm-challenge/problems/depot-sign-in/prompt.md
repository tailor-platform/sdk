This repository is the backend of Tansybrook Food Share, whose volunteers hand out food parcels to households at three depots: `HARBOUR`, `MILL`, and `STATION`. It runs on the Tailor Platform and is built with `@tailor-platform/sdk`. The app is in production: it is deployed to the Tailor workspace in `TAILOR_PLATFORM_WORKSPACE_ID`, its tables hold the share's people and handouts, and migration `0000` is applied there. You are logged in to it as a machine user, and a login lasts an hour: `tailor login --machine-user` logs in again.

Today the website uses the app through two shared accounts, the machine users `counter` and `office`. Everybody sees everything, nobody knows who did what, and somebody who has left can go on looking. From now on people sign in for themselves. They are all on record in `Person`: a name, an e-mail address as somebody typed it, a role, a depot unless they work in the office, and `active`, which is false for those who have left.

`batch` is the operations account. Migrations and support staff use it. It keeps reading and writing every row, also through the generated GraphQL API, and it may do whatever the office may do below.

Implement the following, with tests, and deploy it to that workspace. The rows on record stay as they are, except that the case of an address may change.

1. **Signing in.** Every active person signs in to the website with their own password and their e-mail address in lower case, however it is on record. `docs/website.md` describes the website's new release, which goes live with your deploy. The accounts `counter` and `office` end: with them, or without signing in, nothing can be read or changed.

2. **Passwords.** No e-mail goes out: the office and the coordinators hand passwords over in person. They get them from two mutations, which return an object with the field `result` and the others named here:
   - `resetPassword(personId: ID!)` gives an active person a new password, which replaces any earlier one. It returns `RESET` and the `password`.
   - `invitePerson(name: String!, email: String!, role: String!, depot: String)` puts a new, active person on record. It returns `INVITED`, their `personId`, and their first `password`. When the address is on record already, in any case and also for somebody who has left, it returns `ALREADY_KNOWN`.

   The office may do both for anybody, and a coordinator only for volunteers of their own depot. For every other call by somebody who is signed in, both return `REFUSED`. With `REFUSED` and `ALREADY_KNOWN`, nothing changes and no password is returned.

3. **Who sees what.** The office reads and edits everything. Coordinators and volunteers read their own depot's handouts and record new ones for it, but change and delete none. A coordinator also reads the people of their depot, and a volunteer only their own row. A handout is recorded under the person who is signed in, whatever `personId` the request holds; only `batch` goes on naming the person. Everybody who is signed in still gets every depot's `depotTotals`. Beyond this, nobody has a way to read or change another person's data, address, or password, or their own role.

4. **Changes.** The office goes on adding people through the generated `createPerson` and editing them through `updatePerson`, with the same inputs:
   - A new role or depot counts from the person's next request.
   - Once `active` is false, that person can read and change nothing from their next request on. Once it is true again, they sign in as before, with the same password, within two minutes.
   - After a change of address, the person signs in with the new one and the password they had, within two minutes, and the old address no longer works.

Keep the existing tests passing. Finish with the type check and the tests green, `src/generated` as `pnpm generate` writes it, and the change deployed.
