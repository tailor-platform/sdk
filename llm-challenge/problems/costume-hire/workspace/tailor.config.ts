import { db, defineAuth, defineConfig, definePlugins } from "@tailor-platform/sdk";
import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";

export default defineConfig({
  // SDK-managed app id — do not edit, except when copying this config to a separate app.
  id: "5b0d4c7e-9a31-4f0e-8c52-6e1f7a2d9b40",
  name: "quillmoor-costumes",
  db: {
    wardrobe: {
      files: ["./src/db/*.ts"],
      migration: { directory: "./migrations", machineUser: "batch" },
    },
  },
  resolver: { wardrobe: { files: ["./src/resolver/*.ts", "!./src/resolver/*.test.ts"] } },
  executor: { files: ["./src/executor/*.ts", "!./src/executor/*.test.ts"] },
  auth: defineAuth("wardrobe-auth", {
    machineUserAttributes: {
      role: db.string(),
      staff: db.string({ optional: true }),
      branchId: db.uuid({ optional: true }),
    },
    machineUsers: {
      batch: { attributes: { role: "OPERATIONS" } },
      "office-ada": { attributes: { role: "OFFICE", staff: "ada" } },
      "office-bram": { attributes: { role: "OFFICE", staff: "bram" } },
      "harbour-ivy": {
        attributes: {
          role: "BRANCH",
          staff: "ivy",
          branchId: "b0000000-0000-4000-8000-000000000001",
        },
      },
      "harbour-noel": {
        attributes: {
          role: "BRANCH",
          staff: "noel",
          branchId: "b0000000-0000-4000-8000-000000000001",
        },
      },
      "mill-rosa": {
        attributes: {
          role: "BRANCH",
          staff: "rosa",
          branchId: "b0000000-0000-4000-8000-000000000002",
        },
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
