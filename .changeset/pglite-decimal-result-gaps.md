---
"@tailor-platform/sdk": patch
---

The testing guide now lists decimal results among what the PGlite schema script does not reproduce: the platform can round decimal aggregates and arithmetic to a different number of decimal places, return a decimal value in another form, and compute an expression with a decimal literal in the select list as a floating-point number, while PGlite returns what PostgreSQL computes. The configuration guide's `kyselyTypePlugin` section and the testing guide's `decimal: true` notes now say such an expression can come back as a number on the platform and how to read it as a `Decimal`; the configuration guide also says how to compute it exactly in your function.
