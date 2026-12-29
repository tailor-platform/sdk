---
description: "Build custom GraphQL queries and mutations in TypeScript with typed input and output schemas, validation, TailorDB access, and permissions."
---

# Resolver

Resolvers are custom GraphQL endpoints with business logic that execute on the Tailor Platform.

## Overview

Resolvers provide:

- Custom GraphQL queries and mutations
- Type-safe input/output schemas
- Access to TailorDB via Kysely query builder
- User context for authentication/authorization

For the official Tailor Platform documentation, see [Resolver Guide](https://docs.tailor.tech/guides/resolver).

## Creating a Resolver

Define resolvers in files matching glob patterns specified in `tailor.config.ts`.

**Definition Rules:**

- **One resolver per file**: Each file must contain exactly one resolver definition
- **Export method**: Must use `export default`
- **Uniqueness**: Resolver names must be unique per namespace
- **Generated operations**: A query cannot have the name of a generated query, nor a mutation that of a generated mutation, in the same application. A table `Item` generates the queries `item`, `items`, and `itemBy` (with a unique field or a unique index), and the mutations `createItem`, `updateItem`, and `deleteItem`. With the [features](./tailordb/index.md#features) `aggregation` and `bulkUpsert`, it also generates the query `aggregateItems` and the mutations `bulkUpsertItems` and `bulkUpsertItemsBy`. An Auth service with a `userProfile` generates the query `me`. On a conflict, `tailor generate` and `tailor deploy` stop with `RESOLVER_NAME_CONFLICT`: rename the resolver, or turn the operation off with [`gqlOperations`](./tailordb/index.md#graphql-operations), on the table or its namespace. They do not check names that involve an [external resource](../configuration.md#external-resources), nor the operations of the built-in IdP, whose names start with `_`. There, `deploy` fails after applying part of the changes, or succeeds and only one of the two answers

```typescript
import { createResolver, t } from "@tailor-platform/sdk";

export default createResolver({
  name: "add",
  operation: "query",
  input: {
    left: t.int(),
    right: t.int(),
  },
  body: (context) => {
    return {
      result: context.input.left + context.input.right,
    };
  },
  output: t.object({
    result: t.int(),
  }),
});
```

## Input/Output Schemas

Define input/output schemas using methods of `t` object. Basic usage and supported field types are the same as TailorDB. TailorDB-specific options (e.g., index, relation) are not supported.

You can reuse fields defined with `db` object, but note that unsupported options will be ignored:

```typescript
const user = db.table("User", {
  name: db.string().unique(),
  age: db.int(),
});

createResolver({
  input: {
    name: user.fields.name,
  },
});
```

### Reusable Field Helpers

To share an input or output shape such as pagination across resolvers, write a helper whose generic parameter is constrained by `TailorAnyField`. The constraint accepts any `t.*` or `db.*` field, and the generic parameter lets `createResolver` infer the input and return types of `body` from each field:

```typescript
import { createResolver, t, type TailorAnyField } from "@tailor-platform/sdk";

function paginated<F extends Record<string, TailorAnyField>>(item: F) {
  return t.object({
    items: t.object(item, { array: true }),
    totalCount: t.int(),
  });
}

createResolver({
  name: "listProducts",
  operation: "query",
  body: async () => {
    const items = await fetchProducts(); // your own data source; returns { id: string; name: string }[]
    return { items, totalCount: items.length };
  },
  output: paginated({ id: t.uuid(), name: t.string() }),
});
```

Do not use `TailorAnyField` as a plain parameter type (`f: TailorAnyField`); when the helper builds another field from it, the field's output type becomes `any`.

### Date and Time Values

`t.date()` uses `YYYY-MM-DD` strings by default. Use `t.date({ as: "date" })` to work with JavaScript `Date` values in the resolver body and input validators:

```typescript
createResolver({
  name: "nextDay",
  operation: "query",
  input: { day: t.date({ as: "date" }) },
  body: ({ input }) => {
    input.day.setUTCDate(input.day.getUTCDate() + 1);
    return input.day;
  },
  output: t.date({ as: "date" }),
});
```

GraphQL still accepts and returns `YYYY-MM-DD` strings. The SDK converts input to a `Date` at midnight UTC and formats output using its UTC year, month, and day. Use UTC getters and setters for date arithmetic; local getters and setters depend on the runtime's timezone. Any time component in the returned `Date` is discarded according to UTC, so `new Date("2026-09-07T00:00:00+09:00")` returns `"2026-09-06"`.

This option also works in nested objects and with `array: true` or `optional: true`. Input must be a valid calendar date, and output must be a valid `Date` with a 4-digit UTC year (0000-9999). Both deployed resolvers and `tailor function run` perform these conversions.

A resolver bundle only includes the conversion code for the representations (`as: "date"` or `as: "temporal"`) its `input` and `output` use; with [`defaultDateRepresentation: "temporal"`](../configuration.md#application-settings), the Temporal conversion is always included, and with [`defaultDecimalRepresentation: "decimal"`](../configuration.md#application-settings), the Decimal conversion is. To parse other values with such fields inside `body`, for example an external API response, use `parseDateFields` instead of `.parse()`. It takes the same arguments and returns the same result as `.parse()`. Calling `.parse()` on a field whose representation the bundle leaves out throws an error that points to `parseDateFields`.

```typescript
import { parseDateFields } from "@tailor-platform/sdk/runtime";

const payload = t.object({ due: t.date({ as: "date" }) });

createResolver({
  name: "importDueDate",
  operation: "mutation",
  input: { id: t.string() },
  body: async ({ input }) => {
    const response = await fetchDueDate(input.id);
    const result = parseDateFields(payload, { value: response, data: response, invoker: null });
    if (result.issues) throw new Error(result.issues[0].message);
    return result.value.due.toISOString();
  },
  output: t.string(),
});
```

An executor subscribing to the resolver with `resolverExecutedTrigger` receives the event as JSON, so `result` holds the `YYYY-MM-DD` string rather than a `Date`.

Use `t.date({ as: "temporal" })` to work with the [`Temporal.PlainDate`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Temporal/PlainDate) value instead:

```typescript
createResolver({
  name: "nextDay",
  operation: "query",
  input: { day: t.date({ as: "temporal" }) },
  body: ({ input }) => input.day.add({ days: 1 }),
  output: t.date({ as: "temporal" }),
});
```

`Temporal.PlainDate` has no time zone, so date arithmetic is unambiguous. It works the same as `as: "date"` otherwise: `array`/`optional`/nested objects are supported, input must be a valid calendar date, output must have a 4-digit year (0000-9999), and an executor receiving the event through `resolverExecutedTrigger` sees the `YYYY-MM-DD` string.

`t.datetime` and `t.time` also support both representations:

```typescript
createResolver({
  name: "reschedule",
  operation: "query",
  input: {
    at: t.datetime({ as: "temporal" }),
    time: t.time({ as: "temporal" }),
  },
  body: ({ input }) => ({
    at: input.at.add({ hours: 1 }),
    time: input.time.add({ minutes: 30 }),
  }),
  output: {
    at: t.datetime({ as: "temporal" }),
    time: t.time({ as: "temporal" }),
  },
});
```

- **Datetime**: `t.datetime({ as: "temporal" })` uses `Temporal.Instant`; `t.datetime({ as: "date" })` uses `Date`. Input must be a valid ISO datetime with seconds and a UTC offset or `Z`; leap seconds are rejected. Output uses UTC (`Z`) and must have a 4-digit UTC year (0000-9999). `Temporal.Instant` preserves nanoseconds during SDK conversion, but the Platform truncates datetimes to milliseconds. `Date` itself has only millisecond precision. Without `as`, the existing behavior is unchanged: input is a string, and output accepts `string | Date`. Explicit `as: "string"` types the value as `string`.
- **Time**: `t.time({ as: "temporal" })` uses `Temporal.PlainTime`; `t.time({ as: "date" })` uses a `Date` on `1970-01-01` in UTC. Input and output use `HH:mm` in the range `00:00`–`23:59`. For `Date` output, only the UTC hours and minutes are used; the date portion is ignored. Both representations truncate seconds and fractional seconds without rounding up: `12:30:59.999` becomes `12:30`. Use UTC getters/setters when changing a `Date` time. Without `as`, or with `as: "string"`, time values remain strings.

All three field types support `array`, `optional`, nested objects, and input validators with the selected representation. Both deployed resolvers and `tailor function run` convert input and output. Executors using `resolverExecutedTrigger` receive date, datetime, and time results as strings.

To use Temporal values without writing `as: "temporal"` on every field, set [`defaultDateRepresentation: "temporal"`](../configuration.md#application-settings) in `defineConfig()`. Fields that omit `as` then use `Temporal.PlainDate`, `Temporal.Instant`, and `Temporal.PlainTime`, and `as: "string"` opts a single field back to strings. `defaultDateRepresentation: "date"` does the same for `Date` values. Run `tailor generate` after changing the setting so `tailor.d.ts` updates the field types.

The SDK supplies Temporal types, so existing projects can use `as: "temporal"` without changing `compilerOptions.lib`. To construct values or name their types, import `Temporal` from the SDK:

```typescript
import { Temporal } from "@tailor-platform/sdk/runtime";

const day: Temporal.PlainDate = Temporal.PlainDate.from("2026-09-07");
const at: Temporal.Instant = Temporal.Instant.from("2026-09-07T12:30:00Z");
const time: Temporal.PlainTime = Temporal.PlainTime.from("12:30:59.999");
```

This import uses the runtime's Temporal implementation. Deployed resolvers and `tailor function run` use the Tailor Platform's native Temporal. The SDK's [`tailor-runtime` Vitest environment](../testing.md) installs a polyfill when Node.js does not provide Temporal; no Node.js flags or separate polyfill setup are needed. Other local runtimes must provide Temporal to construct or parse Temporal values. Importing the SDK and defining fields does not require it, so CLI configuration loading works on Node.js without Temporal. The SDK does not add ambient global Temporal types or include the polyfill in deployed functions.

### Decimal Values

`t.decimal()` uses numeric strings such as `"12.34"` by default. Use `t.decimal({ as: "decimal" })` to work with [`Decimal`](https://mikemcl.github.io/decimal.js/) values from decimal.js in the resolver body and input validators, so arithmetic keeps its precision:

```typescript
createResolver({
  name: "addPrices",
  operation: "query",
  input: { a: t.decimal({ as: "decimal" }), b: t.decimal({ as: "decimal" }) },
  output: t.decimal({ as: "decimal" }),
  body: ({ input }) => input.a.plus(input.b),
});
```

- Input must be a decimal string (for example `"12.34"` or `"1e-7"`). Output must be a finite `Decimal`; `NaN` and `Infinity` are rejected. Values with more than 131072 digits before or 16383 digits after the decimal point are rejected too. A TailorDB Decimal field is stricter: it stores at most 12 digits after the decimal point (6 when its `scale` is omitted) and rounds any further digits when a value is written, except in [array elements and object members written with SQL](tailordb/index.md#decimal-fields), so a resolver can return more digits than the field keeps.
- Output is written in plain notation without an exponent: `new Decimal("1e-7")` is returned as `"0.0000001"`.
- `array`, `optional`, and nested objects are supported. Without `as`, or with `as: "string"`, decimal values remain strings.
- To construct values or name the type, import `Decimal` from the SDK. It is the same class as in decimal.js, and `Decimal.isDecimal()` also recognizes values created by another copy of decimal.js:

```typescript
import { Decimal } from "@tailor-platform/sdk/runtime";

const price: Decimal = new Decimal("12.34");
```

Arithmetic on `Decimal` rounds results to 20 significant digits by default (decimal.js's default precision), so `new Decimal("12345678901234567890.123456789").plus(1)` becomes `12345678901234567891`. Parsing and output do not round. If your values need more digits, raise the precision before calculating, for example `Decimal.set({ precision: 40 })` at the top of the resolver file.

To use `Decimal` values without writing `as: "decimal"` on every field, set [`defaultDecimalRepresentation: "decimal"`](../configuration.md#application-settings) in `defineConfig()`. Fields that omit `as` then use `Decimal`, and `as: "string"` opts a single field back to strings. Run `tailor generate` after changing the setting so `tailor.d.ts` updates the field types.

A resolver bundle only includes decimal.js when its `input` or `output` declares a field with `as: "decimal"`, or when [`defaultDecimalRepresentation`](../configuration.md#application-settings) is `"decimal"`. Without the setting, `.parse()` converts decimal fields only in such a resolver. In any other deployed code (an executor, a workflow job, an auth hook, or a TailorDB hook), `.parse()` on a field with `as: "decimal"` throws an error that points to `parseDecimalFields`. With `defaultDecimalRepresentation: "decimal"`, resolvers, executors, workflow jobs, and auth hooks all keep the converter, so `.parse()` converts decimal fields there too; TailorDB hooks and validators are not affected by the setting and still throw. The [`tailor-runtime` Vitest environment](../testing.md) converts decimal fields everywhere, so a test can pass for code that throws once deployed. To parse values with such fields in code that does not keep the converter, or inside the `body` of a resolver that declares none while the setting is unset, use `parseDecimalFields`, exported by `@tailor-platform/sdk/runtime`. It takes the same arguments and returns the same result as `.parse()`, and converts decimal fields even when the bundle would not. `parseDecimalFields` also converts `as: "date"` and `as: "temporal"` fields in the same schema. `parseDateFields` does not convert decimal fields; it throws an error that points to `parseDecimalFields`.

### Custom Type Name (`typeName`)

Enum and nested object fields in input/output schemas generate type names automatically: `{ResolverName}Input{FieldName}` and `{ResolverName}Output{FieldName}`, such as `CreateOrderInputStatus`. Use `typeName()` to set a custom name:

```typescript
createResolver({
  name: "createOrder",
  operation: "mutation",
  input: {
    address: t
      .object({
        street: t.string(),
        city: t.string(),
        zip: t.string(),
      })
      .typeName("ShippingAddress"),
    status: t.enum(["pending", "confirmed", "shipped"]).typeName("OrderStatus"),
  },
  // ...
});
```

**Constraints:**

- Only available on `enum()` and `object()` fields — calling on scalar types is a compile error
- Cannot be called twice on the same field
- Can be chained with `description()`

This is useful when the same logical type appears in multiple resolvers or when you want a predictable, human-readable name in the generated GraphQL schema.

**Warning:** Do not set `typeName` to an existing TailorDB table name on an `object()` that contains enum or nested fields. Child fields without an explicit `typeName` auto-generate names using `{parentTypeName}{FieldName}`, which can collide with the TailorDB table's own enum/nested type names.

```typescript
// Collision — "Item" + "status" auto-generates "ItemStatus",
//   which collides with the TailorDB Item table's status enum
output: t
  .object({
    id: t.uuid(),
    status: t.enum(["ACTIVE", "INACTIVE"]),
  })
  .typeName("Item"),

// OK — use a distinct name that won't collide
output: t
  .object({
    id: t.uuid(),
    status: t.enum(["ACTIVE", "INACTIVE"]),
  })
  .typeName("DeactivateItemOutput"),

// OK — explicitly set typeName on child enum too
output: t
  .object({
    id: t.uuid(),
    status: t.enum(["ACTIVE", "INACTIVE"]).typeName("DeactivateItemStatus"),
  })
  .typeName("Item"),
```

## Input Validation

Add validation rules to input fields using the `validate` method:

```typescript
createResolver({
  name: "registerUser",
  operation: "mutation",
  input: {
    email: t.string().validate(
      ({ value }) => (value.includes("@") ? undefined : "Email must contain @"),
      ({ value }) => (value.length <= 255 ? undefined : "Email must be 255 characters or less"),
    ),
    age: t.int().validate(({ value }) => (value < 0 ? "Value must be non-negative" : undefined)),
  },
  body: (context) => {
    // Input is validated before body executes
    return { email: context.input.email };
  },
  output: t.object({ email: t.string() }),
});
```

Each validation function receives `{ value }`, the field value being validated, and returns an error message string to fail, or `undefined` to pass. Pass several functions to `validate` to run several checks.

Validation runs automatically before the `body` function executes. When validation fails, individual errors are returned in the GraphQL `errors` array with field-level paths:

```json
{
  "errors": [
    {
      "message": "Value must be non-negative",
      "path": ["registerUser", "age"]
    }
  ]
}
```

## Body Function

Define actual resolver logic in the `body` function. Function arguments include:

- `input` - Input data from GraphQL request
- `caller` - The user or machine user who called this resolver; unaffected by `invoker`. `null` for anonymous calls.
- `invoker` - The principal running this function; equals `caller` by default, or the machine user configured through the resolver `invoker` option. `null` for anonymous calls.
- `env` - Environment variables declared in `tailor.config.ts`

An `input` field that `body` never reads still appears in the GraphQL schema, so a caller may expect it to take effect. The [`no-unused-resolver-input`](https://github.com/tailor-platform/sdk/tree/main/packages/eslint-plugin-sdk#no-unused-resolver-input-warning) lint rule reports such a field; a field that `permission` compares with the caller, or that declares a `validate`, counts as used.

A top-level input declared with `optional: true` is `undefined` when the client omits the argument, and `null` when the client sends `null` or leaves a variable it passes for the argument unset. To tell whether the client sent a value, check for both, for example with `input.note != null`. The [`no-undefined-only-input-check`](https://github.com/tailor-platform/sdk/tree/main/packages/eslint-plugin-sdk#no-undefined-only-input-check-warning) lint rule reports a comparison with `undefined` alone.

### Using Kysely for Database Access

If you configure `kyselyTypePlugin`, you can use `getDB` to execute typed queries. Import it from the types file `tailor generate` writes at the plugin's `distPath`, or, when you set `contentMapper: true` instead of `distPath`, from `@tailor-platform/sdk/plugin/kysely-type/db`, whose `createScopedGetDB` also narrows `getDB` to some namespaces (see [Plugins](../configuration.md#plugins-beta)). By default, `date`/`datetime`/`time` columns come back as `Date`/`string`; configure `kyselyTypePlugin({ temporal: true })` to get `Temporal.PlainDate`/`Temporal.Instant` for date/datetime fields and `Temporal.PlainTime` for top-level time fields. Time fields inside nested objects remain strings. v3 changes the default to `true` (see [Plugins](../configuration.md#plugins-beta)).

TailorDB accepts [a subset of SQL](./tailordb/sql.md), which leaves out `SELECT DISTINCT`, subqueries, and `WITH`, among others; that page also covers row locks and isolation levels. A query outside it passes type checking and fails when it runs; the [`no-unsupported-tailordb-sql`](https://github.com/tailor-platform/sdk/tree/main/packages/eslint-plugin-sdk#no-unsupported-tailordb-sql-warning) lint rule reports common cases, and the [TailorDB test mocks](../testing.md#tailordb-mock) throw on them when a test runs the query. `getDB` works the same way in executors and workflow jobs.

```typescript
import { getDB } from "../generated/tailordb";

createResolver({
  name: "getUser",
  operation: "query",
  input: {
    name: t.string(),
  },
  body: async (context) => {
    const db = getDB("tailordb");
    const result = await db
      .selectFrom("User")
      .select("id")
      .where("name", "=", context.input.name)
      .limit(1)
      .executeTakeFirstOrThrow();
    return {
      result: result.id,
    };
  },
  output: t.object({
    result: t.uuid(),
  }),
});
```

#### Comparing Date Columns

By default, a `db.date()` column takes a `Date` in `where`. A string does not typecheck there, although inserts and updates accept one. The comparison uses the `Date`'s UTC date and ignores its time:

```typescript
const due = await db
  .selectFrom("Invoice")
  .select("id")
  .where("dueDate", "<=", new Date("2026-07-10"))
  .execute();
```

## Query vs Mutation

Use `operation: "query"` for read operations and `operation: "mutation"` for write operations:

```typescript
// Query - for reading data
createResolver({
  name: "getUsers",
  operation: "query",
  // ...
});

// Mutation - for creating, updating, or deleting data
createResolver({
  name: "registerUser",
  operation: "mutation",
  // ...
});
```

## Event Publishing

Enable event publishing for a resolver to trigger executors on resolver execution:

```typescript
createResolver({
  name: "processOrder",
  operation: "mutation",
  publishEvents: true,
  // ...
});
```

**Behavior:**

- When `publishEvents: true`, resolver execution events are published
- When not specified, `deploy` sets it from the executors taking part in the same run: `true` while one of them uses this resolver with `resolverExecutedTrigger`, and `false` once none does. Removing the last such trigger turns publishing back off on the next `deploy`
- When explicitly set to `false` while an executor taking part in the same run uses this resolver, `deploy` fails

**Use cases:**

1. **Auto-detection (recommended)**: Don't set `publishEvents` - `deploy` enables it while an executor taking part in the same run needs it. An executor declared with `disabled: true` never runs, so it does not count

   ```typescript
   // publishEvents is automatically enabled because an executor uses this resolver
   export default createResolver({
     name: "processPayment",
     operation: "mutation",
     // publishEvents not set - auto-detected
     // ...
   });

   // In executor file:
   import processPayment from "../resolvers/processPayment";

   export default createExecutor({
     trigger: resolverExecutedTrigger({ resolver: processPayment }),
     // ...
   });
   ```

2. **Manual enable**: Enable event publishing for external consumers or debugging

   ```typescript
   createResolver({
     name: "auditAction",
     operation: "mutation",
     publishEvents: true, // Enable even without executor triggers
     // ...
   });
   ```

3. **Explicit disable**: Disable event publishing for a resolver that doesn't need it (error if an executor taking part in the same run uses it)

   ```typescript
   createResolver({
     name: "internalHelper",
     operation: "query",
     publishEvents: false, // Explicitly disable
     // ...
   });
   ```

**Sharing a resolver across configs:** an executor in another config auto-enables publishing the same way, as long as both configs take part in the same `deploy` (`--config a,b`) and the subscribing config declares the resolver's namespace [`external`](../configuration.md#external-resources). `deploy` records that dependency, so deploying the owning config alone later asks for confirmation instead of silently turning publishing off — it fails outright in a non-interactive environment. Set `publishEvents: true` on the resolver to keep it on regardless of which configs take part. `deploy` and `remove` stop with `SERVICE_IN_USE` instead of deleting a resolver that another application's executor subscribes to.

## Permissions

### Access Requirement (`permission`)

By default, a resolver with no in-body check is reachable by an anonymous (unauthenticated) caller. In v3, such a caller can reach a resolver only when the resolver or its [namespace](#namespace-wide-default-defaultpermission) allows it. Set `permission` to reject callers that don't match a condition, evaluated before `body` runs:

```typescript
import { createResolver, t } from "@tailor-platform/sdk";

export default createResolver({
  name: "getMyOrders",
  operation: "query",
  permission: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],
  output: t.object({ count: t.int() }),
  body: async (context) => {
    // context.caller is guaranteed to be an authenticated caller here
    return { count: 0 };
  },
});
```

`permission` uses the same `conditions`/`permit` notation as TailorDB's `.permission()` — an array of policies whose conditions compare a `user` operand (a resolver has no associated record to compare against) with equality (`=`/`!=`):

- `{ user: "_loggedIn" }` — whether the caller is authenticated
- `{ user: "id" }` — the caller's user ID
- `{ user: "someAttribute" }` — any string or boolean attribute enabled in `auth.userProfile.attributes` (or `auth.machineUserAttributes` for machine users); array attributes aren't supported, since conditions only compare against a single string/boolean value

The other side of each condition is a string, a boolean, or an `{ input }` operand (see [Binding an input to the caller](#binding-an-input-to-the-caller)).

Multiple conditions within the same policy's `conditions` array are combined with AND. `permit` is required, with no implicit default. At least one `permit: true` policy is required: `permission` is an allow-list, denied by default and granted only by a matching `permit: true` policy. This lets you express different eligibility paths, e.g. allowing machine-user callers unconditionally while gating regular users behind a role check:

```typescript
permission: [
  { conditions: [[{ user: "isServiceAccount" }, "=", true]], permit: true },
  { conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true },
],
```

A `permit: false` policy always denies matching callers, even ones another policy would otherwise allow. Combine it with a `permit: true` policy to carve out an explicit exception, e.g. granting access broadly but rejecting one banned role:

```typescript
permission: [
  { conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true },
  { conditions: [[{ user: "role" }, "=", "BANNED"]], permit: false },
],
```

A policy array made up of only `permit: false` policies is rejected: since none of its conditions apply to a caller presenting no user attributes at all, it wouldn't actually keep anyone out who's willing to drop their credentials, so it can't stand in for an allow-list.

Besides a policy array, `permission` also accepts:

- `"allowAnonymous"` — explicitly documents that anonymous callers are allowed, so the decision isn't mistaken for an oversight. It also keeps the resolver reachable by them in v3.
- Omitted (default) — the namespace's [`defaultPermission`](#namespace-wide-default-defaultpermission) applies. Without one, anonymous callers can still reach the resolver in v2, but not in v3.

This check is based on `context.caller`, the original caller, so it still applies even when the `invoker` option swaps in a machine user for database access.

### Binding an input to the caller

A caller can send any value for any input, not only the values your UI sends. When an input names whose data the resolver acts on, such as an employee ID, compare it with the caller in `permission` using an `{ input: "<field>" }` operand, so a caller cannot act on someone else's data by sending another ID:

```typescript
export default createResolver({
  name: "cancelAttendance",
  operation: "mutation",
  input: { employeeId: t.string(), date: t.string() },
  permission: [
    { conditions: [[{ input: "employeeId" }, "=", { user: "id" }]], permit: true },
    // ...unless the caller is an admin
    { conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true },
  ],
  output: t.bool(),
  body: async ({ input }) => {
    // input.employeeId is the caller's own ID here, or the caller is an admin
    return cancelAttendance(input.employeeId, input.date);
  },
});
```

When the ID is stored in a user attribute rather than being the user ID itself, compare with that attribute instead, e.g. `[{ input: "employeeId" }, "=", { user: "employeeId" }]`.

- An `{ input }` operand names a top-level input field declared as a non-array `t.string()`, `t.uuid()`, or `t.enum()`, and is compared with a `user` operand using `=`. `!=` is not supported, since a caller could send the same ID spelled differently, such as an uppercase UUID, to pass it.
- A condition with an `{ input }` operand matches only when the caller sent that input and the compared `user` value is set, so an omitted optional input never grants access.
- An `{ input }` operand can only be used in a `permit: true` policy; a `permit: false` policy would let an omitted input through.

The [`no-unbound-caller-id-input`](https://github.com/tailor-platform/sdk/tree/main/packages/eslint-plugin-sdk#no-unbound-caller-id-input-warning) lint rule reports a mutation's `t.uuid()` or `db.uuid()` input named like the caller's ID, such as `approverId` or `createdBy`, unless `permission` compares it with the caller in every `permit: true` policy.

`permission` compares input values only. To check that a row the caller names belongs to them, such as a request ID, give the row's TailorDB type a record-level [`.permission()`](tailordb/index.md#permissions) and run `body` without an `invoker`, or look the row up in `body`.

### Namespace-wide default (`defaultPermission`)

To close a whole namespace with `permission`, every resolver has to declare it, and in v2 one file that forgets it is enough to leave an opening. Declare `defaultPermission` on the resolver namespace in your config instead, and it applies to every resolver in that namespace:

```typescript
export default defineConfig({
  name: "my-app",
  resolver: {
    "main-resolver": {
      files: ["./src/resolver/*.ts"],
      defaultPermission: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],
    },
  },
});
```

`defaultPermission` takes the same values as a resolver's own `permission`, including `"allowAnonymous"` — use that to record that a namespace is public by design rather than by oversight. It cannot use an `{ input }` operand, since a namespace has no input.

A resolver's own `permission` **replaces** the namespace default rather than adding to it, so a single resolver opts out of a namespace-wide requirement explicitly:

```typescript
export default createResolver({
  name: "healthCheck",
  operation: "query",
  permission: "allowAnonymous", // reachable even though the namespace requires a login
  output: t.string(),
  body: () => "ok",
});
```

When a namespace declares no `defaultPermission` and some of its resolvers declare no `permission` either, commands that load the resolvers, such as `tailor generate` and `tailor deploy`, warn that those resolvers are reachable by anonymous callers. Declaring either one silences the warning.

In v3, anonymous callers cannot reach those resolvers. When you upgrade to v3, `tailor upgrade` keeps them reachable by adding `defaultPermission: "allowAnonymous"` to the namespace, and reports it so that you can replace it with the access you want. It leaves a namespace alone when it can tell that each of its resolvers declares a `permission`. When it cannot, for example because a pattern in `files` matches no file, it adds the default and reports what it could not check. It reports a namespace it cannot read or change. To decide the access yourself, set either one before you upgrade.

## Authentication

Specify an `invoker` to execute the resolver with machine user credentials. Pass the machine user name as a plain string — it is type-narrowed to the names you defined in your auth config:

```typescript
import { createResolver, t } from "@tailor-platform/sdk";

export default createResolver({
  name: "adminQuery",
  operation: "query",
  output: t.object({ result: t.string() }),
  body: async () => {
    // Executes as "batch-processor" machine user
    return { result: "ok" };
  },
  invoker: "batch-processor",
});
```

The machine user name is looked up in the auth service configured on your app (`machineUsers` in `defineAuth`). The namespace is resolved automatically — no need to import `auth` from `tailor.config.ts` in resolver files. To name the Auth service as well, pass `{ namespace, machineUserName }`; see [Specifying a machine user invoker](./auth.md#specifying-a-machine-user-invoker).

**Note:** The `invoker` option controls the permissions for database operations and other platform actions. The `caller` object passed to `body` still reflects the original caller, while the `invoker` body field reflects the principal actually running the body.
