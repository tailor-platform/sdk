---
description: "Manage Auth service resources from the tailor CLI: authorize and revoke auth connections, get machine user tokens and rotate their secrets, inspect OAuth2 clients, and rotate IdP client secrets."
politty:
  index:
    title: "Auth Resource Commands"
    description: "Commands for managing Auth service resources."
---

# Auth Resource Commands

Commands for managing Auth service resources (auth connections, machine users, and OAuth2 clients) and IdP clients.

{{politty:command:authconnection}}
{{politty:command:machineuser}}
{{politty:command:oauth2client:heading}}

{{politty:command:oauth2client:description}}

{{politty:command:oauth2client:usage}}

{{politty:command:oauth2client:global-options-link}}

{{politty:command:oauth2client:subcommands}}

{{politty:command:oauth2client list}}

**Output:**

Returns a list of OAuth2 clients with the following fields:

- `name` - Client name
- `authNamespace` - Auth service the client belongs to
- `description` - Client description
- `clientId` - OAuth2 client ID
- `grantTypes` - Supported grant types (e.g., `authorization_code`, `refresh_token`)
- `redirectUris` - Registered redirect URIs
- `createdAt` - Creation timestamp

{{politty:command:oauth2client get}}

**Output:**

Returns the OAuth2 client credentials with the following fields:

- `name` - Client name
- `description` - Client description
- `clientId` - OAuth2 client ID
- `clientSecret` - OAuth2 client secret
- `grantTypes` - Supported grant types
- `redirectUris` - Registered redirect URIs
- `createdAt` - Creation timestamp

{{politty:command:idpclient}}
