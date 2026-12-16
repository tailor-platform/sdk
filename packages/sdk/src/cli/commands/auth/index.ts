import { defineAppCommand } from "#/cli/args/command";
import { statusCommand } from "./status";
import { tokenCommand } from "./token";

export const authCommand = defineAppCommand({
  name: "auth",
  description: "Authentication helpers for scripts and plugins.",
  subCommands: {
    status: statusCommand,
    token: tokenCommand,
  },
});
