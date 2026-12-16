import { defineAppCommand } from "#/cli/args/command";
import { listCommand } from "./list";

export const destinationCommand = defineAppCommand({
  name: "destination",
  description: "Inspect the BigQuery datasets TailorDB replications write into.",
  subCommands: {
    list: listCommand,
  },
});
