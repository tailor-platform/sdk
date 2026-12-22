---
"@tailor-platform/sdk-plugin-architecture": patch
---

In `tailor studio`'s Architecture tab, `Open in Data flow` on a resolver namespace card, or on the Executors or Workflows card, now opens the Data flow tab's `Functions` list narrowed to that card, instead of the tables those functions use with the first one selected. On a TailorDB namespace card it opens every table of that namespace, with `Used by code only` cleared, so a namespace whose tables no code uses no longer opens an empty list. Cards of services defined outside the project no longer show the button.
