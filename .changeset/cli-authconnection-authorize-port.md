---
"@tailor-platform/sdk": patch
---

`tailor authconnection authorize --port` now accepts only a whole number from 1 to 65535 and refuses anything else as an invalid argument. `--port=` and `--port 0` used to start the callback server on a port the redirect URI did not name, and a port above 65535 ended the command with an unexpected error.
