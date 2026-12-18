---
"@tailor-platform/sdk-plugin-setup": minor
"@tailor-platform/sdk-plugin-tailordb-erd": minor
"@tailor-platform/sdk": patch
---

`tailor setup ci branch --erd-preview --pr-artifacts` also publishes each ERD viewer, and a Markdown summary of its changes, to the pull request's Artifacts tab, a GitHub.com feature in public preview. The comment links them beside each viewer artifact, and a failed publish logs a warning instead of failing the job. `--pr-artifacts` cannot be combined with `--ghes`, and `tailor setup update` keeps it. The preview draws the diagram only with this release of `@tailor-platform/sdk-plugin-tailordb-erd` or later, so update it in the project too. The ERD viewer HTML that `tailor tailordb erd export`, `diff`, `serve`, and `deploy` write now also draws its diagram where a page inserts it without running its `<script>` elements, such as GitHub's pull request artifact preview.
