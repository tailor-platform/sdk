import { defineAppCommand } from "#/cli/args/command";
import { getCommand } from "./get";

export const operationCommand = defineAppCommand({
  name: "operation",
  description: "Inspect asynchronous application data operations.",
  subCommands: {
    get: getCommand,
  },
});
