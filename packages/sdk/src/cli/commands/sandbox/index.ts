import { defineAppCommand } from "#/cli/args/command";
import { destroyCommand } from "./destroy";
import { executionsCommand } from "./executions";
import { getCommand } from "./get";
import { listCommand } from "./list";

export const sandboxCommand = defineAppCommand({
  name: "sandbox",
  description: "Manage sandboxes (beta)",
  subCommands: {
    list: listCommand,
    get: getCommand,
    destroy: destroyCommand,
    executions: executionsCommand,
  },
  defaultSubCommand: "list",
});
