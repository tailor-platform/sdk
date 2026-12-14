import { z } from "zod";
import { defineAppCommand } from "#/cli/args/command";
import { logger } from "#/cli/ui/logger";
import { listMethodNames } from "./proto-reflect";

export const listCommand = defineAppCommand({
  name: "list",
  description: "List all invocable OperatorService methods.",
  notes:
    "Only single-request (non-streaming) methods are listed, because the CLI issues a single JSON request and reads one JSON response.",
  args: z.strictObject({}),
  run: () => {
    logger.out(listMethodNames(), { text: (names) => names.join("\n") });
  },
});
