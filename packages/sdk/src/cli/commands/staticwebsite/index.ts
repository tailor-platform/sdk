import { defineAppCommand } from "#/cli/args/command";
import { deployCommand } from "./deploy";
import { domainCommand } from "./domain";
import { getCommand } from "./get";
import { listCommand } from "./list";

export const staticwebsiteCommand = defineAppCommand({
  name: "staticwebsite",
  description: "Manage static websites in your workspace.",
  subCommands: {
    deploy: deployCommand,
    domain: domainCommand,
    list: listCommand,
    get: getCommand,
  },
  defaultSubCommand: "list",
});
