import { defineConfig, definePlugins } from "@tailor-platform/sdk";
import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";
import { crewAuth } from "../booking/auth";

export default defineConfig({
  id: "b61c1a5e-3a0f-4c1d-9f0e-6f6c2f0a7102",
  name: "ferry-yard",
  env: { PAGE_SIZE: 100, NOTICE_HOURS: 48 },
  db: { yard: { files: ["./db/*.ts"] }, fleet: { external: true } },
  resolver: { "yard-api": { files: ["./resolvers/*.ts"] } },
  executor: { files: ["./executors/*.ts"] },
  auth: crewAuth.asExternal(),
});

export const plugins = definePlugins(
  kyselyTypePlugin({
    distPath: "./generated/db.ts",
    pgliteSchemaPath: "./generated/db.pglite.ts",
  }),
);
