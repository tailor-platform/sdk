import { defineAppCommand } from "#/cli/args/command";
import { inviteCommand } from "./invite";
import { listCommand } from "./list";
import { removeCommand } from "./remove";
import { updateCommand } from "./update";

export const userCommand = defineAppCommand({
  name: "user",
  description: "Manage workspace users",
  subCommands: {
    invite: inviteCommand,
    list: listCommand,
    remove: removeCommand,
    update: updateCommand,
  },
  defaultSubCommand: "list",
});
