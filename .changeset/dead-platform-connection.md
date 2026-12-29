---
"@tailor-platform/sdk": patch
---

CLI commands and `@tailor-platform/sdk/cli` functions no longer wait forever when the connection to the Platform dies without being closed, for example because the network drops its packets. Once the connection has been silent for at least three minutes, a read or a write that is safe to repeat is sent again on a new connection. Any other request, such as a function run or a workflow start, and an upload fail with `PING timed out`, and may still have taken effect. A command that holds the deploy lock keeps it when only its open connections died, and a change that is still waiting for its connection is not sent once the command has lost the lock. Requests that are not sent again can now also fail this way when the network is gone for more than about three minutes and then comes back, or when a very slow uplink has more than about three minutes of data waiting to be sent. `tailor api` and `apiCall()` are unchanged.
