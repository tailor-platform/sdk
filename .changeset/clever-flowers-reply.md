---
"@tailor-platform/sdk-plugin-setup": minor
"@tailor-platform/sdk-plugin-tailordb-erd": minor
"@tailor-platform/sdk-plugin-architecture": minor
"@tailor-platform/sdk-codemod": patch
"@tailor-platform/sdk": patch
---

`tailor setup ci branch --erd-preview --pr-artifacts` also publishes each ERD viewer, and a Markdown summary of its changes, to the pull request's Artifacts tab, a GitHub.com feature in public preview. The comment links them beside each viewer artifact, and a failed publish logs a warning instead of failing the job. `--pr-artifacts` cannot be combined with `--ghes`, and `tailor setup update` keeps it. The preview draws the diagram only with this release of `@tailor-platform/sdk-plugin-tailordb-erd` or later, so update it in the project too. The ERD viewer HTML that `tailor tailordb erd export`, `diff`, `serve`, and `deploy` write now also draws its diagram where a page inserts it without running its `<script>` elements, such as GitHub's pull request artifact preview.

`tailor setup ci branch --architecture-preview` publishes each app's architecture viewer to the pull request's Artifacts tab, from a job that builds it with `tailor architecture export --html`; the project needs `@tailor-platform/sdk-plugin-architecture`. It cannot be combined with `--ghes` or used with a workspace config, and `tailor setup update` keeps it. The HTML that `tailor architecture export --html` writes now holds the Data flow view too (`renderViewerHtml()` with `{ view: "both" }`): a card opens it in the same page, and links at the top switch between Architecture and Data flow. The architecture viewer also draws where a page inserts it without running its `<script>` elements, such as GitHub's pull request artifact preview, so update the plugin in the project. The workspace config conversion codemod warns about a branch target with `--architecture-preview` as it does for `--erd-preview`, since a workspace config supports neither.
