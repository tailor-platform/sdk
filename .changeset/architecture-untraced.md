---
"@tailor-platform/sdk-plugin-architecture": minor
---

The Architecture overview marks a card with the warning sign only when its code uses something the config does not declare, such as a secret, and names it on hover. Lines whose reference the analysis could not follow, such as a table name held in a variable, are counted once per line in a quieter "N lines not traced" note that lists them on hover, and Data flow lists them under its tables.
