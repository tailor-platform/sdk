---
description: "Create executors that run functions, webhooks, GraphQL operations, or workflows in response to record changes, schedules, incoming webhooks, and resolver events."
---

# Executor

Executors are event-driven handlers that automatically trigger in response to data changes, schedules, or external events.

## Overview

Executors provide:

- Automatic triggers on record changes (create, update, delete)
- Scheduled execution via cron expressions
- Incoming webhook handlers
- Post-resolver execution hooks
- Multiple operation types (functions, webhooks, GraphQL, workflows)

For the official Tailor Platform documentation, see [Executor Guide](https://docs.tailor.tech/guides/executor/overview).

## Creating an Executor

Define executors in files matching glob patterns specified in `tailor.config.ts`.

**Definition Rules:**

- **One executor per file**: Each file must contain exactly one executor definition
- **Export method**: Must use `export default`
- **Uniqueness**: Executor names must be unique globally across your entire application
- **Name pattern**: Executor names must be 3 to 63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit (see [Names](../configuration.md#service-configuration))

```typescript
import { createExecutor, recordCreatedTrigger, t } from "@tailor-platform/sdk";
import { user } from "../tailordb/user";

export default createExecutor({
  name: "user-welcome",
  description: "Send welcome email to new users",
  trigger: recordCreatedTrigger({
    type: user,
    condition: ({ newRecord }) => !!newRecord.email && newRecord.isActive,
  }),
  operation: {
    kind: "function",
    body: async ({ newRecord }) => {
      // Send welcome email logic here
    },
  },
});
```

### Disabling an Executor

Set `disabled: true` to deploy an executor without letting it run. The definition stays deployed, and the platform skips dispatching jobs to it.

```typescript
export default createExecutor({
  name: "user-welcome-paused",
  disabled: true,
  trigger: recordCreatedTrigger({ type: user }),
  operation: { kind: "function", body: async () => {} },
});
```

A disabled executor does not count as a subscriber when `deploy` resolves `publishEvents` (`publishSessionEvents` on an Auth service) on the resource its trigger names. Publishing is not enabled on that resource's behalf, and an explicit `false` on it is not rejected. If the resource was publishing only for this executor, the next `deploy` turns publishing back off — so disabling the last subscriber of a shared table changes that table for every config that reads its events.

The trigger is still deployed, so it must still name a resource the deploy declares; a disabled executor whose trigger names nothing fails the deploy exactly as an enabled one does. The operation is still deployed too, so `deploy` and `remove` of another application stop with `SERVICE_IN_USE` instead of deleting a resource that a disabled executor's trigger or operation still names. A `deploy` of the executor's own config stops the same way when it drops a secret, workflow, or application that the operation names.

## Trigger Types

### Record Triggers

Fire when records are created, updated, or deleted:

- `recordCreatedTrigger()`: Fires when a new record is created
- `recordUpdatedTrigger()`: Fires when a record is updated
- `recordDeletedTrigger()`: Fires when a record is deleted

A write starts them whether it comes from the GraphQL API, [`getDB()`](./tailordb/sql.md), or [`tailor query`](../cli/query.md). A statement that writes several records starts one job for each of them, and a write that rolls back starts none. Three others start none: [`tailor data clone`](../data-clone.md), storing or deleting a [file](./tailordb/index.md#file-fields), and any write to a namespace while a deploy migrates it in [maintenance mode](./tailordb/migration-operations.md#maintenance-mode). To leave out the writes of some callers, test [`actor`](#event-payloads) in `condition`: `({ actor }) => actor?.type !== "machine_user"` leaves out those of every machine user, and `({ actor }) => actor?.attributes.role !== "BATCH"` those of the callers with that role.

Each trigger can include an optional filter function:

```typescript
recordUpdatedTrigger({
  type: order,
  condition: ({ newRecord, oldRecord }) =>
    newRecord.status === "completed" && oldRecord.status !== "completed",
});
```

`condition` receives the args of the operation's `body`, except `invoker`. It runs apart from the rest of its file, with JavaScript built-ins such as `Date`. `deploy` includes the imports and the file's top-level `const`, `let`, `var`, and `function` declarations that it uses. The included code runs again for each event. Other code of the file that changes one of them, such as `LIMITS.max = 5;`, is left out without a warning: write the final value in the declaration, or move both to a file that you import.

`deploy` cannot include these:

- anything used by a condition that a function call returns or another file defines. Write the condition in the executor's file, directly in the trigger or as a top-level `const` or `function`, with no spread after it in the trigger or in `createExecutor()`: `condition: (args) => isLarge(100)(args)` in place of `condition: isLarge(100)`
- anything a condition uses when the executor or its trigger is created by a function that the file does not import from `@tailor-platform/sdk`, such as your own function that calls `createExecutor()`: import `createExecutor` and the trigger function, such as `recordCreatedTrigger`, from there, and call them in the executor's file
- a destructured variable, a class, or an `enum` of the file, though a condition can use a member of the `enum` directly (`Status.Paid`)
- a global missing there, such as `performance`, `process`, and `tailor`, or a Node.js module, also when an import uses it
- code that makes the condition longer than 10,000 characters

`deploy`, also with `--dry-run`, then warns (`executorCallbackNamesUnavailable`) and sends the condition without anything from outside it. When a name left out this way is also one that the platform has, such as `args`, `user`, or the built-in `Event`, reading it does not throw: it gives the platform's variable of that name. For a condition that another file defines, `deploy` does not warn about a variable named like a JavaScript built-in. A condition that itself reads an import such as `crypto` from `node:crypto` also gets the platform's `crypto`, without a warning, so calling a function that only Node.js has, such as `crypto.createHash()`, throws. An event whose condition throws because it reads such a name runs nothing, and `tailor executor jobs` lists no failed job. When the operation is `function` or `jobFunction`, a [Node-only global](../configuration.md#node-only-globals) or a Node.js module stops `deploy` instead, with `FORBIDDEN_RUNTIME_GLOBAL` or `UNRESOLVED_IMPORT`. Pass the value through [`env`](../configuration.md#environment-variables), or check it in `body` instead.

A trigger subscribes to the table in the TailorDB namespace that defines it. When several namespaces define a table with the same name, which namespaces of different applications in a [`defineWorkspace()` config](../workspace.md#services-and-applications) (Beta) can, name the namespace with `namespace`; without it, `deploy` stops with `DEPLOY_RESOURCE_NAMESPACE_AMBIGUOUS`. A table that another config defines is reached only through a namespace the config declares [`external`](../configuration.md#external-resources). `recordTrigger()` takes `namespace` too:

```typescript
recordCreatedTrigger({ type: crmCustomer, namespace: "crm-db" });
```

### Schedule Trigger

Fires on a cron schedule:

```typescript
scheduleTrigger({ cron: "*/5 * * * *" }); // Every 5 minutes
scheduleTrigger({ cron: "0 9 * * 1" }); // Every Monday at 9am
scheduleTrigger({ cron: "0 0 1 * *" }); // First day of every month
scheduleTrigger({ cron: "0 * * * *", timezone: "Asia/Tokyo" });
```

A cron expression has five fields (minute, hour, day of month, month, and day of week), so the shortest interval is one minute: `* * * * *`.

A schedule starts its next run even while the previous one is still running. To run one at a time, start a workflow whose [concurrency policy](./workflow.md#concurrency-policy) sets `maxConcurrentExecutions: 1` and which does its work in the main job, without `.start()` or `.wait()`, because executions that start jobs or wait take turns. With a `retryPolicy`, another execution can also run between a failed attempt and its retry. Where this does not fit, [lock the rows](./tailordb/sql.md#transactions-and-row-locks) that both runs could change.

### Incoming Webhook Trigger

Fires when an external webhook is received:

```typescript
type WebhookRequest = {
  body: WebhookPayload;
  headers: Record<string, string>;
};

incomingWebhookTrigger<WebhookRequest>();
```

Name only what you want to change in the type argument. The body type and the type of each header you name are replaced, and the others keep their defaults. For example, `incomingWebhookTrigger<{ headers: { "x-request-id": string[] } }>()` types `x-request-id` as `string[]`. Because one header is an array, the headers you do not name may then be arrays as well.

You can customize the HTTP response returned to the webhook caller:

```typescript
// Response body only (shorthand)
incomingWebhookTrigger<WebhookRequest>({
  response: (args) => ({ challenge: args.body.challenge }),
});

// Response body with custom status code
incomingWebhookTrigger<WebhookRequest>({
  response: {
    body: (args) => ({ challenge: args.body.challenge }),
    statusCode: 201,
  },
});
```

If `body` is set without `statusCode`, the platform uses 200. If neither is set, the platform returns 204, or 200 with `{"message": "success"}` in some workspaces.

The platform sends this response as soon as it accepts the request and creates a job, before the operation runs. `body` is computed from the request, and neither the status code nor the body depends on the operation: when the operation throws or fails, the caller has already received the response and is not told of the failure. See [Incoming Webhook Payload](#incoming-webhook-payload) for handling events whose operation fails.

### Resolver Executed Trigger

Fires when a resolver is executed:

```typescript
resolverExecutedTrigger({
  resolver: createOrderResolver,
  condition: (args) => args.success && !!args.result.order,
});
```

When several resolver namespaces of the config define a resolver with the same name, the trigger subscribes to the first of them and `deploy` warns. When the config defines no resolver of that name and other configs in the same `deploy` define it in several resolver namespaces that it declares `external`, `deploy` stops with `DEPLOY_RESOURCE_NAMESPACE_AMBIGUOUS`. Name the namespace with `namespace` to choose one. A resolver that another config defines is reached only through a resolver namespace the config declares [`external`](../configuration.md#external-resources).

### IdP User Triggers

Fire when IdP users are created, updated, or deleted:

- `idpUserCreatedTrigger()`: Fires when a new IdP user is created
- `idpUserUpdatedTrigger()`: Fires when an IdP user is updated
- `idpUserDeletedTrigger()`: Fires when an IdP user is deleted

```typescript
idpUserCreatedTrigger();
```

When the project defines multiple IdPs, pass `idp` to target a specific one. The name is type-narrowed via the generated `IdpName` type:

```typescript
idpUserCreatedTrigger({ idp: "my-idp" });
```

Omitting `idp` is allowed only when the project has exactly one IdP; otherwise `deploy` fails with an error listing the configured IdPs.

When you deploy several configs together with `tailor deploy -c shop,backoffice`, `idp` can also name an IdP that another config in the same run owns, without declaring that IdP in the subscribing config's `defineConfig({ idp })`. `deploy` fails if no config in the run owns an IdP with that name. An executor that omits `idp` still considers only the IdPs its own config declares.

The generated `IdpName` type lists only the IdPs the config declares, so a config that declares an IdP of its own reports another config's IdP name as a type error. Pass `external: true` with the name to allow it:

```typescript
idpUserCreatedTrigger({ idp: "backoffice-idp", external: true });
```

The option only relaxes the type check; `deploy` resolves the name the same way with or without it.

In a [`defineWorkspace()` config](../workspace.md#idps) (Beta), `idp` names any IdP of the workspace, and `IdpName` lists all of them, so `external` is not needed.

These triggers require the IdP to publish user lifecycle events. `deploy` enables `publishEvents` automatically on each IdP targeted by an `idpUser` trigger taking part in the same run, and turns it back off once no such trigger remains; set the value explicitly on `defineIdp()` to pin it. See [IdP service - publishEvents](./idp.md#publishevents).

### Auth Access Token Triggers

Fire on auth access token lifecycle events:

- `authAccessTokenIssuedTrigger()`: Fires when a new access token is issued
- `authAccessTokenRefreshedTrigger()`: Fires when an access token is refreshed
- `authAccessTokenRevokedTrigger()`: Fires when an access token is revoked

```typescript
authAccessTokenIssuedTrigger();
```

The triggers subscribe to the Auth service the executor's config uses: its own `defineAuth()` or the external Auth service it references. Pass `auth` to name it explicitly; the name is type-narrowed via the generated `AuthNamespaceName` type, and `deploy` fails when `auth` names any other Auth service. Unlike `idp`, `auth` does not resolve against the other configs in a `tailor deploy -c` run; to subscribe to an Auth service another config owns, reference it as external in the executor's config.

```typescript
authAccessTokenIssuedTrigger({ auth: "my-auth" });
```

In a [`defineWorkspace()` config](../workspace.md#several-auth-services) (Beta), `auth` can name any Auth service of the workspace. With several Auth services, `auth` is required, and omitting it fails with `EXECUTOR_AUTH_AMBIGUOUS`.

These triggers require the Auth service to publish access token events. `deploy` enables `publishSessionEvents` on the Auth service a trigger subscribes to while an enabled executor with one of these triggers takes part in the same run, and turns it back off once none remains; set the value explicitly on `defineAuth()` to pin it. An Auth service referenced with `external: true` whose defining config is not part of the same `deploy`, such as one managed by Terraform, keeps its value; set `publishSessionEvents: true` where it is defined. See [Auth service - Session Events](./auth.md#session-events).

### Workflow Execution Triggers

Fire when a workflow execution changes state. Use the single-event helpers or `workflowExecutionTrigger()` for multiple events:

```typescript
import { createExecutor, workflowExecutionTrigger } from "@tailor-platform/sdk";
import orderWorkflow from "../workflows/order";

export default createExecutor({
  name: "order-workflow-finished",
  trigger: workflowExecutionTrigger({
    workflow: orderWorkflow,
    events: ["completed", "retried"],
  }),
  operation: {
    kind: "function",
    body: async (args) => {
      if (args.event === "completed" && !args.success) {
        console.error(args.error);
      }
    },
  },
});
```

The available workflow events are `started`, `completed`, `retried`, `resumed`, `wait_started`, and `wait_resolved`. Each has a single-event helper, such as `workflowExecutionWaitStartedTrigger()` for `wait_started`. To observe job-level events, use `workflowJobExecutionStartedTrigger()`, `workflowJobExecutionCompletedTrigger()`, `workflowJobExecutionWaitStartedTrigger()`, `workflowJobExecutionWaitResolvedTrigger()`, or `workflowJobExecutionTrigger()`.

`completed` events include `success`; when it is `false`, `error` contains the failure message. A job released from a wait point emits `wait_resolved` instead of `completed`.

These triggers require the workflow to publish execution events. `deploy` enables `publishEvents` automatically on each targeted workflow, and on every job of a workflow targeted by a `workflowJobExecution*` trigger, and turns it back off once no such trigger remains; set the value explicitly to pin it. See [Workflow service - Execution Events](./workflow.md#execution-events).

### Multi-Event Triggers

Handle multiple event types in a single executor using multi-event trigger factories. These accept an `events` array of short event names:

#### `recordTrigger()`

```typescript
import { createExecutor, recordTrigger } from "@tailor-platform/sdk";
import { user } from "../tailordb/user";

export default createExecutor({
  name: "user-changed",
  trigger: recordTrigger({
    type: user,
    events: ["created", "updated"],
    condition: (args) => args.event === "created" || args.newRecord.name !== args.oldRecord.name,
  }),
  operation: {
    kind: "function",
    body: async (args) => {
      if (args.event === "created") {
        console.log("User created:", args.newRecord.name);
      }
      if (args.event === "updated") {
        console.log("User updated:", args.oldRecord.name, "->", args.newRecord.name);
      }
    },
  },
});
```

#### `idpUserTrigger()`

```typescript
idpUserTrigger({ events: ["created", "deleted"] });
```

In multi-IdP projects, add `idp` to target a specific IdP:

```typescript
idpUserTrigger({ events: ["created", "deleted"], idp: "my-idp" });
```

#### `authAccessTokenTrigger()`

```typescript
authAccessTokenTrigger({ events: ["issued", "revoked"] });
authAccessTokenTrigger({ events: ["issued", "revoked"], auth: "my-auth" });
```

#### `workflowExecutionTrigger()` and `workflowJobExecutionTrigger()`

```typescript
workflowExecutionTrigger({ workflow: orderWorkflow, events: ["started", "completed"] });
workflowJobExecutionTrigger({ workflow: orderWorkflow, events: ["started", "wait_resolved"] });
```

The `event` field on args holds the short event name, so checking it narrows the args in `body`, and in the `condition` that record and workflow triggers take. The `rawEvent` field contains the full event type string (e.g., `"tailordb.type_record.created"`).

## Operation Types

### Function Operation

Execute JavaScript/TypeScript functions:

```typescript
createExecutor({
  operation: {
    kind: "function",
    body: async ({ newRecord, env }) => {
      console.log(`New record created in ${env.bar}:`, newRecord);
    },
  },
});
```

Executor callbacks receive the trigger args, including `env` from `defineConfig({ env })`. `function` and `jobFunction` `body` args also include an `invoker` field: the principal running this function, or the machine user configured through the operation `invoker` option; `null` for anonymous calls. Other operation kinds (`graphql`, `webhook`, `workflow`) receive `env` through their callback args but do not pass `invoker` into those callbacks. The `url`, `requestBody`, `variables`, `args`, and incoming webhook `response` callbacks run apart from the rest of their file too: `deploy` includes what they use, with the limits of a trigger's [`condition`](#record-triggers), and warns in the same way. One that throws because it reads a name that `deploy` could not include fails its job or webhook request.

### Job Function Operation

For work that needs more than the 60-second `function` limit, use `jobFunction`, which can run for up to 5 minutes. See [Job Function Operation](https://docs.tailor.tech/guides/executor/job-function-operation) for details.

```typescript
import { createExecutor, scheduleTrigger } from "@tailor-platform/sdk";
import { getDB } from "../generated/tailordb";

export default createExecutor({
  name: "daily-report-generator",
  description: "Generate daily reports",
  trigger: scheduleTrigger({ cron: "0 0 * * *" }),
  operation: {
    kind: "jobFunction",
    body: async () => {
      const db = getDB("tailordb");
      // Report generation logic (runs up to 5 minutes)
      const records = await db.selectFrom("Order").selectAll().execute();
      // Process records...
    },
    invoker: "batch-processor",
  },
});
```

A `function` or `jobFunction` whose `body` throws is not run again: its job ends as `FAILED`. For automatic retries, start a workflow with a [retry policy](./workflow.md#retry-policy).

### Webhook Operation

Call external webhooks with dynamic data:

```typescript
createExecutor({
  operation: {
    kind: "webhook",
    url: ({ typeName }) => `https://api.example.com/webhooks/${typeName}`,
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": { vault: "api-keys", key: "external-api" },
    },
    requestBody: ({ newRecord }) => ({
      id: newRecord.id,
      timestamp: new Date(),
      data: newRecord,
    }),
  },
});
```

### GraphQL Operation

Execute GraphQL queries and mutations:

```typescript
createExecutor({
  operation: {
    kind: "graphql",
    appName: "my-app",
    query: `
      mutation UpdateUserStatus($id: ID!, $status: String!) {
        updateUser(id: $id, input: { status: $status }) {
          id
          status
          updatedAt
        }
      }
    `,
    variables: ({ newRecord }) => ({
      id: newRecord.userId,
      status: "active",
    }),
  },
});
```

`appName` names the application whose GraphQL API the operation calls; without it, the operation calls the executor's own application. Executors of a [`defineWorkspace()` config](../workspace.md#graphql-operations-of-executors) (Beta) belong to no application: without `appName`, the operation calls the workspace's only application, and `deploy` stops with `EXECUTOR_APP_NAME_AMBIGUOUS` when the workspace has several. `deploy` and `remove` stop with `SERVICE_IN_USE` instead of deleting an application that an executor's `graphql` operation still targets.

### Workflow Operation

Trigger workflows from executors. See [Workflow documentation](./workflow.md) for how to define workflows.

```typescript
import { createExecutor, recordCreatedTrigger } from "@tailor-platform/sdk";
import { order } from "../tailordb/order";
import processOrderWorkflow from "../workflows/process-order";

export default createExecutor({
  name: "order-processor",
  description: "Process new orders via workflow",
  trigger: recordCreatedTrigger({ type: order }),
  operation: {
    kind: "workflow",
    workflow: processOrderWorkflow,
    args: ({ newRecord }) => ({
      orderId: newRecord.id,
      customerId: newRecord.customerId,
    }),
  },
});
```

You can also pass static arguments:

```typescript
createExecutor({
  operation: {
    kind: "workflow",
    workflow: dailyReportWorkflow,
    args: { reportType: "summary" },
  },
});
```

`args` must match the workflow's main job input. It is required when that input is required
and can be omitted when the workflow has no input. Static arguments can be JSON-compatible
primitives, arrays, or plain objects; top-level `null` is not supported. An argument callback
must return the same input type.

### Authentication for Operations

`graphql`, `function`, `jobFunction`, and `workflow` operations can specify an `invoker` to execute with machine user credentials. Pass the machine user name as a plain string — it is type-narrowed to the names defined in your auth config:

```typescript
import { createExecutor, scheduleTrigger } from "@tailor-platform/sdk";

export default createExecutor({
  name: "scheduled-cleanup",
  trigger: scheduleTrigger({ cron: "0 0 * * *" }),
  operation: {
    kind: "graphql",
    query: `mutation { cleanupOldRecords { count } }`,
    invoker: "batch-processor",
  },
});
```

A machine user name given as a string is resolved in your application's auth namespace — the name of your Auth service, local or external. To name the Auth service as well, pass `{ namespace, machineUserName }`; see [Specifying a machine user invoker](./auth.md#specifying-a-machine-user-invoker). `webhook` is the only operation kind that does not accept `invoker`, since it calls an external URL rather than acting inside your workspace.

Without an `invoker`, the operation runs as whoever raised the trigger event, or anonymously when there is no such principal — as with a `schedule` trigger. Declare an `invoker` whenever the operation needs an identity of its own. The [`require-executor-invoker`](https://github.com/tailor-platform/sdk/tree/main/packages/eslint-plugin-sdk#require-executor-invoker-warning) lint rule reports a `schedule` or incoming webhook executor without one.

## Event Payloads

The SDK exports the args type of each single-event trigger under the trigger's name in PascalCase with `Trigger` replaced by `Args`, such as `RecordCreatedArgs` for `recordCreatedTrigger()`; a multi-event trigger's callbacks receive the union of the args of the events it lists. Editor autocompletion lists each type's fields. `actor`, where present, is the principal that raised the event, or `null` when there is none. Its `type` is `"user"` for someone who signed in and `"machine_user"` for a machine user, `id` is the ID of the user record or of the machine user, and `attributes` holds the values of the [`userProfile`](./auth.md#user-profile) attributes, or those set for the machine user in [`machineUsers`](./auth.md#machine-users). For a write by a function, it is the function's invoker, and for `tailor query`, the machine user the query ran as.

### Record Event Payloads

`newRecord` holds the record after a create or update, and `oldRecord` holds it before an update or delete.

**Usage Example:**

```typescript
import { createExecutor, recordUpdatedTrigger, t } from "@tailor-platform/sdk";
import { order } from "../tailordb/order";

export default createExecutor({
  name: "order-status-changed",
  trigger: recordUpdatedTrigger({
    type: order,
    condition: ({ oldRecord, newRecord }) => oldRecord.status !== newRecord.status,
  }),
  operation: {
    kind: "function",
    body: async ({ oldRecord, newRecord, typeName }) => {
      console.log(`${typeName} status changed:`);
      console.log(`  From: ${oldRecord.status}`);
      console.log(`  To: ${newRecord.status}`);
    },
  },
});
```

### Schedule Event Payload

`ScheduleArgs` holds only `env`.

### Incoming Webhook Payload

`IncomingWebhookArgs` types `body` and `headers` from the type argument of `incomingWebhookTrigger()`. Header names are in lower case. `accept`, `via` and the other headers a client may send on several lines are `string | string[]`; any other header is typed `string`, but is an array too when sent on several lines.

**Usage Example:**

```typescript
import { createExecutor, incomingWebhookTrigger } from "@tailor-platform/sdk";
import { secretmanager } from "@tailor-platform/sdk/runtime";

type StripeWebhook = {
  id: string;
  type: string;
  data: { object: { id: string; amount: number } };
};

export default createExecutor({
  name: "stripe-webhook",
  trigger: incomingWebhookTrigger<{
    body: StripeWebhook;
    headers: { "stripe-signature": string };
  }>(),
  operation: {
    kind: "function",
    body: async ({ body, headers, rawBody }) => {
      const secret = await secretmanager.getSecret("api-keys", "stripe-webhook-secret");
      // Implement verifyStripeSignature following https://docs.stripe.com/webhooks?verify=verify-manually#verify-manually
      if (!(await verifyStripeSignature(headers["stripe-signature"], rawBody, secret))) {
        throw new Error("Invalid Stripe signature");
      }
      console.log(`Received ${body.type} event`);
      // Process webhook...
    },
    invoker: "webhook-processor",
  },
});
```

The webhook URL is public, so verify the signature over the unparsed request body before trusting `body`. `rawBody` is delivered base64-encoded; decode it to the original bytes before computing the signature.

The operation runs after the caller has received the response, so throwing on an invalid signature stops the event from being processed but does not change the response the caller received. For the same reason, a sender does not redeliver an event whose processing fails, so do not rely on the operation's errors to get it resent. List the failed jobs with [`tailor executor jobs stripe-webhook --status FAILED`](../cli/executor.md#executor-jobs), and see why one failed with `tailor executor jobs stripe-webhook <job-id> --attempts`. With a `workflow` operation, the job succeeds once the workflow starts, so list the failed runs with [`tailor workflow executions --workflow-name <name> --status FAILED`](../cli/workflow.md#workflow-executions) instead.

Recover the events that failed from the sender, for example by resending them from its dashboard or fetching them from its API. A sender may also deliver the same event more than once, so make processing idempotent, for example by recording each event's `id` and skipping the IDs already processed. Jobs can also start in another order than their requests arrived, and the args have no field for the arrival time. When the latest event must win, compare a sequence number or time that the sender puts in `body` with the stored one, in a transaction that [locks the row](./tailordb/sql.md#transactions-and-row-locks).

When an executor is triggered manually with [`tailor executor trigger`](../cli/executor.md#executor-trigger) or `triggerExecutor` from `@tailor-platform/sdk/cli`, it receives the headers passed with `--header` or the `headers` option, and no `rawBody`. A header passed once is a string, and a header passed more than once is an array. To test an executor that verifies a signature over `rawBody`, send a request to its webhook URL, which [`tailor executor webhook list`](../cli/executor.md#executor-webhook-list) shows.

**With custom response:**

```typescript
export default createExecutor({
  name: "slack-challenge",
  trigger: incomingWebhookTrigger<{
    body: { challenge: string; type: string };
    headers: Record<string, string>;
  }>({
    response: (args) => ({ challenge: args.body.challenge }),
  }),
  operation: {
    kind: "function",
    body: async ({ body }) => {
      console.log(`Received ${body.type} event`);
    },
    invoker: "webhook-processor",
  },
});
```

This example omits signature verification. To handle real Slack events, verify the request in the operation before trusting `body`, as the Stripe example above does. [Verifying requests from Slack](https://docs.slack.dev/authentication/verifying-requests-from-slack/) describes how to compute Slack's signature.

### Resolver Executed Payload

Narrow `ResolverExecutedArgs` on `success`: `result` holds the resolver's output when it is `true`, and `error` holds the error message when it is `false`.

**Usage Example:**

```typescript
import { createExecutor, resolverExecutedTrigger } from "@tailor-platform/sdk";
import { createOrderResolver } from "../resolvers/create-order";

export default createExecutor({
  name: "order-created-notification",
  trigger: resolverExecutedTrigger({
    resolver: createOrderResolver,
    condition: (args) => args.success && !!args.result.order,
  }),
  operation: {
    kind: "function",
    body: async (args) => {
      if (!args.success) return;
      console.log(`${args.resolverName} completed successfully`);
      console.log(`Order ID: ${args.result.order.id}`);
    },
  },
});
```

### IdP User Event Payload

`namespaceName` names the IdP service, and `userId` the affected user.

### Auth Access Token Event Payload

`namespaceName` names the Auth service, and `userId` the user the token belongs to.

### Workflow Execution Event Payloads

See [Workflow Execution Triggers](#workflow-execution-triggers) for narrowing workflow and job execution args on `event` and `success`.
