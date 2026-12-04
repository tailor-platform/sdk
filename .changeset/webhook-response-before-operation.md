---
"@tailor-platform/sdk": patch
---

State in the Executor docs that an incoming webhook's HTTP response is sent before the operation runs, so an error thrown by the operation, such as on an invalid signature, neither rejects the request nor makes the sender redeliver the event. The docs now show how to find the failed jobs, or the failed workflow executions for a `workflow` operation, and recommend recovering those events from the sender and processing events idempotently. They also note that some workspaces answer a webhook without a configured response with 200 and `{"message": "success"}` instead of 204.
