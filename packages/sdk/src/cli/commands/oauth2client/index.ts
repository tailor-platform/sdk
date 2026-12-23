import { defineAppCommand } from "#/cli/args/command";
import { getCommand } from "./get";
import { listCommand } from "./list";

export const oauth2clientCommand = defineAppCommand({
  name: "oauth2client",
  description: "Manage OAuth2 clients in your Tailor Platform application.",
  subCommands: {
    list: listCommand,
    get: getCommand,
  },
  defaultSubCommand: "list",
});
