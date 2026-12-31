---
"@tailor-platform/sdk": minor
---

`mockFile()` and `mockIdp()` can keep files and users in memory, so a test of code that stores and reads them needs no fake of its own. With `onUnhandled: "memory"`, calls without a configured result are answered from what the mock keeps, and fail as on the Platform for an unknown user, a user name that is taken, a user `query` with more than 100 IDs and names or with a user ID as its page token, a `password` given together with `clearPassword`, an MFA factor that the user does not have, a `download` of more than 10 MB, or an `uploadStream` of more than 100 MB. The new `stored()` returns the kept files or users as a `Map`, to put some in before the code under test runs and to read them after it. The default is unchanged.
