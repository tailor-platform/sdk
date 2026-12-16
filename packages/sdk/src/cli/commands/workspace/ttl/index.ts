import { defineAppCommand } from "#/cli/args/command";
import { clearCommand } from "./clear";
import { setCommand } from "./set";

export const ttlCommand = defineAppCommand({
  name: "ttl",
  description: "Manage when a workspace becomes prunable.",
  subCommands: {
    set: setCommand,
    clear: clearCommand,
  },
});
