import { defineAppCommand } from "#/cli/args/command";
import { createCommand } from "./create";
import { deleteCommand } from "./delete";
import { listCommand } from "./list";
import { updateCommand } from "./update";

export const patCommand = defineAppCommand({
  name: "pat",
  description: "Manage personal access tokens.",
  subCommands: {
    list: listCommand,
    create: createCommand,
    delete: deleteCommand,
    update: updateCommand,
  },
  defaultSubCommand: "list",
});
