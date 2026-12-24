import { defineAuth, defineConfig, definePlugins } from "@tailor-platform/sdk";
import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";
import { grower } from "./src/db/grower";

export default defineConfig({
  id: "17969133-9989-49e0-a518-0fcf703d0342",
  name: "quillfeather-press",
  db: {
    press: {
      files: ["./src/db/*.ts"],
      migration: { directory: "./migrations", machineUser: "batch" },
    },
  },
  resolver: { press: { files: ["./src/resolver/*.ts", "!./src/resolver/*.test.ts"] } },
  executor: { files: ["./src/executor/*.ts", "!./src/executor/*.test.ts"] },
  auth: defineAuth("press-auth", {
    userProfile: {
      type: grower,
      usernameField: "email",
      attributes: { role: true },
    },
    machineUsers: {
      batch: { attributes: { role: "OFFICE" } },
      office: { attributes: { role: "OFFICE" } },
    },
  }),
});

export const plugins = definePlugins(
  kyselyTypePlugin({
    distPath: "./src/generated/db.ts",
    pgliteSchemaPath: "./src/generated/db.pglite.ts",
  }),
);
