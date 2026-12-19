---
"@tailor-platform/sdk": patch
---

A command line the CLI refuses, such as one with an unknown option or a missing `--env-file`, now reports the error in the format the command line asks for in every spelling the CLI accepts: `-j` joined with other global options, as in `tailor deploy -je .env`, prints the JSON error, and `--noJson` prints the plain-text one even when `TAILOR_JSON_OUTPUT` is set. `--noVerbose` is read there too.
