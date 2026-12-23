import { defineAppCommand } from "#/cli/args/command";
import { getCommand } from "./get";
import { jobsCommand } from "./jobs";
import { listCommand } from "./list";
import { triggerCommand } from "./trigger";
import { webhookCommand } from "./webhook";

export const executorCommand = defineAppCommand({
  name: "executor",
  description: "Manage executors",
  subCommands: {
    trigger: triggerCommand,
    jobs: jobsCommand,
    list: listCommand,
    get: getCommand,
    webhook: webhookCommand,
  },
  defaultSubCommand: "list",
});
