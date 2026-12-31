---
description: "Define TailorDB tables in TypeScript with field types, relations, permissions, hooks, and validations, and get a generated GraphQL API."
---

# TailorDB

TailorDB is a type-safe database service for defining and managing data models on the Tailor Platform.

## Overview

TailorDB provides:

- Type-safe schema definitions using TypeScript
- Automatic GraphQL API generation (CRUD operations)
- Relations between tables with automatic index and foreign key constraints
- Permission system for access control
- Field-level hooks and validations
- [Replication](./replication.md) of tables into a BigQuery dataset you own
- [SQL access](./sql.md) from functions and migration scripts, within the subset of SQL TailorDB accepts

For the official Tailor Platform documentation, see [TailorDB Guide](https://docs.tailor.tech/guides/tailordb/overview).

## Table Definition

Define TailorDB tables in files matching glob patterns specified in `tailor.config.ts`.

**Definition Rules:**

- **Multiple tables per file**: You can define multiple TailorDB tables in a single file
- **Export method**: Use named exports (`export const`)
- **Export both value and type**: Always export both the runtime value and TypeScript type
- **Table names**: Use 1-63 ASCII letters or digits, starting with an uppercase letter
- **Uniqueness**: Table names must be unique across all TailorDB namespaces in the application, or, in a [`defineWorkspace()` config](../../workspace.md#services-and-applications) (Beta), across the TailorDB namespaces each application lists

```typescript
import { db } from "@tailor-platform/sdk";

// Export both value and type
export const user = db.table("User", {
  name: db.string(),
  email: db.string().unique(),
  age: db.int(),
  ...db.fields.timestamps(),
});
export type user = typeof user;

// You can define multiple tables in the same file
export const role = db.table("Role", {
  name: db.string().unique(),
});
export type role = typeof role;
```

Specify plural form by passing an array as first argument:

```typescript
db.table(["User", "UserList"], {
  name: db.string(),
});
```

Pass a description as second argument:

```typescript
db.table("User", "User in the system", {
  name: db.string(),
});
```

## Field Types

| Method                            | TailorDB | TypeScript     |
| --------------------------------- | -------- | -------------- |
| `db.string()`                     | String   | string         |
| `db.int()`                        | Integer  | number         |
| `db.float()`                      | Float    | number         |
| [`db.decimal()`](#decimal-fields) | Decimal  | string         |
| `db.bool()`                       | Boolean  | boolean        |
| `db.date()`                       | Date     | string         |
| `db.datetime()`                   | DateTime | Date \| string |
| `db.time()`                       | Time     | string         |
| `db.uuid()`                       | UUID     | string         |
| [`db.enum()`](#enum-fields)       | Enum     | string         |
| [`db.object()`](#object-fields)   | Nested   | object         |

### Optional and Array Fields

```typescript
db.string({ optional: true });
db.string({ array: true });
db.string({ optional: true, array: true });
```

### Decimal Fields

Decimal fields are stored as strings to preserve precision. The optional `scale`
parameter sets the number of digits after the decimal point and must be an
integer between 0 and 12. When `scale` is omitted, the platform default of 6 is
used.

```typescript
// Default scale (6 decimal places)
db.decimal();

// Custom scale (2 decimal places)
db.decimal({ scale: 2 });

// Optional with custom scale
db.decimal({ scale: 4, optional: true });
```

Values are rounded half-up to fit the configured scale before being stored.
Negative values follow the same rule based on absolute magnitude:

| Input         | Scale | Stored       |
| ------------- | ----- | ------------ |
| `"1.234"`     | 2     | `"1.23"`     |
| `"1.235"`     | 2     | `"1.24"`     |
| `"-1.235"`    | 2     | `"-1.24"`    |
| `"1.5"`       | 0     | `"2"`        |
| `"1.123456"`  | 6     | `"1.123456"` |
| `"1.1234567"` | 6     | `"1.123457"` |

SQL writes, such as Kysely queries in a resolver or a migration script, do not round the elements of
a decimal array (`db.decimal({ array: true })`) or a decimal inside `db.object()`. These values keep
the extra digits until a GraphQL update of the record rounds them. Round them before you write them,
for example with `new Decimal(value).toFixed(2)`.

To work with [`Decimal`](https://mikemcl.github.io/decimal.js/) values from decimal.js instead of
strings, use `t.decimal({ as: "decimal" })` in a [resolver](../resolver.md#decimal-values) and the
[`decimal` option of `kyselyTypePlugin`](../../configuration.md#plugins-beta) for Kysely queries.

### Enum Fields

Enum fields must define at least one allowed value. Empty arrays are rejected during `tailor deploy` and `tailor tailordb migration generate`.

```typescript
db.enum(["red", "green", "blue"]);
db.enum([
  { value: "active", description: "Active status" },
  { value: "inactive", description: "Inactive status" },
]);
```

### Object Fields

```typescript
// Object field
db.object({
  street: db.string(),
  city: db.string(),
  country: db.string(),
});

// Object array field
db.object(
  {
    id: db.uuid(),
    name: db.string(),
    size: db.int(),
  },
  { array: true },
);

// Optional object array field
db.object(
  {
    kind: db.string(),
    days: db.int(),
  },
  { optional: true, array: true },
);
```

## Field Modifiers

### Description

```typescript
db.string().description("User's full name");
```

### Index / Unique

```typescript
db.string().index();
db.string().unique();
```

`.unique()` and `.index()` also work on a field inside a `db.object()` that is not an array: with `.unique()` the value must be unique across rows, while `.index()` only indexes it and still allows duplicates. Inside an array of objects (`db.object(..., { array: true })`) the platform does not reject duplicate values, so both are rejected there with an error, as on an array field.

`.unique()` and `.index()` cannot be set on a `db.object()` field itself, whether it is a table field or a member of another `db.object()`, because the platform cannot index an object value.

A project that already uses `.unique()` or `.index()` on a field inside a `db.object()` was deployed with the setting stored as off, so its next `tailor deploy` stops with `MIGRATION_REMOTE_DRIFT`, and `tailor tailordb migration validate` fails the same way. `tailor tailordb migration generate` reports no differences. Run `tailor deploy --no-schema-check` once to apply the setting. If stored rows already hold duplicate values for a field that gains `.unique()`, that deploy fails and the schema stays unchanged until the duplicates are resolved.

A project that sets `.unique()` or `.index()` on a member that is itself a `db.object()` now fails with an error naming the field. Remove the modifier. Then, in a namespace with `migration.directory`, run `tailor tailordb migration generate` and `tailor deploy --no-schema-check` once; later deploys need no flag.

### Relations

Add a relation to field with automatic index and foreign key constraint:

```typescript
const role = db.table("Role", {
  name: db.string(),
});

const user = db.table("User", {
  name: db.string(),
  roleId: db.uuid().relation({
    type: "n-1",
    toward: { table: role },
  }),
});
```

`toward.type` is a deprecated alias for `toward.table` and will be removed in v3; `tailor upgrade` offers a codemod to rewrite it.

For one-to-one relations, use `type: "1-1"`:

```typescript
const userProfile = db.table("UserProfile", {
  userId: db.uuid().relation({
    type: "1-1",
    toward: { table: user },
  }),
  bio: db.string(),
});
```

For foreign key constraint without creating a relation, use `type: "keyOnly"`:

```typescript
const user = db.table("User", {
  roleId: db.uuid().relation({
    type: "keyOnly",
    toward: { table: role },
  }),
});
```

A `keyOnly` relation does not make the field unique; add `.unique()` to the field to make it unique.

A relation can also be set on a field inside `db.object()`, where it adds only the foreign key constraint to the inner field, and `.unique()` and `.index()` set on that field work as described in [Index / Unique](#index--unique).

```typescript
const order = db.table("Order", {
  items: db.object(
    {
      productId: db.uuid().relation({
        type: "keyOnly",
        toward: { table: product },
      }),
      quantity: db.int(),
    },
    { array: true },
  ),
});
```

A relation inside `db.object()` can point at its own table, for example `links.parentID` on `Node`. `tailor seed apply` inserts a row before the rows that point at it, in whatever order the seed data lists them, and follows every element of an array. This needs a unique `id` on every row, and a reference must match the referenced value exactly, including letter case. Otherwise the rows can be inserted in the order the file lists them. The data copy that a table rename generates inserts such references as null and restores them once every row exists.

Create relations against different fields using `toward.key`:

```typescript
const user = db.table("User", {
  email: db.string().unique(),
});

const userProfile = db.table("UserProfile", {
  userEmail: db.string().relation({
    type: "1-1",
    toward: { table: user, key: "email", as: "user" },
  }),
});
```

`userEmail` does not end in `ID`, `Id`, or `id`, so this example specifies the forward relation
name with `toward.as`.

A relation field must have the same type as the field it points at: `db.uuid()` for the default
`id`, and the type of the `toward.key` field otherwise. The SDK rejects a relation whose types
differ, such as a `db.string()` field related to `id`. A custom `toward.key` must be unique,
through `.unique()` or a one-to-one relation.

Customize relation names using `toward.as` / `backward` options:

```typescript
const userProfile = db.table("UserProfile", {
  userId: db.uuid().relation({
    type: "1-1",
    toward: { table: user, as: "base" },
    backward: "profile",
  }),
});
```

This generates the following GraphQL types:

```graphql
type UserProfile {
  userId: ID!
  base: User # toward.as: access User from UserProfile
}

type User {
  id: ID!
  profile: UserProfile # backward: access UserProfile from User
}
```

- `toward.as` - Customizes the field name for accessing the related table from this table
- `backward` - Customizes the field name for accessing this table from the related table

Relation names share the same GraphQL field namespace as fields, files, and other relations on
the table. The SDK rejects duplicate or empty relation names. When `toward.as` is omitted, the
default forward name comes from the relation field name with a trailing `ID`, `Id`, or `id`
removed. This lets multiple fields point to the same target table with distinct forward names:

```typescript
const post = db.table("Post", {
  authorID: db.uuid().relation({
    type: "n-1",
    toward: { table: user },
    backward: "authoredPosts",
  }),
  reviewerID: db.uuid().relation({
    type: "n-1",
    toward: { table: user },
    backward: "reviewedPosts",
  }),
});
```

These fields generate the forward names `author` and `reviewer`. A relation field without one of
the recognized ID suffixes needs an explicit `toward.as`, because its generated forward name
would conflict with the field itself.

Use `toward.as` or `backward` when a generated relation name would conflict with an existing
field, files entry, or relation on the same table.

### Hooks

Add hooks to execute functions during data creation or update.

#### Field-level Hooks

Set hooks directly on individual fields.

Create hooks receive:

- `input`: The field value from the input: `undefined` when the input leaves the field out, `null` when it sets the field to null
- `invoker`: Principal performing the operation
- `now`: Operation timestamp (`Date`), shared across all hooks in the same operation

Update hooks receive the same arguments plus:

- `oldValue`: The previous field value (null only for optional fields)

```typescript
db.string().hooks({
  create: ({ invoker }) => invoker?.id ?? "",
  update: ({ input, oldValue }) => input ?? oldValue,
});
```

Field-level hooks operate on a single field and cannot access other fields. Use table-level hooks for cross-field logic.

#### Table-level Hooks

Set hooks across multiple fields using `db.table().hooks()`. The hook returns an object with the fields to override. When both field-level and table-level hooks exist for the same field, table-level hooks take priority.

Create hooks receive:

- `input`: The submitted record data, with the results of field-level hooks and defaults applied. It has `id` only when the input includes it (a string, or `null`), and an optional field only when the input sets it or a field-level hook or default fills it. `.serial()` fields are not in it
- `invoker`: Principal performing the operation
- `now`: Operation timestamp (`Date`), shared across all hooks in the same operation

Update hooks receive `invoker` and `now` as above, plus:

- `input`: Only the fields the update input sets, with the results of field-level update hooks applied
- `oldRecord`: The existing record (non-null). A field it has no value for, such as an optional field left out on create and never set since, is `null`

```typescript
export const customer = db
  .table("Customer", {
    firstName: db.string(),
    lastName: db.string(),
    fullName: db.string(),
  })
  .hooks({
    create: ({ input }) => ({
      fullName: `${input.firstName} ${input.lastName}`,
    }),
    update: ({ input, oldRecord }) => ({
      fullName: `${input.firstName ?? oldRecord.firstName} ${input.lastName ?? oldRecord.lastName}`,
    }),
  });
```

Use `now` to stamp several fields with the exact same instant:

```typescript
export const order = db
  .table("Order", {
    createdAt: db.datetime(),
    updatedAt: db.datetime(),
  })
  .hooks({
    create: ({ now }) => ({ createdAt: now, updatedAt: now }),
    update: ({ now }) => ({ updatedAt: now }),
  });
```

**Note:** `.hooks()` can only be called once on a table. Duplicate table-level calls fail at compile time and throw at runtime.

#### Hooks and Required Inputs

What fills a required field decides whether a create may leave it out, in GraphQL and in the generated types alike:

| Required field with                         | GraphQL create input | Insert type of `getDB()` |
| ------------------------------------------- | -------------------- | ------------------------ |
| `.default()` or a field-level `create` hook | Optional             | Optional                 |
| A table-level `create` hook                 | Required             | Required                 |
| Only an `update` hook                       | Required             | Required                 |
| `.serial()`                                 | Not in the input     | Must be left out         |

To let a create leave out a field that a table-level `create` hook fills, give the field a `.default()` too: the hook's value replaces the default. Every field of the GraphQL update input is optional.

### Validation

Add validation rules to fields. Validators run after hooks.

Field-level and table-level validators must be synchronous: do not use `async`/`await`. Validation does not wait for asynchronous work, so issues reported after an `await` would be lost. Async validators are rejected at build time.

**Note:** A field's validators are not called for an optional field that has no value, such as one a create leaves out and no update has set, or for a required field set to `null`, which fails as required instead. So `value` always has the field's declared type, and is `null` only when an optional field is set to `null`. For array fields, the validator is called once with the complete array, not per element:

```typescript
// value is string[], not string
db.string({ array: true }).validate(({ value }) =>
  value.length >= 2 ? undefined : "Select at least two",
);
```

#### Field-level Validation

Set validators directly on individual fields. Each validator receives `{ value }` (the field value after hooks) and returns an error message string to fail, or void to pass:

```typescript
db.string().validate(
  ({ value }) => (value.includes("@") ? undefined : "Must contain @"),
  ({ value }) => (value.length >= 5 ? undefined : "Must be at least 5 characters"),
);
```

#### Table-level Validation

Set a validator across all fields using `db.table().validate()`. The validator receives `{ newRecord, oldRecord, invoker }` and an `issues()` callback to report errors per field. In `newRecord` and `oldRecord`, a field that has no value is `null`. On create, `oldRecord` is `null`, and `newRecord.id` and `.serial()` fields can be `null` because they are assigned when the record is saved; check `oldRecord !== null` before reading them as strings or numbers:

```typescript
export const user = db
  .table("User", {
    name: db.string(),
    email: db.string(),
  })
  .validate(({ newRecord }, issues) => {
    if (newRecord.name.length <= 5) {
      issues("name", "Name must be longer than 5 characters");
    }
    if (!newRecord.email.includes("@")) {
      issues("email", "Must contain @");
    }
  });
```

### Defaults

Set a default value for a required field on create. The field becomes optional in the create input — the default fills in when no value is provided:

```typescript
db.int().default(0);
db.string().default("pending");
```

For datetime/date/time fields, pass `"now"` to use the operation timestamp. A date field gets its UTC date (`YYYY-MM-DD`), and a time field its UTC time (`HH:mm`):

```typescript
db.datetime().default("now");
db.date().default("now");
```

**Note:** `.validate()` can only be called once on a table. Duplicate table-level calls fail at compile time and throw at runtime.

### Code That Hooks and Validators Can Use

Hooks and validators run on the platform apart from the rest of their file, with JavaScript built-ins such as `Date`. The commands that load a table include the imports and the file's top-level `const`, `let`, `var`, and `function` declarations that its hooks and validators use, and stop with `TAILORDB_HOOK_UNRESOLVED_REFERENCE` when a hook or validator itself uses any other variable, such as `process`, a class of the file, or a parameter of the function that creates it. To use a function that creates one, call it inside the hook or validator: `(args) => atMost(10)(args)` in place of `atMost(10)`, or `(args, issues) => check(10)(args, issues)` for a validator of the table. When a function creates the field or the table, pass it the whole hook or validator in place of the value. Other code of the file that changes an included variable, such as `LIMITS.max = 5;`, is left out without a warning: write the final value in the declaration, or move both to a file that you import.

The commands warn (`tailordbScriptNamesUnavailable`) about a name that the platform does not have, such as the global `performance`, a Node.js module, or a class that an included declaration uses: a hook or validator that reads it throws, and the record is not saved. When the platform has a variable of that name too, such as for a class named `Event`, reading it does not throw: it gives the platform's variable. A hook or validator that itself reads an import such as `crypto` from `node:crypto` also gets the platform's `crypto`, without a warning, so calling a function that only Node.js has, such as `crypto.createHash()`, throws.

The create hooks of a table, field-level and table-level together, can have at most 10,000 characters, and so can its update hooks and its validators. The code they use counts, and so does the code that the SDK adds for each field. When they have more, `tailor deploy` stops with `DEPLOY_VALIDATION_FAILED` before it changes anything.

### Vector Search

```typescript
db.string().vector();
```

### Serial / Auto-increment

```typescript
db.int().serial({
  start: 1,
  maxValue: 100,
});

db.string().serial({
  start: 1,
  format: "CUST_%d",
});
```

`format` holds exactly one of `%d` (decimal), `%o` (octal), `%x` (lowercase hexadecimal), or `%X` (uppercase hexadecimal), optionally with a width: `%5d` pads with spaces and `%05d` with zeros, to at least 5 characters. Write a literal `%` as `%%`. The format is at most 32 characters.

A serial field cannot be used inside a `db.object()` field.

Changing `start` on a deployed serial field restarts its numbering at the new `start`. Keep it above the highest number the field holds, or later records get numbers already in use: on a unique field their creates fail with `key already exists`, and on any other field two records share a number.

SQL can write a number itself, which neither the GraphQL create input nor the types of `getDB()` accept. Such a write does not move the counter, so later creates reach the same numbers. To move the counter past them, raise `start` above the highest number and deploy, or, without a deploy, insert records that leave the field out until the counter has passed them: each takes a number, also when you delete the record or roll the insert back. With `gapless: true`, an insert that fails or is rolled back takes none, so raise `start` instead. To have records numbered instead, leave the field out of the `INSERT`. Truncating the table restarts its numbering at `start`, and [`tailor data clone`](../../data-clone.md#what-is-copied) copies the counter.

> **Preview:** The `gapless` option is a preview feature. Its behavior and configuration may change before general availability.

Set `gapless: true` to number records without gaps. A number is used only by a create that commits, so a create that fails leaves no hole. Numbered creates of the table run one at a time, so use it only when contiguous numbering is required. See the [TailorDB Serial documentation](https://docs.tailor.tech/guides/tailordb/fields#serial) for what the gapless guarantee covers.

```typescript
db.int().serial({
  start: 1,
  gapless: true,
});
```

### Common Fields

```typescript
export const user = db.table("User", {
  name: db.string(),
  ...db.fields.timestamps(),
});
```

`db.fields.timestamps()` adds non-null `createdAt` and `updatedAt` datetime fields. Both fields are populated when a record is created; provided values are preserved so seed data can use historical timestamps. `updatedAt` is also refreshed automatically when a record is updated.

## Table Modifiers

Table builder methods that set one table-level configuration can be called only once on the same table. Duplicate calls fail at compile time and throw at runtime. This applies to `.description()`, `.hooks()`, `.validate()`, `.features()`, `.indexes()`, `.files()`, `.permission()`, and `.gqlPermission()`.

Conditional assignment is still supported when only one branch calls the method:

```typescript
let user = db.table("User", {
  name: db.string(),
});

if (enableFiles) {
  user = user.files({
    avatar: "profile image",
  });
}
```

### Composite Indexes

```typescript
db.table("User", {
  firstName: db.string(),
  lastName: db.string(),
}).indexes({
  fields: ["firstName", "lastName"],
  unique: true,
  name: "user_name_idx",
});
```

### File Fields

```typescript
db.table("User", {
  name: db.string(),
}).files({
  avatar: "profile image",
});
```

Each entry holds one file per record. In GraphQL it is an object with `url`, `contentType`, `size`, `sha256sum`, and `lastUploadedAt`. While the record has no file, `url` is still set and the others are `null`; the filter `{ avatar: { exists: false } }` finds such records.

A client stores, reads, and deletes the file at `url`, with the caller's access token:

```typescript
// <application URL>/files/tailordb/<namespace>/<table>/<field>/<record ID>
const { url } = user.avatar;
const headers = { Authorization: `Bearer ${accessToken}` };

await fetch(url, {
  method: "PUT",
  headers: { ...headers, "Content-Type": blob.type || "application/octet-stream" },
  body: blob,
});
const stored = await fetch(url, { headers });
await fetch(url, { method: "DELETE", headers });
```

| Method   | `.permission()` must allow | Behavior                                                                                                                              |
| -------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `PUT`    | `read` and `update`        | Stores or replaces the file and answers 200. Needs a `Content-Type`, which `GET` returns, and a body that is not empty, up to 100 MiB |
| `GET`    | `read`                     | Returns the file, or 404 while there is none. Also needs a `.gqlPermission()` policy that permits `read`                              |
| `DELETE` | `read` and `delete`        | Deletes the file and answers 202                                                                                                      |

- A table with file fields needs a `.gqlPermission()`, also with its GraphQL operations [turned off](#graphql-operations).
- A caller whom no `.gqlPermission()` policy permits `read` gets 403 from `GET`. Otherwise, a caller who cannot read the record gets 404, and one who can read it but not change it gets 403 from `PUT` and `DELETE`.
- Create the record first, then store its file. Deleting the record deletes its files.
- Storing or deleting a file changes no field of the record, `updatedAt` included, and starts no [record trigger](../executor.md#record-triggers).

Functions use `file` from `@tailor-platform/sdk/runtime`, which needs the same permissions; see [Uploading files](../../runtime.md#uploading-files) and [Reading files](../../runtime.md#reading-files).

### Features

```typescript
db.table("User", {
  name: db.string(),
}).features({
  aggregation: true,
  bulkUpsert: true,
});
```

#### Event Publishing

Enable event publishing for a table to trigger executors on record changes:

```typescript
db.table("User", {
  name: db.string(),
}).features({
  publishEvents: true,
});
```

**Behavior:**

- When `publishEvents: true`, record creation/update/deletion events are published
- When not specified, `deploy` sets it from the executors taking part in the same run: `true` while one of them uses this table with `recordCreatedTrigger`, `recordUpdatedTrigger`, or `recordDeletedTrigger`, and `false` once none does. Removing the last such trigger turns publishing back off on the next `deploy`
- When explicitly set to `false` while an executor taking part in the same run uses this table, `deploy` fails
- An executor declared with `disabled: true` never runs, so it does not count as using the table
- While a `deploy` applies pending migrations with [maintenance mode](./migration-operations.md#maintenance-mode) on, every table in the migrating namespace is restricted: the GraphQL create, update, and delete operations and bulk upsert are disabled, and the table's `read` setting is not switched off for the migration (a table the migration creates uses its configured setting), so no GraphQL request writes an intermediate schema and readable tables are not shut down. Record event publishing is also switched off so a migration script's writes do not reach executors. The rows that resolvers, executors, and workflows create, update, or delete meanwhile never publish an event either. With `maintenanceMode: false`, these restrictions are not applied. After success, the configured settings take effect. If a later migration fails, settings from the last confirmed checkpoint are restored; an uncommitted migration restores existing tables' prior settings and leaves its newly created tables restricted until a successful retry. A table that already refuses create, update, delete, and bulk upsert and publishes no record events is left as it is. Restoration is skipped if the checkpoint number or migration history changed concurrently, or if checkpoint ownership cannot be verified; the deploy then reports the namespace whose tables stay restricted and points to `tailor tailordb migration status --namespace <namespace>`. When a failed migration or a failed restoration leaves tables restricted, the deploy lists their names, and deploying again releases them once the migration completes. A table that a failed rollback could not delete or revert is also listed: when it still has the migration's pre-migration schema, deploying again runs the migration again; otherwise the next deploy stops with remote schema drift until you delete or repair that table by hand. A table left behind by a failed post-checkpoint deletion also remains read-only, and the deploy does not list it by name; the next deploy deletes it

**Use cases:**

1. **Auto-detection (recommended)**: Don't set `publishEvents` - `deploy` enables it while an executor taking part in the same run needs it

   ```typescript
   // publishEvents is automatically enabled because an executor uses this table
   export const order = db.table("Order", {
     status: db.string(),
   });

   // In executor file:
   export default createExecutor({
     trigger: recordCreatedTrigger(order),
     // ...
   });
   ```

2. **Manual enable**: Enable event publishing for external consumers or debugging

   ```typescript
   db.table("AuditLog", {
     action: db.string(),
   }).features({
     publishEvents: true, // Enable even without executor triggers
   });
   ```

3. **Explicit disable**: Disable event publishing for a table that doesn't need it (error if an executor taking part in the same run uses it)

   ```typescript
   db.table("TempData", {
     data: db.string(),
   }).features({
     publishEvents: false, // Explicitly disable
   });
   ```

**Sharing a table across configs:** an executor in another config auto-enables publishing the same way, as long as both configs take part in the same `deploy` (`--config a,b`) and the subscribing config declares the table's namespace [`external`](../../configuration.md#external-resources). `deploy` records that dependency, so deploying the owning config alone later asks for confirmation instead of silently turning publishing off — it fails outright in a non-interactive environment. Set `publishEvents: true` on the table to keep it on regardless of which configs take part. `deploy` and `remove` stop with `SERVICE_IN_USE` instead of deleting a table that another application's executor subscribes to.

#### GraphQL Operations

Control which [GraphQL operations](#generated-graphql-api) (`create`, `update`, `delete`, `read`) are exposed for a table. All operations are enabled by default.

While a `deploy` applies pending migrations with [maintenance mode](./migration-operations.md#maintenance-mode) on, the GraphQL `create`, `update`, and `delete` operations and bulk upsert are switched off across the migrating namespace, so no GraphQL request writes an intermediate schema. The `read` operation is not switched off: it keeps the setting the table has when the restrictions begin. With or without maintenance mode, a table that a migration touches follows that migration's schema from its first phase on, so a migration that changes `read` changes it before its script runs; a table no migration touches keeps its setting. A table the migration creates uses its configured `read` setting from the start. After success, the configured operations take effect. If a later migration fails while maintenance mode is on, operations from the last confirmed checkpoint are restored; an uncommitted migration restores existing tables' prior operations and leaves its newly created tables restricted until a successful retry. A table that already refuses create, update, delete, and bulk upsert and publishes no record events is left as it is. Restoration is skipped if the checkpoint number or migration history changed concurrently; the deploy then reports the namespace whose tables stay restricted, and deploying again releases them once the migration completes.

```typescript
db.table("Order", {
  status: db.string(),
}).features({
  gqlOperations: {
    delete: false, // Disable the delete mutation
  },
});
```

Use the `"query"` alias to disable all mutations at once (read-only table: `create`/`update`/`delete` false, `read` true):

```typescript
db.table("AuditLog", {
  action: db.string(),
}).features({
  gqlOperations: "query",
});
```

**Turning all operations off**

With all four operations `false`, a table has no query or mutation of its own, and `generate`/`deploy` accept it without `.gqlPermission()`. Its type stays in the GraphQL schema, and its files still depend on `.gqlPermission()`:

- Introspection still shows the names and descriptions of the table and its fields. [`disableIntrospection`](../../configuration.md#application-settings) refuses introspection for the whole application, but the error of an invalid query can still confirm a name. With a [workspace config](../../workspace.md#services-and-applications) (Beta), a table in a namespace that no application lists is not in the schema at all.
- Related tables keep their relation fields to it. Without `.gqlPermission()`, reading its records through them is denied. With it, its conditions do not apply to those reads, so use `.permission()` to limit who can read the records.
- A table with [file fields](#file-fields) still needs `.gqlPermission()`: without it, functions cannot upload, download, or delete its files, even when `.permission()` allows it. Its policies limit downloads, which need a policy that permits `read`. They do not limit uploads or deletions; use `.permission()` for those.

**Namespace-level default**

Set a default for every table in a TailorDB namespace in `tailor.config.ts`. A table's own `.features({ gqlOperations })` always takes precedence over this default. It replaces the default as a whole, so repeat the operations that the default turns off.

```typescript
// tailor.config.ts
export default defineConfig({
  db: {
    tailordb: {
      files: ["./tailordb/*.ts"],
      gqlOperations: { delete: false }, // Default for every table in this namespace
    },
  },
});
```

This default is re-evaluated on every `tailor deploy`, so changing it also updates tables that already exist on the platform, not only newly created ones.

### Field Extraction (`pickFields` / `omitFields`)

Extract subsets of fields from a `TailorDBType` for reuse in resolvers, executors, seed schemas, etc.

#### `pickFields(keys, options)`

Select specific fields and optionally modify their properties:

```typescript
const user = db.table("User", {
  id: db.uuid(),
  name: db.string(),
  email: db.string().unique(),
  ...db.fields.timestamps(),
});

// Pick id, createdAt, and updatedAt, making them optional
user.pickFields(["id", "createdAt", "updatedAt"], { optional: true });
```

Available options:

| Option     | Effect                                |
| ---------- | ------------------------------------- |
| `optional` | Makes the selected fields optional    |
| `array`    | Makes the selected fields array types |

**Note:** The `array` option cannot change fields with custom validation — their validators expect the original value shape. Define a new field with a matching validator instead.

#### `omitFields(keys)`

Return all fields except the specified ones:

```typescript
// All fields except id, createdAt, and updatedAt
user.omitFields(["id", "createdAt", "updatedAt"]);
```

#### Common Pattern: Input Schema Composition

The typical use case is combining `pickFields` and `omitFields` with spread syntax to build input schemas where identifiers are optional but other fields remain required:

```typescript
import { createResolver, t } from "@tailor-platform/sdk";
import { user } from "../tailordb/user";

export default createResolver({
  name: "registerUser",
  operation: "mutation",
  input: {
    // id/createdAt/updatedAt are optional (auto-generated), other fields are required
    ...user.pickFields(["id", "createdAt", "updatedAt"], { optional: true }),
    ...user.omitFields(["id", "createdAt", "updatedAt"]),
  },
  output: t.object({ id: t.uuid() }),
  body: async (context) => {
    // ...
    return { id: "..." };
  },
});
```

This is also used in seed data schemas:

```typescript
import { t } from "@tailor-platform/sdk";
import { invoice } from "../../tailordb/invoice";

const schemaType = t.object({
  ...invoice.pickFields(["id", "createdAt", "updatedAt"], { optional: true }),
  ...invoice.omitFields(["id", "createdAt", "updatedAt", "invoiceNumber", "sequentialId"]),
});
```

### Permissions

Configure Permission and GQLPermission. For details, see the [TailorDB Permission documentation](https://docs.tailor.tech/guides/tailordb/permission).

A `.permission()` rule allows or denies a whole record: a caller who may read a record reads every field of it, and there is no per-field rule. To let only some callers read a field, move it to a separate table with its own `.permission()`, related to the record (see [Relations](#relations)).

Conditions compare fields of the record itself and attributes of the caller; they cannot read a related record. To decide by a field of a related record, copy the field into this one, and keep the copy current with a [record trigger](../executor.md#record-triggers) on the related table. A caller who may create or update the record can set the copy to any value, also through the [generated GraphQL API](#generated-graphql-api): let such callers write the record only through a resolver that sets the copy itself.

The copy changes shortly after the original, not in the same transaction, and it can stay out of date:

- A trigger function that fails is [not run again](../executor.md#job-function-operation). To have it retried, start a workflow with a [retry policy](../workflow.md#retry-policy) from the trigger.
- While a deploy migrates the namespace in [maintenance mode](./migration-operations.md#maintenance-mode) (Beta), the default, a write starts no trigger, not even later. After a migration that moves a member to another team, for example, the old team can still read the member's records, and the new team cannot. Update the copies in the same migration, and [catch up](./migration-operations.md#maintenance-mode) after the deploy on what your functions wrote meanwhile.

When access must end reliably, let `.permission()` admit only the machine user that a resolver names as its `invoker`, and check the related record in that resolver before it reads or changes this one.

**Important**: Following the secure-by-default principle, all operations are denied if permissions are not configured. You must explicitly grant permissions for each operation (create, read, update, delete).

`generate`/`deploy` reject a table that has no `.permission()`, or no `.gqlPermission()` while GraphQL operations are enabled for it (see [GraphQL Operations](#graphql-operations) above). If a table only needs record-level permission and has no [file fields](#file-fields), you can leave out `.gqlPermission()` by turning off all of its GraphQL operations with `.features({ gqlOperations: { create: false, update: false, delete: false, read: false } })`. Its type stays in the GraphQL schema.

```typescript
db.table("User", {
  name: db.string(),
  role: db.enum(["admin", "user"]).index(),
})
  .permission({
    create: [[{ user: "role" }, "=", "admin"]],
    read: [
      [{ user: "role" }, "=", "admin"],
      [{ record: "id" }, "=", { user: "id" }],
    ],
    update: [[{ user: "role" }, "=", "admin"]],
    delete: [[{ user: "role" }, "=", "admin"]],
  })
  .gqlPermission([
    { conditions: [[{ user: "role" }, "=", "admin"]], actions: "all", permit: true },
    { conditions: [[{ user: "role" }, "=", "user"]], actions: ["read"], permit: true },
  ]);
```

A `.gqlPermission()` policy grants its actions only with `permit: true`. A policy without `permit` denies them to every user its conditions match, even one another policy allows, and `generate`/`deploy` only warn about it.

A condition on `{ user: "_loggedIn" }` alone admits every logged-in user. The [`no-unconditional-permit`](https://github.com/tailor-platform/sdk/tree/main/packages/eslint-plugin-sdk#no-unconditional-permit-warning) lint rule reports a `.gqlPermission()` policy that lets every logged-in user write records when the `.permission()` of the same definition leaves those writes open too. It also reports such a policy in an exported constant, since other files may use it.

#### Sharing a Permission Between Tables

To use one permission for several tables, annotate it with `TailorTypePermission`. The second type argument lists the record fields its conditions read; without it, `record`, `oldRecord`, and `newRecord` operands accept only `id`. The first type argument is `Attributes`, the attributes of your Auth service that `{ user: ... }` operands can name:

```typescript
import { db, type Attributes, type TailorTypePermission } from "@tailor-platform/sdk";

export const ownerPermission: TailorTypePermission<Attributes, { ownerId: string }> = {
  create: [[{ record: "ownerId" }, "=", { user: "id" }]],
  read: [
    [{ record: "ownerId" }, "=", { user: "id" }],
    [{ user: "role" }, "=", "admin"],
  ],
  update: [
    {
      conditions: [
        [{ oldRecord: "ownerId" }, "=", { user: "id" }],
        [{ newRecord: "ownerId" }, "=", { user: "id" }],
      ],
      permit: true,
    },
  ],
  delete: [[{ record: "ownerId" }, "=", { user: "id" }]],
};

db.table("Note", { body: db.string(), ownerId: db.uuid() }).permission(ownerPermission);
```

The `newRecord` condition keeps an owner from reassigning the record. A table without an `ownerId` field does not accept `ownerPermission`.

#### Development/Test Helpers

For local development, prototyping, or testing, the SDK provides helper constants that grant full access without conditions:

```typescript
import {
  db,
  unsafeAllowAllTypePermission,
  unsafeAllowAllGqlPermission,
} from "@tailor-platform/sdk";

db.table("User", {
  name: db.string(),
})
  .permission(unsafeAllowAllTypePermission)
  .gqlPermission(unsafeAllowAllGqlPermission);
```

**Warning**: Do not use `unsafeAllowAllTypePermission` or `unsafeAllowAllGqlPermission` in production environments as they effectively disable authorization checks.

## Generated GraphQL API

Each table gets queries and mutations named after it. The API is at `/query` under the application URL that [`tailor show`](../../cli/application.md#show) prints. For a table `Order`:

| Operation                                            | Arguments                                                                                              | Result                                                                                                                           |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `order`                                              | `id`                                                                                                   | The record, or `null`                                                                                                            |
| `orderBy`, with a unique field or unique index       | `id`, that field, or an object named after that index in camelCase                                     | The record, or `null`                                                                                                            |
| `orders`                                             | `query`, `order`, `first` with `after`, `last` with `before`                                           | `edges { node }`, `pageInfo`, and `total`                                                                                        |
| `createOrder`                                        | `input`, which can set `id`                                                                            | The record                                                                                                                       |
| `updateOrder`                                        | `id`, `input`, `condition`                                                                             | The record. Fails when `condition` does not match the record                                                                     |
| `deleteOrder`                                        | `id`                                                                                                   | `true`, a `Boolean` without fields to select                                                                                     |
| `aggregateOrders`, with [`aggregation`](#features)   | `query`, `from`, `size`                                                                                | A list with an entry for each group, such as `groupBy { status } sum { amount }`; also `count`, `avg`, `min`, `max`, `totalSize` |
| `bulkUpsertOrders`, with [`bulkUpsert`](#features)   | `input`, a list of create inputs                                                                       | `true`                                                                                                                           |
| `bulkUpsertOrdersBy`, with [`bulkUpsert`](#features) | `field`, the required unique field or the unique index in camelCase that finds the record, and `input` | `true`                                                                                                                           |

`orders` returns the first 100 records unless `first` or `last`, at most 1000, says otherwise. `updateOrder` and `deleteOrder` fail for an ID that no record has. [Hooks and Required Inputs](#hooks-and-required-inputs) says which fields `input` requires, and [GraphQL Operations](#graphql-operations) turns operations off. For filters, sorting, and paging, see the [TailorDB API documentation](https://docs.tailor.tech/guides/tailordb/auto-generated-api).

Do not create records of a table with a [`.serial()`](#serial--auto-increment) field without `gapless: true` by bulk upsert: it leaves the number out, and the record cannot be read.

## Migrations (Beta)

When you change a TailorDB table definition, the SDK can generate a migration that captures the diff and, for breaking changes, runs a data transformation script during `tailor deploy`. See [TailorDB Migrations](./migration.md) for the workflow, configuration, and supported change types, [Testing TailorDB Migrations](./migration-testing.md) for rehearsing them, and [Operating TailorDB Migrations](./migration-operations.md) for deployment, team coordination, and troubleshooting.

For the CLI command reference, see [`tailordb migration`](../../cli/tailordb.md#tailordb-migration).
