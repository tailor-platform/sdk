import { defineAuth, defineConfig, definePlugins } from "@tailor-platform/sdk";
import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";
import { member } from "./src/db/member";

export default defineConfig({
  name: "tool-shed",
  db: {
    shed: {
      files: ["./src/db/*.ts"],
      migration: { directory: "./migrations", machineUser: "batch" },
    },
  },
  resolver: { shed: { files: ["./src/resolver/*.ts", "!./src/resolver/*.test.ts"] } },
  executor: { files: ["./src/executor/*.ts"] },
  auth: defineAuth("shed-auth", {
    userProfile: { type: member, usernameField: "email", attributes: { role: true } },
    machineUsers: { batch: { attributes: { role: "STAFF" } } },
  }),
});

export const plugins = definePlugins(
  kyselyTypePlugin({
    distPath: "./src/generated/db.ts",
    pgliteSchemaPath: "./src/generated/db.pglite.ts",
  }),
);
