import { defineAppCommand } from "#/cli/args/command";
import { createCommand } from "./create";
import { deleteCommand } from "./delete";
import { getCommand } from "./get";
import { listCommand } from "./list";
import { updateCommand } from "./update";

export const folderCommand = defineAppCommand({
  name: "folder",
  description: "Manage organization folders.",
  subCommands: {
    create: createCommand,
    delete: deleteCommand,
    get: getCommand,
    list: listCommand,
    update: updateCommand,
  },
});
