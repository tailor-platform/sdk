import { db, defineAuth, defineConfig, definePlugins } from "@tailor-platform/sdk";
import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";

export default defineConfig({
  // SDK-managed app id — do not edit, except when copying this config to a separate app.
  id: "cd500546-3581-47ac-b595-e98e558bbd4f",
  name: "thistlewake-surveys",
  db: {
    survey: {
      files: ["./src/db/*.ts"],
      migration: { directory: "./migrations", machineUser: "batch" },
    },
  },
  resolver: { survey: { files: ["./src/resolver/*.ts", "!./src/resolver/*.test.ts"] } },
  auth: defineAuth("survey-auth", {
    machineUserAttributes: { role: db.string(), brokerId: db.uuid({ optional: true }) },
    machineUsers: {
      batch: { attributes: { role: "OPERATIONS" } },
      office: { attributes: { role: "OFFICE" } },
      tablet: { attributes: { role: "SURVEYOR" } },
      "broker-harrow": {
        attributes: { role: "BROKER", brokerId: "b0000000-0000-4000-8000-000000000001" },
      },
      "broker-osei": {
        attributes: { role: "BROKER", brokerId: "b0000000-0000-4000-8000-000000000002" },
      },
    },
  }),
});

export const plugins = definePlugins(
  kyselyTypePlugin({
    distPath: "./src/generated/db.ts",
    pgliteSchemaPath: "./src/generated/db.pglite.ts",
  }),
);
