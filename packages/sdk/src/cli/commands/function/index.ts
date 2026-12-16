import { defineAppCommand } from "#/cli/args/command";
import { getCommand } from "./get";
import { listCommand } from "./list";
import { logsCommand } from "./logs";
import { runFunctionCommand } from "./run";
import { scaffoldCommand } from "./scaffold";

export const functionCommand = defineAppCommand({
  name: "function",
  description: "Manage functions",
  subCommands: {
    get: getCommand,
    list: listCommand,
    logs: logsCommand,
    run: runFunctionCommand,
    scaffold: scaffoldCommand,
  },
  defaultSubCommand: "list",
});
