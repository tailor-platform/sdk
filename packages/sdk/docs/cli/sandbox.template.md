---
description: "List, inspect and destroy sandboxes from the tailor CLI."
politty:
  index:
    title: "Sandbox Commands"
    description: "Commands for listing, inspecting and destroying sandboxes (beta)."
---

# Sandbox Commands

Commands for the sandboxes that Functions and Workflow jobs create with `tailor.sandbox`. Sandboxes are a beta feature.

A command takes a sandbox by its ID, or with `--name` (`--sandbox-name` for `executions`) by the name it was created with. A name finds only a sandbox that is not destroyed.

{{politty:command:sandbox}}
