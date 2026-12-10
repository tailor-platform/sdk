---
"@tailor-platform/sdk": minor
---

**Breaking change (beta)**: `mockTailordb`, `mockTailordbWithPGlite`, `createKyselyMock`, and `createKyselyPGlite` now also throw on `UPDATE ... FROM`, such as Kysely's `.updateTable(...).from(...)`, which TailorDB rejects, so a test of code that sends it fails as the query would at runtime. Select the rows with a join and write them back instead, with one `.updateTable()` per distinct value or in batches with `.insertInto()` and `.onConflict((oc) => oc.column("id").doUpdateSet(...))`, setting each column to `eb.ref("excluded.<column>")`; each upserted row must carry every column a new row needs, and a row deleted after the select is inserted again. If TailorDB starts accepting it, pass `allow: ["updateFrom"]` to the mock.
