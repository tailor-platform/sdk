---
description: "Configure authentication and authorization with defineAuth, including user profiles, machine users, OAuth 2.0 clients, identity providers, SCIM provisioning, auth connections, before-login hooks, and session events."
---

# Auth

Auth is a service for configuring authentication and authorization in your Tailor Platform application.

## Overview

Auth provides:

- User profile mapping to TailorDB tables
- Machine users for service-to-service authentication
- OAuth 2.0 client configuration
- Identity provider integration
- SCIM provisioning of users from an external identity provider
- Auth connections for external OAuth2 provider integration
- Session events for executors

For the official Tailor Platform documentation, see [Auth Guide](https://docs.tailor.tech/guides/auth/overview).

## Configuration

Configure Auth service using `defineAuth()`:

**Definition Rules:**

- **One auth per application**: Each application can have exactly one Auth service
- **Configuration location**: Define in `tailor.config.ts` using `defineAuth()` and reference directly in the config's `auth` field
- **Referencing another app's auth**: When another app in the same repository defines the auth, reference it with `asExternal()`. See [Referencing another app's Auth with `asExternal()`](../configuration.md#referencing-another-apps-auth-with-asexternal)
- **Name pattern**: The Auth service name and the names of its identity provider, machine users, and connections must be 3 to 63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit (see [Names](../configuration.md#service-configuration))
- **`userProfile` and `machineUserAttributes` are mutually exclusive**: Specifying both fails at deploy/generate time with ``Specify either `userProfile` or `machineUserAttributes`, not both.``

```typescript
import { defineAuth } from "@tailor-platform/sdk";
import { user } from "./tailordb/user";

const auth = defineAuth("my-auth", {
  userProfile: {
    type: user,
    usernameField: "email",
    attributes: { role: true },
  },
  // Optional when you don't define userProfile:
  // machineUserAttributes: {
  //   role: t.string(),
  // },
  machineUsers: {
    "admin-machine-user": {
      attributes: { role: "ADMIN" },
    },
  },
  oauth2Clients: {
    "my-oauth2-client": {
      redirectURIs: ["https://example.com/callback"],
      grantTypes: ["authorization_code", "refresh_token"],
    },
  },
  connections: {
    "google-connection": {
      type: "oauth2",
      providerUrl: "https://accounts.google.com",
      issuerUrl: "https://accounts.google.com",
      clientId: process.env.GOOGLE_CLIENT_ID!,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
    },
  },
  idProvider: idp.provider("my-provider", "my-client"),
});

export default defineConfig({
  auth,
});
```

## User Profile

Maps authenticated identities to a TailorDB table:

```typescript
userProfile: {
  type: user,              // TailorDB table for user records
  usernameField: "email",  // Field used as username (must be unique)
  attributes: {
    role: true,            // Enable 'role' as a user attribute
  },
},
```

Example TailorDB table for user profile:

```typescript
// tailordb/user.ts
import { db } from "@tailor-platform/sdk";

export const user = db.table("User", {
  email: db.string().unique(), // usernameField must have unique constraint
  role: db.enum(["admin", "user"]),
  ...db.fields.timestamps(),
});
```

**type**: The TailorDB table that stores user records.

**namespace** (optional): The TailorDB namespace where the user table is defined. Usually auto-resolved from your `db` configuration, so you don't need to specify it. Required when multiple TailorDB namespaces exist and the table lives in an external TailorDB, or when several namespaces of a [`defineWorkspace()` config](../workspace.md#services-and-applications) (Beta) define a table with the user table's name:

```typescript
userProfile: {
  namespace: "external-ns", // Explicitly specify the namespace
  type: user,
  usernameField: "email",
},
```

`deploy` and `generate` stop when the table is not defined in its namespace, whether `namespace` names it or it is auto-resolved. A namespace declared `external: true`, or one your `db` configuration does not declare, is not checked. The same check applies to `tenantProvider`'s `namespace` and `type`.

`deploy` and `remove` stop with `SERVICE_IN_USE` instead of deleting the table while `userProfile` still names it, including when another application's config defines the table. The same holds for the table that `tenantProvider` or a SCIM resource names.

**usernameField**: The field in the TailorDB table used as the username. This field must have a unique constraint (`.unique()`) since it is used to uniquely identify users.

**attributes**: Specifies which fields from the TailorDB table are used as user attributes. Set to `true` to enable a field. Machine user definitions must assign values to attributes derived from required fields; attributes derived from optional fields may be omitted (see [Machine Users](#machine-users)). Only fields with ValueOperand types (string, boolean, string[], boolean[]) can be used as attributes. The `id` field and datetime/date/time types are excluded.

**tenantIdField** (optional): The required, non-array UUID field of the user table that holds the ID of the tenant the user belongs to. Set it together with `tenantProvider`: each requires the other, and `tenantProvider` also needs `userProfile`. The field must be a relation to the `id` of the `tenantProvider` table, which sits in the same TailorDB namespace as the user table, such as `db.uuid().relation({ type: "n-1", toward: { table: tenant } })`. A one-to-one relation or a `unique` field is rejected, since many users belong to one tenant. Signing in then looks the user up within the tenant, and the runtime principal's `attributes.tenantId` holds the field's value. It is typed `string | undefined`: a machine user's token carries no tenant, so its `attributes.tenantId` is not set. Leave `tenantId` out of `attributes` when you set it:

```typescript
const auth = defineAuth("my-auth", {
  userProfile: { type: user, usernameField: "email", tenantIdField: "tenantId" },
  tenantProvider: { namespace: "main-db", type: tenant.name, signatureField: "signature" },
});

// In a resolver
body: (context) => context.caller?.attributes.tenantId,
```

## Attribute List

> **Deprecated:** `attributeList` is removed in v3. Use `attributes` instead: list the fields you need in `userProfile.attributes` and read them by name. The tenant ID is `attributes.tenantId`; see `tenantIdField` above.

In addition to `attributes` (key-value map), you can configure `attributeList` to put UUIDs stored on the user's record, such as the IDs of the roles or groups the user belongs to, into the runtime principal's `attributeList`.

```typescript
userProfile: {
  type: user,
  usernameField: "email",
  attributes: { role: true },
  attributeList: ["roleIds", "groupIds"],
},
```

**attributeList**: An array of field names from the TailorDB table. Only UUID array fields (`db.uuid({ array: true })`) can be included in the attribute list.

Example TailorDB table with UUID array fields for attribute list:

```typescript
// tailordb/user.ts
import { db } from "@tailor-platform/sdk";

export const user = db.table("User", {
  email: db.string().unique(),
  role: db.enum(["admin", "user"]),
  roleIds: db.uuid({ array: true }), // Can be used in attributeList
  groupIds: db.uuid({ array: true, optional: true }), // Can be used in attributeList
  ...db.fields.timestamps(),
});
```

The runtime principal's `attributeList` is deprecated like the setting above, and is typed as `string[]`:

- For a signed-in user (`type: "user"`), it holds the UUIDs stored in those fields of the user's record, merged into one list in no fixed order. With `tenantProvider`, it also holds the ID of the tenant the user signed in to; read it from `attributes.tenantId` instead.
- For a machine user, it is the machine user's own [`attributeList`](#machine-users).

Check whether the list contains an ID instead of reading it by position:

```typescript
const ADMIN_ROLE_ID = "550e8400-e29b-41d4-a716-446655440000"; // the id of your admin role record

// In a resolver
body: (context) => {
  const isAdmin = context.caller?.attributeList.includes(ADMIN_ROLE_ID) ?? false;
},

// In a TailorDB field hook
createdByAdmin: db.bool({ optional: true }).hooks({
  create: ({ invoker }) => invoker?.attributeList.includes(ADMIN_ROLE_ID) ?? false,
}),
```

## Machine User Attributes (without userProfile)

When you want to use machine users without defining a `userProfile`, define `machineUserAttributes` instead. These attributes are used for:

- type-safe `machineUsers[*].attributes`
- runtime principal `attributes` typing (via `tailor.d.ts`)

```typescript
import { defineAuth, t } from "@tailor-platform/sdk";

export const auth = defineAuth("my-auth", {
  machineUserAttributes: {
    role: t.string(),
    isActive: t.bool(),
    tags: t.string({ array: true }),
  },
  machineUsers: {
    "admin-machine-user": {
      attributes: { role: "ADMIN", isActive: true, tags: ["root"] },
    },
  },
});
```

A machine user attribute value is a string, a boolean, or an array of them. A field of any other value type is a type error on the `defineAuth()` call, even when no machine user sets it. This includes `t.int()`, `t.datetime()`, and a `t.date()` or `t.time()` field whose value is a `Date` or `Temporal` object (for example under `defaultDateRepresentation: "temporal"`). Declare a date field with `as: "string"`, or use a `t.string()` field.

To update types in `tailor.d.ts`, run:

```bash
tailor generate
```

## Machine Users

Service accounts for automated access without user interaction:

```typescript
machineUsers: {
  "admin-machine-user": {
    attributes: { role: "ADMIN" },
  },
  "readonly-machine-user": {
    attributes: { role: "READER" },
  },
},
```

**attributes**: Values for attributes enabled in `userProfile.attributes` (or fields defined in `machineUserAttributes` when `userProfile` is omitted). Attribute keys mirror the field's optionality: attributes derived from required fields must be set, while attributes derived from optional fields may be omitted. Setting an attribute to `null` or `undefined` is equivalent to omitting it — the attribute is deployed as unset. These values are accessible via the runtime principal's `attributes`:

```typescript
// In a resolver
body: (context) => {
  const role = context.caller?.attributes.role;
},

// In a TailorDB field hook
category: db.string({ optional: true }).hooks({
  create: ({ input, invoker }) => input ?? (invoker?.attributes.role === "ADMIN" ? "default" : null),
}),

// In a TailorDB table validator
.validate(({ newRecord, oldRecord, invoker }, issues) => {
  if (
    newRecord.status === "APPROVED" &&
    oldRecord?.status !== "APPROVED" &&
    invoker?.attributes.role !== "ADMIN"
  ) {
    issues("status", "Only admins can approve");
  }
})
```

**attributeList** (optional, **deprecated**; removed in v3, use `attributes` instead): UUIDs for the machine user's `attributeList`. Any number of valid UUIDs, whether or not `userProfile.attributeList` lists fields:

```typescript
machineUsers: {
  "admin-machine-user": {
    attributes: { role: "ADMIN" },
    attributeList: [
      "550e8400-e29b-41d4-a716-446655440000",
      "7c9e6679-7425-40de-944b-e07fc1f90ae7",
    ],
  },
},
```

These values are accessible via the runtime principal's `attributeList`, as the [Attribute List](#attribute-list) examples show.

Machine users are useful for:

- CI/CD pipelines
- Background jobs
- Service-to-service communication
- E2E testing

Get a machine user token using the CLI:

```bash
tailor machineuser token <name>
```

### Specifying a machine user invoker

Resolvers, executors, and `workflow.start()` accept an `invoker` option that chooses which machine user runs the operation. Pass the machine user name as a plain string — it is type-narrowed to the names you registered in `machineUsers`.

```typescript
// tailor.config.ts
export const auth = defineAuth("my-auth", {
  machineUsers: {
    "admin-machine-user": {
      attributes: { role: "ADMIN" },
    },
  },
  // ... other config
});
```

```typescript
// resolvers/start-workflow.ts
import { createResolver, t } from "@tailor-platform/sdk";
import myWorkflow from "../workflows/my-workflow";

export default createResolver({
  name: "startMyWorkflow",
  operation: "mutation",
  input: {
    id: t.string(),
  },
  body: async ({ input }) => {
    // Start workflow with machine user permissions
    const workflowRunId = await myWorkflow.start(
      { id: input.id },
      { invoker: "admin-machine-user" },
    );
    return { workflowRunId };
  },
  output: t.object({
    workflowRunId: t.string(),
  }),
});
```

Type narrowing is provided by the generated `tailor.d.ts` (the `MachineUserNameRegistry` interface). Run `tailor generate` (or `deploy`) after defining new machine users to refresh it.

A plain string names a machine user of the config's own Auth service. To name the Auth service too, pass an `AuthMachineUser` object (the option's type is `MachineUserInvoker`, a string or an `AuthMachineUser`):

```typescript
invoker: { namespace: "my-auth", machineUserName: "admin-machine-user" },
```

The generated `AuthNamespaceName` and `MachineUserName` types narrow `namespace` and `machineUserName` to the config's Auth service. To name a machine user of another Auth service in the workspace, add that Auth service and machine user to the registries:

```typescript
declare module "@tailor-platform/sdk" {
  interface AuthNamespaceNameRegistry {
    "other-auth": true;
  }
  interface MachineUserNameRegistry {
    "other-admin": true;
  }
}
```

The added names also pass type checking wherever the registries apply, such as a string `invoker` or an AI gateway's `authNamespace`; `tailor deploy` still checks each one.

`tailor deploy` checks the `invoker` of every resolver and executor against the machine users of its Auth service (the config's Auth service for a string, the named one for an object) and stops with `INVOKER_MACHINE_USER_NOT_FOUND` when the machine user does not exist, or with `INVOKER_AUTH_NOT_FOUND` when the Auth service does not exist. In a config with an Auth service, the machine user of the `invoker` passed to `workflow.start()` is not checked at deploy time; for a config without one, see [Starting a Workflow from a Resolver](./workflow.md#starting-a-workflow-from-a-resolver). When a config deployed in the same run defines the Auth service, the machine users it lists are the ones checked, because deploy removes the machine users it no longer lists. Otherwise, the machine users that exist in the workspace are checked. `deploy` also stops with `AUTH_MACHINE_USER_NOT_FOUND` when `scim.machineUserName` or `hooks.beforeLogin.invoker` names a machine user that the same `defineAuth` does not list in `machineUsers`. `deploy` and `remove` also stop with `SERVICE_IN_USE` instead of deleting a machine user that an executor or resolver of another application uses as `invoker`.

When the Auth service is an external one (`auth: { name: "...", external: true }`), the machine users are not in your config, so `tailor.d.ts` cannot narrow the invoker type and any string passes type checking. For resolvers and executors, the deploy-time check is what catches a misspelled name in that case.

### Several Auth Services (Beta)

A [`defineWorkspace()` config](../workspace.md#several-auth-services) can define several Auth services. `AuthNamespaceName` and `MachineUserName` then cover all of them, and a plain string `invoker` names the machine user in whichever Auth service defines it. When two Auth services define the same name, `tailor deploy` stops with `INVOKER_MACHINE_USER_AMBIGUOUS`; pass the object form above to name the Auth service. A string literal `invoker` passed to `workflow.start()` is resolved the same way when `deploy` bundles the function; see [Starting a Workflow from a Resolver](./workflow.md#starting-a-workflow-from-a-resolver).

## OAuth 2.0 Clients

Configure OAuth 2.0 clients for third-party applications:

```typescript
oauth2Clients: {
  "my-oauth2-client": {
    redirectURIs: [
      "https://example.com/callback",
      `${website.url}/callback`,  // Type-safe URL from StaticWebsite
    ],
    description: "My OAuth2 client",
    clientType: "public",                    // Defaults to "confidential"
    grantTypes: ["authorization_code", "refresh_token"],
    accessTokenLifetimeSeconds: 900,         // 15 minutes
    refreshTokenLifetimeSeconds: 2592000,    // 30 days
    refreshTokenIdleLifetimeSeconds: 604800, // 7 days
    requireDpop: true,                       // Require DPoP for this client
  },
},
```

Client names must be 3 to 63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit.

**redirectURIs**: Allowed redirect URIs after authentication.

**description**: Optional description of the client.

**clientType**: Optional client type. Defaults to `confidential`.

- `confidential` - Server-side applications that can keep the client secret
- `public` - Applications that cannot keep a secret, such as mobile apps and single-page apps
- `browser` - Single-page apps that receive tokens in HTTP-only cookies

A `browser` client cannot set `requireDpop: true`. Changing `clientType` of a deployed client makes `deploy` delete and recreate it instead of updating it. To choose between `public` and `browser` for a single-page app, see [OAuth2 Client Selection for SPAs](https://docs.tailor.tech/guides/auth/spa-oauth2-client).

**grantTypes**: Supported OAuth 2.0 grant types:

- `authorization_code` - Standard OAuth 2.0 authorization code flow
- `refresh_token` - Allow refreshing access tokens

**accessTokenLifetimeSeconds**: Optional access token lifetime in seconds. Minimum: 60 seconds, Maximum: 86400 seconds (1 day). If not specified, uses platform default.

**refreshTokenLifetimeSeconds**: Optional refresh token lifetime in seconds, counted from the first authorization. Refreshing the token does not extend it. Minimum: 60 seconds, Maximum: 7776000 seconds (90 days). If not specified, the lifetime is 604800 seconds (7 days). A value above 604800 seconds requires `refreshTokenIdleLifetimeSeconds`.

**refreshTokenIdleLifetimeSeconds**: Optional refresh token idle lifetime in seconds. When set, a refresh token also expires once it has not been used for this long. Each refresh restarts the count, without going past `refreshTokenLifetimeSeconds`. Minimum: 60 seconds, Maximum: 2592000 seconds (30 days). If not specified, a refresh token has no idle expiry. The value must be between `accessTokenLifetimeSeconds` and `refreshTokenLifetimeSeconds`. When those are not specified, their defaults of 86400 seconds (1 day) and 604800 seconds (7 days) apply to this rule.

**requireDpop**: Optional boolean to require DPoP (Demonstrating Proof of Possession) for this client. When set to `true`, the client must use DPoP tokens for authentication. If not specified, DPoP is not required.

Get OAuth2 client credentials using the CLI:

```bash
tailor oauth2client get <name>
```

`tailor show` also lists the client ID, without the secret, of each OAuth2 client defined in `oauth2Clients` once it has been deployed. If your credentials cannot list OAuth2 clients, as with the workspace viewer role, it warns and reports `oauth2Clients` as `null`.

## Identity Provider

`idProvider` sets the identity provider that authenticates users. An Auth service takes one, and its `kind` selects the protocol:

- `BuiltInIdP` - The [built-in IdP](./idp.md), written as `idp.provider()`
- `OIDC` - An external OpenID Connect provider, such as Okta or Microsoft Entra ID
- `SAML` - An external SAML provider
- `IDToken` - An external provider, such as Google Cloud Identity Platform or Amazon Cognito, whose ID tokens clients exchange for access tokens without an interactive login

```typescript
idProvider: idp.provider("my-provider", "my-client"),

// or an external OIDC provider
idProvider: {
  name: "okta",
  kind: "OIDC",
  clientID: process.env.OKTA_CLIENT_ID!,
  clientSecret: { vaultName: "auth-secrets", secretKey: "okta-client-secret" },
  providerURL: "https://example.okta.com",
},

// or an external SAML provider
idProvider: {
  name: "okta-saml",
  kind: "SAML",
  metadataURL: "https://example.okta.com/app/abc123/sso/saml/metadata",
},
```

`clientSecret` names a [Secret Manager](./secret.md) secret by `vaultName` and `secretKey`; declare the vault and secret with `defineSecretManager()` or create them with [`tailor secret`](../cli/secret.md). A `SAML` provider sets either `metadataURL` or `rawMetadata`, not both, and receives signed authentication requests only with `enableSignRequest: true`. An `IDToken` provider takes `clientID` and `providerURL` like `OIDC`, without `clientSecret`. See [Register Identity provider with Auth service](https://docs.tailor.tech/tutorials/setup-auth/register-identity-provider) for each kind's settings, and the [Okta](https://docs.tailor.tech/guides/auth/integration/okta) and other integration guides for provider-side setup.

An application that references this Auth service as `external` authenticates with the provider named by `idProvider.name` (the first argument of `idp.provider()`). After a rename, it switches to the new name only in a `deploy` that also includes this config, so `deploy` stops with `SERVICE_IN_USE` instead of deleting the old provider while such an application is left out. Deploy them together or keep the name.

## SCIM Provisioning

Let an external identity provider, such as Okta or Microsoft Entra ID, create, update, and delete users in a TailorDB table through SCIM 2.0:

```typescript
scim: {
  machineUserName: "scim-machine-user",
  authorization: { type: "oauth2" },
  resources: [
    {
      name: "Users",
      tailorDBNamespace: "main",
      tailorDBType: user.name,
      coreSchema: {
        name: "urn:ietf:params:scim:schemas:core:2.0:User",
        attributes: [{ type: "string", name: "userName", required: true }],
      },
      attributeMapping: [{ tailorDBField: "email", scimPath: "userName" }],
    },
  ],
},
```

- **machineUserName**: The machine user that SCIM requests run as. List it in [`machineUsers`](#machine-users) of the same `defineAuth()`, since `deploy` deletes the machine users that `machineUsers` does not list.
- **authorization**: `"oauth2"` uses that machine user's client credentials; `"bearer"` uses a static token in the Secret Manager secret that `bearerSecret: { vaultName, secretKey }` names.
- **resources**: Each entry maps SCIM attributes onto a TailorDB table. `deploy` and `generate` stop when `tailorDBNamespace` does not define `tailorDBType`. A namespace declared `external: true`, or one your `db` configuration does not declare, is not checked, so check those names yourself. `deploy` and `remove` stop with `SERVICE_IN_USE` instead of deleting a table while an entry still names it.

Removing `scim`, or an entry of `resources`, deletes it on the next `deploy`. See the [SCIM Provisioning guide](https://docs.tailor.tech/guides/auth/scim) for attribute types, path expressions, and the endpoint URL.

## Auth Connections

Auth connections enable OAuth2 authentication with external providers (Google, Microsoft 365, QuickBooks, etc.) for application-to-application flows. Functions can access connection tokens at runtime via `authconnection.getConnectionToken()` (from `@tailor-platform/sdk/runtime`).

For the official Tailor Platform documentation, see [AuthConnection Guide](https://docs.tailor.tech/guides/auth/authconnection).

> [!NOTE]
> Deploy updates connections **in-place**, preserving the OAuth token. If the connection requires re-authorization after an update, the deploy will warn you:
>
> ```bash
> tailor authconnection authorize --name <connection-name>
> # Or via the Console:
> tailor authconnection open
> ```

### Setup Flow

Setting up an auth connection requires two steps:

1. **Create** the connection (registers the OAuth2 provider credentials)
2. **Authorize** the connection (runs the OAuth2 flow to obtain and store tokens)

Both steps are needed regardless of whether you manage connections via config or CLI.

### Configuration

Define connections in `defineAuth()`:

```typescript
import { defineAuth } from "@tailor-platform/sdk";

export const auth = defineAuth("my-auth", {
  // ... other auth config
  connections: {
    "google-connection": {
      type: "oauth2",
      providerUrl: "https://accounts.google.com",
      issuerUrl: "https://accounts.google.com",
      clientId: process.env.GOOGLE_CLIENT_ID!,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
    },
  },
});
```

After `tailor deploy`, authorize the connection:

```bash
tailor authconnection authorize --name google-connection \
  --scopes "openid,profile,email"
```

The authorize command opens a browser for the OAuth2 flow. The authorization code is sent to the platform, which exchanges it for tokens using the client secret registered in the connection config.

### Connection Config Fields

| Field          | Type     | Required | Description                                 |
| -------------- | -------- | -------- | ------------------------------------------- |
| `type`         | `string` | Yes      | Connection type. Currently only `"oauth2"`. |
| `providerUrl`  | `string` | Yes      | OAuth2 provider URL.                        |
| `issuerUrl`    | `string` | Yes      | OAuth2 issuer URL for JWT validation.       |
| `clientId`     | `string` | Yes      | OAuth2 client ID.                           |
| `clientSecret` | `string` | Yes      | OAuth2 client secret.                       |
| `authUrl`      | `string` | No       | Override for the authorization endpoint.    |
| `tokenUrl`     | `string` | No       | Override for the token endpoint.            |

### Retrieving Connection Tokens

Use `authconnection.getConnectionToken()` from `@tailor-platform/sdk/runtime` to retrieve connection tokens at runtime. The connection name is type-checked and autocompleted against the connections defined in `defineAuth()`'s `connections`:

```typescript
import { authconnection } from "@tailor-platform/sdk/runtime";

// In a resolver, executor, or workflow:
const tokens = await authconnection.getConnectionToken("google-connection");
const response = await fetch("https://www.googleapis.com/...", {
  headers: { Authorization: `Bearer ${tokens.access_token}` },
});

// authconnection.getConnectionToken("unknown"); // Type error — only "google-connection" is allowed
```

Type narrowing is provided by the generated `tailor.d.ts` (the `ConnectionNameRegistry` interface). Run `tailor generate` (or `deploy`) after defining new connections to refresh it. Before the first generate, or when `connections` is not defined in `defineAuth()`, `getConnectionToken()` accepts any string — this also supports connections managed entirely via the CLI.

This keeps runtime files independent from `tailor.config.ts`.

See [Built-in Interfaces](https://docs.tailor.tech/guides/function/builtin-interfaces.html#auth-connection) for the full runtime API.

### CLI Management

Auth connections can also be managed via the CLI:

```bash
# Open the connections page in the Console (recommended for creating connections/tokens)
tailor authconnection open

# Authorize (opens browser for OAuth2 flow)
tailor authconnection authorize --name google-connection

# List all connections
tailor authconnection list

# Revoke a connection
tailor authconnection revoke --name google-connection
```

Connection creation and updates are handled by `tailor deploy` via the config. Deploy updates connections in-place, preserving the authorized token, and warns you if an update requires re-authorization (see the note above).

See [Auth Resource Commands](../cli/auth.md) for full CLI documentation.

## Before Login Hook

Run custom logic before a user logs in. This is useful for JIT (Just-In-Time) user provisioning — automatically creating or updating user records when a user authenticates for the first time.

```typescript
import { defineAuth } from "@tailor-platform/sdk";
import { user } from "./tailordb/user";

export const auth = defineAuth("my-auth", {
  userProfile: {
    type: user,
    usernameField: "email",
  },
  machineUsers: {
    "hook-invoker": {
      attributes: { role: "ADMIN" },
    },
  },
  hooks: {
    beforeLogin: {
      handler: async ({ claims, idpConfigName, env }) => {
        // Provision or update user based on IdP claims
        // `env` exposes the variables defined in `defineConfig({ env })`
      },
      invoker: "hook-invoker",
    },
  },
});
```

**handler**: An async function that receives `{ claims, idpConfigName, env }` and is called before each login. `claims` contains the token claims from the identity provider, `idpConfigName` is the name of the IdP configuration used for authentication, and `env` exposes the environment variables defined in `defineConfig({ env })` (the same values available via `context.env` in resolvers).

**invoker**: The machine user whose permissions are used to execute the hook. Must reference a machine user defined in the same auth configuration.

The hook is bundled together with your whole `tailor.config.ts`, so the config must not reference Node-only globals such as `process` outside a `typeof` check. `tailor deploy` fails with `FORBIDDEN_RUNTIME_GLOBAL` otherwise. See [Node-only globals](../configuration.md#node-only-globals).

### Federated identity claims

When a user signs in through a Built-in IdP OAuth provider (Google or Microsoft), the upstream provider's profile is available on `claims.federated_identity`. It is `undefined` for password logins, so guard before reading it. Commonly present claims (`name`, `given_name`, `family_name`, `picture`, `locale`) are typed; any other claim the provider issues is forwarded as-is. Availability varies by provider (for example, Microsoft does not issue `picture`).

```typescript
hooks: {
  beforeLogin: {
    handler: async ({ claims }) => {
      const federated = claims.federated_identity;
      if (federated?.provider === "google") {
        // Populate the user record from the upstream profile
        const avatarUrl = federated.claims.picture;
      }
    },
    invoker: "hook-invoker",
  },
}
```

### Password age claim

For a user with a Built-in IdP password, `claims.password_updated_at` holds when the password was last set, in seconds since the Unix epoch. It is `undefined` for users without a password. Throw from the handler to reject a sign-in whose password is older than your policy allows.

```typescript
const MAX_PASSWORD_AGE_SECONDS = 90 * 24 * 60 * 60;

hooks: {
  beforeLogin: {
    handler: async ({ claims }) => {
      const updatedAt = claims.password_updated_at;
      if (updatedAt !== undefined && Date.now() / 1000 - updatedAt > MAX_PASSWORD_AGE_SECONDS) {
        throw new Error("Password expired");
      }
    },
    invoker: "hook-invoker",
  },
}
```

## Session Events

`publishSessionEvents` has the Auth service publish an event each time it issues, refreshes, or revokes an access token, including machine user tokens. Executors with an [auth access token trigger](./executor.md#auth-access-token-triggers) consume them.

```typescript
const auth = defineAuth("my-auth", {
  // ...
  publishSessionEvents: true,
});
```

**Auto-configuration:** When `publishSessionEvents` is omitted, `deploy` sets it from the executors taking part in the same run: `true` while an enabled one has an access token trigger that subscribes to this Auth service (its `auth` option, or the only Auth service its config uses), and `false` once none does. Removing the last such trigger turns publishing back off on the next `deploy`, as does disabling the last executor that carries one. Set the value explicitly to override:

- `publishSessionEvents: true`: always publish events.
- `publishSessionEvents: false`: never publish events. `deploy` rejects this with an error if an enabled executor with an access token trigger subscribing to it takes part in the same run — either remove `publishSessionEvents: false` or remove the matching trigger.

**Referencing the Auth service from another config:** an executor in a config that references the Auth service with `external: true` enables publishing the same way, as long as the config that defines the Auth service takes part in the same `deploy` (`--config a,b`). When that is a `defineConfig()` config, `deploy` records the dependency, so deploying it alone later asks for confirmation instead of silently turning publishing off — it fails outright in a non-interactive environment. When the defining config does not take part, as with an Auth service managed by Terraform or another repository, `deploy` leaves the value as it is: set `publishSessionEvents: true` where the Auth service is defined.

## CLI Commands

Manage Auth resources using the CLI:

```bash
# Auth connections
tailor authconnection authorize --name <name>
tailor authconnection list
tailor authconnection revoke --name <name>

# List machine users
tailor machineuser list

# Get machine user token
tailor machineuser token <name>

# List OAuth2 clients
tailor oauth2client list

# Get OAuth2 client credentials
tailor oauth2client get <name>
```

See [Auth Resource Commands](../cli/auth.md) for full documentation.
