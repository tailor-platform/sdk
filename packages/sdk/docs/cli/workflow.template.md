---
description: "List and inspect workflows, start and wait for workflow runs, and view and resume workflow executions with the tailor CLI."
politty:
  index:
    title: "Workflow Commands"
    description: "Commands for managing workflows and executions."
---

# Workflow Commands

Commands for managing workflows and workflow executions.

In the human-readable output of `--logs` on `workflow start`, `workflow wait`, `workflow executions`, and `workflow resume`, `[PLATFORM]` marks log lines the Platform added. See [`function logs`](./function.md#function-logs) for the `source` that `--json` reports for each log entry.

{{politty:command:workflow:heading}}

{{politty:command:workflow:description}}

{{politty:command:workflow:usage}}

{{politty:command:workflow:global-options-link}}

{{politty:command:workflow:subcommands}}

{{politty:command:workflow list}}
{{politty:command:workflow get}}
{{politty:command:workflow start}}

**Usage Examples:**

```bash
# Start a workflow
tailor workflow start my-workflow -m admin-machine-user

# Start with argument
tailor workflow start my-workflow -m admin -a '{"userId": "123"}'

# Start and wait for completion
tailor workflow start my-workflow -m admin -W
```

{{politty:command:workflow run}}

**Programmatic API**

`runWorkflowJobAsTemporaryWorkflow` runs a workflow job the same way from a script. It returns the
result with the logs and result of every job, reports progress through
`onProgress`, and stops waiting when `signal` aborts. A read-only profile is
refused, as with the command.

With `onProgress`, the `running` events also read jobs of the run: each poll reads
the suspended jobs, and each finished job until it has been read. A finished job
comes with its `logs` and `result`, a suspended job with its `logs`, and a job or
wait that another job is waiting for with its `arg`. An `arg` is read from the
calling job while it waits, so a job that finishes between two polls has none.

```ts
import { runWorkflowJobAsTemporaryWorkflow } from "@tailor-platform/sdk/cli";

const run = await runWorkflowJobAsTemporaryWorkflow({
  file: "workflows/jobs.ts",
  job: "send-report",
  arg: { id: "42" },
});

if (!run.success) {
  throw new Error(run.error);
}
```
{{politty:command:workflow scaffold}}

{{politty:command:workflow prune}}

{{politty:command:workflow wait}}

**Shell automation**

Capture the execution ID from `workflow start` and wait for the same run from a
separate command:

```bash
execution_id="$(
  tailor workflow start order-workflow --json | jq -r '.executionId'
)"

tailor workflow wait "$execution_id" \
  --until success \
  --timeout 10m \
  --interval 5s \
  --json
```

Wait until a workflow reaches a wait point, such as an approval step:

```bash
tailor workflow wait "$execution_id" \
  --until suspended \
  --timeout 6m \
  --logs \
  --json
```

**Programmatic API**

Use `waitWorkflowExecution` when a script already has an execution ID and needs
to wait for it the way the CLI does. It prints no progress: pass `onProgress` to
follow the wait, which receives `WorkflowWaitProgressEvent` objects discriminated
by `type`, and `signal` to stop waiting: the call then rejects with the signal's
`reason`, and the execution keeps running.

```ts
import { waitWorkflowExecution } from "@tailor-platform/sdk/cli";

const executionId = process.env.EXECUTION_ID;

if (!executionId) {
  throw new Error("EXECUTION_ID is required");
}

const result = await waitWorkflowExecution({
  executionId,
  until: "success",
  timeout: 10 * 60 * 1000,
  interval: 5000,
});

if (result.timedOut) {
  throw new Error(`Workflow ${result.id} timed out at ${result.status}`);
}
```

{{politty:command:workflow executions}}

**Usage Examples:**

```bash
# List all executions
tailor workflow executions

# Filter by workflow name
tailor workflow executions -n my-workflow

# Filter by status
tailor workflow executions -s RUNNING

# Get execution details
tailor workflow executions <execution-id>

# Get execution details with logs
tailor workflow executions <execution-id> --logs

# Wait for execution to complete
tailor workflow executions <execution-id> -W
```

Without `-n`, the list covers every workflow in the workspace. Executions of different workflows are interleaved by start time, or by finish time for one that finished without starting, while each workflow's executions keep their creation order. An execution that has neither started nor finished counts as newer than every started or finished one. In a workspace with many workflows this takes longer; pass `-n` to list one workflow's executions.

{{politty:command:workflow resume}}
