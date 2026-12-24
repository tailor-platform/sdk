import { defineConfig, definePlugins } from "@tailor-platform/sdk";
import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";
import { crewAuth } from "./auth";

export default defineConfig({
  id: "b61c1a5e-3a0f-4c1d-9f0e-6f6c2f0a7101",
  name: "ferry-booking",
  env: { PAGE_SIZE: 20, NOTICE_HOURS: 2 },
  db: {
    fleet: {
      files: ["./db/*.ts"],
      migration: { directory: "./migrations", machineUser: "batch" },
    },
  },
  resolver: { "booking-api": { files: ["./resolvers/*.ts"] } },
  executor: { files: ["./executors/*.ts"] },
  auth: crewAuth,
});

export const plugins = definePlugins(
  kyselyTypePlugin({
    distPath: "./generated/db.ts",
    pgliteSchemaPath: "./generated/db.pglite.ts",
  }),
);
