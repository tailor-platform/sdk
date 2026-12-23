import { defineAppCommand } from "#/cli/args/command";
import { folderCommand } from "./folder";
import { getCommand } from "./get";
import { listCommand } from "./list";
import { treeCommand } from "./tree";
import { updateCommand } from "./update";

export const organizationCommand = defineAppCommand({
  name: "organization",
  description: "Manage Tailor Platform organizations.",
  subCommands: {
    folder: folderCommand,
    get: getCommand,
    list: listCommand,
    tree: treeCommand,
    update: updateCommand,
  },
  defaultSubCommand: "list",
});
