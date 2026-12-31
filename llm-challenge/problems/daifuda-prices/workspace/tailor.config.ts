import { db, defineAuth, defineConfig, definePlugins } from "@tailor-platform/sdk";
import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";

export default defineConfig({
  // SDK-managed app id — do not edit, except when copying this config to a separate app.
  id: "5f0c1c1e-7c57-4c0e-9d0b-6f2a4be0d3a7",
  name: "lanternfold-paper",
  db: {
    stock: {
      files: ["./src/db/*.ts"],
      migration: { directory: "./migrations", machineUser: "batch" },
    },
  },
  resolver: { stock: { files: ["./src/resolver/*.ts", "!./src/resolver/*.test.ts"] } },
  auth: defineAuth("stock-auth", {
    machineUserAttributes: { role: db.string() },
    machineUsers: {
      batch: { attributes: { role: "OPERATIONS" } },
      office: { attributes: { role: "OFFICE" } },
      shops: { attributes: { role: "SHOPS" } },
    },
  }),
});

export const plugins = definePlugins(
  kyselyTypePlugin({
    distPath: "./src/generated/db.ts",
    pgliteSchemaPath: "./src/generated/db.pglite.ts",
  }),
);
