import { defineAppCommand } from "#/cli/args/command";
import { authorizeAuthConnectionCommand } from "./authorize";
import { deleteAuthConnectionCommand } from "./delete";
import { listAuthConnectionCommand } from "./list";
import { openAuthConnectionCommand } from "./open";
import { revokeAuthConnectionCommand } from "./revoke";

export const authconnectionCommand = defineAppCommand({
  name: "authconnection",
  description: "Manage auth connections.",
  subCommands: {
    authorize: authorizeAuthConnectionCommand,
    list: listAuthConnectionCommand,
    open: openAuthConnectionCommand,
    revoke: revokeAuthConnectionCommand,
    delete: deleteAuthConnectionCommand,
  },
  defaultSubCommand: "list",
});
