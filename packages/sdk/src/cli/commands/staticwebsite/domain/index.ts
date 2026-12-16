import { defineAppCommand } from "#/cli/args/command";
import { domainGetCommand } from "./get";
import { domainListCommand } from "./list";

export const domainCommand = defineAppCommand({
  name: "domain",
  description: "Manage custom domains for static websites.",
  subCommands: {
    list: domainListCommand,
    get: domainGetCommand,
  },
});
