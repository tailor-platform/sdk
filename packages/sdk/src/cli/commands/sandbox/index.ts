import { defineCommand } from "@politty/zod";
import { destroyCommand } from "./destroy";
import { executionsCommand } from "./executions";
import { getCommand } from "./get";
import { listCommand } from "./list";

export const sandboxCommand = defineCommand({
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
