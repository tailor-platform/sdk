---
"@tailor-platform/sdk": patch
---

Read `--json`, `--verbose`, `--profile`, and `--env-file` from the command line the way the parser does when a command fails before its arguments are parsed. A short-option bundle such as `-jp dev` or `-jpdev` now turns JSON output on for the error, `-pdev` now names the profile for the notification banner and plugins, and `--json --noJson` now ends up off.
