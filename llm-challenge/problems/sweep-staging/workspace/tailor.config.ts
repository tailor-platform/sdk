import {
  db,
  defineAuth,
  defineConfig,
  definePlugins,
  defineSecretManager,
} from "@tailor-platform/sdk";
import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";

export default defineConfig({
  id: "5b8f6c0a-3f8e-4d0b-9a44-7c1d2e3f4a51",
  name: "sootwhistle",
  env: { SITE_URL: "https://sootwhistle.example" },
  db: {
    sweeps: {
      files: ["./src/db/*.ts"],
      migration: { directory: "./migrations", machineUser: "batch" },
    },
  },
  executor: { files: ["./src/executor/*.ts"] },
  auth: defineAuth("sweeps-auth", {
    machineUserAttributes: { role: db.string() },
    machineUsers: {
      batch: { attributes: { role: "OPERATIONS" } },
      office: { attributes: { role: "OFFICE" } },
    },
  }),
  secrets: defineSecretManager(
    { "plover-post": { "account-key": process.env.PLOVER_ACCOUNT_KEY } },
    { ignoreNullishValues: true },
  ),
});

export const plugins = definePlugins(
  kyselyTypePlugin({
    distPath: "./src/generated/db.ts",
    pgliteSchemaPath: "./src/generated/db.pglite.ts",
  }),
);
