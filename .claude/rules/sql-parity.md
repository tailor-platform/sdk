---
paths:
  - "packages/sdk/docs/testing.md"
  - "packages/sdk/e2e/sql-parity.test.ts"
  - "packages/sdk/e2e/fixtures/sql-parity/**"
---

# SQL Parity Suite

Follow [SQL Parity Suite](../../docs/testing.md#sql-parity-suite) when a change adds, changes, or removes a difference from the Platform that the PGlite limits in `packages/sdk/docs/testing.md` state, or a case in `packages/sdk/e2e/fixtures/sql-parity/cases.ts` or a `KNOWN_GAPS` entry in `packages/sdk/e2e/sql-parity.test.ts`: each difference the change states has a `KNOWN_GAPS` case whose `documented()` reason names the pages that tell users about it, and each page a reason names still does.
