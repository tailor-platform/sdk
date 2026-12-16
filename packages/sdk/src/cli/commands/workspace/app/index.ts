import { defineAppCommand } from "#/cli/args/command";
import { healthCommand } from "./health";
import { listCommand } from "./list";

export const appCommand = defineAppCommand({
  name: "app",
  description: "Manage workspace applications",
  subCommands: {
    health: healthCommand,
    list: listCommand,
  },
  defaultSubCommand: "list",
});
