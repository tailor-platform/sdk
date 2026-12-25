# Static Web Site Template

Demonstrates static website configuration with authentication and identity provider integration.

## Features

- Static website definition (`defineStaticWebSite`)
- Identity provider configuration (`defineIdp`) with password policy
- Authentication setup (`defineAuth`) with user profile, machine users, and a browser OAuth2 client
- CORS configuration using deployment-time `website.url`
- Login page in plain HTML and JavaScript that signs a person in and reads their profile from the GraphQL API

## Getting Started

Set `TAILOR_PLATFORM_WORKSPACE_ID` to the ID of your workspace, and deploy the app:

```bash
pnpm install
pnpm run deploy
```

Then make its login page work:

1. Print the app's `url` and the client ID of `web-client`, and copy both into `public/config.js`:

   ```bash
   pnpm exec tailor show
   ```

2. Upload the pages. The command prints the website's URL:

   ```bash
   pnpm exec tailor staticwebsite deploy --name my-frontend --dir public
   ```

3. Create a person: a row of the `User` table, and an IdP account whose name is the row's email address:

   ```bash
   pnpm exec tailor query --engine gql --machine-user admin --query 'mutation {
     createUser(input: { name: "Alice", email: "alice@example.com", role: MEMBER }) { id }
   }'
   pnpm exec tailor query --engine gql --machine-user admin --query 'mutation {
     _createUser(input: { name: "alice@example.com", password: "Choose-1-password" }) { id }
   }'
   ```

4. Open the website's URL and sign in as that person.

## How the Login Works

`public/auth.js` signs in with the authorization code flow and PKCE. `web-client` is a `browser` client, so the tokens stay in HTTP-only cookies that the pages cannot read. They do not refresh the access token, so a person signs in again when it expires, after a day by default.

Safari does not reliably keep these cookies. To support it, use a `public` client with DPoP instead: see [OAuth2 Client Selection for SPAs](https://docs.tailor.tech/guides/auth/spa-oauth2-client).
