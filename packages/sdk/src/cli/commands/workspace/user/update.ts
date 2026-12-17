import { arg } from "@politty/zod";
import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions, signalOption, uuidOption } from "#/cli/args/parse-options";
import { assertWritable } from "#/cli/args/readonly-guard";
import { type CallScope, withCallSignal } from "#/cli/platform/call-signal";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { stringToRole, validRoles } from "./transform";

// strip unknown keys
const updateUserOptionsSchema = z.object({
  workspaceId: uuidOption("workspaceId", "workspace-id").optional(),
  profile: z.string().optional(),
  email: z.email({ message: "email must be a valid email address" }),
  role: z.enum(validRoles, { message: `role must be one of: ${validRoles.join(", ")}` }),
  /**
   * Stops the call before it changes the user's role, rejecting with the signal's reason; once that
   * request is sent, the call finishes.
   */
  signal: signalOption(),
});

export type UpdateUserOptions = z.input<typeof updateUserOptionsSchema>;

/** The role change {@link updateUser} made. */
export type UpdateUserResult = {
  changed: true;
  workspaceId: string;
  email: string;
  role: UpdateUserOptions["role"];
};

async function loadOptions(deps: CliDeps, options: UpdateUserOptions, call: CallScope) {
  const validated = parseOptions(updateUserOptionsSchema, options);

  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: validated.profile,
    workspaceId: validated.workspaceId,
    call,
  });

  return {
    client,
    workspaceId,
    email: validated.email,
    role: validated.role,
  };
}

/**
 * Update a user's role in a workspace.
 * @param options - User update options
 * @returns The workspace, user, and role set
 */
export async function updateUser(options: UpdateUserOptions): Promise<UpdateUserResult> {
  return updateUserWith(defaultCliDeps, options);
}

/**
 * {@link updateUser} with the given Platform access.
 * @param deps - Platform access
 * @param options - User update options
 * @returns The workspace, user, and role set
 */
async function updateUserWith(
  deps: CliDeps,
  options: UpdateUserOptions,
): Promise<UpdateUserResult> {
  return await withCallSignal(options.signal, async (call) => {
    const { client, workspaceId, email, role } = await loadOptions(deps, options, call);

    await client.updateWorkspacePlatformUser({
      workspaceId,
      email,
      role: stringToRole(role),
    });
    return { changed: true, workspaceId, email, role };
  });
}

export const updateCommand = defineAppCommand({
  name: "update",
  description: "Update a user's role in a workspace",
  args: z.strictObject({
    ...workspaceArgs,
    email: arg(z.email(), {
      description: "Email address of the user to update",
    }),
    role: arg(z.enum(validRoles), {
      description: `New role to assign (${validRoles.join(", ")})`,
      alias: "r",
    }),
  }),
  run: async (args) => {
    await assertWritable({ profile: args.profile });
    const result = await updateUserWith(cliDeps(args), {
      workspaceId: args["workspace-id"],
      profile: args.profile,
      email: args.email,
      role: args.role,
    });

    logger.success(`User "${args.email}" updated to role "${args.role}".`);
    printMutationResult(result);
  },
});
