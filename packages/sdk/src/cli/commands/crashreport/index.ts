import { defineAppCommand } from "#/cli/args/command";
import { listCommand } from "./list";
import { sendCommand } from "./send";

export const crashReportCommand = defineAppCommand({
  name: "crashreport",
  description: "Manage crash reports.",
  subCommands: {
    list: listCommand,
    send: sendCommand,
  },
  defaultSubCommand: "list",
});
