import { defineAppCommand } from "#/cli/args/command";
import { createCommand } from "./create";
import { deleteCommand } from "./delete";
import { listCommand } from "./list";
import { updateCommand } from "./update";

export const profileCommand = defineAppCommand({
  name: "profile",
  description: "Manage workspace profiles (user + workspace combinations).",
  subCommands: {
    create: createCommand,
    delete: deleteCommand,
    list: listCommand,
    update: updateCommand,
  },
  defaultSubCommand: "list",
});
