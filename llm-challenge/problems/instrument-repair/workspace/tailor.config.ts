import { db, defineAuth, defineConfig, definePlugins } from "@tailor-platform/sdk";
import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";

export default defineConfig({
  name: "copperfinch-instruments",
  db: {
    shop: {
      files: ["./src/db/*.ts"],
      migration: { directory: "./migrations", machineUser: "batch" },
    },
  },
  resolver: { shop: { files: ["./src/resolver/*.ts", "!./src/resolver/*.test.ts"] } },
  auth: defineAuth("shop-auth", {
    machineUserAttributes: { role: db.string() },
    machineUsers: {
      batch: { attributes: { role: "OPERATIONS" } },
      "front-desk": { attributes: { role: "STAFF" } },
      website: { attributes: { role: "WEBSITE" } },
    },
  }),
});

export const plugins = definePlugins(
  kyselyTypePlugin({
    distPath: "./src/generated/db.ts",
    pgliteSchemaPath: "./src/generated/db.pglite.ts",
  }),
);
