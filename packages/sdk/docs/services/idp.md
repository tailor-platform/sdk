---
description: "Set up the built-in identity provider with defineIdp to register and authenticate users and manage OAuth clients for your Auth service."
---

# IdP (Identity Provider)

IdP is a built-in identity provider service for managing user authentication.

## Overview

The Built-in IdP provides:

- User accounts and authentication (see [Accounts and User Records](#accounts-and-user-records))
- OAuth client management
- Integration with Auth service

For the official Tailor Platform documentation, see [Identity Provider Setup](https://docs.tailor.tech/tutorials/setup-auth/setup-identity-provider).

## Configuration

Configure the Built-in IdP using `defineIdp()`:

**Definition Rules:**

- **One IdP per config**: A config takes a single IdP, written as `idp: myIdp`
- **Configuration location**: Define in `tailor.config.ts` and set it as `idp`
- **Uniqueness**: IdP names must be unique within a workspace
- **Renaming**: the name identifies the IdP. Renaming it, or removing it from the config that defines it, deletes it with all its user accounts and passwords, and a later deploy does not bring them back; a renamed IdP starts empty. Keep the name once the IdP has accounts. `deploy` asks for [confirmation](../cli/application.md#deploy) before the deletion, unless you pass `--yes`.
- **Name pattern**: IdP names must be 3 to 63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit (see [Names](../configuration.md#service-configuration))
- **Arrays are deprecated**: `idp: [myIdp]` still works but is removed in v3, and so is declaring several IdPs in one config. `tailor upgrade` rewrites an array that holds one IdP; an array with several IdPs is reported for you to change by hand.
- **Workspace configs (Beta)**: a [`defineWorkspace()` config](../workspace.md#idps) declares any number of IdPs under `idp`, keyed by name, and each application exposes at most one of them in its GraphQL API. Function code reaches every IdP with `new idp.Client({ namespace })`.

```typescript
import { defineIdp, defineConfig } from "@tailor-platform/sdk";

const idp = defineIdp("my-idp", {
  clients: ["my-client"],
  permission: {
    create: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    read: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    update: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    delete: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    sendPasswordResetEmail: [{ conditions: [], permit: false }],
  },
  userAuthPolicy: { allowedEmailDomains: ["*"] },
});

export default defineConfig({
  idp,
});
```

## Options

### permission

Per-operation permission policies for IdP user management. Controls who can create, read, update, delete users, and send password reset emails.

```typescript
defineIdp("my-idp", {
  clients: ["my-client"],
  permission: {
    create: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    read: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    update: [
      {
        conditions: [
          [{ user: "role" }, "=", "ADMIN"],
          [{ newIdpUser: "name" }, "!=", { oldIdpUser: "name" }],
        ],
        permit: true,
      },
    ],
    delete: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    sendPasswordResetEmail: [{ conditions: [], permit: false }],
  },
});
```

**Operations:**

- `create` - Controls who can create IdP users
- `read` - Controls who can read IdP users
- `update` - Controls who can update IdP users
- `delete` - Controls who can delete IdP users
- `sendPasswordResetEmail` - Controls who can send password reset emails. Required unless `userAuthPolicy.disablePasswordAuth` is `true` or `gqlOperations.sendPasswordResetEmail` is `false` (the password-reset flow has no meaning when password authentication is off or the operation is disabled). Set `[{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }]` to allow, or `[]` to deny.
- `unenrollMfa` - Controls who can remove an enrolled MFA factor from a user. Required when `userAuthPolicy.enableMfa` is `true` unless `gqlOperations.unenrollMfa` is `false`; omit otherwise. Typically restricted to administrators.

**Policy fields:** each entry in an operation's policy array supports:

- `conditions` - Array of conditions evaluated for the policy (see Operands/Operators below)
- `permit` - Whether to allow (`true`) or deny (`false`) when the conditions match
- `description` - (Optional) Human-readable description of the policy

**Operands:**

- `{ user: "field" }` - Authenticated user's attribute. Built-in fields: `"id"` (user ID), `"_loggedIn"` (boolean, whether the user is authenticated). User-defined attributes (e.g., `"role"`) are also available when configured via `userProfile.attributes` or `machineUserAttributes` in `defineAuth()`
- `{ idpUser: "field" }` - IdP user field (for create/read/delete). Allowed values: `"id"`, `"name"`, `"disabled"`
- `{ oldIdpUser: "field" }` - Previous IdP user field value (for update only). Allowed values: `"id"`, `"name"`, `"disabled"`
- `{ newIdpUser: "field" }` - New IdP user field value (for update only). Allowed values: `"id"`, `"name"`, `"disabled"`
- Literal values: `string`, `boolean`, `string[]`, `boolean[]`

**Operators:** `"="`, `"!="`, `"in"`, `"not in"`

> [!WARNING]
> A policy of `[{ user: "_loggedIn" }, "=", true]` permits every authenticated user to run the operation against any IdP user. For `read` and `update` this exposes and lets them change other users' login information (such as email addresses), and for `sendPasswordResetEmail` it lets them send reset emails to anyone. Use it only when every user who can sign in to the project is trusted. For an IdP used by external users (such as business partners), restrict each operation to an administrator role as shown above. `tailor deploy` warns about each rule whose only condition is `_loggedIn`.

**Helper:** `unsafeAllowAllIdPPermission` grants full access without conditions. Intended only for development and testing.

```typescript
import { unsafeAllowAllIdPPermission } from "@tailor-platform/sdk";

defineIdp("my-idp", {
  clients: ["my-client"],
  permission: unsafeAllowAllIdPPermission,
});
```

### clients

OAuth client names that can use this IdP:

```typescript
defineIdp("my-idp", {
  clients: ["default-client", "mobile-client"],
});
```

Client names must be 3 to 63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit.

### userAuthPolicy

User authentication policy. Controls password requirements, the identifier used for login, allowed email domains, and social login providers. Every field is optional except `allowedEmailDomains`, which is required unless `useNonEmailIdentifier` is `true`. The boolean options default to disabled, and the password length fields default to a minimum of 6 and a maximum of 4096.

```typescript
defineIdp("my-idp", {
  clients: ["my-client"],
  userAuthPolicy: {
    useNonEmailIdentifier: false,
    allowedEmailDomains: ["*"],
    allowSelfPasswordReset: true,
    passwordRequireUppercase: true,
    passwordRequireLowercase: true,
    passwordRequireNonAlphanumeric: true,
    passwordRequireNumeric: true,
    passwordMinLength: 8,
    passwordMaxLength: 128,
  },
});
```

**Login behavior:**

- `useNonEmailIdentifier` - Allow a non-email identifier (username) instead of requiring an email address. Default `false`.
- `allowSelfPasswordReset` - Show the "Forgot password?" flow so users can reset their own password. Default `false`.
- `disablePasswordAuth` - Remove password authentication entirely. Default `false`. Requires at least one social login provider to be enabled.

**Password requirements:**

- `passwordRequireUppercase` - Require at least one uppercase letter. Default `false`.
- `passwordRequireLowercase` - Require at least one lowercase letter. Default `false`.
- `passwordRequireNumeric` - Require at least one numeric character. Default `false`.
- `passwordRequireNonAlphanumeric` - Require at least one non-alphanumeric character. Default `false`.
- `passwordMinLength` - Minimum password length. Must be between 6 and 30. Default `6`.
- `passwordMaxLength` - Maximum password length. Must be between 6 and 4096. Default `4096`.

**Password expiration:** the IdP does not expire passwords on its own, but it records when each user's password was last set so you can enforce your own policy. The `User` records returned by `idp.Client` expose it as `passwordUpdatedAt` (an ISO 8601 string, or `null` for users without a password), for example to find expired passwords in a scheduled executor. To block sign-in with an expired password, read `claims.password_updated_at` in the Auth `beforeLogin` hook (see [Auth](./auth.md#password-age-claim)).

**Email domains and social login:**

- `allowedEmailDomains` - Restrict registration to these email domains. Required unless `useNonEmailIdentifier` is `true`. Each entry is a hostname (`example.com`), matched exactly and case-insensitively, so `example.com` does not cover `sub.example.com`. Up to 100 entries.
  - A lone `"*"` entry allows every email domain. It cannot be combined with any other entry, and it is the only way to enable `allowGoogleOauth` or `allowMicrosoftOauth` without enumerating domains.
  - `tailor deploy` fails, with or without `--dry-run` and before it applies any change, when it would create or update an IdP whose list is empty or omitted, unless `useNonEmailIdentifier` is `true`. With `--no-validate`, `--dry-run` only warns about such an IdP, and `tailor deploy` creates or updates other resources in the same run, such as secrets, static websites, and AI gateways, before it fails at the IdP. An IdP deployed earlier with an empty list keeps working, but deploy fails once it would update that IdP, which happens whenever its configuration changes and on the first deploy after the SDK version changes. Set `["*"]` to keep allowing every domain, or list the domains you accept.
- `allowGoogleOauth` - Enable the "Sign in with Google" button. Default `false`.
- `allowMicrosoftOauth` - Enable the "Sign in with Microsoft" button. Default `false`.

**MFA (TOTP):**

```typescript
import { defineIdp, defineStaticWebSite } from "@tailor-platform/sdk";

const website = defineStaticWebSite("my-frontend", { description: "App frontend" });

defineIdp("my-idp", {
  clients: ["my-client"],
  userAuthPolicy: {
    allowedEmailDomains: ["*"],
    enableMfa: true,
    requireMfa: false,
    allowedReturnOrigins: [website.url, "https://admin.example.com"],
    mfaIssuer: "My App",
  },
  permission: {
    create: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    read: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    update: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    delete: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    sendPasswordResetEmail: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    unenrollMfa: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
  },
});
```

- `enableMfa` - Make TOTP MFA available for users in this namespace. Default `false`. When enabled, users can register an authenticator app (Google Authenticator, 1Password, etc.) from the IdP self-service page.
- `requireMfa` - Force password-authenticated users to enroll and pass an MFA challenge on each sign-in. Default `false`. Social sign-in (`allowGoogleOauth` / `allowMicrosoftOauth`) is not affected; the upstream provider's MFA covers those sessions.
- `allowedReturnOrigins` - Origins the IdP self-service pages (such as `/mfa/settings`) are allowed to redirect back to. Each entry is either a literal origin (`https://app.example.com`, scheme + host + optional port, no path/query/fragment) or a static-website placeholder `<name>:url` (e.g. `website.url`) that the CLI resolves to the deployed website's URL at deployment time. Required when `enableMfa` is `true`. Up to 50 entries, each listed once and at most 253 characters.
- `mfaIssuer` - Label shown next to the user account in authenticator apps when TOTP is enrolled. Up to 64 characters. Falls back to `"Tailor Platform IdP"` when empty.

**Constraints:** the following combinations are rejected at parse time.

- `passwordMinLength` must be less than or equal to `passwordMaxLength`.
- A non-empty `allowedEmailDomains` cannot be combined with `useNonEmailIdentifier: true` (an empty list is allowed). Enabling `allowGoogleOauth` or `allowMicrosoftOauth` is likewise rejected with `useNonEmailIdentifier: true` (leaving them `false` or unset is fine).
- `allowGoogleOauth` requires a non-empty `allowedEmailDomains` (`["*"]` to allow every domain).
- `allowMicrosoftOauth` requires both a non-empty `allowedEmailDomains` (`["*"]` to allow every domain) and `disablePasswordAuth: true`.
- `allowedEmailDomains` entries must each be a hostname or `"*"`, must be unique when compared case-insensitively, and number at most 100. `"*"` cannot appear alongside another entry.
- `disablePasswordAuth` requires `allowGoogleOauth` or `allowMicrosoftOauth`, and cannot be combined with `allowSelfPasswordReset`.
- `requireMfa: true` requires `enableMfa: true`.
- `enableMfa: true` requires at least one entry in `allowedReturnOrigins`.
- `enableMfa: true` requires `permission` to be defined and to include an explicit `unenrollMfa` policy (an empty array `[]` to deny is fine), unless `gqlOperations.unenrollMfa` is `false` (or `gqlOperations: "query"`, which normalizes to the same), in which case the operation is turned off and the policy may be omitted.

**Runtime API:** function code can inspect and revoke a user's enrolled factor through `idp.Client`. The `User` records returned by `user`, `userByName`, `users`, `createUser`, and `updateUser` expose `mfaEnrolled` (boolean) and `mfaFactorIds` (string array), and `client.unenrollMfa({ userId, mfaFactorId })` removes a single factor. The factor ID to pass back is one of the entries in `user.mfaFactorIds`. Calling `unenrollMfa` requires the `unenrollMfa` permission above.

```typescript
import { idp } from "@tailor-platform/sdk/runtime";

const client = new idp.Client({ namespace: "my-idp" });
const user = await client.user("user-id");
if (user.mfaEnrolled) {
  for (const factorId of user.mfaFactorIds) {
    await client.unenrollMfa({ userId: user.id, mfaFactorId: factorId });
  }
}
```

### gqlOperations

Controls which GraphQL user-management operations the IdP exposes. All operations are enabled by default. Use this to turn operations off entirely, independent of the `permission` policies that decide who may call them.

```typescript
defineIdp("my-idp", {
  clients: ["my-client"],
  gqlOperations: {
    create: true,
    read: true,
    update: true,
    delete: false,
    sendPasswordResetEmail: false,
    requestMfaSettingsUrl: false,
    unenrollMfa: false,
  },
});
```

**Fields:** each field defaults to `true` (enabled). Set a field to `false` to disable that operation.

- `create` - The `_createUser` mutation.
- `read` - The `_users` and `_user` query operations.
- `update` - The `_updateUser` mutation.
- `delete` - The `_deleteUser` mutation.
- `sendPasswordResetEmail` - The `_sendPasswordResetEmail` mutation.
- `requestMfaSettingsUrl` - The `_requestMfaSettingsUrl` query that issues a self-service URL for MFA settings.
- `unenrollMfa` - The `_unenrollMfa` mutation that removes a user's enrolled MFA factor. When set to `false`, `permission.unenrollMfa` may be omitted even with `userAuthPolicy.enableMfa: true`.

**Shortcut:** pass the string `"query"` to expose a read-only IdP. It enables the queries (`read`, `requestMfaSettingsUrl`) and disables every mutation.

```typescript
defineIdp("my-idp", {
  clients: ["my-client"],
  gqlOperations: "query",
});
```

### authorization (optional, legacy)

Legacy access control field. Use `permission` instead for fine-grained per-operation control. This field is kept for backward compatibility.

```typescript
defineIdp("my-idp", {
  clients: ["default-client"],
  authorization: "loggedIn", // Only logged-in users can manage
});
```

**Values:**

- `"insecure"` - No authentication required (use only for development)
- `"loggedIn"` - Requires authenticated user
- `{ cel: "<expression>" }` - Custom authorization logic using CEL

### emailConfig

Namespace-level email configuration defaults. Per-request values take priority over these defaults.

```typescript
defineIdp("my-idp", {
  clients: ["my-client"],
  permission: {
    create: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    read: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    update: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    delete: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    sendPasswordResetEmail: [{ conditions: [], permit: false }],
  },
  emailConfig: {
    fromName: "My App",
    passwordResetSubject: "Reset your password",
  },
});
```

**Fields:**

- `fromName` - Default sender display name for emails. Empty means use mailer default.
- `passwordResetSubject` - Default subject for password reset emails. Empty means use localized default.

**Validation:** Each field must be 200 characters or less and must not contain newline characters.

### lang

UI language for the IdP-hosted pages such as the login and password reset screens.

```typescript
defineIdp("my-idp", {
  clients: ["my-client"],
  lang: "ja",
});
```

**Values:** `"en"` or `"ja"`.

### publishEvents

Publish IdP user lifecycle events (`idp.user.created`, `idp.user.updated`, `idp.user.deleted`). These events are consumed by executors that use `idpUserCreatedTrigger`, `idpUserUpdatedTrigger`, `idpUserDeletedTrigger`, or `idpUserTrigger`.

```typescript
defineIdp("my-idp", {
  clients: ["my-client"],
  publishEvents: true,
});
```

**Auto-configuration:** When `publishEvents` is omitted, `deploy` sets it from the executors taking part in the same run: `true` while one of their `idpUser` triggers targets this IdP, and `false` once none does. Removing the last such trigger turns publishing back off on the next `deploy`, as does disabling the last executor that carries one. Targeting is per-IdP: an executor specifies which IdP it subscribes to via the trigger's `idp` option (required in multi-IdP projects). Set the value explicitly to override:

- `publishEvents: true`: always publish events.
- `publishEvents: false`: never publish events. `deploy` rejects this with an error if an `idpUser` trigger taking part in the same run targets this IdP — either remove `publishEvents: false` or remove the matching trigger.

**Sharing an IdP across configs:** an executor in another config auto-enables publishing the same way, as long as both configs take part in the same `deploy` (`--config a,b`). `deploy` records that dependency, so deploying the owning config alone later asks for confirmation instead of silently turning publishing off — it fails outright in a non-interactive environment. Set `publishEvents: true` on the IdP to keep it on regardless of which configs take part. `deploy` and `remove` stop with `SERVICE_IN_USE` instead of deleting an IdP that another application's executor subscribes to.

## Accounts and User Records

To sign in, a user needs an account in the IdP and a record in the [`userProfile`](./auth.md#user-profile) table whose `usernameField` equals the account's name exactly, including upper and lower case. A change to one does not change the other. A [`beforeLogin` hook](./auth.md#before-login-hook) can create the record during the sign-in.

The sign-in page has no sign-up. `createUser()` of `idp.Client` or the `_createUser` mutation makes an account. With `allowGoogleOauth` or `allowMicrosoftOauth`, a first sign-in through that provider makes one too, without a password.

Change the record and the account in one resolver, and the account inside the transaction, so that the record rolls back when the account cannot be changed:

```typescript
import { createResolver, t } from "@tailor-platform/sdk";
import { idp } from "@tailor-platform/sdk/runtime";
import { getDB } from "../generated/tailordb";

export default createResolver({
  name: "saveUser",
  operation: "mutation",
  permission: [
    {
      conditions: [
        [{ user: "role" }, "=", "ADMIN"],
        [{ user: "active" }, "=", true],
      ],
      permit: true,
    },
  ],
  invoker: "admin",
  input: { id: t.uuid(), email: t.string(), active: t.bool() },
  output: t.bool(),
  body: async ({ input }) => {
    const accounts = new idp.Client({ namespace: "my-idp" });
    await getDB("tailordb")
      .transaction()
      .execute(async (trx) => {
        const user = await trx
          .selectFrom("User")
          .select("email")
          .where("id", "=", input.id)
          .forUpdate()
          .executeTakeFirstOrThrow();
        await trx
          .updateTable("User")
          .set({ email: input.email, active: input.active })
          .where("id", "=", input.id)
          .execute();
        const account = await accounts.userByName(user.email);
        await accounts.updateUser({ id: account.id, name: input.email, disabled: !input.active });
      });
    return true;
  },
});
```

The conditions read `role` and `active` from the caller, so set both in the [`attributes`](./auth.md#user-profile) of `userProfile`: `{ role: true, active: true }`. A machine user passes them only with `active: true` in its own `attributes`. Without the condition on `active`, a disabled admin could enable themselves again, since a token issued before still works.

`idp.Client` acts as the function's invoker, so `invoker` names a machine user that the IdP's [`permission`](#permission) admits. `userByName()` fails with `permission denied` for a name without an account, too.

The account does not roll back: if the resolver fails after it changed the account, such as when the transaction cannot commit, set the account's name back to that of the record before you run the resolver again.

- **Create**: insert the record, then call `createUser({ name, password })`. It fails for a name that an account already has.
- **Rename**: `updateUser({ id, name })` keeps the password. The old name stops signing in. When the record can also change elsewhere, such as through the generated GraphQL API, rename the account from a [record trigger](./executor.md#record-triggers). Until that has run, the account signs in as whichever record holds the old name, so do not give the name to another record in the meantime. When the trigger [fails or does not start](./tailordb/index.md#permissions), that lasts until you rename the account yourself.
- **Disable**: `updateUser({ id, disabled: true })` and `deleteUser()` stop new sign-ins only: a refresh token issued before gets new access tokens until its own [lifetime](./auth.md#oauth-20-clients) ends, after 7 days by default. To stop tokens at once, delete the record, or require `active` as `saveUser` does in all your permissions, those of the `User` table and of the IdP included: where one checks only `role`, a disabled admin can still enable themselves through the generated `updateUser` or `_updateUser` mutation.
- **Delete**: delete the account with the record. An account left behind signs in as the next record that gets its name, with the earlier user's password.

## Using idp.provider()

The `idp.provider()` method creates a type-safe reference to the IdP for use in Auth configuration. The client name is validated at compile time against the clients defined in the IdP.

```typescript
import { defineIdp, defineAuth, defineConfig } from "@tailor-platform/sdk";
import { user } from "./tailordb/user";

const idp = defineIdp("my-idp", {
  clients: ["default-client", "mobile-client"],
  permission: {
    create: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    read: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    update: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    delete: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
    sendPasswordResetEmail: [{ conditions: [], permit: false }],
  },
  userAuthPolicy: { allowedEmailDomains: ["*"] },
});

const auth = defineAuth("my-auth", {
  userProfile: {
    type: user,
    usernameField: "email",
    attributes: { role: true },
  },
  // Type-safe: only "default-client" or "mobile-client" are allowed
  idProvider: idp.provider("my-provider", "default-client"),
});

export default defineConfig({
  idp,
  auth,
});
```

**Parameters:**

```typescript
idp.provider(
  "provider-name", // Name for the provider reference
  "client-name", // Must be one of the clients defined in the IdP
);
```

The second argument only accepts client names that were defined in the `clients` array of the IdP configuration. `deploy` and `remove` stop with `SERVICE_IN_USE` instead of deleting a client, or the IdP that holds it, while an Auth service still names it this way, including an Auth service of another application, or while an executor's `webhook` header, an Auth service's OIDC or SCIM config, or an OTLP exporter still names the secret in the client's vault, `idp-<namespace>-<client>`.
