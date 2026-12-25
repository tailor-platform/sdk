---
paths:
  - "packages/sdk/docs/configuration.md"
  - "packages/sdk/docs/services/resolver.md"
  - "packages/sdk/docs/services/tailordb/index.md"
  - "packages/sdk/docs/services/tailordb/migration.md"
  - "packages/sdk/docs/services/tailordb/sql.md"
  - "packages/sdk/docs/testing.md"
  - "packages/sdk/e2e/sql-parity.test.ts"
  - "packages/sdk/e2e/fixtures/sql-parity/**"
---

# SQL Parity Suite

Follow [SQL Parity Suite](../../docs/testing.md#sql-parity-suite) when a change adds, changes, or removes any of: a difference from the Platform that the PGlite limits in `packages/sdk/docs/testing.md` state; a statement of such a difference (or of only its Platform side) on a page a `documented()` reason in `packages/sdk/e2e/sql-parity.test.ts` names; or a case in `packages/sdk/e2e/fixtures/sql-parity/cases.ts` or a `KNOWN_GAPS` entry. Each difference the change states has a `KNOWN_GAPS` case whose `documented()` reason names the pages that tell users about it, and each page a reason names still does.
