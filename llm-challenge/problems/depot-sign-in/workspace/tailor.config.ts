import {
  db,
  defineAuth,
  defineConfig,
  definePlugins,
  defineStaticWebSite,
} from "@tailor-platform/sdk";
import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";

const website = defineStaticWebSite("tansybrook-web", {
  description: "The website, see docs/website.md",
});

export default defineConfig({
  id: "8f0d9a52-6a0e-4c0f-9a35-0e5c2f7d1b64",
  name: "tansybrook-food-share",
  db: {
    share: {
      files: ["./src/db/*.ts"],
      migration: { directory: "./migrations", machineUser: "batch" },
    },
  },
  resolver: { share: { files: ["./src/resolver/*.ts", "!./src/resolver/*.test.ts"] } },
  auth: defineAuth("share-auth", {
    machineUserAttributes: { role: db.string() },
    machineUsers: {
      batch: { attributes: { role: "OPERATIONS" } },
      office: { attributes: { role: "OFFICE" } },
      counter: { attributes: { role: "COUNTER" } },
    },
  }),
  staticWebsites: [website],
});

export const plugins = definePlugins(
  kyselyTypePlugin({
    distPath: "./src/generated/db.ts",
    pgliteSchemaPath: "./src/generated/db.pglite.ts",
  }),
);
