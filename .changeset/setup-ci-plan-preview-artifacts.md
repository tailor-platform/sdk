---
"@tailor-platform/sdk-plugin-setup": minor
"@tailor-platform/sdk": patch
---

`tailor setup ci branch --pr-artifacts` also publishes the whole plan to the pull request's Artifacts tab, links it from the plan comment, and updates one plan comment in place. It no longer requires `--erd-preview`.

`tailor setup ci preview --pr-artifacts` publishes, to the Artifacts tab, the URLs of each successful preview and the changes its deploy applied, links them from the preview comment, and updates that comment in place after each deploy and when the pull request closes.

Generated workflows use `tailor-platform/actions` v2.13.0, whose plan comments also show the message of each warning. `tailor setup update` applies this to existing targets; a branch target that already uses `--pr-artifacts` then publishes the plan as well.
