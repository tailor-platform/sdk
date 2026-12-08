---
"@tailor-platform/sdk": patch
---

The testing guide now lists decimal results among what the PGlite schema script does not reproduce. The platform rounds `avg()` over a decimal field half-up to the field's scale and `sum()`, `min()`, `max()`, and arithmetic over one to six decimal places, reads a zero back as `"0"` and a value below `0.000001` in a field with a `scale` above 6 in exponent notation, and computes an expression with a decimal literal in the select list as a floating-point number, while PGlite returns what PostgreSQL computes. The configuration guide's `kyselyTypePlugin` section and the testing guide's `decimal: true` notes now say such an expression comes back as a number on the platform.
