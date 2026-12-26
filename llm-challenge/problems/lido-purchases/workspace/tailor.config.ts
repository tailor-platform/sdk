import { db, defineAuth, defineConfig, definePlugins } from "@tailor-platform/sdk";
import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";

const person = (n: number) => `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export default defineConfig({
  // SDK-managed app id — do not edit, except when copying this config to a separate app.
  id: "6a1c0d1e-7c7e-4f0b-9b0a-52f1f1f0c3d7",
  name: "pellworth-lidos",
  db: {
    office: {
      files: ["./src/db/*.ts"],
      migration: { directory: "./migrations", machineUser: "batch" },
    },
  },
  resolver: { office: { files: ["./src/resolver/*.ts", "!./src/resolver/*.test.ts"] } },
  workflow: { files: ["./src/workflow/*.ts", "!./src/workflow/*.test.ts"] },
  auth: defineAuth("office-auth", {
    machineUserAttributes: { role: db.string(), personId: db.uuid({ optional: true }) },
    machineUsers: {
      batch: { attributes: { role: "OPERATIONS" } },
      office: { attributes: { role: "OFFICE" } },
      bettina: { attributes: { role: "DIRECTOR", personId: person(1) } },
      seun: { attributes: { role: "STAFF", personId: person(2) } },
      ines: { attributes: { role: "STAFF", personId: person(3) } },
      tomasz: { attributes: { role: "STAFF", personId: person(4) } },
      keiko: { attributes: { role: "STAFF", personId: person(5) } },
      lena: { attributes: { role: "STAFF", personId: person(6) } },
      hal: { attributes: { role: "STAFF", personId: person(7) } },
      mirela: { attributes: { role: "STAFF", personId: person(8) } },
      joost: { attributes: { role: "STAFF", personId: person(9) } },
    },
  }),
});

export const plugins = definePlugins(
  kyselyTypePlugin({
    distPath: "./src/generated/db.ts",
    pgliteSchemaPath: "./src/generated/db.pglite.ts",
  }),
);
