import { defineConfig, definePlugins } from "@tailor-platform/sdk";
import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";
import { crewAuth } from "../../apps/booking/auth";

export default defineConfig({
  id: "b61c1a5e-3a0f-4c1d-9f0e-6f6c2f0a7103",
  name: "ferry-nightly",
  db: { ledger: { files: ["./db/*.ts"] }, fleet: { external: true } },
  executor: { files: ["./executors/*.ts"] },
  auth: crewAuth.asExternal(),
});

export const plugins = definePlugins(
  kyselyTypePlugin({
    distPath: "./generated/db.ts",
    pgliteSchemaPath: "./generated/db.pglite.ts",
  }),
);
