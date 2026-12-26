---
"@tailor-platform/create-sdk": patch
---

The login page of the `static-web-site` template now signs a person in. Its OAuth2 client is a `browser` client, and the pages in `public/` use the authorization code flow with PKCE, read the person's profile from the GraphQL API, and sign out. Before, **Sign In** on the pages as shipped never reached the app, and no step exchanged the authorization code.

The template's README walks through the steps after the first deploy: copy the app's URL and the client ID into `public/config.js`, upload the pages, and create an account. Safari does not reliably keep the cookies of a `browser` client; the README links to the alternative.
