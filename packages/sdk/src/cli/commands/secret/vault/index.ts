import { defineAppCommand } from "#/cli/args/command";
import { createCommand } from "./create";
import { deleteCommand } from "./delete";
import { listCommand } from "./list";

export const vaultCommand = defineAppCommand({
  name: "vault",
  description: "Manage Secret Manager vaults.",
  subCommands: {
    create: createCommand,
    delete: deleteCommand,
    list: listCommand,
  },
  defaultSubCommand: "list",
});
