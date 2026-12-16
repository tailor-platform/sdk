import { defineAppCommand } from "#/cli/args/command";
import { migrationCommand } from "./migrate";
import { replicationCommand } from "./replication";
import { truncateCommand } from "./truncate";

export const tailordbCommand = defineAppCommand({
  name: "tailordb",
  description: "Manage TailorDB tables and data.",
  notes:
    "The `tailordb erd` commands are provided by the @tailor-platform/sdk-plugin-tailordb-erd CLI plugin.",
  subCommands: {
    truncate: truncateCommand,
    migration: migrationCommand,
    replication: replicationCommand,
  },
});
