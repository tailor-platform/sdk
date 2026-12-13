import { defineAuth, defineConfig, definePlugins } from "@tailor-platform/sdk";
import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";
import { member } from "./src/db/member";

const operations = "50000000-0000-4000-8000-000000000001";
const alder = "50000000-0000-4000-8000-000000000002";
const birch = "50000000-0000-4000-8000-000000000003";
const cedar = "50000000-0000-4000-8000-000000000004";

export default defineConfig({
  name: "kumo-studios",
  db: {
    kumo: {
      files: ["./src/db/*.ts"],
      migration: { directory: "./migrations", machineUser: "batch" },
    },
  },
  resolver: { kumo: { files: ["./src/resolver/*.ts", "!./src/resolver/*.test.ts"] } },
  executor: { files: ["./src/executor/*.ts"] },
  auth: defineAuth("kumo-auth", {
    userProfile: {
      type: member,
      usernameField: "email",
      attributes: { role: true, studioId: true },
    },
    machineUsers: {
      batch: { attributes: { role: "ADMIN", studioId: operations } },
      "alder-manager": { attributes: { role: "MANAGER", studioId: alder } },
      "alder-member-1": { attributes: { role: "MEMBER", studioId: alder } },
      "alder-member-2": { attributes: { role: "MEMBER", studioId: alder } },
      "alder-member-3": { attributes: { role: "MEMBER", studioId: alder } },
      "alder-member-4": { attributes: { role: "MEMBER", studioId: alder } },
      "birch-manager": { attributes: { role: "MANAGER", studioId: birch } },
      "birch-member": { attributes: { role: "MEMBER", studioId: birch } },
      "cedar-manager": { attributes: { role: "MANAGER", studioId: cedar } },
    },
  }),
});

export const plugins = definePlugins(
  kyselyTypePlugin({
    distPath: "./src/generated/db.ts",
    pgliteSchemaPath: "./src/generated/db.pglite.ts",
  }),
);
