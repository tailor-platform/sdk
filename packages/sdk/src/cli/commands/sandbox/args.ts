import { arg } from "@politty/zod";
import { z } from "zod";
import type { SandboxRef } from "./resolve";

/** The sandbox a command acts on: a positional ID, or `--name`. */
export const sandboxRefArgs = {
  "sandbox-id": arg(z.string().min(1).optional(), {
    positional: true,
    description: "Sandbox ID (or use --name)",
  }),
  name: arg(z.string().min(1).optional(), {
    alias: "n",
    description: "Name of a sandbox that is not destroyed (instead of the sandbox ID)",
  }),
};

/** The sandbox arguments of a parsed command line. */
interface SandboxRefArgValues {
  "sandbox-id"?: string | undefined;
  name?: string | undefined;
}

/**
 * Report a command line that gives both or neither of the sandbox ID and `--name`.
 * @param args - Parsed arguments
 * @param ctx - Zod refinement context
 */
export function refineSandboxRef(args: SandboxRefArgValues, ctx: z.RefinementCtx): void {
  if ((args["sandbox-id"] === undefined) === (args.name === undefined)) {
    ctx.addIssue({
      code: "custom",
      path: ["name"],
      message: "Pass exactly one of a sandbox ID and --name.",
    });
  }
}

/**
 * The sandbox reference a command line gives.
 * @param args - Parsed arguments, already checked by {@link refineSandboxRef}
 * @returns The sandbox ID or name
 */
export function sandboxRefFromArgs(args: SandboxRefArgValues): SandboxRef {
  return args["sandbox-id"] === undefined
    ? { name: args.name ?? "" }
    : { sandboxId: args["sandbox-id"] };
}
