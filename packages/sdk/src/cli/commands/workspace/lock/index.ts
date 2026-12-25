import { defineAppCommand } from "#/cli/args/command";
import { getLockCommand } from "./get";
import { releaseLockCommand } from "./release";

export const lockCommand = defineAppCommand({
  name: "lock",
  description: "Show or force-release a workspace's deploy lock.",
  subCommands: {
    get: getLockCommand,
    release: releaseLockCommand,
  },
});
