import { defineAppCommand } from "#/cli/args/command";
import { cloneCommand } from "./clone";
import { operationCommand } from "./operation";

export const dataCommand = defineAppCommand({
  name: "data",
  description: "Manage application data across workspaces.",
  subCommands: {
    clone: cloneCommand,
    operation: operationCommand,
  },
});
