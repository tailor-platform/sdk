---
"@tailor-platform/sdk": patch
---

When `tailor data clone` without `--name` stops because the target is not empty, its suggestion now covers the TailorDB namespaces the config declares `external: true`: it names them and gives the `tailor tailordb truncate --namespace` command to run in the project that owns them. Before, it suggested `tailor tailordb truncate --all`, which leaves those namespaces as they are, so the next clone failed the same way. With `--name`, which does not read the config, the suggestion says to truncate each namespace in the project that owns it. A config without TailorDB no longer gets a truncate command. The suggestion and the docs also no longer ask you to remove files from the target separately, because `truncate` removes them with the records.
