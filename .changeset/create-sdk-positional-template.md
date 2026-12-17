---
"@tailor-platform/create-sdk": patch
---

Accept the template as the second positional argument (`create-sdk my-app hello-world`), so `npm create @tailor-platform/sdk my-app --template hello-world` without `--` uses the template instead of warning and opening the template picker. When the terminal is not interactive and the project name or template is missing, exit with an error that says what to pass instead of waiting on a prompt.
