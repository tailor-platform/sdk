import { defineCommand } from "@politty/zod";
import { resyncSecretCommand } from "./resync-secret";
import { rotateSecretCommand } from "./rotate-secret";

export const idpclientCommand = defineCommand({
  name: "idpclient",
  description: "Manage IdP clients in your Tailor Platform application.",
  subCommands: {
    "rotate-secret": rotateSecretCommand,
    "resync-secret": resyncSecretCommand,
  },
});
