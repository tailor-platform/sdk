---
"@tailor-platform/sdk": minor
---

`logger.out` from `@tailor-platform/sdk/cli` accepts a `text` option for CLI plugins: `logger.out(data, { text: (data) => string })` prints `data` as JSON in JSON mode (`--json` or `TAILOR_JSON_OUTPUT`) and the returned text otherwise.
