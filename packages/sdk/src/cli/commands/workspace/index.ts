import { defineAppCommand } from "#/cli/args/command";
import { appCommand } from "./app";
import { createCommand } from "./create";
import { deleteCommand } from "./delete";
import { getCommand } from "./get";
import { listCommand } from "./list";
import { lockCommand } from "./lock";
import { pruneCommand } from "./prune";
import { restoreCommand } from "./restore";
import { ttlCommand } from "./ttl";
import { userCommand } from "./user";

export const workspaceCommand = defineAppCommand({
  name: "workspace",
  description: "Manage Tailor Platform workspaces.",
  subCommands: {
    app: appCommand,
    create: createCommand,
    delete: deleteCommand,
    get: getCommand,
    list: listCommand,
    lock: lockCommand,
    prune: pruneCommand,
    restore: restoreCommand,
    ttl: ttlCommand,
    user: userCommand,
  },
  defaultSubCommand: "list",
});
