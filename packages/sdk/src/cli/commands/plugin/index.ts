import { defineAppCommand } from "#/cli/args/command";
import { listCommand } from "./list";

export const pluginCommand = defineAppCommand({
  name: "plugin",
  description: "Manage and inspect CLI plugins (beta).",
  subCommands: {
    list: listCommand,
  },
  defaultSubCommand: "list",
});
